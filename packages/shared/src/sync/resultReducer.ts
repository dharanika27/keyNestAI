import { serverRecordVersion, type SyncOutboxEntry } from "./entry.js";
import type { SyncWirePushResponse, SyncWirePushResult } from "./wire.js";

/** Remote canonical state reported with a rejection. Ciphertext is encrypted; it is kept, never decrypted. */
export interface RemoteCanonicalState {
  recordVersion: number | null;
  formatVersion: 1 | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  deletedAtMs: number | null;
  ciphertextB64: string | null;
}

export type ReductionOutcome =
  | { action: "acknowledge"; operationId: string; recordVersion: number; changeSeq: number }
  | { action: "reject"; operationId: string; reason: "conflict" | "not_found"; remote: RemoteCanonicalState }
  | { action: "retryLater"; operationId: string; reason: "no-result" }
  | {
      action: "fail";
      operationId: string;
      reason:
        | "result-mismatch"
        | "missing-change-seq"
        | "duplicate-result"
        | "request-rejected"
        | "operation-exceeds-body-budget"
        | "unexpected-status";
    };

export type ProtocolViolation =
  | { kind: "unknown-operation-id"; operationId: string }
  | { kind: "rejection-in-success-response"; operationId: string }
  | { kind: "no-rejection-in-conflict-response" };

export interface ReductionResult {
  outcomes: ReductionOutcome[];
  /** A non-empty list means the response contradicts the protocol. The caller must not apply any outcome. */
  violations: ProtocolViolation[];
}

/**
 * Reduces one push response to per-operation transitions. The batch-level HTTP
 * status is checked against the results but never decides an operation's fate.
 *
 * An operation is acknowledged only when its own result is a success status AND
 * the record version and change sequence confirm it. A missing result never
 * acknowledges anything; it is retried with the same operation ID.
 */
export function reducePushResults(
  inFlight: readonly SyncOutboxEntry[],
  response: SyncWirePushResponse,
  httpStatus: 200 | 409,
): ReductionResult {
  const violations: ProtocolViolation[] = [];
  const inFlightIds = new Set(inFlight.map((entry) => entry.operationId));

  const resultsById = new Map<string, SyncWirePushResult>();
  const duplicateIds = new Set<string>();
  for (const result of response.results) {
    if (!inFlightIds.has(result.operation_id)) {
      violations.push({ kind: "unknown-operation-id", operationId: result.operation_id });
      continue;
    }
    if (resultsById.has(result.operation_id)) {
      duplicateIds.add(result.operation_id);
      continue;
    }
    resultsById.set(result.operation_id, result);
  }

  const hasRejection = response.results.some((result) => result.status === "conflict" || result.status === "not_found");
  if (httpStatus === 200 && hasRejection) {
    for (const result of response.results) {
      if (result.status === "conflict" || result.status === "not_found") {
        violations.push({ kind: "rejection-in-success-response", operationId: result.operation_id });
      }
    }
  }
  if (httpStatus === 409 && !hasRejection) {
    violations.push({ kind: "no-rejection-in-conflict-response" });
  }

  const outcomes: ReductionOutcome[] = inFlight.map((entry): ReductionOutcome => {
    if (duplicateIds.has(entry.operationId)) {
      return { action: "fail", operationId: entry.operationId, reason: "duplicate-result" };
    }
    const result = resultsById.get(entry.operationId);
    if (result === undefined) {
      return { action: "retryLater", operationId: entry.operationId, reason: "no-result" };
    }

    if (result.status === "applied" || result.status === "already_applied") {
      if (result.record_version !== serverRecordVersion(entry.kind, entry.recordVersion)) {
        return { action: "fail", operationId: entry.operationId, reason: "result-mismatch" };
      }
      if (result.change_seq === null) {
        return { action: "fail", operationId: entry.operationId, reason: "missing-change-seq" };
      }
      return {
        action: "acknowledge",
        operationId: entry.operationId,
        recordVersion: result.record_version,
        changeSeq: result.change_seq,
      };
    }

    return {
      action: "reject",
      operationId: entry.operationId,
      reason: result.status,
      remote: {
        recordVersion: result.record_version,
        formatVersion: result.format_version,
        createdAtMs: result.created_at_ms,
        updatedAtMs: result.updated_at_ms,
        deletedAtMs: result.deleted_at_ms,
        ciphertextB64: result.ciphertext_b64,
      },
    };
  });

  return { outcomes, violations };
}
