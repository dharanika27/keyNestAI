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

/** Fresh V4 database. Lineage can be set directly to put a record into a given state. */
async function setup(): Promise<{ name: string; repo: IndexedDbVaultRepository }> {
  const name = uniqueDbName('lineage-repo')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  return { name, repo }
}

async function setLineage(name: string, rows: RecordLineageRow[]): Promise<void> {
  const db = await openRaw(name)
  await putRows(db, 'recordLineage', rows)
  db.close()
}

async function outboxCount(repo: IndexedDbVaultRepository): Promise<number> {
  return (await repo.getOutboxOperations()).length
}

function remoteUpsert(recordId: string, version: number, seq: number, fill: number, operationId: string): SyncWirePullChange {
  return {
    change_seq: seq,
    operation_id: operationId,
    record_id: recordId,
    version,
    base_version: version > 1 ? version - 1 : null,
    kind: 'upsert',
    format_version: 1,
    created_at_ms: 10,
    updated_at_ms: 20 + version,
    deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(fill)),
  }
}

function page(changes: SyncWirePullChange[], snapshot: number): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor: `cursor-${snapshot}`, changes, has_more: false, end_of_stream: true }
}

describe('writes to native records', () => {
  it('creates a native record and enqueues its operation', async () => {
    const { repo } = await setup()
    const id = uuidFor('native-create')

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 1), null)).toBe(true)

    expect((await repo.getLineage(VAULT, id))?.state).toBe('native')
    expect(await outboxCount(repo)).toBe(1)
  })

  it('enqueues an update of a native record', async () => {
    const { repo } = await setup()
    const id = uuidFor('native-update')
    await repo.saveRecordIfVersionMatches(envelope(id, 1), null)

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 2), 1)).toBe(true)
    expect(await outboxCount(repo)).toBe(2)
  })

  it('enqueues the delete of a native record', async () => {
    const { repo } = await setup()
    const id = uuidFor('native-delete')
    await repo.saveRecordIfVersionMatches(envelope(id, 1), null)

    expect(await repo.deleteRecord(VAULT, id, 1, 500)).toBe(true)
    expect((await repo.getOutboxOperations()).map((row) => row.kind)).toEqual(['upsert', 'delete'])
  })
})

describe('local-only lineage keeps edits and deletes local', () => {
  it('commits an edit to an unverified record without enqueueing, and keeps the lineage state', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('unverified-edit')
    await setLineage(name, [lineageRow(id, 'unverified')])
    await repo.saveRecord(envelope(id, 3))
    const before = await outboxCount(repo)

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 4, 9), 3)).toBe(true)

    expect(await outboxCount(repo)).toBe(before)
    expect((await repo.getRecord(VAULT, id))?.version).toBe(4)
    expect((await repo.getLineage(VAULT, id))?.state).toBe('unverified')
  })

  it('commits an edit to a candidate record without enqueueing, so its version change is visible to confirmation', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('candidate-edit')
    await setLineage(name, [lineageRow(id, 'candidate', { verifiedPass: 7 })])
    await repo.saveRecord(envelope(id, 2))

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 3), 2)).toBe(true)

    expect(await outboxCount(repo)).toBe(0)
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'candidate', verifiedPass: 7 })
  })

  it('writes a tombstone without enqueueing when an unverified record is deleted', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('unverified-delete')
    await setLineage(name, [lineageRow(id, 'unverified')])
    await repo.saveRecord(envelope(id, 1))

    expect(await repo.deleteRecord(VAULT, id, 1, 700)).toBe(true)

    expect(await repo.getRecord(VAULT, id)).toBeNull()
    expect(await repo.getTombstones(VAULT)).toEqual([{ vaultId: VAULT, recordId: id, recordVersion: 1, deletedAt: 700 }])
    expect(await outboxCount(repo)).toBe(0)
    expect((await repo.getLineage(VAULT, id))?.state).toBe('unverified')
  })

  it('refuses to delete a record that is inside an active publication epoch, and changes nothing', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('publishing-delete')
    await repo.saveRecordIfVersionMatches(envelope(id, 1), null)
    await setLineage(name, [lineageRow(id, 'publishing', { epoch: 1, publishedVersion: 1, originalVersion: 4 })])

    await expect(repo.deleteRecord(VAULT, id, 1, 800)).rejects.toThrow(/publication epoch/)
    expect(await repo.getRecord(VAULT, id)).not.toBeNull()
    expect(await repo.getTombstones(VAULT)).toEqual([])
  })
})

describe('re-creating a record ID never revives earlier lineage', () => {
  it('re-creating a candidate ID returns it to unverified, with its verification cleared, and does not enqueue', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('candidate-recreate')
    await setLineage(name, [lineageRow(id, 'candidate', { verifiedPass: 5 })])

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 1), null)).toBe(true)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'unverified', verifiedPass: null })
    expect(await outboxCount(repo)).toBe(0)
  })

  it('re-creating a remote-known ID is recorded as diverged, because the server holds it', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('remote-recreate')
    await setLineage(name, [lineageRow(id, 'remoteKnown', { remoteVersion: 3 })])

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 1), null)).toBe(true)

    expect((await repo.getLineage(VAULT, id))?.state).toBe('remoteKnownDiverged')
    expect(await outboxCount(repo)).toBe(0)
  })
})

describe('section 6.2: a remote change never overwrites a non-native record', () => {
  it('keeps the local record, records the evidence, and stores both sides as a conflict', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('remote-over-unverified')
    await setLineage(name, [lineageRow(id, 'unverified')])
    await repo.saveRecord(envelope(id, 2, 4))
    const remoteOp = `upsert:remote-device:${id}:5`

    await repo.applyPullPage(VAULT, page([remoteUpsert(id, 5, 1, 9, remoteOp)], 1), 1000)

    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 2, 4))
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'remoteKnownDiverged', remoteEvidenceSeq: 1, remoteVersion: 5 })
    const [conflict] = await repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'pull', reason: 'remote-change-to-unverified-record', remoteVersion: 5 })
    expect(conflict?.localCiphertext).toEqual(new Uint8Array(41).fill(4))
    expect(conflict?.remoteCiphertext).toEqual(new Uint8Array(41).fill(9))
    expect(await outboxCount(repo)).toBe(0)
  })

  it('applies a remote change for an unverified ID that has no local data, and marks it remote-known', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('remote-unknown-locally')
    await setLineage(name, [lineageRow(id, 'unverified')])

    await repo.applyPullPage(VAULT, page([remoteUpsert(id, 1, 1, 6, `upsert:remote-device:${id}:1`)], 1), 1000)

    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 1, 6))
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'remoteKnown', remoteVersion: 1 })
    expect(await repo.getConflictRecords()).toEqual([])
  })

  it('keeps refusing to overwrite a diverged record on later remote changes', async () => {
    const { name, repo } = await setup()
    const id = uuidFor('diverged-twice')
    await setLineage(name, [lineageRow(id, 'remoteKnownDiverged', { remoteEvidenceSeq: 1, remoteVersion: 5 })])
    await repo.saveRecord(envelope(id, 2, 4))

    await repo.applyPullPage(VAULT, page([remoteUpsert(id, 6, 2, 8, `upsert:remote-device:${id}:6`)], 2), 2000)

    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 2, 4))
    expect((await repo.getLineage(VAULT, id))?.remoteEvidenceSeq).toBe(1)
  })

  it('still applies a remote update to a native record with no pending work (existing behaviour)', async () => {
    const { repo } = await setup()
    const id = uuidFor('native-remote-update')
    await repo.saveRecordIfVersionMatches(envelope(id, 1), null)
    await repo.markInFlight(VAULT, [upsertOperationId(VAULT, id, 1)])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId: upsertOperationId(VAULT, id, 1), recordVersion: 1, changeSeq: 1 }], 1000)

    await repo.applyPullPage(VAULT, page([remoteUpsert(id, 2, 2, 7, `upsert:remote-device:${id}:2`)], 2), 2000)

    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 2, 7))
    expect((await repo.getLineage(VAULT, id))?.state).toBe('native')
  })
})

describe('lineage state lookup', () => {
  it('lists records by state through the byVaultState index', async () => {
    const { name, repo } = await setup()
    const a = uuidFor('listed-a')
    const b = uuidFor('listed-b')
    await setLineage(name, [lineageRow(a, 'unverified'), lineageRow(b, 'candidate', { verifiedPass: 3 })])

    expect((await repo.listLineageByState(VAULT, 'unverified')).map((row) => row.recordId)).toEqual([a])
    expect((await repo.listLineageByState(VAULT, 'candidate')).map((row) => row.recordId)).toEqual([b])
    expect(await repo.getLineage(VAULT, uuidFor('absent'))).toBeNull()
  })
})
