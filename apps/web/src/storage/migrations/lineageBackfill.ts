import type { RecordLineageRow } from '../schema'

/**
 * Pure V3→V4 lineage classification. It reads only identifiers, so no record content
 * is involved, and it never decides that a record is a publication candidate.
 *
 * - A live record that has an outbox row, or any outbox row or tombstone for its ID,
 *   is `native`. V2 and V3 CAS writes always enqueued, so these have normal history.
 * - A live record with no outbox row and no tombstone is `unverified`. It may be a
 *   V1-era record, or a V3 record whose acknowledged outbox row has since been
 *   removed. Acknowledgement erased the evidence, so the two cannot be told apart
 *   here. Only a full server-history verification can decide, so no guess is made.
 * - A tombstoned ID is `native`. Tombstoned IDs are never candidates.
 */

export interface BackfillInput {
  liveRecords: readonly { vaultId: string; id: string }[]
  tombstones: readonly { vaultId: string; recordId: string }[]
  outboxRows: readonly { vaultId: string; recordId: string }[]
}

function keyOf(vaultId: string, recordId: string): string {
  return `${vaultId}\u0000${recordId}`
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * V3's own write paths never produce a row with a missing vaultId or record identifier.
 * Encountering one here is evidence of corruption, not an absence of history, so the
 * migration throws rather than silently ignoring it. The versionchange transaction then
 * aborts and the database stays at its previous version, per `upgradeToV4`'s contract.
 */
function assertWellFormed(input: BackfillInput): void {
  for (const record of input.liveRecords) {
    if (!isNonEmptyString(record.vaultId) || !isNonEmptyString(record.id)) {
      throw new Error('Malformed live record encountered during lineage backfill: missing vaultId or id');
    }
  }
  for (const tombstone of input.tombstones) {
    if (!isNonEmptyString(tombstone.vaultId) || !isNonEmptyString(tombstone.recordId)) {
      throw new Error('Malformed tombstone encountered during lineage backfill: missing vaultId or recordId');
    }
  }
  for (const row of input.outboxRows) {
    if (!isNonEmptyString(row.vaultId) || !isNonEmptyString(row.recordId)) {
      throw new Error('Malformed outbox row encountered during lineage backfill: missing vaultId or recordId');
    }
  }
}

export function classifyLineageBackfill(input: BackfillInput, now: number): RecordLineageRow[] {
  assertWellFormed(input)
  const outboxKeys = new Set(input.outboxRows.map((row) => keyOf(row.vaultId, row.recordId)))
  const tombstoneKeys = new Set(input.tombstones.map((row) => keyOf(row.vaultId, row.recordId)))
  const rows = new Map<string, RecordLineageRow>()

  const make = (vaultId: string, recordId: string, state: RecordLineageRow['state']): RecordLineageRow => ({
    vaultId,
    recordId,
    state,
    epoch: null,
    originalVersion: null,
    publishedVersion: null,
    verifiedPass: null,
    remoteEvidenceSeq: null,
    remoteVersion: null,
    updatedAt: now,
  })

  for (const record of input.liveRecords) {
    const key = keyOf(record.vaultId, record.id)
    const hasHistory = outboxKeys.has(key) || tombstoneKeys.has(key)
    rows.set(key, make(record.vaultId, record.id, hasHistory ? 'native' : 'unverified'))
  }
  for (const tombstone of input.tombstones) {
    const key = keyOf(tombstone.vaultId, tombstone.recordId)
    if (!rows.has(key)) rows.set(key, make(tombstone.vaultId, tombstone.recordId, 'native'))
  }
  // Outbox rows with no live record and no tombstone get no lineage row. Such a row would be
  // an orphan, which the consistency check rejects. Outbox evidence only classifies IDs that
  // have a live record or a tombstone.

  return [...rows.values()].sort((a, b) => {
    if (a.vaultId !== b.vaultId) return a.vaultId < b.vaultId ? -1 : 1
    if (a.recordId === b.recordId) return 0
    return a.recordId < b.recordId ? -1 : 1
  })
}
