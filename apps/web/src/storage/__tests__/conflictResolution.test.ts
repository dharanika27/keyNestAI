// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { encodeBase64, upsertOperationId, type EncryptedRecordEnvelope, type SyncWirePullChange } from '@keynest/shared'
import { IndexedDbVaultRepository, type PublicationCandidateSnapshotEntry } from '../indexedDbRepository'
import { sha256HexDigest } from '../hash'
import { openRaw, putRows, uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function envelope(id: string, version: number, fill = version): EncryptedRecordEnvelope {
  return { id, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(fill) }
}

async function freshRepo(): Promise<{ name: string; repo: IndexedDbVaultRepository }> {
  const name = uniqueDbName('resolve')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  return { name, repo }
}

async function forceLineageState(name: string, recordId: string, state: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const db = await openRaw(name)
  const existing = await new Promise<unknown>((resolve, reject) => {
    const request = db.transaction('recordLineage', 'readonly').objectStore('recordLineage').get([VAULT, recordId])
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  await putRows(db, 'recordLineage', [{ ...(existing as Record<string, unknown>), state, ...overrides }])
  db.close()
}

async function makeCandidates(
  repo: IndexedDbVaultRepository,
  name: string,
  specs: readonly { recordId: string; version: number; fill?: number }[],
): Promise<void> {
  for (const spec of specs) {
    await repo.saveRecord(envelope(spec.recordId, spec.version, spec.fill ?? spec.version))
    await forceLineageState(name, spec.recordId, 'unverified')
  }
  const pass = await repo.startVerificationPass(VAULT, 1000)
  const result = await repo.applyVerificationPage(VAULT, pass.passId, {
    snapshot_seq: 0, cursor: 'c0', changes: [], has_more: false, end_of_stream: true,
  }, 1001)
  expect(result).toEqual({ complete: true, lastSeq: 0 })
}

async function snapshotFor(repo: IndexedDbVaultRepository, recordId: string): Promise<PublicationCandidateSnapshotEntry> {
  const record = await repo.getRecord(VAULT, recordId)
  if (!record) throw new Error(`expected a live record for ${recordId}`)
  return { recordId, version: record.version, ciphertextDigestHex: await sha256HexDigest(record.ciphertext) }
}

/** Confirms, sends, and has the server reject a candidate, producing a publishBlocked
 * conflict with the given remote content. Returns the conflict ID and the record ID. */
async function makePublishBlockedConflict(
  repo: IndexedDbVaultRepository,
  name: string,
  recordId: string,
  localVersion: number,
  localFill: number,
  remoteVersion: number,
  remoteFill: number | null,
  remoteDeletedAtMs: number | null = null,
): Promise<string> {
  await makeCandidates(repo, name, [{ recordId, version: localVersion, fill: localFill }])
  const confirmResult = await repo.confirmPublication(VAULT, [await snapshotFor(repo, recordId)], 2000)
  if (confirmResult.status !== 'confirmed') throw new Error(`expected confirmation to succeed: ${JSON.stringify(confirmResult)}`)
  const operationId = upsertOperationId(VAULT, recordId, 1)
  await repo.markInFlight(VAULT, [operationId])
  await repo.applyPushOutcomes(VAULT, [{
    action: 'reject', operationId, reason: 'conflict',
    remote: {
      recordVersion: remoteVersion, formatVersion: remoteFill === null ? null : 1,
      createdAtMs: remoteFill === null ? null : 1, updatedAtMs: remoteFill === null ? null : 2,
      deletedAtMs: remoteDeletedAtMs,
      ciphertextB64: remoteFill === null ? null : encodeBase64(new Uint8Array(41).fill(remoteFill)),
    },
  }], 3000)
  return `push:${operationId}`
}

/** Seeds an unverified local record and applies a diverging remote pull change for the same
 * ID, producing a remoteKnownDiverged conflict. Returns the conflict ID. */
async function makeRemoteKnownDivergedConflict(
  repo: IndexedDbVaultRepository,
  name: string,
  recordId: string,
  localVersion: number,
  localFill: number,
  remoteVersion: number,
  remoteFill: number,
): Promise<string> {
  await repo.saveRecord(envelope(recordId, localVersion, localFill))
  await forceLineageState(name, recordId, 'unverified')
  const change: SyncWirePullChange = {
    change_seq: 1, operation_id: `upsert:remote-device:${recordId}:${remoteVersion}`, record_id: recordId,
    version: remoteVersion, base_version: remoteVersion > 1 ? remoteVersion - 1 : null, kind: 'upsert',
    format_version: 1, created_at_ms: 10, updated_at_ms: 20 + remoteVersion, deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(remoteFill)),
  }
  await repo.applyPullPage(VAULT, { snapshot_seq: 1, cursor: 'c1', changes: [change], has_more: false, end_of_stream: true }, 2000)
  return `pull:${VAULT}:${recordId}:${remoteVersion}`
}

/** Creates an ordinary record the normal way (saveRecordIfVersionMatches, exactly what
 * VaultSession.addRecord/updateRecord call — native lineage, a real outbox entry with no
 * `origin`), then has the server reject its push — the everyday "another device already
 * changed this record" case. Unlike makePublishBlockedConflict, this never touches
 * verification or publication: the record's lineage stays `native` throughout, which is
 * exactly the case Milestone 6.5 found had no resolution path. Returns the conflict ID. */
async function makeNativePushConflict(
  repo: IndexedDbVaultRepository,
  recordId: string,
  localVersion: number,
  localFill: number,
  remoteVersion: number,
  remoteFill: number | null,
  remoteDeletedAtMs: number | null = null,
): Promise<string> {
  await repo.saveRecordIfVersionMatches(envelope(recordId, localVersion, localFill), localVersion > 1 ? localVersion - 1 : null)
  const operationId = upsertOperationId(VAULT, recordId, localVersion)
  await repo.markInFlight(VAULT, [operationId])
  await repo.applyPushOutcomes(VAULT, [{
    action: 'reject', operationId, reason: 'conflict',
    remote: {
      recordVersion: remoteVersion, formatVersion: remoteFill === null ? null : 1,
      createdAtMs: remoteFill === null ? null : 1, updatedAtMs: remoteFill === null ? null : 2,
      deletedAtMs: remoteDeletedAtMs,
      ciphertextB64: remoteFill === null ? null : encodeBase64(new Uint8Array(41).fill(remoteFill)),
    },
  }], 3000)
  return `push:${operationId}`
}

describe('resolveConflict — keep-remote', () => {
  it('applies the remote upsert under the original ID for a publishBlocked conflict', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-remote-push')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 3, 1, 3, 9)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'resolved', recordId: id })
    expect(await repo.getRecord(VAULT, id)).toEqual({ id, vaultId: VAULT, version: 3, createdAt: 10, updatedAt: 4000, ciphertext: new Uint8Array(41).fill(9) })
    expect((await repo.getLineage(VAULT, id))?.state).toBe('remoteKnown')
    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
  })

  it('applies the remote upsert under the original ID for a remoteKnownDiverged conflict', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-remote-pull')
    const conflictId = await makeRemoteKnownDivergedConflict(repo, name, id, 2, 1, 5, 9)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'resolved', recordId: id })
    expect((await repo.getRecord(VAULT, id))?.version).toBe(5)
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(9))
    expect((await repo.getLineage(VAULT, id))?.state).toBe('remoteKnown')
    expect(await repo.getConflictRecords()).toEqual([])
  })

  it('tombstones the local record when the remote side was itself a deletion', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-remote-delete')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 2, 1, null, 7000)

    await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 8000)

    expect(await repo.getRecord(VAULT, id)).toBeNull()
    expect(await repo.getTombstones(VAULT)).toEqual([{ vaultId: VAULT, recordId: id, recordVersion: 1, deletedAt: 7000 }])
    expect((await repo.getLineage(VAULT, id))?.state).toBe('remoteKnown')
  })
})

describe('resolveConflict — keep-local', () => {
  it('proposes the local content as an ordinary update based on the remote version', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-local-push')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 3, 6, 3, 9)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-local', 4000)

    expect(result).toEqual({ status: 'resolved', recordId: id })
    expect((await repo.getLineage(VAULT, id))?.state).toBe('native')
    expect((await repo.getRecord(VAULT, id))?.version).toBe(4) // remoteVersion + 1
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(6)) // the local content
    const [op] = await repo.getOutboxOperations()
    expect(op).toMatchObject({ operationId: upsertOperationId(VAULT, id, 4), kind: 'upsert', recordVersion: 4, state: 'pending' })
    expect(await repo.getConflictRecords()).toEqual([])
  })

  it('proposes a delete based on the remote version when the local side is a tombstone', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-local-delete')
    const conflictId = await makeRemoteKnownDivergedConflict(repo, name, id, 2, 1, 5, 9)
    await repo.deleteRecord(VAULT, id, 2, 3000)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-local', 4000)

    expect(result).toEqual({ status: 'resolved', recordId: id })
    expect((await repo.getLineage(VAULT, id))?.state).toBe('native')
    const [op] = await repo.getOutboxOperations()
    expect(op).toMatchObject({ kind: 'delete', recordVersion: 5, operationId: `delete:${VAULT}:${id}:5` })
  })

  it('the newly enqueued operation can be sent and acknowledged through the ordinary path', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-local-ack')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 2, 1, 9)
    await repo.resolveConflict(VAULT, conflictId, 'keep-local', 4000)
    const newOp = upsertOperationId(VAULT, id, 2)

    await repo.markInFlight(VAULT, [newOp])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId: newOp, recordVersion: 2, changeSeq: 1 }], 5000)

    expect(await repo.getOutboxOperations()).toEqual([])
  })
})

describe('resolveConflict — keep-both', () => {
  it('mirrors the remote under the original ID and writes the precomputed envelope as a new native record', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-both-push')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 6, 1, 9)
    const newId = uuidFor('keep-both-push-new')
    const duplicated = envelope(newId, 1, 6)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-both', 4000, duplicated)

    expect(result).toEqual({ status: 'resolved', recordId: id, newRecordId: newId })
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(9)) // original ID mirrors remote
    expect((await repo.getLineage(VAULT, id))?.state).toBe('remoteKnown')
    expect(await repo.getRecord(VAULT, newId)).toEqual(duplicated) // new ID carries the local content
    expect((await repo.getLineage(VAULT, newId))?.state).toBe('native')
    const outbox = await repo.getOutboxOperations()
    expect(outbox.map((row) => row.operationId)).toEqual([upsertOperationId(VAULT, newId, 1)])
  })

  it('refuses without duplicatedEnvelope, and writes nothing', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-both-missing-envelope')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 1, 1, 9)

    await expect(repo.resolveConflict(VAULT, conflictId, 'keep-both', 4000)).rejects.toThrow(/duplicatedEnvelope/)

    expect((await repo.getLineage(VAULT, id))?.state).toBe('publishBlocked')
    expect(await repo.getConflictRecords()).toHaveLength(1)
  })

  it('refuses when the local side is only a tombstone, before ever needing duplicatedEnvelope', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('keep-both-tombstone')
    const conflictId = await makeRemoteKnownDivergedConflict(repo, name, id, 2, 1, 5, 9)
    await repo.deleteRecord(VAULT, id, 2, 3000)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-both', 4000)

    expect(result).toEqual({ status: 'refused', reason: 'nothing-to-duplicate' })
    expect(await repo.getTombstones(VAULT)).toHaveLength(1)
    expect(await repo.getConflictRecords()).toHaveLength(1)
  })
})

describe('resolveConflict — atomic refusal: nothing is written when any check fails', () => {
  it('refuses and writes nothing when the local record was edited after the conflict was recorded', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('stale-local-edit')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 1, 1, 9)
    // The user edits the publishBlocked record again, without realizing it is conflicted.
    const db = await openRaw(name)
    await putRows(db, 'records', [envelope(id, 1, 77)])
    db.close()

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'refused', reason: 'stale-local' })
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(77)) // untouched
    expect((await repo.getLineage(VAULT, id))?.state).toBe('publishBlocked')
    expect(await repo.getConflictRecords()).toHaveLength(1)
  })

  it('refuses and writes nothing when a newer remote divergence has superseded this conflict', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('stale-remote-superseded')
    const firstConflictId = await makeRemoteKnownDivergedConflict(repo, name, id, 2, 1, 5, 9)
    // A later pull brings a newer remote version for the same still-diverged record.
    const laterChange: SyncWirePullChange = {
      change_seq: 2, operation_id: `upsert:remote-device:${id}:6`, record_id: id, version: 6, base_version: 5,
      kind: 'upsert', format_version: 1, created_at_ms: 10, updated_at_ms: 26, deleted_at_ms: null,
      ciphertext_b64: encodeBase64(new Uint8Array(41).fill(11)),
    }
    await repo.applyPullPage(VAULT, { snapshot_seq: 2, cursor: 'c2', changes: [laterChange], has_more: false, end_of_stream: true }, 3000)
    expect((await repo.getLineage(VAULT, id))?.remoteVersion).toBe(6)

    const result = await repo.resolveConflict(VAULT, firstConflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'refused', reason: 'stale-remote' })
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(1)) // untouched
  })

  it('refuses and writes nothing when another outbox operation already exists for the record', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('stale-other-op')
    const conflictId = await makeRemoteKnownDivergedConflict(repo, name, id, 2, 1, 5, 9)
    const db = await openRaw(name)
    await putRows(db, 'syncOutbox', [{
      operationId: `upsert:${VAULT}:${id}:99`, vaultId: VAULT, recordId: id, kind: 'upsert', recordVersion: 99,
      enqueueSeq: 999, state: 'pending', createdAtMs: 1, updatedAtMs: 1, deletedAtMs: null,
      ciphertext: new Uint8Array(41), attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null,
      lastError: null, reviewReason: null,
    }])
    db.close()

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'refused', reason: 'has-later-operation' })
    expect(await repo.getConflictRecords()).toHaveLength(1)
  })
})

describe('resolveConflict — idempotent and crash-safe across reloads', () => {
  it('is a safe no-op when the conflict was already resolved', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('repeat-resolution')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 1, 1, 9)

    const first = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 3000)
    const second = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 3100)

    expect(first).toEqual({ status: 'resolved', recordId: id })
    expect(second).toEqual({ status: 'refused', reason: 'conflict-missing' })
  })

  it('is a safe no-op for a conflict ID that never existed', async () => {
    const { repo } = await freshRepo()
    expect(await repo.resolveConflict(VAULT, 'push:nonexistent', 'keep-remote', 1000)).toEqual({ status: 'refused', reason: 'conflict-missing' })
  })

  it('persists a resolution durably: a fresh repository instance sees the resolved state', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('reload-after-resolve')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 1, 1, 9)
    await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 3000)

    const reopened = new IndexedDbVaultRepository(name)
    expect((await reopened.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(9))
    expect((await reopened.getLineage(VAULT, id))?.state).toBe('remoteKnown')
    expect(await reopened.getConflictRecords()).toEqual([])
  })
})

describe('resolveConflict — preserves unrelated records and pending operations', () => {
  it('leaves an unrelated native record and its pending operation untouched', async () => {
    const { name, repo } = await freshRepo()
    const unrelated = uuidFor('resolve-unrelated')
    await repo.saveRecordIfVersionMatches(envelope(unrelated, 1, 42), null)
    const unrelatedOp = upsertOperationId(VAULT, unrelated, 1)

    const id = uuidFor('resolve-with-unrelated')
    const conflictId = await makePublishBlockedConflict(repo, name, id, 1, 1, 1, 9)
    await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 3000)

    expect(await repo.getRecord(VAULT, unrelated)).toEqual(envelope(unrelated, 1, 42))
    expect((await repo.getLineage(VAULT, unrelated))?.state).toBe('native')
    const row = (await repo.getOutboxOperations()).find((op) => op.operationId === unrelatedOp)
    expect(row).toMatchObject({ state: 'pending' })
  })
})

// Milestone 6.5 regression: a security/correctness review found that an ordinary, already-
// synced (native-lineage) record's push conflict — the everyday "two devices both edited
// this record" case — could be detected but never resolved: resolveConflict always refused
// it with 'lineage-mismatch', because the resolution gate only recognized the legacy
// publication pipeline's `publishBlocked` state. Fixed in conflictResolutionPlan.ts's
// isExpectedLineageState. These tests cover the original failure and all three strategies
// against a native-origin conflict, using the exact same execution path (resolveConflict)
// already proven above for publishBlocked/remoteKnownDiverged conflicts.
describe('resolveConflict — native-origin push conflicts (Milestone 6.5 fix)', () => {
  it('REGRESSION: a native record’s push conflict is no longer refused with lineage-mismatch', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('native-regression')
    const conflictId = await makeNativePushConflict(repo, id, 1, 1, 1, 9)

    expect((await repo.getLineage(VAULT, id))?.state).toBe('native')
    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'resolved', recordId: id })
  })

  it('keep-local: proposes the local content as a fresh update, lineage stays native, and the terminal rejected baseline is removed', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('native-keep-local')
    const conflictId = await makeNativePushConflict(repo, id, 1, 5, 3, 9)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-local', 4000)

    expect(result).toEqual({ status: 'resolved', recordId: id })
    // Re-proposed at remoteVersion(3) + 1 = 4 — the server adjudicates this exactly like any
    // other edit, and can reject it again if the remote has moved on even further since.
    expect((await repo.getRecord(VAULT, id))?.version).toBe(4)
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(5))
    expect((await repo.getLineage(VAULT, id))?.state).toBe('native')
    const outbox = await repo.getOutboxOperations()
    expect(outbox.map((row) => row.operationId)).toEqual([upsertOperationId(VAULT, id, 4)])
    expect(outbox[0]).toMatchObject({ state: 'pending' })
    expect(await repo.getConflictRecords()).toEqual([])
  })

  it('keep-remote: mirrors the remote content under the original ID and moves lineage to remoteKnown', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('native-keep-remote')
    const conflictId = await makeNativePushConflict(repo, id, 1, 1, 1, 9)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'resolved', recordId: id })
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(9))
    expect((await repo.getLineage(VAULT, id))?.state).toBe('remoteKnown')
    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
  })

  it('keep-both: mirrors the remote under the original ID and writes the precomputed envelope as a new native record, with a fresh nonce/identity from the caller', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('native-keep-both')
    const conflictId = await makeNativePushConflict(repo, id, 1, 6, 1, 9)
    const newId = uuidFor('native-keep-both-new')
    // Standing in for VaultSession.reencryptUnderNewId's real output: a brand-new record ID
    // and (in production) a freshly drawn AEAD nonce — this storage layer never generates
    // either itself, by design, so the test supplies one precomputed, as the real caller must.
    const duplicated = envelope(newId, 1, 6)

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-both', 4000, duplicated)

    expect(result).toEqual({ status: 'resolved', recordId: id, newRecordId: newId })
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(9))
    expect((await repo.getLineage(VAULT, id))?.state).toBe('remoteKnown')
    expect(await repo.getRecord(VAULT, newId)).toEqual(duplicated)
    expect((await repo.getLineage(VAULT, newId))?.state).toBe('native')
    const outbox = await repo.getOutboxOperations()
    expect(outbox.map((row) => row.operationId)).toEqual([upsertOperationId(VAULT, newId, 1)])
    expect(await repo.getConflictRecords()).toEqual([])
  })

  it('still refuses a native push conflict with a later pending outbox operation (has-later-operation)', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('native-has-later-op')
    const conflictId = await makeNativePushConflict(repo, id, 1, 1, 1, 9)
    // An independent later-queued operation for the same record, exactly like the existing
    // remoteKnownDiverged test above — without touching the live record, which must still
    // match the conflict's own snapshot for this to isolate has-later-operation specifically.
    const db = await openRaw(name)
    await putRows(db, 'syncOutbox', [{
      operationId: `upsert:${VAULT}:${id}:99`, vaultId: VAULT, recordId: id, kind: 'upsert', recordVersion: 99,
      enqueueSeq: 999, state: 'pending', createdAtMs: 1, updatedAtMs: 1, deletedAtMs: null,
      ciphertext: new Uint8Array(41), attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null,
      lastError: null, reviewReason: null,
    }])
    db.close()

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'refused', reason: 'has-later-operation' })
    expect(await repo.getConflictRecords()).toHaveLength(1)
  })

  it('still refuses a stale native conflict whose local content has since changed', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('native-stale-local')
    const conflictId = await makeNativePushConflict(repo, id, 1, 1, 1, 9)
    // Directly overwrite the live record so it no longer matches what the conflict recorded,
    // without going through the normal versioned write path.
    await repo.saveRecord(envelope(id, 1, 42))

    const result = await repo.resolveConflict(VAULT, conflictId, 'keep-remote', 4000)

    expect(result).toEqual({ status: 'refused', reason: 'stale-local' })
  })
})

// Milestone 6.5 security-review follow-ups: a second, pull-sourced conflict can sit beside a
// native push conflict (an unrelated remote change arrives while the push conflict is
// pending). Mirroring the older remote side must not install stale data, and the orphaned
// pull conflict must not stay permanently unresolvable.
async function addPullChangeFor(repo: IndexedDbVaultRepository, recordId: string, version: number, fill: number, seq: number): Promise<void> {
  const change: SyncWirePullChange = {
    change_seq: seq, kind: 'upsert', record_id: recordId, version, base_version: version - 1, operation_id: `remote-op-${seq}`,
    format_version: 1, created_at_ms: 1, updated_at_ms: 2, deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(fill)),
  }
  await repo.applyPullPage(VAULT, { snapshot_seq: seq, cursor: `c${seq}`, changes: [change], has_more: false, end_of_stream: true }, 3500)
}

describe('resolveConflict — native push conflict beside a pull conflict (security-review follow-ups)', () => {
  it('refuses keep-remote/keep-both with stale-remote when another conflict carries newer remote evidence, but keep-local still works', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('beside-newer')
    const pushId = await makeNativePushConflict(repo, id, 1, 1, 5, 9)
    await addPullChangeFor(repo, id, 7, 11, 20)
    const conflicts = await repo.getConflictRecords()
    expect(conflicts.map((c) => c.conflictId).sort()).toEqual([pushId, `pull:${VAULT}:${id}:7`].sort())

    expect(await repo.resolveConflict(VAULT, pushId, 'keep-remote', 4000)).toEqual({ status: 'refused', reason: 'stale-remote' })
    expect(await repo.resolveConflict(VAULT, pushId, 'keep-both', 4000, envelope(uuidFor('beside-new'), 1, 1)))
      .toEqual({ status: 'refused', reason: 'stale-remote' })
    expect(await repo.getConflictRecords()).toHaveLength(2)

    // keep-local proposes v6 against the server, which re-adjudicates. The newer pull
    // conflict (remote v7) is never discarded by it.
    expect(await repo.resolveConflict(VAULT, pushId, 'keep-local', 4000)).toEqual({ status: 'resolved', recordId: id })
    expect((await repo.getConflictRecords()).map((c) => c.conflictId)).toEqual([`pull:${VAULT}:${id}:7`])
  })

  it('removes a pull conflict whose remote evidence is not newer than the resolved push conflict, and only that', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('beside-older')
    const pushId = await makeNativePushConflict(repo, id, 1, 1, 8, 9)
    await addPullChangeFor(repo, id, 6, 11, 20)
    expect(await repo.getConflictRecords()).toHaveLength(2)

    expect(await repo.resolveConflict(VAULT, pushId, 'keep-remote', 4000)).toEqual({ status: 'resolved', recordId: id })

    expect(await repo.getConflictRecords()).toEqual([])
    expect((await repo.getRecord(VAULT, id))?.version).toBe(8)
  })

  it('keep-both refuses a duplicate that reuses the original ID, an existing record ID, or another vault, writing nothing', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('dup-guard')
    const other = uuidFor('dup-other')
    const pushId = await makeNativePushConflict(repo, id, 1, 6, 1, 9)
    await repo.saveRecord(envelope(other, 1, 3))

    await expect(repo.resolveConflict(VAULT, pushId, 'keep-both', 4000, envelope(id, 1, 6))).rejects.toThrow(/new record/)
    await expect(repo.resolveConflict(VAULT, pushId, 'keep-both', 4000, envelope(other, 1, 6))).rejects.toThrow(/new record/)
    await expect(repo.resolveConflict(VAULT, pushId, 'keep-both', 4000, { ...envelope(uuidFor('dup-x'), 1, 6), vaultId: 'other-vault' }))
      .rejects.toThrow(/new record/)

    expect(await repo.getConflictRecords()).toHaveLength(1)
    expect((await repo.getRecord(VAULT, other))?.ciphertext).toEqual(new Uint8Array(41).fill(3))
    expect((await repo.getRecord(VAULT, id))?.ciphertext).toEqual(new Uint8Array(41).fill(6))
  })
})
