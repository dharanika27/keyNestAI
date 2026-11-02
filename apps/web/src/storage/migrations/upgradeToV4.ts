import type { IDBPDatabase } from 'idb'
import {
  LINEAGE_BY_VAULT_STATE_INDEX,
  LINEAGE_STORE,
  OUTBOX_STORE,
  QUARANTINE_STORE,
  RECORDS_STORE,
  TOMBSTONES_STORE,
  type KeyNestDbSchema,
  type VersionChangeTransaction,
} from '../schema'
import { classifyLineageBackfill } from './lineageBackfill'
import { upgradeToV3 } from './upgradeToV3'

/** The vault and record a quarantined legacy row referred to, when its raw shape still names them. */
function quarantinedEvidence(raw: unknown): { vaultId: string; recordId: string } | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { vaultId, recordId } = raw as { vaultId?: unknown; recordId?: unknown }
  return typeof vaultId === 'string' && typeof recordId === 'string' ? { vaultId, recordId } : null
}

/**
 * Forward-only, additive upgrade to schema V4. It runs in the same versionchange
 * transaction as every earlier step, so a thrown error aborts all of it and the
 * database stays at its previous version.
 *
 * It creates `recordLineage` and fills it from data it only reads: records, tombstones,
 * and outbox rows. Records, tombstones, outbox rows, conflicts, quarantined rows,
 * metadata, and the checkpoint are not written.
 */
export async function upgradeToV4(
  db: IDBPDatabase<KeyNestDbSchema>,
  oldVersion: number,
  transaction: VersionChangeTransaction,
  now: number,
): Promise<void> {
  if (oldVersion >= 4) return

  if (!db.objectStoreNames.contains(LINEAGE_STORE)) {
    db.createObjectStore(LINEAGE_STORE, { keyPath: ['vaultId', 'recordId'] })
  }
  const lineage = transaction.objectStore(LINEAGE_STORE)
  if (!lineage.indexNames.contains(LINEAGE_BY_VAULT_STATE_INDEX)) {
    lineage.createIndex(LINEAGE_BY_VAULT_STATE_INDEX, ['vaultId', 'state'])
  }

  const liveRecords = await transaction.objectStore(RECORDS_STORE).getAll()
  const tombstones = await transaction.objectStore(TOMBSTONES_STORE).getAll()
  const outboxRows = await transaction.objectStore(OUTBOX_STORE).getAll()
  // V3 has already moved malformed legacy outbox rows to quarantine. Those rows still prove
  // that their record was enqueued, so their IDs count as outbox evidence here.
  const quarantined = await transaction.objectStore(QUARANTINE_STORE).getAll()
  const quarantineEvidence = quarantined
    .map((item) => quarantinedEvidence(item.raw))
    .filter((evidence): evidence is { vaultId: string; recordId: string } => evidence !== null)

  const rows = classifyLineageBackfill(
    {
      liveRecords: liveRecords.map((record) => ({ vaultId: record.vaultId, id: record.id })),
      tombstones: tombstones.map((tombstone) => ({ vaultId: tombstone.vaultId, recordId: tombstone.recordId })),
      outboxRows: [
        ...outboxRows.map((row) => ({ vaultId: row.vaultId, recordId: row.recordId })),
        ...quarantineEvidence,
      ],
    },
    now,
  )

  for (const row of rows) {
    await lineage.put(row)
  }
}

/**
 * Runs every schema step needed to reach the current version, in order. Each step
 * is additive and runs inside the single versionchange transaction.
 */
export async function upgradeVaultSchema(
  db: IDBPDatabase<KeyNestDbSchema>,
  oldVersion: number,
  transaction: VersionChangeTransaction,
  now: number,
): Promise<void> {
  await upgradeToV3(db, oldVersion, transaction, now)
  await upgradeToV4(db, oldVersion, transaction, now)
}
