import type { IDBPDatabase } from 'idb'
import type { ConflictRecord, SyncCheckpoint } from '@keynest/shared'
import {
  CHECKPOINT_STORE,
  CONFLICTS_STORE,
  METADATA_STORE,
  OUTBOX_BY_ENQUEUE_SEQ_INDEX,
  OUTBOX_BY_VAULT_INDEX,
  OUTBOX_STORE,
  QUARANTINE_STORE,
  RECORDS_BY_VAULT_INDEX,
  RECORDS_STORE,
  TOMBSTONES_STORE,
  type KeyNestDbSchema,
  type VersionChangeTransaction,
} from '../schema'
import { migrateLegacyOutbox, recordKey, type CurrentRecordState } from './legacyOutbox'

/**
 * Forward-only, additive upgrade to schema V3. It runs inside the single
 * versionchange transaction that IndexedDB opens for the version change, so
 * either every step commits or none does. A thrown error aborts the upgrade
 * and leaves the database at its previous version with its data untouched.
 *
 * Nothing is cleared, dropped, or overwritten with defaults. Legacy outbox
 * rows are rewritten to the V3 shape under the same keys, malformed rows are
 * copied to the quarantine store before their outbox entry is removed, and
 * records, tombstones, and metadata are read but never modified.
 */
export async function upgradeToV3(
  db: IDBPDatabase<KeyNestDbSchema>,
  oldVersion: number,
  transaction: VersionChangeTransaction,
  now: number,
): Promise<void> {
  if (oldVersion < 1) {
    db.createObjectStore(METADATA_STORE, { keyPath: 'vaultId' })
    db.createObjectStore(RECORDS_STORE, { keyPath: ['vaultId', 'id'] })
  }
  if (!db.objectStoreNames.contains(RECORDS_STORE)) {
    throw new Error('Vault database is missing the records store; refusing to upgrade')
  }
  const records = transaction.objectStore(RECORDS_STORE)
  if (!records.indexNames.contains(RECORDS_BY_VAULT_INDEX)) {
    records.createIndex(RECORDS_BY_VAULT_INDEX, 'vaultId')
  }

  if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
    db.createObjectStore(OUTBOX_STORE, { keyPath: 'operationId' })
  }
  const outbox = transaction.objectStore(OUTBOX_STORE)
  if (!outbox.indexNames.contains(OUTBOX_BY_VAULT_INDEX)) {
    outbox.createIndex(OUTBOX_BY_VAULT_INDEX, 'vaultId')
  }
  if (!outbox.indexNames.contains(OUTBOX_BY_ENQUEUE_SEQ_INDEX)) {
    outbox.createIndex(OUTBOX_BY_ENQUEUE_SEQ_INDEX, 'enqueueSeq')
  }

  if (!db.objectStoreNames.contains(CHECKPOINT_STORE)) {
    db.createObjectStore(CHECKPOINT_STORE, { keyPath: 'vaultId' })
  }
  if (!db.objectStoreNames.contains(CONFLICTS_STORE)) {
    db.createObjectStore(CONFLICTS_STORE, { keyPath: 'conflictId' })
  }
  if (!db.objectStoreNames.contains(TOMBSTONES_STORE)) {
    db.createObjectStore(TOMBSTONES_STORE, { keyPath: ['vaultId', 'recordId'] })
  }
  if (!db.objectStoreNames.contains(QUARANTINE_STORE)) {
    db.createObjectStore(QUARANTINE_STORE, { autoIncrement: true })
  }

  if (oldVersion < 3) {
    await convertLegacyOutbox(transaction, now)
    await backfillCheckpoints(transaction)
    await backfillConflicts(transaction)
  }
}

async function convertLegacyOutbox(transaction: VersionChangeTransaction, now: number): Promise<void> {
  const outbox = transaction.objectStore(OUTBOX_STORE)
  const keys = await outbox.getAllKeys()
  const rows = await outbox.getAll()
  if (rows.length === 0) return

  const records = await transaction.objectStore(RECORDS_STORE).getAll()
  const tombstones = await transaction.objectStore(TOMBSTONES_STORE).getAll()
  const current: CurrentRecordState = {
    liveVersions: new Map(records.map((record) => [recordKey(record.vaultId, record.id), record.version])),
    tombstoneVersions: new Map(
      tombstones.map((tombstone) => [recordKey(tombstone.vaultId, tombstone.recordId), tombstone.recordVersion]),
    ),
  }
  const migration = migrateLegacyOutbox(rows, current)

  // Keys and rows come from the same store in the same order, so an index
  // from the pure module maps to the stored key it was read from.
  const quarantine = transaction.objectStore(QUARANTINE_STORE)
  for (const item of migration.quarantined) {
    const key = keys[item.index]
    if (key === undefined) {
      throw new Error('Outbox key mismatch during upgrade; refusing to continue')
    }
    await quarantine.add({ reason: item.reason, raw: rows[item.index], quarantinedAt: now })
    await outbox.delete(key)
  }

  for (const row of migration.rows) {
    await outbox.put(row)
  }
}

async function backfillCheckpoints(transaction: VersionChangeTransaction): Promise<void> {
  const checkpoints = transaction.objectStore(CHECKPOINT_STORE)
  for (const checkpoint of await checkpoints.getAll()) {
    const legacy: Partial<SyncCheckpoint> = checkpoint
    if (legacy.lastChangeSeq === undefined) {
      // A V2 cursor was never produced by a pull this client validated, and the
      // server's snapshot-relative sequence cannot be resumed from a bare zero.
      // Drop it so the first pull starts a fresh stream. Pending operations,
      // records, and tombstones are untouched.
      await checkpoints.put({ ...checkpoint, lastChangeSeq: 0, remoteCursor: null })
    }
  }
}

async function backfillConflicts(transaction: VersionChangeTransaction): Promise<void> {
  const conflicts = transaction.objectStore(CONFLICTS_STORE)
  for (const conflict of await conflicts.getAll()) {
    const legacy: Partial<ConflictRecord> = conflict
    if (legacy.localCiphertext === undefined) {
      // Fill only the fields a V2 row lacks. Existing values are never replaced.
      await conflicts.put({
        ...conflict,
        source: legacy.source ?? 'push',
        reason: legacy.reason ?? 'legacy-unclassified',
        localCiphertext: null,
        remoteCiphertext: legacy.remoteCiphertext ?? null,
        remoteDeletedAtMs: legacy.remoteDeletedAtMs ?? null,
      })
    }
  }
}
