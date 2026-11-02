import type { DBSchema, IDBPTransaction, StoreNames } from 'idb'
import type {
  ConflictRecord,
  EncryptedRecordEnvelope,
  RecordTombstone,
  SyncCheckpoint,
  SyncOutboxEntry,
  VaultMetadataRecord,
} from '@keynest/shared'

export const DB_NAME = 'keynest-vault'

/**
 * Schema history:
 * - V1: vault metadata and records.
 * - V2: local outbox, checkpoint, conflict, and tombstone stores.
 * - V3: state-based outbox with enqueue ordering, checkpoint change sequence,
 *   encrypted conflict payloads, and a quarantine store for malformed legacy
 *   outbox rows. Forward-only: builds before V3 cannot open a V3 database.
 * - V4: `recordLineage`, durable per-record publication lineage. Additive: no
 *   existing store is rewritten. Forward-only.
 */
export const DB_VERSION = 4

export const METADATA_STORE = 'vaultMetadata'
export const RECORDS_STORE = 'records'
export const RECORDS_BY_VAULT_INDEX = 'byVaultId'
export const OUTBOX_STORE = 'syncOutbox'
export const OUTBOX_BY_VAULT_INDEX = 'byVault'
export const OUTBOX_BY_ENQUEUE_SEQ_INDEX = 'byEnqueueSeq'
export const CHECKPOINT_STORE = 'syncState'
export const CONFLICTS_STORE = 'conflictRecords'
export const TOMBSTONES_STORE = 'tombstones'
export const QUARANTINE_STORE = 'quarantinedOutbox'
export const LINEAGE_STORE = 'recordLineage'
export const LINEAGE_BY_VAULT_STATE_INDEX = 'byVaultState'

/**
 * Publication origin of a locally stored record. `native` records enqueue normally.
 * The other states are local-only: their edits and deletes are committed without an
 * outbox entry. `publishing` and `published` belong to a publication epoch.
 */
export type RecordLineageState =
  | 'native'
  | 'unverified'
  | 'candidate'
  | 'remoteKnown'
  | 'remoteKnownDiverged'
  | 'publishing'
  | 'publishBlocked'
  | 'published'

export interface RecordLineageRow {
  vaultId: string
  recordId: string
  state: RecordLineageState
  /** Owning publication epoch for `publishing`, `publishBlocked`, and `published`. */
  epoch: number | null
  /** Local version before renumbering to 1 for publication. */
  originalVersion: number | null
  /** 1 once renumbered for publication. */
  publishedVersion: number | null
  /** The verification pass that last decided `candidate` or a remote-evidence state. */
  verifiedPass: number | null
  /** Sequence of the first remote change seen for this ID. */
  remoteEvidenceSeq: number | null
  /** Version the server reported in that change. */
  remoteVersion: number | null
  updatedAt: number
}

/**
 * One persisted outbox operation. The shared SyncOutboxEntry carries everything
 * the sync planner needs; the extra fields are storage bookkeeping. No field
 * holds a password, master password, or key material.
 */
export interface StoredOutboxRow extends SyncOutboxEntry {
  attemptCount: number
  lastAttemptAt: number | null
  nextAttemptAt: number | null
  lastError: string | null
  reviewReason: string | null
  /** Set only on baseline operations written by a publication epoch. Absent on every other row. */
  origin?: 'publication'
  /** The publication epoch that owns a baseline operation. Present with `origin`. */
  publicationEpoch?: number
}

/** A malformed legacy outbox row, kept verbatim for review instead of discarded. */
export interface QuarantinedOutboxRow {
  reason: string
  raw: unknown
  quarantinedAt: number
}

export interface KeyNestDbSchema extends DBSchema {
  [METADATA_STORE]: {
    key: string // vaultId
    value: VaultMetadataRecord
  }
  [RECORDS_STORE]: {
    key: [string, string] // [vaultId, id]
    value: EncryptedRecordEnvelope
    indexes: { [RECORDS_BY_VAULT_INDEX]: string }
  }
  [OUTBOX_STORE]: {
    key: string // operationId
    value: StoredOutboxRow
    indexes: { [OUTBOX_BY_VAULT_INDEX]: string; [OUTBOX_BY_ENQUEUE_SEQ_INDEX]: number }
  }
  [CHECKPOINT_STORE]: {
    key: string // vaultId
    value: SyncCheckpoint
  }
  [CONFLICTS_STORE]: {
    key: string // conflictId
    value: ConflictRecord
  }
  [TOMBSTONES_STORE]: {
    key: [string, string] // [vaultId, recordId]
    value: RecordTombstone
  }
  [QUARANTINE_STORE]: {
    key: number // auto-incremented
    value: QuarantinedOutboxRow
  }
  [LINEAGE_STORE]: {
    key: [string, string] // [vaultId, recordId]
    value: RecordLineageRow
    indexes: { [LINEAGE_BY_VAULT_STATE_INDEX]: [string, RecordLineageState] }
  }
}

export type VersionChangeTransaction = IDBPTransaction<
  KeyNestDbSchema,
  StoreNames<KeyNestDbSchema>[],
  'versionchange'
>
