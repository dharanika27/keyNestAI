import { encodeUtf8 } from "../crypto/textEncoding.js";
import { encodeBase64 } from "./base64.js";
import { deriveBaseVersion, serverRecordVersion, type SyncOutboxEntry } from "./entry.js";
import {
  SYNC_MAX_CIPHERTEXT_BYTES,
  SYNC_MAX_OPERATIONS_PER_PUSH,
  SYNC_MAX_PUSH_BODY_BYTES,
  SYNC_MIN_CIPHERTEXT_BYTES,
} from "./limits.js";
import type { SyncWireOperation, SyncWirePushRequest } from "./wire.js";

export type InvalidOperationReason =
  | "invalid-operation-id"
  | "invalid-vault-id"
  | "invalid-record-id"
  | "invalid-version"
  | "missing-ciphertext"
  | "ciphertext-too-small"
  | "oversized-ciphertext"
  | "missing-timestamp"
  | "operation-exceeds-body-budget";

export interface InvalidOutboxEntry {
  entry: SyncOutboxEntry;
  reason: InvalidOperationReason;
}

export interface PlannedPushBatch {
  entries: SyncOutboxEntry[];
  request: SyncWirePushRequest;
  /** Exact UTF-8 length of JSON.stringify(request), which is the request body the client sends. */
  bodyBytes: number;
}

export interface PushPlan {
  batches: PlannedPushBatch[];
  /** Entries that cannot be sent. The caller moves them to `failed` with the reason. */
  invalid: InvalidOutboxEntry[];
}

export interface PushLimits {
  maxOperations: number;
  maxBodyBytes: number;
}

export const DEFAULT_PUSH_LIMITS: PushLimits = {
  maxOperations: SYNC_MAX_OPERATIONS_PER_PUSH,
  maxBodyBytes: SYNC_MAX_PUSH_BODY_BYTES,
};

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPERATION_ID_PRINTABLE = /^[\x21-\x7e]{1,512}$/;

/** Byte length of the request body for an empty batch: `{"operations":[]}`. */
const EMPTY_BODY_BYTES = encodeUtf8('{"operations":[]}').length;

/**
 * Deterministic order: enqueue sequence, then operation ID as a tie-break.
 * The planner never depends on wall-clock time or on storage iteration order.
 */
export function orderEntries(entries: readonly SyncOutboxEntry[]): SyncOutboxEntry[] {
  return [...entries].sort((a, b) => {
    if (a.enqueueSeq !== b.enqueueSeq) return a.enqueueSeq - b.enqueueSeq;
    return a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0;
  });
}

/** Reasons an entry cannot be sent, or null when it is valid. */
export function validateEntry(entry: SyncOutboxEntry): InvalidOperationReason | null {
  if (!OPERATION_ID_PRINTABLE.test(entry.operationId)) return "invalid-operation-id";
  if (!UUID_V4.test(entry.vaultId)) return "invalid-vault-id";
  if (!UUID_V4.test(entry.recordId)) return "invalid-record-id";
  if (!Number.isSafeInteger(entry.recordVersion) || entry.recordVersion < 1) return "invalid-version";

  if (entry.kind === "delete") {
    if (entry.deletedAtMs === null || !Number.isSafeInteger(entry.deletedAtMs) || entry.deletedAtMs < 0) {
      return "missing-timestamp";
    }
    return null;
  }

  if (entry.ciphertext === null) return "missing-ciphertext";
  if (entry.ciphertext.length < SYNC_MIN_CIPHERTEXT_BYTES) return "ciphertext-too-small";
  if (entry.ciphertext.length > SYNC_MAX_CIPHERTEXT_BYTES) return "oversized-ciphertext";
  if (
    entry.createdAtMs === null || entry.updatedAtMs === null ||
    !Number.isSafeInteger(entry.createdAtMs) || entry.createdAtMs < 0 ||
    !Number.isSafeInteger(entry.updatedAtMs) || entry.updatedAtMs < 0
  ) {
    return "missing-timestamp";
  }
  return null;
}

/** Converts a valid entry to its wire operation. Call only after validateEntry returns null. */
export function toWireOperation(entry: SyncOutboxEntry): SyncWireOperation {
  const baseVersion = deriveBaseVersion(entry.kind, entry.recordVersion);
  const recordVersion = serverRecordVersion(entry.kind, entry.recordVersion);
  if (entry.kind === "delete") {
    return {
      operation_id: entry.operationId,
      kind: "delete",
      record_id: entry.recordId,
      base_version: baseVersion ?? entry.recordVersion,
      record_version: recordVersion,
      deleted_at_ms: entry.deletedAtMs ?? 0,
    };
  }
  return {
    operation_id: entry.operationId,
    kind: "upsert",
    record_id: entry.recordId,
    base_version: baseVersion,
    record_version: recordVersion,
    format_version: 1,
    created_at_ms: entry.createdAtMs ?? 0,
    updated_at_ms: entry.updatedAtMs ?? 0,
    ciphertext_b64: encodeBase64(entry.ciphertext ?? new Uint8Array()),
  };
}

/** UTF-8 byte length of one operation as it appears inside the request body. */
function operationBodyBytes(operation: SyncWireOperation): number {
  return encodeUtf8(JSON.stringify(operation)).length;
}

/**
 * Body size of `{"operations":[…]}` from the per-operation sizes. A batch of
 * n operations is EMPTY_BODY_BYTES plus each operation plus (n − 1) separating commas.
 */
export function bodyBytesForSizes(operationSizes: readonly number[]): number {
  if (operationSizes.length === 0) return EMPTY_BODY_BYTES;
  const total = operationSizes.reduce((sum, size) => sum + size, 0);
  return EMPTY_BODY_BYTES + total + (operationSizes.length - 1);
}

/**
 * Plans push batches. Only the oldest entry of each record is eligible, so a
 * batch never contains two operations for the same record and a later edit
 * always waits for an earlier one. An eligible entry is one in `pending` state.
 * Entries that cannot be sent are reported, not silently dropped.
 */
export function planPushBatches(
  entries: readonly SyncOutboxEntry[],
  limits: PushLimits = DEFAULT_PUSH_LIMITS,
): PushPlan {
  const ordered = orderEntries(entries);
  const headsSeen = new Set<string>();
  const eligible: SyncOutboxEntry[] = [];

  for (const entry of ordered) {
    const recordKey = `${entry.vaultId}\u0000${entry.recordId}`;
    if (headsSeen.has(recordKey)) continue;
    headsSeen.add(recordKey);
    if (entry.state === "pending") eligible.push(entry);
  }

  const invalid: InvalidOutboxEntry[] = [];
  const batches: PlannedPushBatch[] = [];
  let current: { entries: SyncOutboxEntry[]; operations: SyncWireOperation[]; sizes: number[] } | null = null;

  const flush = () => {
    if (current === null || current.entries.length === 0) return;
    batches.push({
      entries: current.entries,
      request: { operations: current.operations },
      bodyBytes: bodyBytesForSizes(current.sizes),
    });
    current = null;
  };

  for (const entry of eligible) {
    const reason = validateEntry(entry);
    if (reason !== null) {
      invalid.push({ entry, reason });
      continue;
    }

    const operation = toWireOperation(entry);
    const size = operationBodyBytes(operation);
    if (bodyBytesForSizes([size]) > limits.maxBodyBytes) {
      invalid.push({ entry, reason: "operation-exceeds-body-budget" });
      continue;
    }

    if (current !== null) {
      const sizes: number[] = [...current.sizes, size];
      const fits =
        current.entries.length < limits.maxOperations &&
        bodyBytesForSizes(sizes) <= limits.maxBodyBytes;
      if (fits) {
        current.entries.push(entry);
        current.operations.push(operation);
        current.sizes.push(size);
        continue;
      }
      flush();
    }

    current = { entries: [entry], operations: [operation], sizes: [size] };
  }
  flush();

  return { batches, invalid };
}

/**
 * Operations whose record has a rejected or failed earlier operation must wait
 * for the conflict to be resolved. Returns the holds the caller should apply.
 */
export function planHolds(entries: readonly SyncOutboxEntry[]): string[] {
  const ordered = orderEntries(entries);
  const blockedRecords = new Set<string>();
  const holds: string[] = [];

  for (const entry of ordered) {
    const recordKey = `${entry.vaultId}\u0000${entry.recordId}`;
    if (blockedRecords.has(recordKey)) {
      if (entry.state === "pending") holds.push(entry.operationId);
      continue;
    }
    if (entry.state === "rejected" || entry.state === "failed") {
      blockedRecords.add(recordKey);
    }
  }
  return holds;
}
