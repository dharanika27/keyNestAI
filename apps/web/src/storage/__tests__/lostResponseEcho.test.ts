// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  deleteOperationId,
  encodeBase64,
  upsertOperationId,
  type EncryptedRecordEnvelope,
  type SyncWirePullChange,
  type SyncWirePullResponse,
} from '@keynest/shared'
import { IndexedDbVaultRepository } from '../indexedDbRepository'
import { uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'
const REC = uuidFor('rec-echo')

function envelope(version: number, fill = version): EncryptedRecordEnvelope {
  return { id: REC, vaultId: VAULT, version, createdAt: 100, updatedAt: 100 + version, ciphertext: new Uint8Array(41).fill(fill) }
}

function freshRepo(): IndexedDbVaultRepository {
  return new IndexedDbVaultRepository(uniqueDbName('echo'))
}

/** The server's echo of an upsert we sent, with overrides to model a content mismatch. */
function echo(version: number, overrides: Partial<SyncWirePullChange> = {}): SyncWirePullChange {
  return {
    change_seq: 1,
    operation_id: upsertOperationId(VAULT, REC, version),
    record_id: REC,
    version,
    base_version: version > 1 ? version - 1 : null,
    kind: 'upsert',
    format_version: 1,
    created_at_ms: 100,
    updated_at_ms: 100 + version,
    deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(version)),
    ...overrides,
  }
}

function page(changes: SyncWirePullChange[], snapshot: number): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor: `cursor-${snapshot}`, changes, has_more: false, end_of_stream: true }
}

async function outboxStates(repo: IndexedDbVaultRepository): Promise<string[]> {
  return (await repo.listOutboxEntries(VAULT)).map((row) => row.state)
}

describe('lost-response echoes', () => {
  it('acknowledges a pending upsert whose send was attempted, when the echo matches exactly', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    const operationId = upsertOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [operationId])
    // The response was lost: the batch returns to pending with an attempt recorded.
    await repo.releaseInFlight(VAULT, [operationId], 'network')

    await repo.applyPullPage(VAULT, page([echo(1)], 1), 1000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
    expect(await repo.getRecord(VAULT, REC)).toEqual(envelope(1))
  })

  it('acknowledges a lost-response delete when the deletion time and base version match', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    await repo.markInFlight(VAULT, [upsertOperationId(VAULT, REC, 1)])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId: upsertOperationId(VAULT, REC, 1), recordVersion: 1, changeSeq: 1 }], 1000)
    expect(await repo.deleteRecord(VAULT, REC, 1, 500)).toBe(true)
    const deleteId = deleteOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [deleteId])
    await repo.releaseInFlight(VAULT, [deleteId], 'network')

    const deletion: SyncWirePullChange = {
      change_seq: 2, operation_id: deleteId, record_id: REC, version: 2, base_version: 1, kind: 'delete',
      format_version: null, created_at_ms: null, updated_at_ms: null, deleted_at_ms: 500, ciphertext_b64: null,
    }
    await repo.applyPullPage(VAULT, page([deletion], 2), 2000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
    expect(await repo.getTombstones(VAULT)).toEqual([{ vaultId: VAULT, recordId: REC, recordVersion: 2, deletedAt: 500 }])
  })

  it('acknowledges an operation whose recovery after an interruption counted as an attempt', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    const operationId = upsertOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.recoverInFlight(VAULT)

    await repo.applyPullPage(VAULT, page([echo(1)], 1), 1000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
  })
})

describe('echo content mismatches', () => {
  it('keeps the local operation pending and records a conflict when the ciphertext differs', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    const operationId = upsertOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.releaseInFlight(VAULT, [operationId], 'network')

    const different = echo(1, { ciphertext_b64: encodeBase64(new Uint8Array(41).fill(9)) })
    await repo.applyPullPage(VAULT, page([different], 1), 1000)

    expect(await outboxStates(repo)).toEqual(['pending'])
    expect(await repo.getRecord(VAULT, REC)).toEqual(envelope(1))
    const [conflict] = await repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'pull', reason: 'echo-content-mismatch', status: 'unresolved', localVersion: 1, remoteVersion: 1 })
    expect(conflict?.localCiphertext).toEqual(new Uint8Array(41).fill(1))
    expect(conflict?.remoteCiphertext).toEqual(new Uint8Array(41).fill(9))
  })

  it('keeps the local operation pending when the echo carries a different creation time', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    const operationId = upsertOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.releaseInFlight(VAULT, [operationId], 'network')

    await repo.applyPullPage(VAULT, page([echo(1, { created_at_ms: 999 })], 1), 1000)

    expect(await outboxStates(repo)).toEqual(['pending'])
    expect((await repo.getConflictRecords()).map((conflict) => conflict.reason)).toEqual(['echo-content-mismatch'])
  })

  it('keeps a delete pending when the server recorded a different deletion time', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    await repo.markInFlight(VAULT, [upsertOperationId(VAULT, REC, 1)])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId: upsertOperationId(VAULT, REC, 1), recordVersion: 1, changeSeq: 1 }], 1000)
    await repo.deleteRecord(VAULT, REC, 1, 500)
    const deleteId = deleteOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [deleteId])
    await repo.releaseInFlight(VAULT, [deleteId], 'network')

    const other: SyncWirePullChange = {
      change_seq: 2, operation_id: deleteId, record_id: REC, version: 2, base_version: 1, kind: 'delete',
      format_version: null, created_at_ms: null, updated_at_ms: null, deleted_at_ms: 777, ciphertext_b64: null,
    }
    await repo.applyPullPage(VAULT, page([other], 2), 2000)

    expect(await outboxStates(repo)).toEqual(['pending'])
    expect((await repo.getConflictRecords()).map((conflict) => conflict.reason)).toEqual(['echo-content-mismatch'])
  })
})

describe('unrelated and unsent echoes keep their existing behaviour', () => {
  it('still records a conflict for an identical echo of an operation this device never sent', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)

    await repo.applyPullPage(VAULT, page([echo(1)], 1), 1000)

    expect(await outboxStates(repo)).toEqual(['pending'])
    expect((await repo.getConflictRecords()).map((conflict) => conflict.reason)).toEqual(['acknowledged-unsent-operation'])
  })

  it('does not acknowledge a rejected operation when an identical echo arrives later', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    const operationId = upsertOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.applyPushOutcomes(VAULT, [{
      action: 'reject', operationId, reason: 'conflict',
      remote: { recordVersion: 2, formatVersion: 1, createdAtMs: null, updatedAtMs: null, deletedAtMs: null, ciphertextB64: null },
    }], 1000)

    await repo.applyPullPage(VAULT, page([echo(1)], 1), 2000)

    expect(await outboxStates(repo)).toEqual(['rejected'])
    expect((await repo.getConflictRecords()).map((conflict) => conflict.reason)).toContain('echo-after-terminal-state')
  })

  it('treats a change with a different operation ID as a remote change, not an echo of ours', async () => {
    const repo = freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(1), null)
    const operationId = upsertOperationId(VAULT, REC, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.releaseInFlight(VAULT, [operationId], 'network')

    const remote = echo(2, { operation_id: `upsert:${VAULT}:${REC}:remote-device-2` })
    await repo.applyPullPage(VAULT, page([remote], 1), 1000)

    expect(await outboxStates(repo)).toEqual(['pending'])
    expect((await repo.getConflictRecords()).map((conflict) => conflict.reason)).toEqual(['pending-local-operation'])
  })
})
