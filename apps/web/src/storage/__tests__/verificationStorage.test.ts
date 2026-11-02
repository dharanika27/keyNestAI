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
import {
  LineageInconsistentError,
  SyncPageRejectedError,
  VerificationPausedError,
  VerificationStateError,
} from '../errors'
import type { RecordLineageRow, RecordLineageState } from '../schema'
import { createV1Stores, openRaw, putRows, uniqueDbName, uuidFor } from './rawIndexedDb'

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
  const name = uniqueDbName('verification')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  return { name, repo }
}

async function setLineage(name: string, rows: RecordLineageRow[]): Promise<void> {
  const db = await openRaw(name)
  await putRows(db, 'recordLineage', rows)
  db.close()
}

async function deleteLineageRow(name: string, vaultId: string, recordId: string): Promise<void> {
  const db = await openRaw(name)
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('recordLineage', 'readwrite')
    tx.objectStore('recordLineage').delete([vaultId, recordId])
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

/** An unverified local record: lineage says it was never published, and it has no outbox row. */
async function seedUnverified(name: string, repo: IndexedDbVaultRepository, id: string, version = 1, fill = version): Promise<void> {
  await repo.saveRecord(envelope(id, version, fill))
  await setLineage(name, [lineageRow(id, 'unverified')])
}

function remoteUpsert(recordId: string, version: number, seq: number, fill: number): SyncWirePullChange {
  return {
    change_seq: seq,
    operation_id: `upsert:remote-device:${recordId}:${version}`,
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

/** A page of one remote-only change that moves the scan to `seq`. Remote-only changes apply without touching local data. */
function filler(seq: number): SyncWirePullChange {
  return remoteUpsert(uuidFor(`filler-${seq}`), 1, seq, 1)
}

function page(changes: SyncWirePullChange[], snapshot: number, cursor: string, overrides: Partial<SyncWirePullResponse> = {}): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor, changes, has_more: false, end_of_stream: true, ...overrides }
}

describe('verification pass lifecycle', () => {
  it('refuses to start while local lineage is inconsistent, and writes no pass state', async () => {
    const { name, repo } = await freshRepo()
    await setLineage(name, [lineageRow(uuidFor('orphan'), 'unverified')])

    await expect(repo.startVerificationPass(VAULT, 1000)).rejects.toBeInstanceOf(LineageInconsistentError)
    expect(await repo.getVerificationState(VAULT)).toBeNull()
  })

  it('starts a pass at sequence zero, and returns the same active pass on a second start', async () => {
    const { repo } = await freshRepo()

    const first = await repo.startVerificationPass(VAULT, 1000)
    const second = await repo.startVerificationPass(VAULT, 2000)

    expect(first).toMatchObject({ passId: 1, status: 'running', cursor: null, lastSeq: 0, pages: 0, changes: 0 })
    expect(second).toEqual(first)
  })

  it('grants candidate status only when a full scan reaches end of stream, and records the end sequence', async () => {
    const { name, repo } = await freshRepo()
    const a = uuidFor('verify-a')
    const b = uuidFor('verify-b')
    await seedUnverified(name, repo, a)
    await seedUnverified(name, repo, b, 1, 2)
    await repo.startVerificationPass(VAULT, 1000)

    expect(await repo.applyVerificationPage(VAULT, 1, page([filler(5)], 5, 'end-5'), 2000)).toEqual({ complete: true, lastSeq: 5 })

    expect(await repo.getVerificationState(VAULT)).toMatchObject({ status: 'complete', endSeq: 5, cursor: 'end-5' })
    expect((await repo.getSyncCheckpoint(VAULT))?.lastCompletedPassId).toBe(1)
    expect(await repo.getLineage(VAULT, a)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
    expect(await repo.getLineage(VAULT, b)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
  })

  it('never grants candidate status while the pass is still running, even after earlier pages', async () => {
    const { name, repo } = await freshRepo()
    const a = uuidFor('running-no-grant')
    await seedUnverified(name, repo, a)
    await repo.startVerificationPass(VAULT, 1000)

    await repo.applyVerificationPage(VAULT, 1, page([filler(3)], 3, 'c3', { has_more: true, end_of_stream: false }), 2000)

    expect(await repo.getLineage(VAULT, a)).toMatchObject({ state: 'unverified' })
    expect(await repo.getVerificationState(VAULT)).toMatchObject({ status: 'running' })
  })

  it('moves a record to remote-known-diverged, and keeps the local copy, when history contains its ID', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('evidence-diverged')
    await seedUnverified(name, repo, id, 2, 4)
    await repo.startVerificationPass(VAULT, 1000)

    await repo.applyVerificationPage(VAULT, 1, page([remoteUpsert(id, 5, 1, 9)], 1, 'c1'), 2000)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'remoteKnownDiverged', remoteVersion: 5 })
    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 2, 4))
    expect((await repo.getConflictRecords()).map((conflict) => conflict.reason)).toEqual(['remote-change-to-unverified-record'])
  })

  it('applies a remote-only change and gives the new record a native lineage row', async () => {
    const { repo } = await freshRepo()
    const remote = uuidFor('remote-only')
    await repo.startVerificationPass(VAULT, 1000)

    await repo.applyVerificationPage(VAULT, 1, page([remoteUpsert(remote, 1, 1, 3)], 1, 'c1'), 2000)

    expect(await repo.getRecord(VAULT, remote)).toEqual(envelope(remote, 1, 3))
    expect(await repo.getLineage(VAULT, remote)).toMatchObject({ state: 'native' })
  })

  it('does not grant a tombstoned unverified ID, even though the scan found no evidence for it', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('tombstoned-unverified')
    await seedUnverified(name, repo, id)
    await repo.deleteRecord(VAULT, id, 1, 900)
    await repo.startVerificationPass(VAULT, 1000)

    await repo.applyVerificationPage(VAULT, 1, page([filler(2)], 2, 'c2'), 2000)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'unverified' })
    expect(await repo.getTombstones(VAULT)).toHaveLength(1)
  })

  it('keeps a pass paused across a reopen, and resumes from the stored cursor on the next page', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('resume-candidate')
    await seedUnverified(name, repo, id)
    await repo.startVerificationPass(VAULT, 1000)
    await repo.applyVerificationPage(VAULT, 1, page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), 2000)

    const reopened = new IndexedDbVaultRepository(name)
    expect(await reopened.getVerificationState(VAULT)).toMatchObject({ status: 'running', cursor: 'c1', lastSeq: 1, pages: 1, changes: 1 })

    expect(await reopened.applyVerificationPage(VAULT, 1, page([filler(2)], 2, 'c2'), 3000)).toEqual({ complete: true, lastSeq: 2 })
    expect(await reopened.getLineage(VAULT, id)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
  })

  it('rejects a page that is invalid from the stored sequence, and leaves the pass and the data unchanged', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('invalid-page')
    await seedUnverified(name, repo, id)
    await repo.startVerificationPass(VAULT, 1000)
    const before = await repo.getVerificationState(VAULT)

    await expect(repo.applyVerificationPage(VAULT, 1, page([remoteUpsert(uuidFor('bad-seq'), 1, 0, 1)], 1, 'bad'), 2000))
      .rejects.toBeInstanceOf(SyncPageRejectedError)

    expect(await repo.getVerificationState(VAULT)).toEqual(before)
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'unverified' })
  })

  it('commits no change from a page whose later change fails to decode, so cursor and evidence never diverge', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('decode-fails')
    await seedUnverified(name, repo, id)
    await repo.startVerificationPass(VAULT, 1000)
    const before = await repo.getVerificationState(VAULT)
    const malformed = { ...remoteUpsert(uuidFor('decode-remote'), 1, 2, 1), ciphertext_b64: 'AQ!D' }

    await expect(repo.applyVerificationPage(VAULT, 1, page([remoteUpsert(uuidFor('first-ok'), 1, 1, 1), malformed], 2, 'c2'), 2000))
      .rejects.toThrow(RangeError)

    expect(await repo.getVerificationState(VAULT)).toEqual(before)
    expect(await repo.getRecord(VAULT, uuidFor('first-ok'))).toBeNull()
  })

  it('refuses a page for a pass that is not the active one', async () => {
    const { repo } = await freshRepo()
    await repo.startVerificationPass(VAULT, 1000)

    await expect(repo.applyVerificationPage(VAULT, 7, page([], 0, 'c0'), 2000)).rejects.toBeInstanceOf(VerificationStateError)
  })

  it('aborts with a recorded reason, grants nothing, and lets the next start use a new pass ID', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('aborted-no-grant')
    await seedUnverified(name, repo, id)
    await repo.startVerificationPass(VAULT, 1000)

    expect(await repo.abortVerificationPass(VAULT, 1, 'cursor-410', 2000)).toBe(true)

    expect(await repo.getVerificationState(VAULT)).toMatchObject({ status: 'aborted', abortReason: 'cursor-410' })
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'unverified' })
    expect((await repo.getSyncCheckpoint(VAULT))?.lastCompletedPassId ?? null).toBeNull()
    expect((await repo.startVerificationPass(VAULT, 3000)).passId).toBe(2)
  })

  it('marks a running pass incomplete, and an incomplete pass still resumes', async () => {
    const { repo } = await freshRepo()
    await repo.startVerificationPass(VAULT, 1000)

    expect(await repo.setVerificationIncomplete(VAULT, 1, 2000)).toBe(true)
    expect(await repo.getVerificationState(VAULT)).toMatchObject({ status: 'incomplete' })

    expect(await repo.applyVerificationPage(VAULT, 1, page([], 0, 'c0'), 3000)).toEqual({ complete: true, lastSeq: 0 })
    expect(await repo.getVerificationState(VAULT)).toMatchObject({ status: 'complete' })
  })

  it('keeps normal pull and sending paused while a pass is running, across reopen', async () => {
    const { name, repo } = await freshRepo()
    await repo.startVerificationPass(VAULT, 1000)
    const reopened = new IndexedDbVaultRepository(name)
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('paused-op'), 1), null)
    const operation = upsertOperationId(VAULT, uuidFor('paused-op'), 1)

    await expect(reopened.applyPullPage(VAULT, page([], 0, 'c0'), 2000)).rejects.toBeInstanceOf(VerificationPausedError)
    await expect(reopened.markInFlight(VAULT, [operation])).rejects.toBeInstanceOf(VerificationPausedError)
  })

  it('resumes normal pull once the pass is aborted', async () => {
    const { repo } = await freshRepo()
    await repo.startVerificationPass(VAULT, 1000)
    await repo.abortVerificationPass(VAULT, 1, 'cursor-409', 2000)

    await expect(repo.applyPullPage(VAULT, page([], 0, 'normal'), 3000)).resolves.toBe(0)
  })
})

describe('local edits, deletes, and creates during a pass', () => {
  it('keeps a local edit to an unverified record, and grants candidate status on its new content', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('edited-during-pass')
    await seedUnverified(name, repo, id, 1, 1)
    await repo.startVerificationPass(VAULT, 1000)

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 2, 6), 1)).toBe(true)
    await repo.applyVerificationPage(VAULT, 1, page([filler(1)], 1, 'c1'), 2000)

    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 2, 6))
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
    expect(await repo.getOutboxOperations()).toEqual([])
  })

  it('keeps a local delete as a tombstone, and the scan does not resurrect the record', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('deleted-during-pass')
    await seedUnverified(name, repo, id)
    await repo.startVerificationPass(VAULT, 1000)
    expect(await repo.deleteRecord(VAULT, id, 1, 1500)).toBe(true)

    await repo.applyVerificationPage(VAULT, 1, page([filler(1)], 1, 'c1'), 2000)

    expect(await repo.getRecord(VAULT, id)).toBeNull()
    expect(await repo.getTombstones(VAULT)).toEqual([{ vaultId: VAULT, recordId: id, recordVersion: 1, deletedAt: 1500 }])
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'unverified' })
  })

  it('creates a record during a pass as native, enqueued, and never a candidate', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('created-during-pass')
    await repo.startVerificationPass(VAULT, 1000)

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 1), null)).toBe(true)
    await repo.applyVerificationPage(VAULT, 1, page([], 0, 'c0'), 2000)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'native' })
    expect(await repo.getOutboxOperations()).toHaveLength(1)
  })

  it('keeps earlier candidates when a later pass completes, and records the new pass for new grants', async () => {
    const { name, repo } = await freshRepo()
    const first = uuidFor('first-pass')
    await seedUnverified(name, repo, first)
    await repo.startVerificationPass(VAULT, 1000)
    await repo.applyVerificationPage(VAULT, 1, page([filler(1)], 1, 'c1'), 2000)

    const second = uuidFor('second-pass')
    await seedUnverified(name, repo, second)
    expect((await repo.startVerificationPass(VAULT, 3000)).passId).toBe(2)
    await repo.applyVerificationPage(VAULT, 2, page([filler(1)], 1, 'c1-again'), 4000)

    expect(await repo.getLineage(VAULT, first)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
    expect(await repo.getLineage(VAULT, second)).toMatchObject({ state: 'candidate', verifiedPass: 2 })
  })
})

describe('lineage consistency and missing rows', () => {
  it('reports a live record with no lineage row, an orphan row, and an outbox row on a local-only record', async () => {
    const { name, repo } = await freshRepo()
    const missing = uuidFor('missing-row')
    const orphan = uuidFor('orphan-row')
    const onLocalOnly = uuidFor('outbox-on-local')
    await repo.saveRecordIfVersionMatches(envelope(missing, 1), null)
    await repo.saveRecordIfVersionMatches(envelope(onLocalOnly, 1), null)
    await deleteLineageRow(name, VAULT, missing)
    await setLineage(name, [lineageRow(onLocalOnly, 'unverified'), lineageRow(orphan, 'unverified')])

    const problems = await repo.checkLineageConsistency(VAULT)

    expect(problems).toContain(`missing-lineage:${missing}`)
    expect(problems).toContain(`orphan-lineage:${orphan}`)
    expect(problems).toContain(`outbox-on-local-only:${onLocalOnly}`)
  })

  it('reports no problems for a consistent vault', async () => {
    const { repo } = await freshRepo()
    await repo.saveRecordIfVersionMatches(envelope(uuidFor('consistent'), 1), null)

    expect(await repo.checkLineageConsistency(VAULT)).toEqual([])
  })

  it('refuses an update and a delete of a record with no lineage row, and changes nothing', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('no-row-update')
    await repo.saveRecordIfVersionMatches(envelope(id, 1), null)
    await deleteLineageRow(name, VAULT, id)
    const outboxBefore = (await repo.getOutboxOperations()).length

    await expect(repo.saveRecordIfVersionMatches(envelope(id, 2), 1)).rejects.toBeInstanceOf(LineageInconsistentError)
    await expect(repo.deleteRecord(VAULT, id, 1, 700)).rejects.toBeInstanceOf(LineageInconsistentError)

    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 1))
    expect(await repo.getTombstones(VAULT)).toEqual([])
    expect((await repo.getOutboxOperations()).length).toBe(outboxBefore)
  })

  it('creates a native row for a record saved without one, and never changes an existing row', async () => {
    const { name, repo } = await freshRepo()
    const fresh = uuidFor('save-fresh')
    const existing = uuidFor('save-existing')
    await setLineage(name, [lineageRow(existing, 'unverified')])

    await repo.saveRecord(envelope(fresh, 1))
    await repo.saveRecord(envelope(existing, 2))

    expect(await repo.getLineage(VAULT, fresh)).toMatchObject({ state: 'native' })
    expect(await repo.getLineage(VAULT, existing)).toMatchObject({ state: 'unverified' })
  })

  it('lets an applied remote copy chain its later edits, because it is a copy of the server record', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('applied-copy-edit')
    await setLineage(name, [lineageRow(id, 'unverified')])
    await repo.applyPullPage(VAULT, page([remoteUpsert(id, 1, 1, 5)], 1, 'c1'), 1000)
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'remoteKnown' })

    expect(await repo.saveRecordIfVersionMatches(envelope(id, 2, 6), 1)).toBe(true)

    const [op] = await repo.getOutboxOperations()
    expect(op).toMatchObject({ kind: 'upsert', recordVersion: 2 })
  })
})

describe('migration compatibility', () => {
  it('runs a verification pass over a database migrated from V1 with unverified records', async () => {
    const name = uniqueDbName('migrated-pass')
    const v1 = await openRaw(name, 1, (created) => createV1Stores(created))
    const id = uuidFor('migrated-unverified')
    await putRows(v1, 'records', [envelope(id, 2)])
    v1.close()

    const repo = new IndexedDbVaultRepository(name)
    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'unverified' })
    await repo.startVerificationPass(VAULT, 1000)
    await repo.applyVerificationPage(VAULT, 1, page([filler(1)], 1, 'c1'), 2000)

    expect(await repo.getLineage(VAULT, id)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
  })
})
