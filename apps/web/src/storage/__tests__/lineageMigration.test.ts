// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { upsertOperationId } from '@keynest/shared'
import { IndexedDbVaultRepository } from '../indexedDbRepository'
import { VaultUpgradeBlockedError } from '../errors'
import { createV2Stores, openRaw, putRows, readAll, uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'
const LIVE_PENDING = uuidFor('live-pending')
const UNVERIFIED = uuidFor('v1-era')
const DELETED = uuidFor('deleted')
const LIVE_HELD = uuidFor('live-held')
const LIVE_REJECTED = uuidFor('live-rejected')

/** Creates the exact V3 schema, with its outbox indexes and quarantine store. */
function createV3Stores(db: IDBDatabase, options: { withTombstones?: boolean } = {}): void {
  db.createObjectStore('vaultMetadata', { keyPath: 'vaultId' })
  const records = db.createObjectStore('records', { keyPath: ['vaultId', 'id'] })
  records.createIndex('byVaultId', 'vaultId')
  const outbox = db.createObjectStore('syncOutbox', { keyPath: 'operationId' })
  outbox.createIndex('byVault', 'vaultId')
  outbox.createIndex('byEnqueueSeq', 'enqueueSeq')
  db.createObjectStore('syncState', { keyPath: 'vaultId' })
  db.createObjectStore('conflictRecords', { keyPath: 'conflictId' })
  if (options.withTombstones !== false) {
    db.createObjectStore('tombstones', { keyPath: ['vaultId', 'recordId'] })
  }
  db.createObjectStore('quarantinedOutbox', { autoIncrement: true })
}

function envelope(id: string, version: number) {
  return { id, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(version) }
}

function v3Row(overrides: Record<string, unknown>) {
  return {
    vaultId: VAULT, kind: 'upsert', attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null,
    lastError: null, reviewReason: null, deletedAtMs: null, createdAtMs: 20, updatedAtMs: 21,
    ciphertext: new Uint8Array(41).fill(1), ...overrides,
  }
}

/** A V3 database with every kind of row the milestone must preserve. */
async function seedV3(dbName: string): Promise<void> {
  const db = await openRaw(dbName, 3, (created) => createV3Stores(created))
  await putRows(db, 'vaultMetadata', [{
    vaultId: VAULT, formatVersion: 1, kdfSalt: new Uint8Array([1]), kdfTier: 'desktop_moderate',
    wrappedVaultKey: new Uint8Array([2]), createdAt: 5,
  }])
  await putRows(db, 'records', [
    envelope(LIVE_PENDING, 1),
    envelope(UNVERIFIED, 3),
    envelope(LIVE_HELD, 2),
    envelope(LIVE_REJECTED, 1),
  ])
  await putRows(db, 'syncOutbox', [
    v3Row({ operationId: `upsert:${VAULT}:${LIVE_PENDING}:1`, recordId: LIVE_PENDING, recordVersion: 1, enqueueSeq: 1, state: 'pending' }),
    v3Row({ operationId: `upsert:${VAULT}:${LIVE_HELD}:1`, recordId: LIVE_HELD, recordVersion: 1, enqueueSeq: 2, state: 'rejected', reviewReason: 'conflict', lastError: 'conflict' }),
    v3Row({ operationId: `upsert:${VAULT}:${LIVE_HELD}:2`, recordId: LIVE_HELD, recordVersion: 2, enqueueSeq: 3, state: 'held', reviewReason: `blocked-by:upsert:${VAULT}:${LIVE_HELD}:1` }),
    v3Row({ operationId: `upsert:${VAULT}:${LIVE_REJECTED}:1`, recordId: LIVE_REJECTED, recordVersion: 1, enqueueSeq: 4, state: 'failed', reviewReason: 'result-mismatch' }),
    v3Row({ operationId: `delete:${VAULT}:${DELETED}:1`, recordId: DELETED, recordVersion: 1, enqueueSeq: 5, state: 'pending', kind: 'delete', ciphertext: null, createdAtMs: null, updatedAtMs: null, deletedAtMs: 500 }),
  ])
  await putRows(db, 'tombstones', [{ vaultId: VAULT, recordId: DELETED, recordVersion: 1, deletedAt: 500 }])
  await putRows(db, 'conflictRecords', [{
    conflictId: `push:upsert:${VAULT}:${LIVE_HELD}:1`, vaultId: VAULT, recordId: LIVE_HELD, localVersion: 1,
    remoteVersion: 3, detectedAt: 900, status: 'unresolved', source: 'push', reason: 'conflict',
    localCiphertext: new Uint8Array(41).fill(7), remoteCiphertext: new Uint8Array(41).fill(8), remoteDeletedAtMs: null,
  }])
  await putRows(db, 'syncState', [{ vaultId: VAULT, formatVersion: 1, lastSuccessfulSyncAt: 300, remoteCursor: 'cursor-kept', lastChangeSeq: 4, updatedAt: 301 }])
  await putRows(db, 'quarantinedOutbox', [{ reason: 'operation-id-mismatch', raw: { operationId: 'bogus' }, quarantinedAt: 1 }])
  db.close()
}

const STORES = ['vaultMetadata', 'records', 'syncOutbox', 'tombstones', 'conflictRecords', 'syncState', 'quarantinedOutbox'] as const

async function snapshotStores(dbName: string, version?: number): Promise<Record<string, unknown[]>> {
  const db = await openRaw(dbName, version)
  const out: Record<string, unknown[]> = {}
  for (const store of STORES) out[store] = await readAll(db, store)
  db.close()
  return out
}

describe('V3 → V4 upgrade preserves V3 data', () => {
  it('leaves every record, outbox row, tombstone, conflict, checkpoint, and quarantined row byte-identical', async () => {
    const dbName = uniqueDbName('v3-to-v4')
    await seedV3(dbName)
    const before = await snapshotStores(dbName, 3)

    const repo = new IndexedDbVaultRepository(dbName)
    expect(await repo.getOutboxOperations()).toHaveLength(5)

    const after = await snapshotStores(dbName, 4)
    expect(after).toEqual(before)
    expect((await repo.getQuarantinedOutbox())).toHaveLength(1)
  })

  it('classifies a live record with no outbox row as unverified, and never as a candidate', async () => {
    const dbName = uniqueDbName('v3-classify')
    await seedV3(dbName)

    const repo = new IndexedDbVaultRepository(dbName)
    expect((await repo.getLineage(VAULT, UNVERIFIED))?.state).toBe('unverified')
    expect(await repo.listLineageByState(VAULT, 'candidate')).toEqual([])
    expect(await repo.listLineageByState(VAULT, 'remoteKnown')).toEqual([])
  })

  it('classifies outbox-bearing, tombstoned, and rejected records as native', async () => {
    const dbName = uniqueDbName('v3-native')
    await seedV3(dbName)

    const repo = new IndexedDbVaultRepository(dbName)
    expect((await repo.getLineage(VAULT, LIVE_PENDING))?.state).toBe('native')
    expect((await repo.getLineage(VAULT, LIVE_HELD))?.state).toBe('native')
    expect((await repo.getLineage(VAULT, DELETED))?.state).toBe('native')
    expect((await repo.getLineage(VAULT, LIVE_REJECTED))?.state).toBe('native')
  })

  it('sets lineage fields to empty values, so no record carries a publication epoch, version, or evidence', async () => {
    const dbName = uniqueDbName('v3-empty-fields')
    await seedV3(dbName)

    const repo = new IndexedDbVaultRepository(dbName)
    expect(await repo.getLineage(VAULT, UNVERIFIED)).toMatchObject({
      epoch: null, originalVersion: null, publishedVersion: null, verifiedPass: null,
      remoteEvidenceSeq: null, remoteVersion: null,
    })
  })
})

describe('V1 and V2 upgrades to V4', () => {
  it('creates recordLineage and an index on a V1 database, classifying every record as unverified', async () => {
    const dbName = uniqueDbName('v1-to-v4')
    const v1 = await openRaw(dbName, 1, (created) => {
      created.createObjectStore('vaultMetadata', { keyPath: 'vaultId' })
      const records = created.createObjectStore('records', { keyPath: ['vaultId', 'id'] })
      records.createIndex('byVaultId', 'vaultId')
    })
    await putRows(v1, 'records', [envelope(UNVERIFIED, 2)])
    v1.close()

    const repo = new IndexedDbVaultRepository(dbName)
    expect((await repo.getLineage(VAULT, UNVERIFIED))?.state).toBe('unverified')
    expect(await repo.listLineageByState(VAULT, 'unverified')).toHaveLength(1)
  })
})

describe('M1: quarantined legacy rows count as outbox evidence in V4 classification', () => {
  function v2Envelope(recordId: string, version: number) {
    return { id: recordId, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(version) }
  }

  /** A V2 outbox row whose operationId does not match vault:record:version, so V2→V3 quarantines it. */
  function malformedV2Row(recordId: string, version: number) {
    return {
      operationId: 'upsert:wrong:id:1',
      vaultId: VAULT,
      recordId,
      kind: 'upsert',
      recordVersion: version,
      status: 'pending',
      attemptCount: 0,
      createdAt: 20 + version,
      lastAttemptAt: null,
      nextAttemptAt: null,
      lastError: null,
      envelope: v2Envelope(recordId, version),
    }
  }

  it('classifies a record whose only evidence is a quarantined outbox row as native, not unverified', async () => {
    const quarantinedEvidenceId = uuidFor('m1-quarantine-evidence')
    const trueV1EraId = uuidFor('m1-true-v1-era')
    const dbName = uniqueDbName('m1-v2-quarantine')
    const db = await openRaw(dbName, 2, createV2Stores)
    await putRows(db, 'records', [v2Envelope(quarantinedEvidenceId, 1), v2Envelope(trueV1EraId, 1)])
    // Only the first record has an outbox row, and it is malformed, so V2→V3 quarantines it
    // rather than converting it. The record's enqueue history is still proven by the
    // quarantined row's recordId, which V4 classification must use as evidence.
    await putRows(db, 'syncOutbox', [malformedV2Row(quarantinedEvidenceId, 1)])
    db.close()

    const repo = new IndexedDbVaultRepository(dbName)
    expect(await repo.getQuarantinedOutbox()).toHaveLength(1)
    expect((await repo.getLineage(VAULT, quarantinedEvidenceId))?.state).toBe('native')
    // The record with no outbox evidence at all — quarantined or otherwise — stays unverified.
    expect((await repo.getLineage(VAULT, trueV1EraId))?.state).toBe('unverified')
    expect(await repo.checkLineageConsistency(VAULT)).toEqual([])
  })

  it('does not fabricate a lineage row for a quarantined operation whose record never existed locally', async () => {
    const dbName = uniqueDbName('m1-orphan-quarantine')
    const db = await openRaw(dbName, 2, createV2Stores)
    // A malformed row referring to a record ID with no live record and no tombstone. Its
    // quarantine entry is still preserved, but it must not create an orphan lineage row.
    await putRows(db, 'syncOutbox', [malformedV2Row(uuidFor('m1-never-existed'), 1)])
    db.close()

    const repo = new IndexedDbVaultRepository(dbName)
    expect(await repo.getQuarantinedOutbox()).toHaveLength(1)
    expect(await repo.getLineage(VAULT, uuidFor('m1-never-existed'))).toBeNull()
    expect(await repo.checkLineageConsistency(VAULT)).toEqual([])
  })

  it('preserves the quarantined row itself unchanged by the V4 backfill', async () => {
    const quarantinedEvidenceId = uuidFor('m1-preserve-quarantine')
    const dbName = uniqueDbName('m1-preserve')
    const db = await openRaw(dbName, 2, createV2Stores)
    await putRows(db, 'records', [v2Envelope(quarantinedEvidenceId, 1)])
    await putRows(db, 'syncOutbox', [malformedV2Row(quarantinedEvidenceId, 1)])
    db.close()

    const repo = new IndexedDbVaultRepository(dbName)
    const [quarantined] = await repo.getQuarantinedOutbox()
    expect(quarantined).toMatchObject({ reason: 'operation-id-mismatch' })
    expect((quarantined?.raw as { operationId: string }).operationId).toBe('upsert:wrong:id:1')
    // A valid operation for the same record, enqueued after migration, still works normally.
    expect(await repo.saveRecordIfVersionMatches(v2Envelope(quarantinedEvidenceId, 2), 1)).toBe(true)
    expect(await repo.getOutboxOperations()).toEqual([
      expect.objectContaining({ operationId: upsertOperationId(VAULT, quarantinedEvidenceId, 2) }),
    ])
  })
})

describe('interrupted and blocked V3 → V4 upgrades', () => {
  it('rolls back a failure part-way through the backfill: the database stays at V3 with no lineage store', async () => {
    const dbName = uniqueDbName('v3-interrupted')
    const db = await openRaw(dbName, 3, (created) => createV3Stores(created))
    await putRows(db, 'records', [envelope(UNVERIFIED, 1)])
    // A malformed outbox row with no recordId. The backfill's first valid put succeeds, then this one fails.
    await putRows(db, 'syncOutbox', [{ operationId: 'malformed', vaultId: VAULT, kind: 'upsert', recordVersion: 1 }])
    db.close()
    const before = await snapshotStores(dbName, 3)

    await expect(new IndexedDbVaultRepository(dbName).getOutboxOperations()).rejects.toBeDefined()

    const after = await openRaw(dbName, 3)
    expect(after.version).toBe(3)
    expect(after.objectStoreNames.contains('recordLineage')).toBe(false)
    after.close()
    expect(await snapshotStores(dbName, 3)).toEqual(before)
  })

  it('reports a blocked V4 upgrade without writing, and completes it once the older connection closes', async () => {
    const dbName = uniqueDbName('v3-blocked')
    await seedV3(dbName)
    const holder = await openRaw(dbName, 3)
    const before = await readAll(holder, 'records')

    const blocked = new IndexedDbVaultRepository(dbName)
    await expect(blocked.getVaultMetadata(VAULT)).rejects.toBeInstanceOf(VaultUpgradeBlockedError)
    expect(await readAll(holder, 'records')).toEqual(before)
    expect(holder.objectStoreNames.contains('recordLineage')).toBe(false)
    holder.close()

    const repo = new IndexedDbVaultRepository(dbName)
    expect((await repo.getLineage(VAULT, UNVERIFIED))?.state).toBe('unverified')
  })

  it('does not write on a second open of a V4 database', async () => {
    const dbName = uniqueDbName('v4-reopen')
    await seedV3(dbName)
    const first = new IndexedDbVaultRepository(dbName)
    const lineageBefore = await first.getLineage(VAULT, UNVERIFIED)

    const second = new IndexedDbVaultRepository(dbName)
    expect(await second.getLineage(VAULT, UNVERIFIED)).toEqual(lineageBefore)
    expect(await second.listLineageByState(VAULT, 'unverified')).toHaveLength(1)
  })
})
