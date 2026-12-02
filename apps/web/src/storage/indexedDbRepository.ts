import { openDB, type IDBPDatabase, type IDBPObjectStore, type StoreNames } from 'idb'
import {
  SYNC_MAX_CIPHERTEXT_BYTES,
  SYNC_MIN_CIPHERTEXT_BYTES,
  checkPullPage,
  decidePullChange,
  decodeBase64,
  encodeBase64,
  nextOutboxState,
  planPushBatches,
  type ConflictRecord,
  type EncryptedRecordEnvelope,
  type LocalRecordView,
  type PendingLocalOperation,
  type PushLimits,
  type PushPlan,
  type ReductionOutcome,
  type RecordTombstone,
  type SyncCheckpoint,
  type SyncOutboxEvent,
  type SyncOutboxState,
  type SyncWirePullChange,
  type SyncWirePullResponse,
  type VaultMetadataRecord,
  type VaultRepository,
  type VerificationPassState,
} from '@keynest/shared'
import {
  CHECKPOINT_STORE,
  CONFLICTS_STORE,
  DB_NAME,
  DB_VERSION,
  LINEAGE_BY_VAULT_STATE_INDEX,
  LINEAGE_STORE,
  type RecordLineageRow,
  type RecordLineageState,
  METADATA_STORE,
  OUTBOX_BY_ENQUEUE_SEQ_INDEX,
  OUTBOX_BY_VAULT_INDEX,
  OUTBOX_STORE,
  QUARANTINE_STORE,
  RECORDS_BY_VAULT_INDEX,
  RECORDS_STORE,
  TOMBSTONES_STORE,
  type KeyNestDbSchema,
  type QuarantinedOutboxRow,
  type StoredOutboxRow,
} from './schema'
import {
  OutboxHeadViolationError,
  OutboxOperationMissingError,
  LineageInconsistentError,
  SyncPageRejectedError,
  VaultUpgradeBlockedError,
  VerificationPausedError,
  VerificationStateError,
} from './errors'
import { upgradeVaultSchema } from './migrations/upgradeToV4'
import { recordKey } from './migrations/legacyOutbox'
import { sha256HexDigest } from './hash'
import {
  checkPublicationEligibility,
  type CurrentCandidateState,
  type IneligibleCandidate,
  type PublicationCandidateSnapshotEntry,
} from './publicationEligibility'
import {
  bytesEqual,
  planConflictResolution,
  type ConflictResolutionContext,
  type ConflictResolutionRefusalReason,
  type ConflictResolutionStrategy,
} from './conflictResolutionPlan'

export type { IneligibleCandidate, PublicationCandidateSnapshotEntry } from './publicationEligibility'
export type { ConflictResolutionRefusalReason, ConflictResolutionStrategy } from './conflictResolutionPlan'

type OutboxStore = IDBPObjectStore<
  KeyNestDbSchema,
  ArrayLike<StoreNames<KeyNestDbSchema>>,
  typeof OUTBOX_STORE,
  'readwrite'
>

type ConflictStore = IDBPObjectStore<
  KeyNestDbSchema,
  ArrayLike<StoreNames<KeyNestDbSchema>>,
  typeof CONFLICTS_STORE,
  'readwrite'
>

/**
 * IndexedDB's storage/retrieval is implemented via the structured clone
 * algorithm, which is a host/native operation rather than ordinary JS —
 * reconstructed typed arrays can come back tied to a different realm's
 * Uint8Array than the one the rest of the app uses (observed in jsdom
 * test environments; a real browser has only one realm, so this is a
 * no-op copy there). `encryptBlob`/`decryptBlob` in packages/shared
 * perform a strict `instanceof Uint8Array` check, so every byte array
 * read back from storage is normalized here before use.
 */
function normalizeBytes(value: Uint8Array): Uint8Array {
  return new Uint8Array(value)
}

function normalizeEnvelope(envelope: EncryptedRecordEnvelope): EncryptedRecordEnvelope {
  return { ...envelope, ciphertext: normalizeBytes(envelope.ciphertext) }
}

function normalizeMetadata(metadata: VaultMetadataRecord): VaultMetadataRecord {
  return {
    ...metadata,
    kdfSalt: normalizeBytes(metadata.kdfSalt),
    wrappedVaultKey: normalizeBytes(metadata.wrappedVaultKey),
  }
}

function normalizeRow(row: StoredOutboxRow): StoredOutboxRow {
  return { ...row, ciphertext: row.ciphertext === null ? null : normalizeBytes(row.ciphertext) }
}

/**
 * Whether `earlier` must be resolved before `later` may be sent. Applies to the same
 * record only: a lower version, or an upsert at the same version that precedes its delete.
 */
function precedes(earlier: StoredOutboxRow, later: StoredOutboxRow): boolean {
  if (earlier.vaultId !== later.vaultId || earlier.recordId !== later.recordId) return false
  if (earlier.operationId === later.operationId) return false
  if (earlier.recordVersion !== later.recordVersion) return earlier.recordVersion < later.recordVersion
  return earlier.kind === 'upsert' && later.kind === 'delete'
}

/** Given an operation's prior attempt count, returns the time before which it must not be sent again. */
export type RetryTimeFn = (priorAttempts: number) => number

/**
 * Withholds every operation of a record whose earliest unresolved operation is still
 * backing off. Withholding only the earliest one would let a later operation for the
 * same record become the planner's head.
 */
function withoutBackingOffRecords(entries: readonly StoredOutboxRow[], now: number): StoredOutboxRow[] {
  const heads = new Map<string, StoredOutboxRow>()
  for (const entry of entries) {
    const key = recordKey(entry.vaultId, entry.recordId)
    const head = heads.get(key)
    if (head === undefined || entry.recordVersion < head.recordVersion) heads.set(key, entry)
  }
  const withheld = new Set<string>()
  for (const [key, head] of heads) {
    if (head.nextAttemptAt !== null && head.nextAttemptAt > now) withheld.add(key)
  }
  return entries.filter((entry) => !withheld.has(recordKey(entry.vaultId, entry.recordId)))
}

function sortRows(rows: StoredOutboxRow[]): StoredOutboxRow[] {
  return rows.sort((a, b) => a.enqueueSeq - b.enqueueSeq || (a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0))
}

/**
 * Opens the vault database at the current schema version. The upgrade is
 * additive (see migrations/upgradeToV3.ts). Two blocking cases are handled
 * without forcing anything:
 * - `blocked`: another connection (usually an older tab) prevents the upgrade.
 *   The caller gets VaultUpgradeBlockedError now. If that connection closes
 *   later, the queued upgrade completes, and the connection opened by it is
 *   closed immediately because nobody is waiting for it.
 * - `blocking`: this connection blocks a newer tab's upgrade. It is closed so
 *   the upgrade can proceed, and `onBlocking` lets the owner reopen later.
 */
function openVaultDatabase(
  dbName: string,
  onBlocking: () => void,
): Promise<IDBPDatabase<KeyNestDbSchema>> {
  let connection: IDBPDatabase<KeyNestDbSchema> | null = null
  let upgradeError: unknown = null
  let rejectBlocked: (error: Error) => void = () => undefined
  const blocked = new Promise<never>((_, reject) => {
    rejectBlocked = reject
  })

  const opening = openDB<KeyNestDbSchema>(dbName, DB_VERSION, {
    upgrade(db, oldVersion, _newVersion, transaction) {
      upgradeVaultSchema(db, oldVersion, transaction, Date.now()).catch((error: unknown) => {
        // Record the original failure first. Nothing below may replace it.
        upgradeError = error
        transaction.done.catch(() => undefined)
        try {
          // Abort rolls back every upgrade step. IndexedDB may already have aborted
          // the transaction after a failed request, in which case abort() throws
          // InvalidStateError. That is not a new failure, so the original error is kept.
          transaction.abort()
        } catch (abortError: unknown) {
          // Matched by name, not by `instanceof Error`: engine exceptions can come from
          // another realm, where instanceof is false even for a genuine InvalidStateError.
          if (errorName(abortError) !== 'InvalidStateError') {
            throw abortError
          }
        }
      })
    },
    blocked() {
      rejectBlocked(new VaultUpgradeBlockedError(dbName))
    },
    blocking() {
      connection?.close()
      connection = null
      onBlocking()
    },
  })

  const opened = opening.then(
    (db) => {
      connection = db
      return db
    },
    (error: unknown) => {
      throw upgradeError ?? error
    },
  )
  const raced = Promise.race([opened, blocked])
  raced.catch(() => {
    // The caller already has the rejection. A connection that completes later
    // has no owner, so it is closed rather than leaked.
    opened.then(
      (late) => late.close(),
      () => undefined,
    )
  })
  return raced
}

function errorName(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
    ? error.name
    : undefined
}

/** Runs `work` inside `tx`. A thrown error aborts the transaction so no partial write commits. */
async function runTransaction<T>(
  tx: { done: Promise<void>; abort(): void },
  work: () => Promise<T>,
): Promise<T> {
  try {
    const result = await work()
    await tx.done
    return result
  } catch (error) {
    // The transaction's own `done` rejection duplicates the error rethrown below,
    // so it is observed here to avoid an unhandled rejection.
    tx.done.catch(() => undefined)
    try {
      tx.abort()
    } catch {
      // abort() throws only when the transaction has already finished, in which
      // case there is nothing left to roll back. The original error is rethrown.
    }
    throw error
  }
}

async function nextEnqueueSeq(outbox: OutboxStore): Promise<number> {
  const newest = await outbox.index(OUTBOX_BY_ENQUEUE_SEQ_INDEX).openCursor(null, 'prev')
  return newest ? newest.value.enqueueSeq + 1 : 1
}

async function requireRow(outbox: OutboxStore, vaultId: string, operationId: string): Promise<StoredOutboxRow> {
  const row = await outbox.get(operationId)
  if (row === undefined || row.vaultId !== vaultId) {
    throw new OutboxOperationMissingError(operationId)
  }
  return row
}

/** Advances a row's state through the documented outbox state machine. Illegal moves throw. */
function advance(state: SyncOutboxState, event: SyncOutboxEvent): SyncOutboxState {
  const next = nextOutboxState(state, event)
  if (next === 'acknowledged') {
    throw new Error('Acknowledged operations are removed, not advanced')
  }
  return next
}

function decodeCiphertext(text: string): Uint8Array {
  const bytes = decodeBase64(text)
  if (bytes.length < SYNC_MIN_CIPHERTEXT_BYTES || bytes.length > SYNC_MAX_CIPHERTEXT_BYTES) {
    throw new SyncPageRejectedError(['ciphertext size is outside the allowed range'])
  }
  return bytes
}

/** Marks later pending operations for the same record as held behind a blocking head. */
async function holdDependents(outbox: OutboxStore, head: StoredOutboxRow): Promise<void> {
  const rows = await outbox.index(OUTBOX_BY_VAULT_INDEX).getAll(head.vaultId)
  for (const row of rows) {
    if (row.recordId === head.recordId && row.recordVersion > head.recordVersion && row.state === 'pending') {
      await outbox.put({
        ...row,
        state: advance(row.state, { type: 'hold' }),
        reviewReason: `blocked-by:${head.operationId}`,
      })
    }
  }
}

function freshLineage(vaultId: string, recordId: string, state: RecordLineageState, now: number): RecordLineageRow {
  return {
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
  }
}

/**
 * Lineage for a create. A new or native ID is native and enqueues. An ID with any other
 * history stays local-only: a candidate or unverified ID is `unverified` again, so a
 * previously granted candidate cannot be revived by re-creating its ID. Remote-evidence
 * states stay divergent. The server may hold the ID, so the create is never enqueued.
 */
function lineageForCreate(
  prior: RecordLineageRow | undefined,
  vaultId: string,
  recordId: string,
  now: number,
): { row: RecordLineageRow; enqueue: boolean } {
  if (prior === undefined || prior.state === 'native') {
    return { row: freshLineage(vaultId, recordId, 'native', now), enqueue: true }
  }
  const state: RecordLineageState = prior.state === 'candidate' || prior.state === 'unverified'
    ? 'unverified'
    : 'remoteKnownDiverged'
  return { row: { ...prior, state, verifiedPass: null, updatedAt: now }, enqueue: false }
}

/**
 * Whether an update or delete of an existing record enqueues an operation. Records whose
 * lineage is unverified, candidate, diverged, or blocked are local-only: an enqueued
 * update would base a server version the server may not hold, so the edit is committed
 * locally and reconciled later (publication design section 6.1).
 */
function enqueuesOnUpdate(prior: RecordLineageRow): boolean {
  // remoteKnown is an applied copy of the server's record, so its edits chain normally.
  return prior.state === 'native' || prior.state === 'remoteKnown' || prior.state === 'published' || prior.state === 'publishing'
}

/**
 * Every local record write path creates a lineage row, so a missing row can only mean the
 * local data is inconsistent. Updates and deletes refuse rather than guess a state. Nothing
 * is enqueued and nothing is written.
 */
function requireLineage(prior: RecordLineageRow | undefined, recordId: string): RecordLineageRow {
  if (prior === undefined) throw new LineageInconsistentError([`missing-lineage:${recordId}`])
  return prior
}

function isPaused(checkpoint: SyncCheckpoint | undefined): boolean {
  const pass = checkpoint?.verification
  return pass !== null && pass !== undefined && (pass.status === 'running' || pass.status === 'incomplete')
}

function baseCheckpoint(vaultId: string, now: number): SyncCheckpoint {
  return { vaultId, formatVersion: 1, lastSuccessfulSyncAt: null, remoteCursor: null, lastChangeSeq: 0, updatedAt: now }
}

/**
 * Pure consistency check over one vault's rows. Each problem names the record ID and the
 * rule it breaks. The caller supplies the rows, so the check can run inside the same
 * transaction that starts a pass.
 */
function lineageProblems(input: {
  records: readonly EncryptedRecordEnvelope[]
  tombstones: readonly RecordTombstone[]
  outboxRows: readonly StoredOutboxRow[]
  lineageRows: readonly RecordLineageRow[]
}): string[] {
  const live = new Set(input.records.map((record) => record.id))
  const tombstoned = new Set(input.tombstones.map((tombstone) => tombstone.recordId))
  const withOutbox = new Set(input.outboxRows.map((row) => row.recordId))
  const lineage = new Set(input.lineageRows.map((row) => row.recordId))
  const problems: string[] = []
  for (const id of live) {
    if (!lineage.has(id)) problems.push(`missing-lineage:${id}`)
    if (tombstoned.has(id)) problems.push(`record-and-tombstone:${id}`)
  }
  for (const row of input.lineageRows) {
    if (!live.has(row.recordId) && !tombstoned.has(row.recordId)) problems.push(`orphan-lineage:${row.recordId}`)
    // Local-only states never have outbox rows. An outbox row here means something enqueued a local-only record.
    // A candidate is a record the server is known not to hold, and that is live. A tombstone
    // means the local record was deleted, so the candidate grant no longer describes it.
    if (row.state === 'candidate' && tombstoned.has(row.recordId)) {
      problems.push(`candidate-with-tombstone:${row.recordId}`)
    }
    if ((row.state === 'unverified' || row.state === 'candidate') && withOutbox.has(row.recordId)) {
      problems.push(`outbox-on-local-only:${row.recordId}`)
    }
  }
  return problems
}

/**
 * Applies one page's changes, in order, inside the caller's transaction. Shared by normal
 * pulls and verification pages, so both follow the same decision and lineage rules.
 */
async function applyPageChanges(
  stores: PullStores,
  vaultId: string,
  changes: readonly SyncWirePullChange[],
  now: number,
): Promise<void> {
  const outboxRows = await stores.outbox.index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId)
  let pendingRows = outboxRows.map(normalizeRow)
  for (const change of changes) {
    const forRecord = pendingRows.filter((row) => row.recordId === change.record_id)
    const remaining = await applyPullChange(stores, vaultId, change, forRecord, now)
    // Drop rows acknowledged by this change; keep everything else.
    const kept = new Set(remaining.map((row) => row.operationId))
    pendingRows = pendingRows.filter((row) => row.recordId !== change.record_id || kept.has(row.operationId))
  }
}

/**
 * Grants candidate status to unverified records at the completion of a full scan. A record
 * qualifies only if it is live, has no tombstone, and has no outbox row. Evidence rows were
 * already moved to remote-evidence states by the pages applied in this same transaction.
 */
async function grantCandidates(stores: PullStores, vaultId: string, passId: number, now: number): Promise<void> {
  const unverified = await stores.lineage.index(LINEAGE_BY_VAULT_STATE_INDEX).getAll([vaultId, 'unverified'])
  const outboxIds = new Set((await stores.outbox.index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId)).map((row) => row.recordId))
  for (const row of unverified) {
    const live = await stores.records.get([vaultId, row.recordId])
    const tombstone = await stores.tombstones.get([vaultId, row.recordId])
    if (live !== undefined && tombstone === undefined && !outboxIds.has(row.recordId)) {
      await stores.lineage.put({ ...row, state: 'candidate', verifiedPass: passId, updatedAt: now })
    }
  }
}

/**
 * Moves a record's lineage to the outcome of its baseline operation. Only rows tagged with a
 * publication origin touch lineage. A tagged row whose lineage is not `publishing` for the
 * same epoch is an inconsistency, so the caller's transaction fails and rolls back.
 */
async function applyPublicationOutcome(
  lineage: LineageStore,
  row: StoredOutboxRow,
  outcome: 'published' | 'publishBlocked',
  now: number,
): Promise<void> {
  if (row.origin !== 'publication') return
  const current = await lineage.get([row.vaultId, row.recordId])
  if (current === undefined || current.state !== 'publishing' || current.epoch !== row.publicationEpoch) {
    throw new LineageInconsistentError([`publication-lineage-mismatch:${row.recordId}`])
  }
  await lineage.put({ ...current, state: outcome, updatedAt: now })
}

async function addConflictIfAbsent(conflicts: ConflictStore, conflict: ConflictRecord): Promise<void> {
  // Never overwrite an existing conflict: it may already hold data the user has not reviewed.
  if ((await conflicts.get(conflict.conflictId)) === undefined) {
    await conflicts.add(conflict)
  }
}

type LineageStore = IDBPObjectStore<
  KeyNestDbSchema,
  ArrayLike<StoreNames<KeyNestDbSchema>>,
  typeof LINEAGE_STORE,
  'readwrite'
>

/**
 * Lineage states whose local data a remote change must never overwrite. Remote evidence
 * is recorded and the difference is kept as a conflict for resolution.
 */
const NEVER_OVERWRITTEN_BY_REMOTE: ReadonlySet<RecordLineageState> = new Set<RecordLineageState>([
  'unverified',
  'candidate',
  'remoteKnownDiverged',
])

interface PullStores {
  records: IDBPObjectStore<KeyNestDbSchema, ArrayLike<StoreNames<KeyNestDbSchema>>, typeof RECORDS_STORE, 'readwrite'>
  tombstones: IDBPObjectStore<KeyNestDbSchema, ArrayLike<StoreNames<KeyNestDbSchema>>, typeof TOMBSTONES_STORE, 'readwrite'>
  outbox: OutboxStore
  conflicts: ConflictStore
  lineage: LineageStore
}

function pullConflict(
  vaultId: string,
  change: SyncWirePullChange,
  localCiphertext: Uint8Array | null,
  localVersion: number,
  reason: string,
  detectedAt: number,
): ConflictRecord {
  return {
    conflictId: `pull:${vaultId}:${change.record_id}:${change.version}`,
    vaultId,
    recordId: change.record_id,
    localVersion,
    remoteVersion: change.version,
    detectedAt,
    status: 'unresolved',
    source: 'pull',
    reason,
    localCiphertext,
    remoteCiphertext: change.ciphertext_b64 === null ? null : decodeCiphertext(change.ciphertext_b64),
    remoteDeletedAtMs: change.deleted_at_ms,
  }
}

async function applyPullChange(
  stores: PullStores,
  vaultId: string,
  change: SyncWirePullChange,
  pendingRows: StoredOutboxRow[],
  detectedAt: number,
): Promise<StoredOutboxRow[]> {
  const { records, tombstones, outbox, conflicts } = stores
  const liveRecord = await records.get([vaultId, change.record_id])
  const tombstone = liveRecord === undefined ? await tombstones.get([vaultId, change.record_id]) : undefined
  const local: LocalRecordView | null = liveRecord !== undefined
    ? { version: liveRecord.version, tombstone: false }
    : tombstone !== undefined
      ? { version: tombstone.recordVersion, tombstone: true }
      : null

  // Section 6.2 of the publication design. A remote change never overwrites a record whose
  // lineage is not native. Evidence is recorded, and any local data is preserved.
  const lineageRow = await stores.lineage.get([vaultId, change.record_id])
  if (lineageRow !== undefined && NEVER_OVERWRITTEN_BY_REMOTE.has(lineageRow.state)) {
    const hasLocalData = liveRecord !== undefined || tombstone !== undefined
    if (hasLocalData || lineageRow.state === 'remoteKnownDiverged') {
      await stores.lineage.put({
        ...lineageRow,
        state: 'remoteKnownDiverged',
        remoteEvidenceSeq: lineageRow.remoteEvidenceSeq ?? change.change_seq,
        remoteVersion: change.version,
        updatedAt: detectedAt,
      })
      await addConflictIfAbsent(
        stores.conflicts,
        pullConflict(
          vaultId,
          change,
          liveRecord === undefined ? null : normalizeBytes(liveRecord.ciphertext),
          local?.version ?? 0,
          'remote-change-to-unverified-record',
          detectedAt,
        ),
      )
      return pendingRows
    }
    // No local data for this ID: the server's copy is applied below, and nothing is overwritten.
    await stores.lineage.put({
      ...lineageRow,
      state: 'remoteKnown',
      remoteEvidenceSeq: lineageRow.remoteEvidenceSeq ?? change.change_seq,
      remoteVersion: change.version,
      updatedAt: detectedAt,
    })
  }

  const pending: PendingLocalOperation[] = pendingRows.map((row) => ({
    operationId: row.operationId,
    kind: row.kind,
    recordVersion: row.recordVersion,
    state: row.state,
    // In flight, or any earlier attempt that ended without a result, means this device sent it.
    attempted: row.state === 'inFlight' || row.attemptCount > 0,
    content: {
      ciphertextB64: row.ciphertext === null ? null : encodeBase64(row.ciphertext),
      createdAtMs: row.createdAtMs,
      updatedAtMs: row.updatedAtMs,
      deletedAtMs: row.deletedAtMs,
    },
  }))
  const decision = decidePullChange({ change, local, pending })
  const localCiphertext = liveRecord === undefined ? null : normalizeBytes(liveRecord.ciphertext)
  const localVersion = local?.version ?? 0

  switch (decision.action) {
    case 'invalid':
      throw new SyncPageRejectedError([`change ${change.change_seq} is malformed (${decision.reason})`])
    case 'skip':
      return pendingRows
    case 'acknowledgeOwn': {
      const own = pendingRows.find((row) => row.operationId === decision.operationId)
      if (own === undefined) throw new OutboxOperationMissingError(decision.operationId)
      // The decision has matched identity, version, kind, content, and attempt. An echo is
      // a confirmation of a sent operation, so it is removed. It may be pending after a
      // lost response, which is why this is not the outbox's inFlight-only acknowledge.
      if (own.state !== 'pending' && own.state !== 'inFlight' && own.state !== 'held') {
        throw new Error(`Refusing to acknowledge an operation in state ${own.state}`)
      }
      await applyPublicationOutcome(stores.lineage, own, 'published', detectedAt)
      await outbox.delete(own.operationId)
      if (change.kind === 'delete' && tombstone !== undefined) {
        // The local tombstone still carries the pre-delete version. Move it to the
        // version the server assigned so later replays compare equal.
        await tombstones.put({ ...tombstone, recordVersion: change.version })
      }
      return pendingRows.filter((row) => row.operationId !== own.operationId)
    }
    case 'conflict':
      await addConflictIfAbsent(
        conflicts,
        pullConflict(vaultId, change, localCiphertext, localVersion, decision.reason, detectedAt),
      )
      return pendingRows
    case 'apply':
      break
  }

  if (change.kind === 'delete') {
    if (change.deleted_at_ms === null) throw new SyncPageRejectedError(['delete without deletion time'])
    await records.delete([vaultId, change.record_id])
    await tombstones.put({
      vaultId,
      recordId: change.record_id,
      recordVersion: change.version,
      deletedAt: change.deleted_at_ms,
    })
  } else {
    if (change.created_at_ms === null || change.updated_at_ms === null || change.ciphertext_b64 === null) {
      throw new SyncPageRejectedError(['upsert without ciphertext or timestamps'])
    }
    await records.put({
      id: change.record_id,
      vaultId,
      version: change.version,
      createdAt: change.created_at_ms,
      updatedAt: change.updated_at_ms,
      ciphertext: decodeCiphertext(change.ciphertext_b64),
    })
    await tombstones.delete([vaultId, change.record_id])
  }
  // A server-origin record with no lineage row becomes native: its edits chain normally.
  // A row set above (remoteKnown or remoteKnownDiverged) is left as written.
  if (lineageRow === undefined) {
    await stores.lineage.put(freshLineage(vaultId, change.record_id, 'native', detectedAt))
  }
  return pendingRows
}

/** What confirmPublication read for one named record, before opening its write transaction. */
interface GatheredPublicationCandidate {
  record: EncryptedRecordEnvelope | null
  lineage: RecordLineageRow | null
  tombstoned: boolean
  hasOutboxRow: boolean
  hasUnresolvedConflict: boolean
}

/**
 * Reads the current record, lineage, tombstone, outbox, and conflict state for exactly the
 * named record IDs. Each `db.get` here is its own short-lived IndexedDB transaction (the
 * `idb` wrapper opens and closes one per call when not given an existing transaction), so
 * nothing holds a transaction open while the caller later hashes the ciphertext — see
 * confirmPublication for why that matters.
 */
async function gatherPublicationCandidates(
  db: IDBPDatabase<KeyNestDbSchema>,
  vaultId: string,
  recordIds: readonly string[],
): Promise<Map<string, GatheredPublicationCandidate>> {
  const outboxIds = new Set(
    (await db.getAllFromIndex(OUTBOX_STORE, OUTBOX_BY_VAULT_INDEX, vaultId)).map((row) => row.recordId),
  )
  const unresolvedConflictIds = new Set(
    (await db.getAll(CONFLICTS_STORE))
      .filter((conflict) => conflict.vaultId === vaultId && conflict.status === 'unresolved')
      .map((conflict) => conflict.recordId),
  )

  const result = new Map<string, GatheredPublicationCandidate>()
  for (const recordId of recordIds) {
    const [record, lineage, tombstone] = await Promise.all([
      db.get(RECORDS_STORE, [vaultId, recordId]),
      db.get(LINEAGE_STORE, [vaultId, recordId]),
      db.get(TOMBSTONES_STORE, [vaultId, recordId]),
    ])
    result.set(recordId, {
      record: record ?? null,
      lineage: lineage ?? null,
      tombstoned: tombstone !== undefined,
      hasOutboxRow: outboxIds.has(recordId),
      hasUnresolvedConflict: unresolvedConflictIds.has(recordId),
    })
  }
  return result
}

/**
 * Hashes the ciphertext of every gathered candidate that has a live record, producing the
 * shape the pure eligibility check needs. This is the only place confirmPublication computes
 * a SHA-256 digest, and it runs entirely before any write transaction opens.
 */
async function toEligibilityStates(
  gathered: ReadonlyMap<string, GatheredPublicationCandidate>,
): Promise<Map<string, CurrentCandidateState>> {
  const result = new Map<string, CurrentCandidateState>()
  for (const [recordId, candidate] of gathered) {
    result.set(recordId, {
      recordId,
      record: candidate.record === null
        ? null
        : { version: candidate.record.version, ciphertextDigestHex: await sha256HexDigest(candidate.record.ciphertext) },
      lineageState: candidate.lineage?.state ?? null,
      verifiedPass: candidate.lineage?.verifiedPass ?? null,
      tombstoned: candidate.tombstoned,
      hasOutboxRow: candidate.hasOutboxRow,
      hasUnresolvedConflict: candidate.hasUnresolvedConflict,
    })
  }
  return result
}

export type PublicationRefusalReason =
  | 'empty-snapshot'
  | 'duplicate-record-id'
  | 'verification-paused'
  | 'no-completed-verification'
  | 'epoch-already-active'
  | 'ineligible-candidates'
  | 'changed-before-commit'

export type PublicationConfirmationResult =
  | { status: 'confirmed'; epoch: number; recordIds: string[] }
  | { status: 'refused'; reason: PublicationRefusalReason; ineligible?: readonly IneligibleCandidate[] }

/** Whether one `publishing` record was safely reverted, or left exactly as it was. */
export type CancellationOutcome = 'reverted' | 'left-publishing'

export type CancellationBlockedReason =
  | 'attempted'
  | 'has-later-operation'
  | 'version-changed'
  | 'record-missing'
  | 'baseline-missing'

export interface CancellationRecordOutcome {
  recordId: string
  outcome: CancellationOutcome
  /** Present only when `outcome` is `left-publishing`. */
  reason?: CancellationBlockedReason
}

/** No refusal variant: cancelling a nonexistent or already-resolved epoch is a no-op success. */
export interface PublicationCancellationResult {
  epoch: number
  records: CancellationRecordOutcome[]
}

export type ConflictResolutionResult =
  | { status: 'resolved'; recordId: string; newRecordId?: string }
  | { status: 'refused'; reason: ConflictResolutionRefusalReason }

/**
 * Web implementation of packages/shared's VaultRepository, backed by
 * IndexedDB (docs/architecture.md §1). Stores only ciphertext and the
 * metadata docs/crypto-design.md already treats as visible to storage —
 * never a plaintext secret. See docs/crypto-design.md §7 for this
 * platform's documented key-protection limitations (no OS secure enclave).
 *
 * saveRecordIfVersionMatches performs its read-check and conditional write
 * inside a single IndexedDB transaction, satisfying the atomicity contract
 * required by packages/shared/src/vault/repository.ts — this holds across
 * browser tabs sharing the same origin/database, not just within one
 * connection, because IndexedDB serializes overlapping readwrite
 * transactions on the same object store at the database level.
 *
 * The sync methods below are storage primitives only. They make no network
 * calls, and they never decide an operation's fate on their own. Each one
 * applies a decision that shared/ already made, inside one transaction.
 */
export class IndexedDbVaultRepository implements VaultRepository {
  private dbPromise: Promise<IDBPDatabase<KeyNestDbSchema>> | null = null
  private readonly dbName: string

  constructor(dbName = DB_NAME) {
    this.dbName = dbName
  }

  private db(): Promise<IDBPDatabase<KeyNestDbSchema>> {
    if (!this.dbPromise) {
      const opening = openVaultDatabase(this.dbName, () => {
        this.dbPromise = null
      })
      this.dbPromise = opening
      // A failed open (for example a blocked upgrade) must not stay cached.
      opening.catch(() => {
        if (this.dbPromise === opening) this.dbPromise = null
      })
    }
    return this.dbPromise
  }

  async saveVaultMetadata(metadata: VaultMetadataRecord): Promise<void> {
    const db = await this.db()
    await db.put(METADATA_STORE, metadata)
  }

  async getVaultMetadata(vaultId: string): Promise<VaultMetadataRecord | null> {
    const db = await this.db()
    const result = await db.get(METADATA_STORE, vaultId)
    return result ? normalizeMetadata(result) : null
  }

  /**
   * Unconditional overwrite, with no outbox entry. Every record must have a lineage row, so a
   * row is created as `native` only if none exists. An existing row is never changed here.
   */
  async saveRecord(envelope: EncryptedRecordEnvelope): Promise<void> {
    const db = await this.db()
    const tx = db.transaction([RECORDS_STORE, LINEAGE_STORE], 'readwrite')
    await tx.objectStore(RECORDS_STORE).put(envelope)
    const lineage = tx.objectStore(LINEAGE_STORE)
    if ((await lineage.get([envelope.vaultId, envelope.id])) === undefined) {
      await lineage.put(freshLineage(envelope.vaultId, envelope.id, 'native', envelope.updatedAt))
    }
    await tx.done
  }

  async saveRecordIfVersionMatches(
    envelope: EncryptedRecordEnvelope,
    expectedCurrentVersion: number | null,
  ): Promise<boolean> {
    const db = await this.db()
    const tx = db.transaction([RECORDS_STORE, OUTBOX_STORE, TOMBSTONES_STORE, LINEAGE_STORE], 'readwrite')
    const recordsStore = tx.objectStore(RECORDS_STORE)
    const current = await recordsStore.get([envelope.vaultId, envelope.id])
    const currentVersion = current ? current.version : null
    if (currentVersion !== expectedCurrentVersion) {
      await tx.done
      return false
    }

    return runTransaction(tx, async () => {
      const lineageStore = tx.objectStore(LINEAGE_STORE)
      const prior = await lineageStore.get([envelope.vaultId, envelope.id])
      let enqueue: boolean
      if (expectedCurrentVersion === null) {
        const created = lineageForCreate(prior, envelope.vaultId, envelope.id, envelope.updatedAt)
        await lineageStore.put(created.row)
        enqueue = created.enqueue
      } else {
        enqueue = enqueuesOnUpdate(requireLineage(prior, envelope.id))
      }
      await recordsStore.put(envelope)
      await tx.objectStore(TOMBSTONES_STORE).delete([envelope.vaultId, envelope.id])
      if (!enqueue) return true
      const outbox = tx.objectStore(OUTBOX_STORE)
      // add (not put) so an existing operation ID is never silently replaced.
      await outbox.add({
        operationId: `upsert:${envelope.vaultId}:${envelope.id}:${envelope.version}`,
        vaultId: envelope.vaultId,
        recordId: envelope.id,
        kind: 'upsert',
        recordVersion: envelope.version,
        enqueueSeq: await nextEnqueueSeq(outbox),
        state: 'pending',
        createdAtMs: envelope.createdAt,
        updatedAtMs: envelope.updatedAt,
        deletedAtMs: null,
        ciphertext: normalizeBytes(envelope.ciphertext),
        attemptCount: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        lastError: null,
        reviewReason: null,
      })
      return true
    })
  }

  async getRecord(vaultId: string, recordId: string): Promise<EncryptedRecordEnvelope | null> {
    const db = await this.db()
    const result = await db.get(RECORDS_STORE, [vaultId, recordId])
    return result ? normalizeEnvelope(result) : null
  }

  async listRecords(vaultId: string): Promise<EncryptedRecordEnvelope[]> {
    const db = await this.db()
    const results = await db.getAllFromIndex(RECORDS_STORE, RECORDS_BY_VAULT_INDEX, vaultId)
    return results.map(normalizeEnvelope)
  }

  async deleteRecord(
    vaultId: string,
    recordId: string,
    expectedVersion: number,
    deletedAt: number,
  ): Promise<boolean> {
    const db = await this.db()
    const tx = db.transaction([RECORDS_STORE, OUTBOX_STORE, TOMBSTONES_STORE, LINEAGE_STORE], 'readwrite')
    const recordsStore = tx.objectStore(RECORDS_STORE)
    const existing = await recordsStore.get([vaultId, recordId])
    if (!existing || existing.version !== expectedVersion) {
      await tx.done
      return false
    }

    return runTransaction(tx, async () => {
      const prior = await tx.objectStore(LINEAGE_STORE).get([vaultId, recordId])
      if (prior?.state === 'publishing') {
        throw new Error('A record in an active publication epoch cannot be deleted until the epoch resolves')
      }
      await recordsStore.delete([vaultId, recordId])
      await tx.objectStore(TOMBSTONES_STORE).put({
        vaultId,
        recordId,
        recordVersion: existing.version,
        deletedAt,
      })
      // A local-only record is not enqueued. Its deletion is durable as the tombstone
      // alone. If verification later finds the server holds the ID, the record is marked
      // as diverged and the local deletion is kept for resolution, never sent silently.
      if (!enqueuesOnUpdate(requireLineage(prior, recordId))) {
        // A deleted candidate is no longer a live record the server is known not to hold. It
        // returns to unverified, so only a new complete pass can grant it again. This write is
        // in the same transaction as the tombstone above.
        if (prior?.state === 'candidate') {
          await tx.objectStore(LINEAGE_STORE).put({ ...prior, state: 'unverified', verifiedPass: null, updatedAt: deletedAt })
        }
        return true
      }
      const outbox = tx.objectStore(OUTBOX_STORE);
      await outbox.add({
        operationId: `delete:${vaultId}:${recordId}:${existing.version}`,
        vaultId,
        recordId,
        kind: 'delete',
        recordVersion: existing.version,
        enqueueSeq: await nextEnqueueSeq(outbox),
        state: 'pending',
        createdAtMs: null,
        updatedAtMs: null,
        deletedAtMs: deletedAt,
        ciphertext: null,
        attemptCount: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        lastError: null,
        reviewReason: null,
      })
      return true
    })
  }

  /** Reports lineage problems for one vault. An empty list means the local lineage is consistent. Read-only. */
  async checkLineageConsistency(vaultId: string): Promise<string[]> {
    const db = await this.db()
    return lineageProblems({
      records: await db.getAllFromIndex(RECORDS_STORE, RECORDS_BY_VAULT_INDEX, vaultId),
      tombstones: (await db.getAll(TOMBSTONES_STORE)).filter((row) => row.vaultId === vaultId),
      outboxRows: await db.getAllFromIndex(OUTBOX_STORE, OUTBOX_BY_VAULT_INDEX, vaultId),
      lineageRows: (await db.getAll(LINEAGE_STORE)).filter((row) => row.vaultId === vaultId),
    })
  }

  /** The vault's verification pass state, or null when no pass has been started. */
  async getVerificationState(vaultId: string): Promise<VerificationPassState | null> {
    const db = await this.db()
    return (await db.get(CHECKPOINT_STORE, vaultId))?.verification ?? null
  }

  /**
   * Starts a verification pass from sequence zero. An active pass is returned unchanged, so a
   * start never restarts a pass in progress. Refused while lineage is inconsistent. Every
   * check and the start commit in one transaction.
   */
  async startVerificationPass(vaultId: string, now: number): Promise<VerificationPassState> {
    const db = await this.db()
    const tx = db.transaction(
      [CHECKPOINT_STORE, RECORDS_STORE, TOMBSTONES_STORE, OUTBOX_STORE, LINEAGE_STORE],
      'readwrite',
    )
    return runTransaction(tx, async () => {
      const checkpoints = tx.objectStore(CHECKPOINT_STORE)
      const previous = await checkpoints.get(vaultId)
      const active = previous?.verification
      if (active && (active.status === 'running' || active.status === 'incomplete')) return active

      const problems = lineageProblems({
        records: await tx.objectStore(RECORDS_STORE).index(RECORDS_BY_VAULT_INDEX).getAll(vaultId),
        tombstones: (await tx.objectStore(TOMBSTONES_STORE).getAll()).filter((row) => row.vaultId === vaultId),
        outboxRows: await tx.objectStore(OUTBOX_STORE).index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId),
        lineageRows: (await tx.objectStore(LINEAGE_STORE).getAll()).filter((row) => row.vaultId === vaultId),
      })
      if (problems.length > 0) throw new LineageInconsistentError(problems)

      const passId = Math.max(previous?.verification?.passId ?? 0, previous?.lastCompletedPassId ?? 0) + 1
      const verification: VerificationPassState = {
        passId,
        status: 'running',
        cursor: null,
        lastSeq: 0,
        endSeq: null,
        pages: 0,
        changes: 0,
        abortReason: null,
        startedAt: now,
      }
      await checkpoints.put({
        ...(previous ?? baseCheckpoint(vaultId, now)),
        verification,
        pullRetryAt: null,
        pullAttempts: 0,
        updatedAt: now,
      })
      return verification
    })
  }

  /**
   * Applies one verification page. Its changes, its cursor, its sequence, and its counts
   * commit in one transaction, so a crash leaves the pass exactly where its evidence stops.
   * On the final page the pass completes, and candidates are granted in the same transaction.
   * Refused unless `passId` is the active pass and the page is valid from its sequence.
   */
  async applyVerificationPage(
    vaultId: string,
    passId: number,
    page: SyncWirePullResponse,
    now: number,
  ): Promise<{ complete: boolean; lastSeq: number }> {
    const db = await this.db()
    const tx = db.transaction(
      [RECORDS_STORE, TOMBSTONES_STORE, OUTBOX_STORE, CONFLICTS_STORE, CHECKPOINT_STORE, LINEAGE_STORE],
      'readwrite',
    )
    const checkpoints = tx.objectStore(CHECKPOINT_STORE)
    const previous = await checkpoints.get(vaultId)
    const pass = previous?.verification
    if (!previous || !pass || pass.passId !== passId || (pass.status !== 'running' && pass.status !== 'incomplete')) {
      await tx.done
      throw new VerificationStateError(`Verification pass ${passId} is not active for this vault`)
    }
    const check = checkPullPage(page, pass.lastSeq)
    if (!check.ok) {
      await tx.done
      throw new SyncPageRejectedError(check.problems)
    }

    const stores: PullStores = {
      records: tx.objectStore(RECORDS_STORE),
      tombstones: tx.objectStore(TOMBSTONES_STORE),
      outbox: tx.objectStore(OUTBOX_STORE),
      conflicts: tx.objectStore(CONFLICTS_STORE),
      lineage: tx.objectStore(LINEAGE_STORE),
    }
    return runTransaction(tx, async () => {
      await applyPageChanges(stores, vaultId, page.changes, now)
      const complete = page.end_of_stream
      if (complete) await grantCandidates(stores, vaultId, passId, now)
      const verification: VerificationPassState = {
        ...pass,
        status: complete ? 'complete' : 'running',
        cursor: page.cursor,
        lastSeq: check.lastChangeSeq,
        endSeq: complete ? page.snapshot_seq : null,
        pages: pass.pages + 1,
        changes: pass.changes + page.changes.length,
      }
      await checkpoints.put({
        ...previous,
        verification,
        lastCompletedPassId: complete ? passId : (previous.lastCompletedPassId ?? null),
        pullRetryAt: null,
        pullAttempts: 0,
        updatedAt: now,
      })
      return { complete, lastSeq: check.lastChangeSeq }
    })
  }

  /** Marks a running or incomplete pass as incomplete, which keeps it paused and resumable. */
  async setVerificationIncomplete(vaultId: string, passId: number, now: number): Promise<boolean> {
    const db = await this.db()
    const tx = db.transaction(CHECKPOINT_STORE, 'readwrite')
    const store = tx.objectStore(CHECKPOINT_STORE)
    return runTransaction(tx, async () => {
      const previous = await store.get(vaultId)
      const pass = previous?.verification
      if (!previous || !pass || pass.passId !== passId || pass.status !== 'running') return false
      await store.put({ ...previous, verification: { ...pass, status: 'incomplete' }, updatedAt: now })
      return true
    })
  }

  /**
   * Aborts the active pass with a reason. Nothing is granted, and no local data is changed.
   * Evidence already recorded by earlier pages stays, because it is true. Publication stays
   * refused until a later pass completes.
   */
  async abortVerificationPass(vaultId: string, passId: number, reason: string, now: number): Promise<boolean> {
    const db = await this.db()
    const tx = db.transaction(CHECKPOINT_STORE, 'readwrite')
    const store = tx.objectStore(CHECKPOINT_STORE)
    return runTransaction(tx, async () => {
      const previous = await store.get(vaultId)
      const pass = previous?.verification
      if (!previous || !pass || pass.passId !== passId) return false
      if (pass.status !== 'running' && pass.status !== 'incomplete') return false
      await store.put({
        ...previous,
        verification: { ...pass, status: 'aborted', abortReason: reason },
        updatedAt: now,
      })
      return true
    })
  }

  /**
   * Builds the snapshot `confirmPublication` needs, for exactly the named candidate record
   * IDs, by reading each record's current version and hashing its ciphertext. A record ID
   * with no live record is silently omitted — the caller (the UI) is expected to be showing
   * the user a list built from `listLineageByState(vaultId, 'candidate')` moments earlier, so
   * an omission here means that record has already changed state; `confirmPublication` would
   * refuse it anyway, but the caller can compare the input and output lengths to notice this
   * before even attempting confirmation.
   */
  async buildPublicationSnapshot(
    vaultId: string,
    recordIds: readonly string[],
  ): Promise<PublicationCandidateSnapshotEntry[]> {
    const snapshot: PublicationCandidateSnapshotEntry[] = []
    for (const recordId of recordIds) {
      const record = await this.getRecord(vaultId, recordId)
      if (record === null) continue
      snapshot.push({ recordId, version: record.version, ciphertextDigestHex: await sha256HexDigest(record.ciphertext) })
    }
    return snapshot
  }

  /**
   * Confirms publication of exactly the candidates in `snapshot`. This method does no
   * network I/O — SyncCoordinator.confirmPublication runs the remote freshness probe first,
   * before calling here, and that ordering is the caller's responsibility, not this method's.
   *
   * There is no partial confirmation: either every candidate in the snapshot is still
   * eligible and all of them transition to `publishing` atomically, or the whole confirmation
   * is refused and nothing is written (publication-state-design.md §6/§7, D1, D2).
   *
   * Revalidation happens in two stages, for a reason specific to IndexedDB:
   * 1. Before any write transaction opens, every candidate's current record, lineage,
   *    tombstone, outbox, and conflict state is read, and the live record's ciphertext is
   *    hashed and compared against the snapshot's digest (checkPublicationEligibility in
   *    ./publicationEligibility.ts). Hashing is a non-IndexedDB async operation; an
   *    IndexedDB transaction that awaits one mid-flight risks going inactive before its
   *    next request, which would throw on every subsequent request in that transaction in a
   *    real browser (not every engine reproduces this under test, which is exactly why it
   *    must not be relied on to "happen to work"). So stage 1 deliberately holds no
   *    transaction open across the hash.
   * 2. The write transaction then re-reads each candidate's version, raw ciphertext bytes,
   *    lineage state, tombstone presence, outbox presence, and conflict presence —
   *    synchronous, IndexedDB-only comparisons that need no digest — and refuses with no
   *    writes if anything differs from stage 1. This closes the window stage 1's two
   *    non-transactional reads leave open to the time between stage 1 finishing and this
   *    transaction opening: at this layer, only another local write could land in that gap,
   *    never a network round trip.
   *
   * This local race is unrelated to, and does not close, the separate server-side race
   * between the freshness probe and the eventual push of the baseline operation this method
   * creates — a remote create landing in that later window is caught by the server's
   * existing collision response when the operation is sent, never by anything here or in
   * the probe (see docs/publication-state-design.md §13.2 and sync/freshness.ts; neither
   * this method nor the probe make the server and an IndexedDB transaction atomic).
   *
   * Renumbering to version 1 needs no re-encryption: the AEAD associated data binds the
   * vault ID, record ID, and format version, never the record version
   * (packages/shared/src/crypto/aad.ts), so the stored ciphertext is written back unchanged.
   */
  async confirmPublication(
    vaultId: string,
    snapshot: readonly PublicationCandidateSnapshotEntry[],
    now: number,
  ): Promise<PublicationConfirmationResult> {
    if (snapshot.length === 0) return { status: 'refused', reason: 'empty-snapshot' }
    const recordIds = snapshot.map((entry) => entry.recordId)
    if (new Set(recordIds).size !== recordIds.length) {
      return { status: 'refused', reason: 'duplicate-record-id' }
    }

    const db = await this.db()

    // Stage 1: no transaction held open across the digest computation below.
    const checkpointBefore = await db.get(CHECKPOINT_STORE, vaultId)
    if (isPaused(checkpointBefore)) return { status: 'refused', reason: 'verification-paused' }
    const lastCompletedPassId = checkpointBefore?.lastCompletedPassId ?? null
    if (lastCompletedPassId === null) return { status: 'refused', reason: 'no-completed-verification' }
    const activeEpoch = await db.getAllFromIndex(LINEAGE_STORE, LINEAGE_BY_VAULT_STATE_INDEX, [vaultId, 'publishing'])
    if (activeEpoch.length > 0) return { status: 'refused', reason: 'epoch-already-active' }

    const gathered = await gatherPublicationCandidates(db, vaultId, recordIds)
    const eligibilityStates = await toEligibilityStates(gathered)
    const eligibility = checkPublicationEligibility(snapshot, eligibilityStates, lastCompletedPassId)
    if (!eligibility.ok) {
      return { status: 'refused', reason: 'ineligible-candidates', ineligible: eligibility.ineligible }
    }

    // Stage 2: the atomic transaction. Every check below is IndexedDB-only.
    const tx = db.transaction(
      [CHECKPOINT_STORE, LINEAGE_STORE, RECORDS_STORE, OUTBOX_STORE, TOMBSTONES_STORE, CONFLICTS_STORE],
      'readwrite',
    )
    const checkpoints = tx.objectStore(CHECKPOINT_STORE)
    const lineageStore = tx.objectStore(LINEAGE_STORE)
    const recordsStore = tx.objectStore(RECORDS_STORE)
    const tombstonesStore = tx.objectStore(TOMBSTONES_STORE)
    const outboxStore = tx.objectStore(OUTBOX_STORE)
    const conflictsStore = tx.objectStore(CONFLICTS_STORE)

    return runTransaction<PublicationConfirmationResult>(tx, async () => {
      const checkpointNow = await checkpoints.get(vaultId)
      if (isPaused(checkpointNow) || (checkpointNow?.lastCompletedPassId ?? null) !== lastCompletedPassId) {
        return { status: 'refused', reason: 'changed-before-commit' }
      }
      const stillActive = await lineageStore.index(LINEAGE_BY_VAULT_STATE_INDEX).getAll([vaultId, 'publishing'])
      if (stillActive.length > 0) return { status: 'refused', reason: 'epoch-already-active' }

      const outboxIdsNow = new Set(
        (await outboxStore.index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId)).map((row) => row.recordId),
      )
      const unresolvedConflictIdsNow = new Set(
        (await conflictsStore.getAll())
          .filter((conflict) => conflict.vaultId === vaultId && conflict.status === 'unresolved')
          .map((conflict) => conflict.recordId),
      )

      for (const recordId of recordIds) {
        const observed = gathered.get(recordId)?.record
        const record = await recordsStore.get([vaultId, recordId])
        const lineageRow = await lineageStore.get([vaultId, recordId])
        const tombstone = await tombstonesStore.get([vaultId, recordId])
        const unchanged =
          observed !== null &&
          observed !== undefined &&
          record !== undefined &&
          record.version === observed.version &&
          bytesEqual(record.ciphertext, observed.ciphertext) &&
          tombstone === undefined &&
          lineageRow !== undefined &&
          lineageRow.state === 'candidate' &&
          lineageRow.verifiedPass === lastCompletedPassId &&
          !outboxIdsNow.has(recordId) &&
          !unresolvedConflictIdsNow.has(recordId)
        if (!unchanged) return { status: 'refused', reason: 'changed-before-commit' }
      }

      const epoch = (checkpointNow?.lastPublicationEpoch ?? 0) + 1
      for (const recordId of recordIds) {
        const record = await recordsStore.get([vaultId, recordId])
        const lineageRow = await lineageStore.get([vaultId, recordId])
        if (record === undefined || lineageRow === undefined) {
          // Unreachable given the re-check immediately above, inside this same transaction.
          // Failing loudly here is better than writing a partial epoch if it ever happened.
          throw new LineageInconsistentError([`publication-candidate-vanished:${recordId}`])
        }
        const originalVersion = record.version
        const renumbered: EncryptedRecordEnvelope = { ...record, version: 1 }
        await recordsStore.put(renumbered)
        await lineageStore.put({
          ...lineageRow,
          state: 'publishing',
          epoch,
          originalVersion,
          publishedVersion: 1,
          updatedAt: now,
        })
        await outboxStore.add({
          operationId: `upsert:${vaultId}:${recordId}:1`,
          vaultId,
          recordId,
          kind: 'upsert',
          recordVersion: 1,
          enqueueSeq: await nextEnqueueSeq(outboxStore),
          state: 'pending',
          createdAtMs: renumbered.createdAt,
          updatedAtMs: renumbered.updatedAt,
          deletedAtMs: null,
          ciphertext: normalizeBytes(renumbered.ciphertext),
          attemptCount: 0,
          lastAttemptAt: null,
          nextAttemptAt: null,
          lastError: null,
          reviewReason: null,
          origin: 'publication',
          publicationEpoch: epoch,
        })
      }
      await checkpoints.put({
        ...(checkpointNow ?? baseCheckpoint(vaultId, now)),
        lastPublicationEpoch: epoch,
        updatedAt: now,
      })
      return { status: 'confirmed', epoch, recordIds: [...recordIds] }
    })
  }

  /**
   * Cancels publication epoch `epoch` for `vaultId`. Per-row, not all-or-nothing: every
   * `publishing` lineage row tagged with this epoch is independently reverted to `candidate`
   * if its baseline operation was never attempted and nothing chains after it, or left exactly
   * as it is — still `publishing` — if it may already have reached the server or has a later
   * local operation depending on it. A possibly-attempted operation's identity (its stable
   * operation ID) is never discarded or regenerated here; it is left for the existing push/
   * pull machinery to reconcile through the server's own result or echo, exactly as any other
   * outbox operation is (publication-state-design.md §8.1).
   *
   * "Never attempted" means the baseline's outbox row is still `pending` with an attempt
   * count of zero. Every path that could have sent it — markInFlight, a crash recovered by
   * recoverInFlight, or a transient retryLater outcome — moves it out of that state (to
   * `inFlight`, or back to `pending` with the count incremented), so this check alone is
   * sufficient to tell "definitely never sent" from "may have reached the server" without any
   * separate bookkeeping.
   *
   * Idempotent: a repeated call with the same epoch number, including after a crash or
   * reload, finds only the rows still `publishing` for that epoch — rows already reverted or
   * already resolved by an acknowledgement or rejection are untouched — and produces the same
   * safe result. Calling this for an epoch that never existed, or that has already fully
   * resolved, is a harmless no-op with an empty `records` list, never a reason to throw.
   *
   * `publishBlocked` rows (a baseline the server rejected) are never touched here; resolving
   * them is a separate, not-yet-implemented step. An attempted `publishing` row is also left
   * exactly as it is, for the same reason: its eventual acknowledgement or rejection, whenever
   * it arrives, is what decides its lineage, not this method.
   */
  async cancelPublicationEpoch(
    vaultId: string,
    epoch: number,
    now: number,
  ): Promise<PublicationCancellationResult> {
    const db = await this.db()
    const tx = db.transaction([LINEAGE_STORE, RECORDS_STORE, OUTBOX_STORE], 'readwrite')
    const lineageStore = tx.objectStore(LINEAGE_STORE)
    const recordsStore = tx.objectStore(RECORDS_STORE)
    const outboxStore = tx.objectStore(OUTBOX_STORE)

    return runTransaction<PublicationCancellationResult>(tx, async () => {
      const publishingRows = (
        await lineageStore.index(LINEAGE_BY_VAULT_STATE_INDEX).getAll([vaultId, 'publishing'])
      ).filter((row) => row.epoch === epoch)
      if (publishingRows.length === 0) return { epoch, records: [] }

      const outboxRows = await outboxStore.index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId)
      const records: CancellationRecordOutcome[] = []

      for (const row of publishingRows) {
        const publishedVersion = row.publishedVersion ?? 1
        const baselineOperationId = `upsert:${vaultId}:${row.recordId}:${publishedVersion}`
        const siblings = outboxRows.filter((candidate) => candidate.recordId === row.recordId)
        const baseline = siblings.find((candidate) => candidate.operationId === baselineOperationId)
        const laterOps = siblings.filter((candidate) => candidate.operationId !== baselineOperationId)
        const record = await recordsStore.get([vaultId, row.recordId])

        const blocked = (reason: CancellationBlockedReason): CancellationRecordOutcome =>
          ({ recordId: row.recordId, outcome: 'left-publishing', reason })

        if (record === undefined) {
          records.push(blocked('record-missing'))
          continue
        }
        if (laterOps.length > 0) {
          records.push(blocked('has-later-operation'))
          continue
        }
        if (record.version !== publishedVersion) {
          records.push(blocked('version-changed'))
          continue
        }
        if (baseline === undefined) {
          records.push(blocked('baseline-missing'))
          continue
        }
        if (baseline.state !== 'pending' || baseline.attemptCount > 0) {
          records.push(blocked('attempted'))
          continue
        }

        // Never attempted, nothing chained on top, version unchanged: safe to revert. The
        // record's ciphertext is untouched — only its version and lineage move back.
        await outboxStore.delete(baseline.operationId)
        await recordsStore.put({ ...record, version: row.originalVersion ?? record.version })
        await lineageStore.put({
          ...row,
          state: 'candidate',
          epoch: null,
          originalVersion: null,
          publishedVersion: null,
          updatedAt: now,
        })
        records.push({ recordId: row.recordId, outcome: 'reverted' })
      }

      return { epoch, records }
    })
  }

  /**
   * Resolves conflict `conflictId` for `vaultId` by `strategy`. No cryptography happens
   * inside this method or its transaction: `keep-both` requires `duplicatedEnvelope` —
   * already decrypted and re-encrypted under a brand-new record ID by
   * VaultSession.reencryptUnderNewId, computed by the caller before this method is invoked.
   * Requiring that precomputed value here, rather than any ciphertext-bearing identifier,
   * keeps this method's own transaction free of any non-IndexedDB await (the same hazard
   * documented on confirmPublication) and keeps this storage layer from ever touching
   * plaintext or the vault key itself — that boundary belongs entirely to VaultSession.
   *
   * Everything is re-validated inside the one atomic transaction: the conflict must still
   * exist, the record's lineage must still be in a state this conflict's source implies —
   * for a push rejection, either `publishBlocked` (a publication-origin candidate the
   * rejection moved there) or `native` (an ordinary, already-synced record, which a push
   * rejection never moves out of `native` in the first place); for a pull divergence,
   * `remoteKnownDiverged` — the local side must still match exactly what the conflict
   * recorded (direct byte comparison — no digest is needed, since both sides are already in
   * storage), a pull conflict's remote side must not have been superseded by later evidence,
   * and no other outbox row may exist for the record. Any mismatch refuses with no writes at
   * all (see conflictResolutionPlan.ts's `isExpectedLineageState` for the full decision table).
   *
   * - `keep-local`: the rejected or superseded baseline, if any, is removed — it is
   *   terminal, so there is nothing further to reconcile through that specific operation ID.
   *   The local record is proposed to the server as an ordinary update (or delete, if the
   *   local side was a tombstone) based on the remote's known version; lineage returns to
   *   `native`. This is not a silent override: the server adjudicates the proposal exactly as
   *   it would any other edit, and can reject it again if the remote has moved on since.
   * - `keep-remote`: the local side is overwritten with the remote's own content (or
   *   tombstoned, if the remote side was itself a deletion) under the original record ID;
   *   lineage becomes `remoteKnown`, the same state an ordinary applied remote copy carries.
   * - `keep-both`: does everything `keep-remote` does to the original ID, and additionally
   *   writes `duplicatedEnvelope` as a brand-new, ordinary native record, which then syncs
   *   independently like any other new record.
   *
   * Resolving an already-resolved or nonexistent conflict is a safe, idempotent no-op.
   */
  async resolveConflict(
    vaultId: string,
    conflictId: string,
    strategy: ConflictResolutionStrategy,
    now: number,
    duplicatedEnvelope?: EncryptedRecordEnvelope,
  ): Promise<ConflictResolutionResult> {
    const db = await this.db()
    const tx = db.transaction(
      [CONFLICTS_STORE, LINEAGE_STORE, RECORDS_STORE, TOMBSTONES_STORE, OUTBOX_STORE],
      'readwrite',
    )
    const conflictsStore = tx.objectStore(CONFLICTS_STORE)
    const lineageStore = tx.objectStore(LINEAGE_STORE)
    const recordsStore = tx.objectStore(RECORDS_STORE)
    const tombstonesStore = tx.objectStore(TOMBSTONES_STORE)
    const outboxStore = tx.objectStore(OUTBOX_STORE)

    return runTransaction<ConflictResolutionResult>(tx, async () => {
      const conflict = await conflictsStore.get(conflictId)
      if (conflict === undefined || conflict.vaultId !== vaultId) {
        return { status: 'refused', reason: 'conflict-missing' }
      }
      const recordId = conflict.recordId
      const lineageRow = await lineageStore.get([vaultId, recordId])
      const liveRecord = await recordsStore.get([vaultId, recordId])
      const tombstone = await tombstonesStore.get([vaultId, recordId])
      const outboxRows = (await outboxStore.index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId))
        .filter((row) => row.recordId === recordId)
      const otherConflicts = (await conflictsStore.getAll())
        .filter((other) => other.vaultId === vaultId && other.recordId === recordId && other.conflictId !== conflictId)
      const rejectedBaseline = outboxRows.find((row) => row.state === 'rejected' || row.state === 'failed')
      const otherOps = conflict.source === 'push'
        ? outboxRows.filter((row) => row !== rejectedBaseline)
        : outboxRows

      const context: ConflictResolutionContext = {
        conflictSource: conflict.source,
        conflictLocalVersion: conflict.localVersion,
        conflictLocalCiphertext: conflict.localCiphertext,
        conflictRemoteVersion: conflict.remoteVersion,
        conflictRemoteCiphertext: conflict.remoteCiphertext,
        conflictRemoteDeletedAtMs: conflict.remoteDeletedAtMs,
        lineageState: lineageRow?.state ?? null,
        lineageRemoteVersion: lineageRow?.remoteVersion ?? null,
        liveRecord: liveRecord === undefined ? null : { version: liveRecord.version, ciphertext: normalizeBytes(liveRecord.ciphertext) },
        tombstoneVersion: tombstone?.recordVersion ?? null,
        hasOtherOutboxRows: otherOps.length > 0,
        otherConflictMaxRemoteVersion: otherConflicts.reduce<number | null>(
          (max, other) => other.remoteVersion === null ? max : max === null ? other.remoteVersion : Math.max(max, other.remoteVersion),
          null,
        ),
      }
      const decision = planConflictResolution(strategy, context)
      if (!decision.ok) {
        // decision.reason is always set when ok is false; this is just TypeScript's own
        // narrowing limit on a discriminated-by-value-not-by-tag union.
        return { status: 'refused', reason: decision.reason as NonNullable<typeof decision.reason> }
      }
      if (strategy === 'keep-both' && duplicatedEnvelope === undefined) {
        throw new Error('resolveConflict: keep-both requires a precomputed duplicatedEnvelope')
      }
      if (duplicatedEnvelope !== undefined && decision.needsDuplicate) {
        // The duplicate must be a brand-new record in this vault: put() would otherwise
        // silently overwrite an existing record or write into another vault.
        if (
          duplicatedEnvelope.vaultId !== vaultId ||
          duplicatedEnvelope.id === recordId ||
          (await recordsStore.get([vaultId, duplicatedEnvelope.id])) !== undefined ||
          (await tombstonesStore.get([vaultId, duplicatedEnvelope.id])) !== undefined
        ) {
          throw new Error('resolveConflict: keep-both duplicate must be a new record in the same vault')
        }
      }

      // The baseline is terminal either way: it already told us everything it ever will.
      if (rejectedBaseline !== undefined) {
        await outboxStore.delete(rejectedBaseline.operationId)
      }

      if (decision.mirrorPlan !== undefined) {
        const { remoteVersion, remoteDeletedAtMs, remoteCiphertext } = decision.mirrorPlan
        if (remoteDeletedAtMs !== null) {
          if (liveRecord !== undefined) await recordsStore.delete([vaultId, recordId])
          await tombstonesStore.put({ vaultId, recordId, recordVersion: remoteVersion, deletedAt: remoteDeletedAtMs })
        } else {
          if (remoteCiphertext === null) {
            throw new LineageInconsistentError([`conflict-missing-remote-ciphertext:${recordId}`])
          }
          await recordsStore.put({
            id: recordId, vaultId, version: remoteVersion,
            createdAt: liveRecord?.createdAt ?? now, updatedAt: now,
            ciphertext: normalizeBytes(remoteCiphertext),
          })
          await tombstonesStore.delete([vaultId, recordId])
        }
        await lineageStore.put({
          ...(lineageRow as RecordLineageRow),
          state: 'remoteKnown', epoch: null, originalVersion: null, publishedVersion: null, updatedAt: now,
        })
      } else if (decision.localPlan !== undefined) {
        if (decision.localPlan.action === 'enqueue-local-update') {
          const updated = { ...(liveRecord as EncryptedRecordEnvelope), version: decision.localPlan.newVersion }
          await recordsStore.put(updated)
          await outboxStore.add({
            operationId: `upsert:${vaultId}:${recordId}:${updated.version}`,
            vaultId, recordId, kind: 'upsert', recordVersion: updated.version,
            enqueueSeq: await nextEnqueueSeq(outboxStore), state: 'pending',
            createdAtMs: updated.createdAt, updatedAtMs: now, deletedAtMs: null,
            ciphertext: normalizeBytes(updated.ciphertext),
            attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null, lastError: null, reviewReason: null,
          })
        } else {
          const baseVersion = decision.localPlan.baseVersion
          await outboxStore.add({
            operationId: `delete:${vaultId}:${recordId}:${baseVersion}`,
            vaultId, recordId, kind: 'delete', recordVersion: baseVersion,
            enqueueSeq: await nextEnqueueSeq(outboxStore), state: 'pending',
            createdAtMs: null, updatedAtMs: null, deletedAtMs: now, ciphertext: null,
            attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null, lastError: null, reviewReason: null,
          })
        }
        await lineageStore.put({
          ...(lineageRow as RecordLineageRow),
          state: 'native', epoch: null, originalVersion: null, publishedVersion: null, updatedAt: now,
        })
      }

      let newRecordId: string | undefined
      if (decision.needsDuplicate && duplicatedEnvelope !== undefined) {
        newRecordId = duplicatedEnvelope.id
        await recordsStore.put(duplicatedEnvelope)
        await lineageStore.put(freshLineage(vaultId, newRecordId, 'native', now))
        await outboxStore.add({
          operationId: `upsert:${vaultId}:${newRecordId}:1`,
          vaultId, recordId: newRecordId, kind: 'upsert', recordVersion: 1,
          enqueueSeq: await nextEnqueueSeq(outboxStore), state: 'pending',
          createdAtMs: duplicatedEnvelope.createdAt, updatedAtMs: duplicatedEnvelope.updatedAt, deletedAtMs: null,
          ciphertext: normalizeBytes(duplicatedEnvelope.ciphertext),
          attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null, lastError: null, reviewReason: null,
        })
      }

      await conflictsStore.delete(conflictId)
      // A push conflict on a native-family record can leave an orphaned pull conflict behind
      // (an unrelated remote change arrived while the push conflict was pending). Once this
      // resolution has dealt with remote evidence at least as new, that pull conflict is
      // superseded and would otherwise be permanently unresolvable (its lineage is not
      // remoteKnownDiverged). Only pull conflicts with remote evidence not newer than the
      // resolved one are removed; newer ones are kept, never discarded.
      if (conflict.source === 'push' && conflict.remoteVersion !== null) {
        for (const other of otherConflicts) {
          if (other.source === 'pull' && other.remoteVersion !== null && other.remoteVersion <= conflict.remoteVersion) {
            await conflictsStore.delete(other.conflictId)
          }
        }
      }
      return newRecordId === undefined
        ? { status: 'resolved', recordId }
        : { status: 'resolved', recordId, newRecordId }
    })
  }

  /**
   * Publication lineage for one record, or null when none is recorded. A null result for a
   * live record is an inconsistency, reported by checkLineageConsistency.
   */
  async getLineage(vaultId: string, recordId: string): Promise<RecordLineageRow | null> {
    const db = await this.db()
    return (await db.get(LINEAGE_STORE, [vaultId, recordId])) ?? null
  }

  /**
   * Lineage rows for one vault in a given state, through the byVaultState index. Used to
   * surface local-only, diverged, and blocked records for review.
   */
  async listLineageByState(vaultId: string, state: RecordLineageState): Promise<RecordLineageRow[]> {
    const db = await this.db()
    return db.getAllFromIndex(LINEAGE_STORE, LINEAGE_BY_VAULT_STATE_INDEX, [vaultId, state])
  }

  /** Every outbox row, in enqueue order. Includes held and rejected rows for review. */
  async getOutboxOperations(): Promise<StoredOutboxRow[]> {
    const db = await this.db()
    return sortRows((await db.getAll(OUTBOX_STORE)).map(normalizeRow))
  }

  /** Outbox rows for one vault in deterministic enqueue order. */
  async listOutboxEntries(vaultId: string): Promise<StoredOutboxRow[]> {
    const db = await this.db()
    const rows = await db.getAllFromIndex(OUTBOX_STORE, OUTBOX_BY_VAULT_INDEX, vaultId)
    return sortRows(rows.map(normalizeRow))
  }

  /**
   * Plans the next push for a vault. Only the pure planner decides batch shape. When
   * `now` is given, a record whose earliest operation is still backing off is withheld
   * entirely, so the planner cannot promote a later operation for it to head.
   */
  async planPush(vaultId: string, limits?: PushLimits, now?: number): Promise<PushPlan> {
    // listOutboxEntries returns rows in enqueue order, and the planner re-sorts deterministically.
    const rows = await this.listOutboxEntries(vaultId)
    return planPushBatches(now === undefined ? rows : withoutBackingOffRecords(rows, now), limits)
  }

  /**
   * Returns the given operations to pending after a transient failure, keeping their IDs.
   * The retry time is persisted on each row. Used when a batch is not confirmed.
   */
  async releaseInFlight(
    vaultId: string,
    operationIds: readonly string[],
    reason: string,
    retryAt?: RetryTimeFn,
  ): Promise<void> {
    const db = await this.db()
    const tx = db.transaction(OUTBOX_STORE, 'readwrite')
    const outbox = tx.objectStore(OUTBOX_STORE)
    await runTransaction(tx, async () => {
      for (const operationId of operationIds) {
        const row = await requireRow(outbox, vaultId, operationId)
        await outbox.put({
          ...row,
          state: advance(row.state, { type: 'retryLater' }),
          attemptCount: row.attemptCount + 1,
          nextAttemptAt: retryAt ? retryAt(row.attemptCount) : null,
          lastError: reason,
        })
      }
    })
  }

  /**
   * Records a transient pull failure. A null `retryAt` clears the schedule, which is
   * used after a successful pull. The checkpoint is created if it does not exist yet.
   */
  async setPullRetry(vaultId: string, retryAt: number | null, now: number): Promise<void> {
    const db = await this.db()
    const tx = db.transaction(CHECKPOINT_STORE, 'readwrite')
    const store = tx.objectStore(CHECKPOINT_STORE)
    await runTransaction(tx, async () => {
      const existing: SyncCheckpoint = (await store.get(vaultId)) ?? {
        vaultId,
        formatVersion: 1,
        lastSuccessfulSyncAt: null,
        remoteCursor: null,
        lastChangeSeq: 0,
        updatedAt: now,
      }
      await store.put({
        ...existing,
        pullRetryAt: retryAt,
        pullAttempts: retryAt === null ? 0 : (existing.pullAttempts ?? 0) + 1,
        updatedAt: now,
      })
    })
  }

  /** Quarantined legacy rows, kept verbatim for review. Never sent to the server. */
  async getQuarantinedOutbox(): Promise<QuarantinedOutboxRow[]> {
    const db = await this.db()
    return db.getAll(QUARANTINE_STORE)
  }

  /**
   * Moves the named operations to inFlight in one transaction, before any
   * request is sent. If the app stops before results arrive, recoverInFlight
   * returns them to pending. The same operation ID is then safe to resend.
   */
  async markInFlight(vaultId: string, operationIds: readonly string[]): Promise<void> {
    const db = await this.db()
    const tx = db.transaction([OUTBOX_STORE, CHECKPOINT_STORE], 'readwrite')
    const outbox = tx.objectStore(OUTBOX_STORE)
    await runTransaction(tx, async () => {
      // Nothing is sent while a verification pass is incomplete. Checked in this transaction.
      if (isPaused(await tx.objectStore(CHECKPOINT_STORE).get(vaultId))) {
        throw new VerificationPausedError(vaultId)
      }
      for (const operationId of operationIds) {
        const row = await requireRow(outbox, vaultId, operationId)
        // Head-of-record is enforced here, not only by the planner. Any surviving
        // earlier operation for the record blocks this one, whatever its state.
        // Acknowledged rows are deleted, so their presence means unresolved.
        // Checked per operation, so a batch that names a later operation before its
        // predecessor aborts as a whole.
        const siblings = await outbox.index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId)
        if (siblings.some((sibling) => precedes(sibling, row))) {
          throw new OutboxHeadViolationError(operationId)
        }
        // A sent operation is no longer waiting for a retry time.
        await outbox.put({ ...row, state: advance(row.state, { type: 'send' }), nextAttemptAt: null })
      }
    })
  }

  /** Returns operations left inFlight by an interrupted session to pending. Returns how many moved. */
  async recoverInFlight(vaultId: string): Promise<number> {
    const db = await this.db()
    const tx = db.transaction(OUTBOX_STORE, 'readwrite')
    const outbox = tx.objectStore(OUTBOX_STORE)
    return runTransaction(tx, async () => {
      const rows = await outbox.index(OUTBOX_BY_VAULT_INDEX).getAll(vaultId)
      let recovered = 0
      for (const row of rows) {
        if (row.state !== 'inFlight') continue
        await outbox.put({
          ...row,
          state: advance(row.state, { type: 'retryLater' }),
          // The batch was sent before the interruption, so this counts as an attempt. The
          // pull decision relies on that to tell a lost response from an unsent operation.
          attemptCount: row.attemptCount + 1,
          lastError: 'interrupted-before-result',
        })
        recovered += 1
      }
      return recovered
    })
  }

  /**
   * Applies per-operation push outcomes in one transaction. An acknowledged
   * operation is removed. A rejection or permanent failure is stored, and its
   * later operations for the same record are held. A rejection also stores an
   * encrypted conflict. Any invalid outcome rolls back the whole batch.
   */
  async applyPushOutcomes(
    vaultId: string,
    outcomes: readonly ReductionOutcome[],
    detectedAt: number,
    retryAt?: RetryTimeFn,
  ): Promise<void> {
    const db = await this.db()
    const tx = db.transaction([OUTBOX_STORE, CONFLICTS_STORE, LINEAGE_STORE], 'readwrite')
    const outbox = tx.objectStore(OUTBOX_STORE)
    const conflicts = tx.objectStore(CONFLICTS_STORE)
    const lineage = tx.objectStore(LINEAGE_STORE)
    await runTransaction(tx, async () => {
      for (const outcome of outcomes) {
        const row = await requireRow(outbox, vaultId, outcome.operationId)
        switch (outcome.action) {
          case 'acknowledge':
            nextOutboxState(row.state, { type: 'acknowledge' })
            await applyPublicationOutcome(lineage, row, 'published', detectedAt)
            await outbox.delete(row.operationId)
            break
          case 'retryLater':
            await outbox.put({
              ...row,
              state: advance(row.state, { type: 'retryLater' }),
              attemptCount: row.attemptCount + 1,
              nextAttemptAt: retryAt ? retryAt(row.attemptCount) : null,
              lastError: outcome.reason,
            })
            break
          case 'fail':
            await outbox.put({
              ...row,
              state: advance(row.state, { type: 'fail' }),
              reviewReason: outcome.reason,
              lastError: outcome.reason,
            })
            await applyPublicationOutcome(lineage, row, 'publishBlocked', detectedAt)
            await holdDependents(outbox, row)
            break
          case 'reject': {
            await outbox.put({
              ...row,
              state: advance(row.state, { type: 'reject' }),
              reviewReason: outcome.reason,
              lastError: outcome.reason,
            })
            const remote = outcome.remote
            await addConflictIfAbsent(conflicts, {
              conflictId: `push:${row.operationId}`,
              vaultId,
              recordId: row.recordId,
              localVersion: row.recordVersion,
              remoteVersion: remote.recordVersion,
              detectedAt,
              status: 'unresolved',
              source: 'push',
              reason: outcome.reason,
              localCiphertext: row.ciphertext === null ? null : normalizeBytes(row.ciphertext),
              remoteCiphertext: remote.ciphertextB64 === null ? null : decodeCiphertext(remote.ciphertextB64),
              remoteDeletedAtMs: remote.deletedAtMs,
            })
            await applyPublicationOutcome(lineage, row, 'publishBlocked', detectedAt)
            await holdDependents(outbox, row)
            break
          }
        }
      }
    })
  }

  /**
   * Applies one pull page atomically: the page is validated first, then each
   * change is applied, held as a conflict, or skipped, and finally the
   * checkpoint advances. A malformed change rolls back the whole page, so the
   * cursor never moves past changes that were not applied. Returns the new
   * lastChangeSeq.
   */
  async applyPullPage(vaultId: string, page: SyncWirePullResponse, now: number): Promise<number> {
    const db = await this.db()
    const tx = db.transaction(
      [RECORDS_STORE, TOMBSTONES_STORE, OUTBOX_STORE, CONFLICTS_STORE, CHECKPOINT_STORE, LINEAGE_STORE],
      'readwrite',
    )
    const checkpoints = tx.objectStore(CHECKPOINT_STORE)
    const previous = await checkpoints.get(vaultId)
    if (isPaused(previous)) {
      await tx.done
      throw new VerificationPausedError(vaultId)
    }
    const check = checkPullPage(page, previous?.lastChangeSeq ?? 0)
    if (!check.ok) {
      await tx.done
      throw new SyncPageRejectedError(check.problems)
    }

    const stores: PullStores = {
      records: tx.objectStore(RECORDS_STORE),
      tombstones: tx.objectStore(TOMBSTONES_STORE),
      outbox: tx.objectStore(OUTBOX_STORE),
      conflicts: tx.objectStore(CONFLICTS_STORE),
      lineage: tx.objectStore(LINEAGE_STORE),
    }
    await runTransaction(tx, async () => {
      await applyPageChanges(stores, vaultId, page.changes, now)
      await checkpoints.put({
        // Carry forward fields this write does not own, such as the pull retry schedule.
        ...previous,
        vaultId,
        formatVersion: 1,
        lastSuccessfulSyncAt: page.end_of_stream ? now : (previous?.lastSuccessfulSyncAt ?? null),
        remoteCursor: page.cursor,
        lastChangeSeq: check.lastChangeSeq,
        updatedAt: now,
      })
    })
    return check.lastChangeSeq
  }

  /**
   * Clears the pull position so the next pull starts from the beginning. Replayed
   * changes are harmless because pull decisions skip already-applied versions.
   * Pending outbox operations and conflicts are left untouched.
   */
  async resetCursor(vaultId: string, now: number): Promise<void> {
    const db = await this.db()
    const tx = db.transaction(CHECKPOINT_STORE, 'readwrite')
    const existing: SyncCheckpoint = (await tx.store.get(vaultId)) ?? {
      vaultId,
      formatVersion: 1,
      lastSuccessfulSyncAt: null,
      remoteCursor: null,
      lastChangeSeq: 0,
      updatedAt: now,
    }
    await runTransaction(tx, async () => {
      await tx.store.put({ ...existing, remoteCursor: null, lastChangeSeq: 0, updatedAt: now })
    })
  }

  async getSyncCheckpoint(vaultId: string): Promise<SyncCheckpoint | null> {
    const db = await this.db()
    return (await db.get(CHECKPOINT_STORE, vaultId)) ?? null
  }

  async getConflictRecords(): Promise<ConflictRecord[]> {
    const db = await this.db()
    return db.getAll(CONFLICTS_STORE)
  }

  /** One conflict by ID, or null if it does not exist (already resolved, or never recorded). */
  async getConflict(vaultId: string, conflictId: string): Promise<ConflictRecord | null> {
    const db = await this.db()
    const conflict = await db.get(CONFLICTS_STORE, conflictId)
    return conflict !== undefined && conflict.vaultId === vaultId ? conflict : null
  }

  async getTombstones(vaultId: string): Promise<RecordTombstone[]> {
    const db = await this.db()
    const all = await db.getAll(TOMBSTONES_STORE)
    return all.filter((tombstone) => tombstone.vaultId === vaultId)
  }
}
