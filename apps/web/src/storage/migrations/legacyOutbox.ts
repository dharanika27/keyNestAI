import { deleteOperationId, upsertOperationId, type SyncOutboxState } from '@keynest/shared'
import type { StoredOutboxRow } from '../schema'

/**
 * Pure conversion of V2 outbox rows into V3 rows. No IndexedDB access happens
 * here, so every rule can be tested directly. Rows are never discarded:
 * malformed rows are reported for quarantine, and well-formed rows whose
 * record history is inconsistent are kept but held for review.
 */

export function recordKey(vaultId: string, recordId: string): string {
  return `${vaultId}\u0000${recordId}`
}

/** Current local state of records, keyed by recordKey(). */
export interface CurrentRecordState {
  liveVersions: ReadonlyMap<string, number>
  tombstoneVersions: ReadonlyMap<string, number>
}

export interface QuarantinedLegacyRow {
  /** Position of the row in the array passed to migrateLegacyOutbox. */
  index: number
  reason: string
}

export interface LegacyOutboxMigration {
  rows: StoredOutboxRow[]
  quarantined: QuarantinedLegacyRow[]
}

interface LegacyEnvelope {
  ciphertext: Uint8Array
  createdAt: number
  updatedAt: number
}

interface LegacyOperation {
  index: number
  operationId: string
  vaultId: string
  recordId: string
  kind: 'upsert' | 'delete'
  recordVersion: number
  attemptCount: number
  createdAt: number
  lastAttemptAt: number | null
  nextAttemptAt: number | null
  lastError: string | null
  envelope: LegacyEnvelope | null
}

type ParseResult = { ok: true; operation: LegacyOperation } | { ok: false; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value)
}

/** Realm-safe byte-array check. Values read back from IndexedDB may come from another realm. */
function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array
    || (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]')
}

function parseLegacyRow(raw: unknown, index: number): ParseResult {
  const reject = (reason: string): ParseResult => ({ ok: false, reason })
  if (!isRecord(raw)) return reject('not-an-object')

  const {
    operationId, vaultId, recordId, kind, recordVersion, status, attemptCount,
    createdAt, lastAttemptAt, nextAttemptAt, lastError, envelope,
  } = raw

  if (typeof operationId !== 'string' || typeof vaultId !== 'string' || typeof recordId !== 'string') {
    return reject('invalid-identifiers')
  }
  if (kind !== 'upsert' && kind !== 'delete') return reject('invalid-kind')
  if (typeof recordVersion !== 'number' || !Number.isSafeInteger(recordVersion) || recordVersion < 1) {
    return reject('invalid-version')
  }
  if (status !== 'pending' && status !== 'retryable') return reject('invalid-status')
  if (typeof attemptCount !== 'number' || !Number.isSafeInteger(attemptCount) || attemptCount < 0) {
    return reject('invalid-attempt-count')
  }
  if (!isFiniteNumber(createdAt)) return reject('invalid-timestamp')
  if (!isNullableNumber(lastAttemptAt) || !isNullableNumber(nextAttemptAt)) return reject('invalid-retry-timestamp')
  if (lastError !== null && typeof lastError !== 'string') return reject('invalid-last-error')

  const version = recordVersion
  const expectedId = kind === 'upsert'
    ? upsertOperationId(vaultId, recordId, version)
    : deleteOperationId(vaultId, recordId, version)
  if (operationId !== expectedId) return reject('operation-id-mismatch')

  let parsedEnvelope: LegacyEnvelope | null = null
  if (kind === 'upsert') {
    if (
      !isRecord(envelope)
      || envelope.id !== recordId
      || envelope.vaultId !== vaultId
      || envelope.version !== version
      || !isBytes(envelope.ciphertext)
      || !isFiniteNumber(envelope.createdAt)
      || !isFiniteNumber(envelope.updatedAt)
    ) {
      return reject('invalid-envelope')
    }
    parsedEnvelope = {
      ciphertext: envelope.ciphertext,
      createdAt: envelope.createdAt,
      updatedAt: envelope.updatedAt,
    }
  } else if (envelope !== null) {
    return reject('delete-carries-envelope')
  }

  return {
    ok: true,
    operation: {
      index,
      operationId,
      vaultId,
      recordId,
      kind,
      recordVersion: version,
      attemptCount,
      createdAt,
      lastAttemptAt,
      nextAttemptAt,
      lastError,
      envelope: parsedEnvelope,
    },
  }
}

function compareOperations(a: LegacyOperation, b: LegacyOperation): number {
  if (a.recordVersion !== b.recordVersion) return a.recordVersion - b.recordVersion
  if (a.kind === b.kind) return 0
  // At the same version an upsert precedes its delete.
  return a.kind === 'upsert' ? -1 : 1
}

/**
 * Checks that one record's operations form a chain the server can accept.
 * Upserts must be versions 1..n with no gaps. At most one delete may follow,
 * at version n. The local record or tombstone must agree with that tail.
 * Returns null when the chain is consistent, otherwise the reason it is not.
 */
function chainProblem(operations: readonly LegacyOperation[], key: string, current: CurrentRecordState): string | null {
  const upserts = operations.filter((operation) => operation.kind === 'upsert')
  const deletes = operations.filter((operation) => operation.kind === 'delete')
  if (deletes.length > 1) return 'multiple-deletes'
  for (let position = 0; position < upserts.length; position++) {
    if (upserts[position]?.recordVersion !== position + 1) return 'upsert-chain-gap'
  }

  const finalVersion = upserts.length
  const live = current.liveVersions.get(key)
  const deletion = deletes[0]
  if (deletion !== undefined) {
    if (deletion.recordVersion !== finalVersion) return 'delete-not-at-chain-tail'
    if (live !== undefined) return 'record-live-after-delete'
    if (current.tombstoneVersions.get(key) !== finalVersion) return 'tombstone-mismatch'
    return null
  }
  if (live === undefined) return 'missing-local-record'
  if (live !== finalVersion) return 'record-version-mismatch'
  return null
}

function toRow(operation: LegacyOperation, enqueueSeq: number, problem: string | null): StoredOutboxRow {
  const state: SyncOutboxState = problem === null ? 'pending' : 'held'
  const envelope = operation.envelope
  const isUpsert = operation.kind === 'upsert'
  return {
    operationId: operation.operationId,
    vaultId: operation.vaultId,
    recordId: operation.recordId,
    kind: operation.kind,
    recordVersion: operation.recordVersion,
    enqueueSeq,
    state,
    createdAtMs: isUpsert && envelope !== null ? envelope.createdAt : null,
    updatedAtMs: isUpsert && envelope !== null ? envelope.updatedAt : null,
    deletedAtMs: isUpsert ? null : operation.createdAt,
    ciphertext: envelope !== null ? new Uint8Array(envelope.ciphertext) : null,
    attemptCount: operation.attemptCount,
    lastAttemptAt: operation.lastAttemptAt,
    nextAttemptAt: operation.nextAttemptAt,
    lastError: operation.lastError,
    reviewReason: problem,
  }
}

/**
 * Converts V2 outbox rows to V3 rows. Enqueue sequences are assigned per record
 * in version order, and records are ordered by their earliest creation time, so
 * the result is deterministic for a given input regardless of row order.
 */
export function migrateLegacyOutbox(rawRows: readonly unknown[], current: CurrentRecordState): LegacyOutboxMigration {
  const quarantined: QuarantinedLegacyRow[] = []
  const groups = new Map<string, LegacyOperation[]>()

  rawRows.forEach((raw, index) => {
    const parsed = parseLegacyRow(raw, index)
    if (!parsed.ok) {
      quarantined.push({ index, reason: parsed.reason })
      return
    }
    const key = recordKey(parsed.operation.vaultId, parsed.operation.recordId)
    const group = groups.get(key) ?? []
    group.push(parsed.operation)
    groups.set(key, group)
  })

  const ordered = [...groups.entries()]
    .map(([key, operations]) => ({
      key,
      operations: [...operations].sort(compareOperations),
      firstCreatedAt: Math.min(...operations.map((operation) => operation.createdAt)),
    }))
    .sort((a, b) => a.firstCreatedAt - b.firstCreatedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

  const rows: StoredOutboxRow[] = []
  let enqueueSeq = 0
  for (const group of ordered) {
    const problem = chainProblem(group.operations, group.key, current)
    for (const operation of group.operations) {
      enqueueSeq += 1
      rows.push(toRow(operation, enqueueSeq, problem))
    }
  }

  return { rows, quarantined }
}
