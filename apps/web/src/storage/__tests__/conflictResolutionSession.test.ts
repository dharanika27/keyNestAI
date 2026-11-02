// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { encodeBase64, upsertOperationId, VaultLockedError, VaultSession } from '@keynest/shared'
import { IndexedDbVaultRepository } from '../indexedDbRepository'
import { resolveConflict } from '../conflictResolution'
import { sha256HexDigest } from '../hash'
import { openRaw, putRows, uniqueDbName } from './rawIndexedDb'

const SYNTHETIC_PASSWORD = 'synthetic-resolution-password-123'

async function freshVault(): Promise<{ name: string; repo: IndexedDbVaultRepository; session: VaultSession }> {
  const name = uniqueDbName('resolve-session')
  const repo = new IndexedDbVaultRepository(name)
  const session = await VaultSession.create(SYNTHETIC_PASSWORD, { repository: repo })
  return { name, repo, session }
}

async function forceLineageState(name: string, vaultId: string, recordId: string, state: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const db = await openRaw(name)
  const existing = await new Promise<unknown>((resolve, reject) => {
    const request = db.transaction('recordLineage', 'readonly').objectStore('recordLineage').get([vaultId, recordId])
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  await putRows(db, 'recordLineage', [{ ...(existing as Record<string, unknown>), state, ...overrides }])
  db.close()
}

/** Creates a real record through the session, promotes it through verification and
 * publication, and has the server reject it — producing a genuine publishBlocked conflict
 * whose local side is real, session-encrypted ciphertext. */
async function makeRealPublishBlockedConflict(
  session: VaultSession,
  repo: IndexedDbVaultRepository,
  name: string,
  title: string,
  remoteFill: number,
): Promise<{ conflictId: string; recordId: string }> {
  const vaultId = session.vaultId
  const record = await session.addRecord({ title, password: 'synthetic-login-password' })
  // addRecord enqueues an ordinary create. For this fixture the record must look like it
  // predates the outbox (unverified), the same as any acknowledged-and-removed V3 record —
  // so that enqueued operation is removed before lineage is forced to unverified, exactly as
  // migration backfill would find it: a live record with no outbox history at all.
  const db = await openRaw(name)
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('syncOutbox', 'readwrite')
    tx.objectStore('syncOutbox').delete(upsertOperationId(vaultId, record.id, 1))
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  await forceLineageState(name, vaultId, record.id, 'unverified')
  const pass = await repo.startVerificationPass(vaultId, 1000)
  await repo.applyVerificationPage(vaultId, pass.passId, { snapshot_seq: 0, cursor: 'c0', changes: [], has_more: false, end_of_stream: true }, 1001)
  const live = await repo.getRecord(vaultId, record.id)
  if (!live) throw new Error('expected a live record')
  const snapshot = [{ recordId: record.id, version: live.version, ciphertextDigestHex: await sha256HexDigest(live.ciphertext) }]
  const confirmResult = await repo.confirmPublication(vaultId, snapshot, 2000)
  if (confirmResult.status !== 'confirmed') throw new Error(`expected confirmation to succeed: ${JSON.stringify(confirmResult)}`)
  const operationId = upsertOperationId(vaultId, record.id, 1)
  await repo.markInFlight(vaultId, [operationId])
  await repo.applyPushOutcomes(vaultId, [{
    action: 'reject', operationId, reason: 'conflict',
    remote: { recordVersion: 1, formatVersion: 1, createdAtMs: 1, updatedAtMs: 2, deletedAtMs: null, ciphertextB64: encodeBase64(new Uint8Array(41).fill(remoteFill)) },
  }], 3000)
  return { conflictId: `push:${operationId}`, recordId: record.id }
}

describe('resolveConflict (session orchestrator) — requires an unlocked session', () => {
  it('throws VaultLockedError and writes nothing when the session is locked', async () => {
    const { name, repo, session } = await freshVault()
    const { conflictId } = await makeRealPublishBlockedConflict(session, repo, name, 'Locked bank', 9)
    session.lock()

    await expect(resolveConflict(session, repo, session.vaultId, conflictId, 'keep-remote', 4000))
      .rejects.toBeInstanceOf(VaultLockedError)

    expect(await repo.getConflictRecords()).toHaveLength(1)
  })

  it('throws for keep-both specifically, before any decryption is attempted', async () => {
    const { name, repo, session } = await freshVault()
    const { conflictId } = await makeRealPublishBlockedConflict(session, repo, name, 'Locked email', 9)
    session.lock()

    await expect(resolveConflict(session, repo, session.vaultId, conflictId, 'keep-both', 4000))
      .rejects.toBeInstanceOf(VaultLockedError)

    expect(await repo.getConflictRecords()).toHaveLength(1)
  })
})

describe('resolveConflict (session orchestrator) — keep-both round-trips through real encryption', () => {
  it('the duplicated record decrypts, through the session, to exactly the original plaintext fields', async () => {
    const { name, repo, session } = await freshVault()
    const { conflictId, recordId } = await makeRealPublishBlockedConflict(session, repo, name, 'Original Bank', 9)
    const originalPlaintext = await session.getRecord(recordId)

    const result = await resolveConflict(session, repo, session.vaultId, conflictId, 'keep-both', 4000)

    if (result.status !== 'resolved' || result.newRecordId === undefined) throw new Error(`expected a resolved result with a new ID: ${JSON.stringify(result)}`)
    const duplicated = await session.getRecord(result.newRecordId)
    expect(duplicated.title).toBe(originalPlaintext.title)
    expect(duplicated.username).toBe(originalPlaintext.username)
    expect(duplicated.password).toBe(originalPlaintext.password)
    expect(duplicated.url).toBe(originalPlaintext.url)
    expect(duplicated.notes).toBe(originalPlaintext.notes)
    expect(duplicated.category).toBe(originalPlaintext.category)
    expect(duplicated.id).not.toBe(recordId) // a genuinely new identity
    expect(duplicated.version).toBe(1)

    // The original ID now carries the remote's ciphertext (verified at the storage layer by
    // the repository-level tests; this fixture's synthetic "remote" bytes are not a genuine
    // AEAD blob, so decrypting them here is not a meaningful check).
    expect((await repo.getRecord(session.vaultId, recordId))?.ciphertext).toEqual(new Uint8Array(41).fill(9))
  })

  it('the stored duplicate is ciphertext only — nothing plaintext reaches the repository layer', async () => {
    const { name, repo, session } = await freshVault()
    const { conflictId } = await makeRealPublishBlockedConflict(session, repo, name, 'Plain Password Test', 9)

    const result = await resolveConflict(session, repo, session.vaultId, conflictId, 'keep-both', 4000)
    if (result.status !== 'resolved' || result.newRecordId === undefined) throw new Error('expected a resolved result')

    const stored = await repo.getRecord(session.vaultId, result.newRecordId)
    expect(stored).not.toBeNull()
    expect(stored?.ciphertext).toBeInstanceOf(Uint8Array)
    // The ciphertext bytes contain no recognizable plaintext fragment of the known secret.
    const asText = Buffer.from(stored?.ciphertext ?? new Uint8Array()).toString('latin1')
    expect(asText).not.toContain('synthetic-login-password')
    expect(asText).not.toContain('Plain Password Test')
  })
})

describe('resolveConflict (session orchestrator) — keep-local and keep-remote delegate correctly', () => {
  it('keep-remote resolves through the orchestrator exactly as the repository alone would', async () => {
    const { name, repo, session } = await freshVault()
    const { conflictId, recordId } = await makeRealPublishBlockedConflict(session, repo, name, 'Remote Wins', 9)

    const result = await resolveConflict(session, repo, session.vaultId, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'resolved', recordId })
    expect((await repo.getLineage(session.vaultId, recordId))?.state).toBe('remoteKnown')
  })

  it('keep-local resolves through the orchestrator and the proposed update decrypts correctly', async () => {
    const { name, repo, session } = await freshVault()
    const { conflictId, recordId } = await makeRealPublishBlockedConflict(session, repo, name, 'Local Wins', 9)
    const beforePlaintext = await session.getRecord(recordId)

    const result = await resolveConflict(session, repo, session.vaultId, conflictId, 'keep-local', 4000)

    expect(result).toEqual({ status: 'resolved', recordId })
    const afterPlaintext = await session.getRecord(recordId)
    expect(afterPlaintext.title).toBe(beforePlaintext.title)
    expect(afterPlaintext.version).toBe(2) // remoteVersion (1) + 1
  })
})
