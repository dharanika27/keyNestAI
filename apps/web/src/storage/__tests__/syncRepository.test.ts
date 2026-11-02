// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  deleteOperationId,
  encodeBase64,
  upsertOperationId,
  type EncryptedRecordEnvelope,
  type ReductionOutcome,
  type SyncWirePullChange,
  type SyncWirePullResponse,
} from '@keynest/shared'
import { IndexedDbVaultRepository } from '../indexedDbRepository'
import { OutboxOperationMissingError, SyncPageRejectedError } from '../errors'
import { uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function envelope(recordId: string, version: number, fill: number): EncryptedRecordEnvelope {
  return {
    id: recordId,
    vaultId: VAULT,
    version,
    createdAt: 100,
    updatedAt: 100 + version,
    ciphertext: new Uint8Array(41).fill(fill),
  }
}

function freshRepo(): IndexedDbVaultRepository {
  return new IndexedDbVaultRepository(uniqueDbName('sync-repo'))
}

function remoteUpsert(recordId: string, version: number, seq: number, fill: number, operationId?: string): SyncWirePullChange {
  return {
    change_seq: seq,
    operation_id: operationId ?? upsertOperationId(VAULT, recordId, version),
    record_id: recordId,
    version,
    base_version: version > 1 ? version - 1 : null,
    kind: 'upsert',
    format_version: 1,
    created_at_ms: 100,
    updated_at_ms: 100 + version,
    deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(fill)),
  }
}

function remoteDelete(recordId: string, version: number, seq: number, deletedAt: number): SyncWirePullChange {
  return {
    change_seq: seq,
    operation_id: deleteOperationId(VAULT, recordId, version - 1),
    record_id: recordId,
    version,
    base_version: version - 1,
    kind: 'delete',
    format_version: null,
    created_at_ms: null,
    updated_at_ms: null,
    deleted_at_ms: deletedAt,
    ciphertext_b64: null,
  }
}

function page(changes: SyncWirePullChange[], snapshot: number, cursor = `cursor-${snapshot}`): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor, changes, has_more: false, end_of_stream: true }
}

describe('enqueue ordering', () => {
  it('assigns strictly increasing sequences across saves and deletes, and plans only record heads', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 2, 2), 1)
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-2'), 1, 3), null)
    await repo.deleteRecord(VAULT, uuidFor('rec-2'), 1, 500)

    const rows = await repo.getOutboxOperations()
    expect(rows.map((row) => row.enqueueSeq)).toEqual([1, 2, 3, 4])

    const planned = (await repo.planPush(VAULT)).batches.flatMap((batch) => batch.entries.map((entry) => entry.operationId))
    expect(planned).toEqual([upsertOperationId(VAULT, uuidFor('rec-1'), 1), upsertOperationId(VAULT, uuidFor('rec-2'), 1)])
  })

})

describe('in-flight lifecycle', () => {
  it('moves operations to inFlight, excludes them from the next plan, and recovers them after an interrupted session', async () => {
    const dbName = uniqueDbName('inflight')
    const repo = new IndexedDbVaultRepository(dbName)
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    const operationId = upsertOperationId(VAULT, uuidFor('rec-1'), 1)

    await repo.markInFlight(VAULT, [operationId])
    expect((await repo.getOutboxOperations())[0]?.state).toBe('inFlight')
    expect((await repo.planPush(VAULT)).batches).toEqual([])
    await expect(repo.markInFlight(VAULT, [operationId])).rejects.toMatchObject({ name: 'IllegalOutboxTransitionError' })

    // A new repository instance simulates an app restart before the result arrived.
    const restarted = new IndexedDbVaultRepository(dbName)
    expect(await restarted.recoverInFlight(VAULT)).toBe(1)
    const [recovered] = await restarted.getOutboxOperations()
    expect(recovered).toMatchObject({ operationId, state: 'pending', lastError: 'interrupted-before-result' })
    expect((await restarted.planPush(VAULT)).batches[0]?.entries[0]?.operationId).toBe(operationId)
  })

  it('refuses to mark an unknown operation in flight', async () => {
    const repo = freshRepo()
    await expect(repo.markInFlight(VAULT, ['upsert:unknown:op:1'])).rejects.toBeInstanceOf(OutboxOperationMissingError)
  })

  it('returns a retried operation to pending with the same ID and counts the attempt', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    const operationId = upsertOperationId(VAULT, uuidFor('rec-1'), 1)
    await repo.markInFlight(VAULT, [operationId])

    await repo.applyPushOutcomes(VAULT, [{ action: 'retryLater', operationId, reason: 'no-result' }], 1000)

    expect(await repo.getOutboxOperations()).toMatchObject([{ operationId, state: 'pending', attemptCount: 1, lastError: 'no-result' }])
  })
})

describe('push outcomes', () => {
  it('removes an operation only after the server confirmed it', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    const operationId = upsertOperationId(VAULT, uuidFor('rec-1'), 1)

    await expect(repo.applyPushOutcomes(VAULT, [
      { action: 'acknowledge', operationId, recordVersion: 1, changeSeq: 7 },
    ], 1000)).rejects.toMatchObject({ name: 'IllegalOutboxTransitionError' })
    expect(await repo.getOutboxOperations()).toHaveLength(1)

    await repo.markInFlight(VAULT, [operationId])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId, recordVersion: 1, changeSeq: 7 }], 1000)
    expect(await repo.getOutboxOperations()).toEqual([])
  })

  it('stores a rejection as an encrypted conflict and holds later operations for the same record', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 2, 2), 1)
    const first = upsertOperationId(VAULT, uuidFor('rec-1'), 1)
    const second = upsertOperationId(VAULT, uuidFor('rec-1'), 2)
    await repo.markInFlight(VAULT, [first])

    const remoteBytes = new Uint8Array(41).fill(8)
    const outcome: ReductionOutcome = {
      action: 'reject',
      operationId: first,
      reason: 'conflict',
      remote: {
        recordVersion: 3,
        formatVersion: 1,
        createdAtMs: 100,
        updatedAtMs: 103,
        deletedAtMs: null,
        ciphertextB64: encodeBase64(remoteBytes),
      },
    }
    await repo.applyPushOutcomes(VAULT, [outcome], 2000)

    const rows = await repo.getOutboxOperations()
    expect(rows.map((row) => [row.operationId, row.state, row.reviewReason])).toEqual([
      [first, 'rejected', 'conflict'],
      [second, 'held', `blocked-by:${first}`],
    ])
    expect(await repo.planPush(VAULT)).toMatchObject({ batches: [] })

    const [conflict] = await repo.getConflictRecords()
    expect(conflict).toMatchObject({
      conflictId: `push:${first}`, source: 'push', status: 'unresolved', localVersion: 1, remoteVersion: 3,
      detectedAt: 2000, reason: 'conflict', remoteDeletedAtMs: null,
    })
    expect(conflict?.localCiphertext).toEqual(new Uint8Array(41).fill(1))
    expect(conflict?.remoteCiphertext).toEqual(remoteBytes)
  })

  it('rolls back the whole outcome batch when one outcome refers to an unknown operation', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-2'), 1, 2), null)
    const one = upsertOperationId(VAULT, uuidFor('rec-1'), 1)
    const two = upsertOperationId(VAULT, uuidFor('rec-2'), 1)
    await repo.markInFlight(VAULT, [one, two])

    await expect(repo.applyPushOutcomes(VAULT, [
      { action: 'acknowledge', operationId: one, recordVersion: 1, changeSeq: 1 },
      { action: 'acknowledge', operationId: 'upsert:unknown:op:1', recordVersion: 1, changeSeq: 2 },
    ], 1000)).rejects.toBeInstanceOf(OutboxOperationMissingError)

    const rows = await repo.getOutboxOperations()
    expect(rows.map((row) => [row.operationId, row.state])).toEqual([[one, 'inFlight'], [two, 'inFlight']])
  })
})

describe('pull pages', () => {
  it('applies a valid page and advances the checkpoint', async () => {
    const repo = freshRepo()
    const lastSeq = await repo.applyPullPage(VAULT, page([
      remoteUpsert(uuidFor('rec-9'), 1, 1, 9),
      remoteDelete(uuidFor('rec-8'), 2, 2, 700),
    ], 2), 3000)

    expect(lastSeq).toBe(2)
    expect(await repo.getRecord(VAULT, uuidFor('rec-9'))).toEqual(envelope(uuidFor('rec-9'), 1, 9))
    expect(await repo.getTombstones(VAULT)).toEqual([
      { vaultId: VAULT, recordId: uuidFor('rec-8'), recordVersion: 2, deletedAt: 700 },
    ])
    expect(await repo.getSyncCheckpoint(VAULT)).toMatchObject({
      lastChangeSeq: 2, remoteCursor: 'cursor-2', lastSuccessfulSyncAt: 3000,
    })
  })

  it('refuses a page whose sequence does not advance, without applying anything', async () => {
    const repo = freshRepo()
    await expect(repo.applyPullPage(VAULT, page([
      remoteUpsert(uuidFor('rec-1'), 1, 2, 1),
      remoteUpsert(uuidFor('rec-2'), 1, 1, 2),
    ], 2), 1000)).rejects.toBeInstanceOf(SyncPageRejectedError)

    expect(await repo.getRecord(VAULT, uuidFor('rec-1'))).toBeNull()
    expect(await repo.getSyncCheckpoint(VAULT)).toBeNull()
  })

  it('rolls back the whole page when a later change is malformed, so the cursor never passes unapplied changes', async () => {
    const repo = freshRepo()
    const malformed = { ...remoteUpsert(uuidFor('rec-6'), 1, 2, 6), ciphertext_b64: 'AQ!D' }

    await expect(repo.applyPullPage(VAULT, page([remoteUpsert(uuidFor('rec-5'), 1, 1, 5), malformed], 2), 1000))
      .rejects.toThrow(RangeError)

    expect(await repo.getRecord(VAULT, uuidFor('rec-5'))).toBeNull()
    expect(await repo.getSyncCheckpoint(VAULT)).toBeNull()
  })

  it('keeps a local pending edit and records a pull conflict instead of overwriting it', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)

    const lastSeq = await repo.applyPullPage(VAULT, page([
      remoteUpsert(uuidFor('rec-1'), 2, 1, 2, 'upsert:other-device:rec-1:2'),
    ], 1), 1000)

    expect(lastSeq).toBe(1)
    expect(await repo.getRecord(VAULT, uuidFor('rec-1'))).toEqual(envelope(uuidFor('rec-1'), 1, 1))
    const [conflict] = await repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'pull', reason: 'pending-local-operation', localVersion: 1, remoteVersion: 2 })
    expect(conflict?.localCiphertext).toEqual(new Uint8Array(41).fill(1))
    expect(conflict?.remoteCiphertext).toEqual(new Uint8Array(41).fill(2))
    expect(await repo.getOutboxOperations()).toHaveLength(1)
  })

  it('acknowledges its own in-flight operation when the server echoes it back', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    const operationId = upsertOperationId(VAULT, uuidFor('rec-1'), 1)
    await repo.markInFlight(VAULT, [operationId])

    await repo.applyPullPage(VAULT, page([remoteUpsert(uuidFor('rec-1'), 1, 1, 1)], 1), 1000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
    expect(await repo.getRecord(VAULT, uuidFor('rec-1'))).toEqual(envelope(uuidFor('rec-1'), 1, 1))
  })

  it('acknowledges a delete whose push response was lost when the pull echo arrives at base + 1', async () => {
    const repo = freshRepo()
    const recordId = uuidFor('rec-1')
    await repo.saveRecordIfVersionMatches(envelope(recordId, 1, 1), null)
    await repo.saveRecordIfVersionMatches(envelope(recordId, 2, 2), 1)
    await repo.saveRecordIfVersionMatches(envelope(recordId, 3, 3), 2)
    // Each upsert is sent and acknowledged before the next, as head-of-record requires.
    for (const version of [1, 2, 3]) {
      const operationId = upsertOperationId(VAULT, recordId, version)
      await repo.markInFlight(VAULT, [operationId])
      await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId, recordVersion: version, changeSeq: version }], 1000)
    }

    expect(await repo.deleteRecord(VAULT, recordId, 3, 500)).toBe(true)
    const deleteId = deleteOperationId(VAULT, recordId, 3)
    await repo.markInFlight(VAULT, [deleteId])
    // The push response is lost. The server's change for this delete arrives through pull at base + 1.

    await repo.applyPullPage(VAULT, page([remoteDelete(recordId, 4, 4, 500)], 4), 2000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
    expect(await repo.getTombstones(VAULT)).toEqual([
      { vaultId: VAULT, recordId, recordVersion: 4, deletedAt: 500 },
    ])
  })

  it('resets the cursor without discarding pending operations or conflicts', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('rec-1'), 1, 1), null)
    await repo.applyPullPage(VAULT, page([remoteUpsert(uuidFor('rec-7'), 1, 1, 7)], 1), 1000)
    expect((await repo.getSyncCheckpoint(VAULT))?.lastChangeSeq).toBe(1)

    await repo.resetCursor(VAULT, 4000)

    expect(await repo.getSyncCheckpoint(VAULT)).toMatchObject({ lastChangeSeq: 0, remoteCursor: null })
    expect(await repo.getOutboxOperations()).toHaveLength(1)
    expect(await repo.getRecord(VAULT, uuidFor('rec-7'))).toEqual(envelope(uuidFor('rec-7'), 1, 7))
  })
})
