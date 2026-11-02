// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  encodeBase64,
  upsertOperationId,
  type EncryptedRecordEnvelope,
  type SyncWirePullChange,
  type SyncWirePullResponse,
} from '@keynest/shared'
import { IndexedDbVaultRepository } from '../indexedDbRepository'
import { LineageInconsistentError } from '../errors'
import type { RecordLineageRow, RecordLineageState } from '../schema'
import { openRaw, putRows, uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function envelope(id: string, version: number, fill = version): EncryptedRecordEnvelope {
  return { id, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(fill) }
}

function lineageRow(recordId: string, state: RecordLineageState, overrides: Partial<RecordLineageRow> = {}): RecordLineageRow {
  return {
    vaultId: VAULT, recordId, state, epoch: null, originalVersion: null, publishedVersion: null,
    verifiedPass: null, remoteEvidenceSeq: null, remoteVersion: null, updatedAt: 1, ...overrides,
  }
}

async function freshRepo(): Promise<{ name: string; repo: IndexedDbVaultRepository }> {
  const name = uniqueDbName('phase1')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  return { name, repo }
}

async function setLineage(name: string, rows: RecordLineageRow[]): Promise<void> {
  const db = await openRaw(name)
  await putRows(db, 'recordLineage', rows)
  db.close()
}

function page(changes: SyncWirePullChange[], snapshot: number, cursor: string): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor, changes, has_more: false, end_of_stream: true }
}

function remoteUpsert(recordId: string, version: number, seq: number, fill: number, operationId: string): SyncWirePullChange {
  return {
    change_seq: seq, operation_id: operationId, record_id: recordId, version,
    base_version: version > 1 ? version - 1 : null, kind: 'upsert', format_version: 1,
    created_at_ms: 10, updated_at_ms: 20 + version, deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(fill)),
  }
}

/**
 * Makes a record look like a publication baseline: its lineage is `publishing` for `epoch`, and
 * its pending operation is tagged with the same epoch. Built from the public write path first.
 */
async function syntheticPublishing(name: string, repo: IndexedDbVaultRepository, id: string, epoch: number): Promise<string> {
  await repo.saveRecordIfVersionMatches(envelope(id, 1), null)
  const operationId = upsertOperationId(VAULT, id, 1)
  const [row] = (await repo.getOutboxOperations()).filter((op) => op.operationId === operationId)
  if (!row) throw new Error('expected the create to enqueue')
  await putRows(await openRaw(name), 'syncOutbox', [{ ...row, origin: 'publication', publicationEpoch: epoch }])
  await setLineage(name, [lineageRow(id, 'publishing', { epoch, publishedVersion: 1, originalVersion: 1 })])
  return operationId
}

describe('H1: deleting a candidate returns it to unverified', () => {
  it('moves a candidate to unverified in the same transaction as its tombstone', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('h1-candidate')
    await repo.saveRecord(envelope(id, 1))
    await setLineage(name, [lineageRow(id, 'candidate', { verifiedPass: 1 })])

    expect(await repo.deleteRecord(VAULT, id, 1, 900)).toBe(true)

    expect(await repo.getTombstones(VAULT)).toEqual([{ vaultId: VAULT, recordId: id, recordVersion: 1, deletedAt: 900 }])
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'unverified', verifiedPass: null })
    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.checkLineageConsistency(VAULT)).toEqual([])
  })

  it('flags a candidate that has a tombstone as inconsistent', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('h1-inconsistent')
    await repo.saveRecord(envelope(id, 1))
    expect(await repo.deleteRecord(VAULT, id, 1, 900)).toBe(true)
    // A candidate row for a tombstoned ID can only come from corruption or an out-of-band write.
    await setLineage(name, [lineageRow(id, 'candidate', { verifiedPass: 1 })])

    expect(await repo.checkLineageConsistency(VAULT)).toContain(`candidate-with-tombstone:${id}`)
  })
})

describe('H2: acknowledgement and rejection update lineage of publication baselines', () => {
  it('acknowledging a publishing baseline moves its record to published', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('h2-ack')
    const operationId = await syntheticPublishing(name, repo, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId, recordVersion: 1, changeSeq: 1 }], 1000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'published', epoch: 1, publishedVersion: 1 })
  })

  it('a collision on a publishing baseline moves its record to publishBlocked and stores the conflict', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('h2-reject')
    const operationId = await syntheticPublishing(name, repo, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    await repo.applyPushOutcomes(VAULT, [{
      action: 'reject', operationId, reason: 'conflict',
      remote: { recordVersion: 2, formatVersion: 1, createdAtMs: null, updatedAtMs: null, deletedAtMs: null, ciphertextB64: null },
    }], 1000)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'publishBlocked', epoch: 1 })
    expect((await repo.getConflictRecords()).map((conflict) => conflict.source)).toEqual(['push'])
    expect((await repo.getOutboxOperations())[0]?.state).toBe('rejected')
  })

  it('a permanently failed publishing baseline moves its record to publishBlocked', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('h2-fail')
    const operationId = await syntheticPublishing(name, repo, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    await repo.applyPushOutcomes(VAULT, [{ action: 'fail', operationId, reason: 'request-rejected' }], 1000)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'publishBlocked' })
  })

  it('a pull echo that confirms a publishing baseline moves its record to published', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('h2-echo')
    const operationId = await syntheticPublishing(name, repo, id, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.releaseInFlight(VAULT, [operationId], 'network')
    const echo = remoteUpsert(id, 1, 1, 1, operationId)

    await repo.applyPullPage(VAULT, page([echo], 1, 'c1'), 2000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'published' })
  })

  it('refuses an outcome for a tagged row whose lineage is not publishing for its epoch, and rolls the batch back', async () => {
    const { name, repo } = await freshRepo()
    const tagged = uuidFor('h2-mismatch-tagged')
    const other = uuidFor('h2-mismatch-other')
    const taggedOp = await syntheticPublishing(name, repo, tagged, 1)
    await repo.saveRecordIfVersionMatches(envelope(other, 1), null)
    const otherOp = upsertOperationId(VAULT, other, 1)
    // The lineage for the tagged row moves on to a different epoch, which makes the outcome inconsistent.
    await setLineage(name, [lineageRow(tagged, 'publishing', { epoch: 2, publishedVersion: 1, originalVersion: 1 })])
    await repo.markInFlight(VAULT, [taggedOp, otherOp])

    await expect(repo.applyPushOutcomes(VAULT, [
      { action: 'acknowledge', operationId: otherOp, recordVersion: 1, changeSeq: 1 },
      { action: 'acknowledge', operationId: taggedOp, recordVersion: 1, changeSeq: 2 },
    ], 1000)).rejects.toBeInstanceOf(LineageInconsistentError)

    // Nothing in the batch was applied: the untagged acknowledgement was rolled back too.
    const rows = await repo.getOutboxOperations()
    expect(rows.map((row) => [row.operationId, row.state]).sort()).toEqual(
      [[taggedOp, 'inFlight'], [otherOp, 'inFlight']].sort(),
    )
    expect(await repo.getLineage(VAULT, tagged)).toMatchObject({ state: 'publishing', epoch: 2 })
  })

  it('leaves untagged operations and their lineage exactly as before', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('h2-untagged')
    await repo.saveRecordIfVersionMatches(envelope(id, 1), null)
    const operationId = upsertOperationId(VAULT, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId, recordVersion: 1, changeSeq: 1 }], 1000)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'native' })
  })
})
