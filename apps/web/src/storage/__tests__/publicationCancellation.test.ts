// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { upsertOperationId, type EncryptedRecordEnvelope } from '@keynest/shared'
import { IndexedDbVaultRepository, type PublicationCandidateSnapshotEntry } from '../indexedDbRepository'
import { sha256HexDigest } from '../hash'
import { openRaw, putRows, uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function envelope(id: string, version: number, fill = version): EncryptedRecordEnvelope {
  return { id, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(fill) }
}

async function freshRepo(): Promise<{ name: string; repo: IndexedDbVaultRepository }> {
  const name = uniqueDbName('cancellation')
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

/** Confirms one candidate and returns its baseline operation ID and the confirmed epoch. */
async function confirmOne(
  repo: IndexedDbVaultRepository,
  name: string,
  recordId: string,
  version: number,
  fill?: number,
): Promise<{ epoch: number; operationId: string }> {
  await makeCandidates(repo, name, [{ recordId, version, fill }])
  const result = await repo.confirmPublication(VAULT, [await snapshotFor(repo, recordId)], 2000)
  if (result.status !== 'confirmed') throw new Error(`expected confirmation to succeed, got ${JSON.stringify(result)}`)
  return { epoch: result.epoch, operationId: upsertOperationId(VAULT, recordId, 1) }
}

describe('cancelPublicationEpoch — reverting never-attempted work', () => {
  it('reverts a record cancelled before anything was sent: baseline removed, version restored, lineage candidate', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('cancel-before-send')
    const { epoch } = await confirmOne(repo, name, id, 3, 11)

    const result = await repo.cancelPublicationEpoch(VAULT, epoch, 3000)

    expect(result).toEqual({ epoch, records: [{ recordId: id, outcome: 'reverted' }] })
    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 3, 11))
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'candidate', epoch: null, originalVersion: null, publishedVersion: null })
    expect(await repo.getOutboxOperations()).toEqual([])
    const row = await repo.getLineage(VAULT, id)
    expect(row?.verifiedPass).not.toBeNull() // preserved, so the record can be re-confirmed without a new pass
  })

  it('lets a reverted record be confirmed again immediately, without a new verification pass', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('cancel-then-reconfirm')
    const { epoch } = await confirmOne(repo, name, id, 1)
    await repo.cancelPublicationEpoch(VAULT, epoch, 3000)

    const second = await repo.confirmPublication(VAULT, [await snapshotFor(repo, id)], 4000)

    expect(second).toMatchObject({ status: 'confirmed', epoch: epoch + 1 })
  })
})

describe('cancelPublicationEpoch — never discards a possibly-attempted operation', () => {
  it('leaves a baseline that was marked in flight and then crash-recovered, with the same operation ID', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('cancel-crash-inflight')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    // Simulate a crash: a fresh repository instance, same database, and the coordinator's
    // usual first step (recoverInFlight) before anything else runs.
    const reopened = new IndexedDbVaultRepository(name)
    expect(await reopened.recoverInFlight(VAULT)).toBe(1)

    const result = await reopened.cancelPublicationEpoch(VAULT, epoch, 4000)

    expect(result).toEqual({ epoch, records: [{ recordId: id, outcome: 'left-publishing', reason: 'attempted' }] })
    const [row] = await reopened.getOutboxOperations()
    expect(row).toMatchObject({ operationId, state: 'pending', attemptCount: 1 })
    expect((await reopened.getLineage(VAULT, id))?.state).toBe('publishing')
  })

  it('leaves a baseline after a lost response (released with an incremented attempt count)', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('cancel-lost-response')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1, 7)
    await repo.markInFlight(VAULT, [operationId])
    await repo.releaseInFlight(VAULT, [operationId], 'network')

    const result = await repo.cancelPublicationEpoch(VAULT, epoch, 4000)

    expect(result).toEqual({ epoch, records: [{ recordId: id, outcome: 'left-publishing', reason: 'attempted' }] })
    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 1, 7)) // ciphertext untouched
  })

  it('leaves a baseline that received a retryLater outcome, even though it is back to pending', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('cancel-retry-backoff')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.applyPushOutcomes(VAULT, [{ action: 'retryLater', operationId, reason: 'no-result' }], 4000, (attempts) => 5000 + attempts)

    const result = await repo.cancelPublicationEpoch(VAULT, epoch, 5000)

    expect(result).toEqual({ epoch, records: [{ recordId: id, outcome: 'left-publishing', reason: 'attempted' }] })
    const [row] = await repo.getOutboxOperations()
    expect(row).toMatchObject({ operationId, state: 'pending', attemptCount: 1, nextAttemptAt: 5000 })
  })

  it('reconciles an attempted-and-left operation through the ordinary acknowledge path after cancellation', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('cancel-then-ack')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.releaseInFlight(VAULT, [operationId], 'network')
    await repo.cancelPublicationEpoch(VAULT, epoch, 4000)

    // The identity was never regenerated: the same operation ID is sent again and acknowledged.
    await repo.markInFlight(VAULT, [operationId])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId, recordVersion: 1, changeSeq: 1 }], 5000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect((await repo.getLineage(VAULT, id))?.state).toBe('published')
  })
})

describe('cancelPublicationEpoch — a later local operation blocks reversion', () => {
  it('leaves a record edited after confirmation, preserving both the baseline and the new edit', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('cancel-has-later-op')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1, 3)
    // The user edits the record again while it is still publishing; this enqueues v2.
    expect(await repo.saveRecordIfVersionMatches(envelope(id, 2, 9), 1)).toBe(true)

    const result = await repo.cancelPublicationEpoch(VAULT, epoch, 4000)

    expect(result).toEqual({ epoch, records: [{ recordId: id, outcome: 'left-publishing', reason: 'has-later-operation' }] })
    const outbox = await repo.getOutboxOperations()
    expect(outbox.map((row) => row.operationId).sort()).toEqual([operationId, upsertOperationId(VAULT, id, 2)].sort())
    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 2, 9)) // the new edit is preserved
  })
})

describe('cancelPublicationEpoch — partial publication: records are independent', () => {
  it('reverts a never-attempted candidate while leaving an attempted one from the same epoch', async () => {
    const { name, repo } = await freshRepo()
    const attempted = uuidFor('partial-attempted')
    const untouched = uuidFor('partial-untouched')
    await makeCandidates(repo, name, [{ recordId: attempted, version: 1 }, { recordId: untouched, version: 1 }])
    const snapshot = [await snapshotFor(repo, attempted), await snapshotFor(repo, untouched)]
    const confirmResult = await repo.confirmPublication(VAULT, snapshot, 2000)
    if (confirmResult.status !== 'confirmed') throw new Error('expected confirmation to succeed')
    const attemptedOp = upsertOperationId(VAULT, attempted, 1)
    await repo.markInFlight(VAULT, [attemptedOp])
    await repo.releaseInFlight(VAULT, [attemptedOp], 'network')

    const result = await repo.cancelPublicationEpoch(VAULT, confirmResult.epoch, 4000)

    expect(result.records.sort((a, b) => a.recordId.localeCompare(b.recordId))).toEqual(
      [
        { recordId: attempted, outcome: 'left-publishing', reason: 'attempted' },
        { recordId: untouched, outcome: 'reverted' },
      ].sort((a, b) => a.recordId.localeCompare(b.recordId)),
    )
    expect((await repo.getLineage(VAULT, attempted))?.state).toBe('publishing')
    expect((await repo.getLineage(VAULT, untouched))?.state).toBe('candidate')
  })

  it('never touches a publishBlocked row from the same epoch', async () => {
    const { name, repo } = await freshRepo()
    const rejected = uuidFor('partial-blocked')
    const untouched = uuidFor('partial-reverts')
    await makeCandidates(repo, name, [{ recordId: rejected, version: 1 }, { recordId: untouched, version: 1 }])
    const snapshot = [await snapshotFor(repo, rejected), await snapshotFor(repo, untouched)]
    const confirmResult = await repo.confirmPublication(VAULT, snapshot, 2000)
    if (confirmResult.status !== 'confirmed') throw new Error('expected confirmation to succeed')
    const rejectedOp = upsertOperationId(VAULT, rejected, 1)
    await repo.markInFlight(VAULT, [rejectedOp])
    await repo.applyPushOutcomes(VAULT, [{
      action: 'reject', operationId: rejectedOp, reason: 'conflict',
      remote: { recordVersion: 1, formatVersion: 1, createdAtMs: 1, updatedAtMs: 2, deletedAtMs: null, ciphertextB64: null },
    }], 3000)
    expect((await repo.getLineage(VAULT, rejected))?.state).toBe('publishBlocked')

    const result = await repo.cancelPublicationEpoch(VAULT, confirmResult.epoch, 4000)

    // Only the still-publishing record is reported; the blocked one is left entirely alone.
    expect(result.records).toEqual([{ recordId: untouched, outcome: 'reverted' }])
    expect((await repo.getLineage(VAULT, rejected))?.state).toBe('publishBlocked')
  })
})

describe('cancelPublicationEpoch — idempotent and crash-safe across reloads', () => {
  it('is a safe no-op when called twice for the same, already-cancelled epoch', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('idempotent-repeat')
    const { epoch } = await confirmOne(repo, name, id, 1)

    const first = await repo.cancelPublicationEpoch(VAULT, epoch, 3000)
    const second = await repo.cancelPublicationEpoch(VAULT, epoch, 3100)

    expect(first.records).toEqual([{ recordId: id, outcome: 'reverted' }])
    expect(second).toEqual({ epoch, records: [] })
  })

  it('is a safe no-op for an epoch that never existed', async () => {
    const { repo } = await freshRepo()
    expect(await repo.cancelPublicationEpoch(VAULT, 999, 1000)).toEqual({ epoch: 999, records: [] })
  })

  it('is a safe no-op for an epoch that already fully resolved by acknowledgement, not by cancellation', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('idempotent-resolved')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId, recordVersion: 1, changeSeq: 1 }], 3000)

    expect(await repo.cancelPublicationEpoch(VAULT, epoch, 4000)).toEqual({ epoch, records: [] })
    expect((await repo.getLineage(VAULT, id))?.state).toBe('published')
  })

  it('persists a reversion durably: a fresh repository instance sees the restored state', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('reload-after-revert')
    const { epoch } = await confirmOne(repo, name, id, 4, 6)
    await repo.cancelPublicationEpoch(VAULT, epoch, 3000)

    const reopened = new IndexedDbVaultRepository(name)
    expect(await reopened.getRecord(VAULT, id)).toEqual(envelope(id, 4, 6))
    expect((await reopened.getLineage(VAULT, id))?.state).toBe('candidate')
    expect(await reopened.getOutboxOperations()).toEqual([])
  })

  it('recovers and cancels correctly through a fresh instance after a crash mid-send', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('reload-crash-cancel')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    const reopened = new IndexedDbVaultRepository(name)
    await reopened.recoverInFlight(VAULT)
    const result = await reopened.cancelPublicationEpoch(VAULT, epoch, 4000)

    expect(result.records).toEqual([{ recordId: id, outcome: 'left-publishing', reason: 'attempted' }])
    // The row survived the simulated reload under the same ID, ready for the normal retry path.
    const [row] = await reopened.getOutboxOperations()
    expect(row).toMatchObject({ operationId, state: 'pending' })
  })
})

describe('cancelPublicationEpoch — defensive handling of anomalous rows', () => {
  it('reports record-missing rather than throwing when a publishing record has vanished', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('defensive-record-missing')
    const { epoch } = await confirmOne(repo, name, id, 1)
    // Not reachable through the public API (deleteRecord refuses on a publishing record);
    // simulated here to prove the defensive branch, not to endorse this as a normal path.
    const db = await openRaw(name)
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('records', 'readwrite')
      tx.objectStore('records').delete([VAULT, id])
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    db.close()

    const result = await repo.cancelPublicationEpoch(VAULT, epoch, 3000)

    expect(result).toEqual({ epoch, records: [{ recordId: id, outcome: 'left-publishing', reason: 'record-missing' }] })
  })

  it('reports baseline-missing rather than throwing when the baseline outbox row has vanished', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('defensive-baseline-missing')
    const { epoch, operationId } = await confirmOne(repo, name, id, 1)
    const db = await openRaw(name)
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('syncOutbox', 'readwrite')
      tx.objectStore('syncOutbox').delete(operationId)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    db.close()

    const result = await repo.cancelPublicationEpoch(VAULT, epoch, 3000)

    expect(result).toEqual({ epoch, records: [{ recordId: id, outcome: 'left-publishing', reason: 'baseline-missing' }] })
  })
})
