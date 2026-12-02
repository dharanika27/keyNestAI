import type { SyncOperationKind } from "../vault/repository.js";
import { deriveBaseVersion, serverRecordVersion } from "./entry.js";
import type { SyncOutboxState } from "./outboxState.js";
import type { SyncWirePullChange } from "./wire.js";

/** The local copy of a record, as far as pull decisions need it. */
export interface LocalRecordView {
  version: number;
  tombstone: boolean;
}

/**
 * The fields the server must echo exactly for a local operation to be confirmed as ours.
 * `ciphertextB64` is the canonical padded base64 of the stored ciphertext, for upserts.
 * Nothing here is decrypted; these are the encrypted payload and the timestamps sent with it.
 */
export interface PendingOperationContent {
  ciphertextB64: string | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  deletedAtMs: number | null;
}

/** An unacknowledged local operation for the same record. */
export interface PendingLocalOperation {
  operationId: string;
  kind: SyncOperationKind;
  recordVersion: number;
  state: SyncOutboxState;
  /**
   * True once this device has sent the operation, either in flight or in an attempt that
   * ended without a result. A lost response leaves an attempted operation whose echo is a
   * genuine confirmation. An operation never sent is not confirmed by an identical echo.
   */
  attempted: boolean;
  content: PendingOperationContent;
}

export type PullDecision =
  | { action: "apply" }
  | { action: "skip"; reason: "already-current" | "stale-remote" }
  | { action: "acknowledgeOwn"; operationId: string }
  | {
      action: "conflict";
      reason:
        | "pending-local-operation"
        | "operation-id-version-mismatch"
        | "version-kind-mismatch"
        | "echo-content-mismatch"
        | "echo-after-terminal-state"
        | "acknowledged-unsent-operation";
    }
  | { action: "invalid"; reason: "malformed-change" };

export interface PullDecisionInput {
  change: SyncWirePullChange;
  /** Local copy of this record, or null when the record is unknown locally. */
  local: LocalRecordView | null;
  /** Unacknowledged local operations for this record only. */
  pending: readonly PendingLocalOperation[];
}

function isWellFormed(change: SyncWirePullChange): boolean {
  if (!Number.isSafeInteger(change.version) || change.version < 1) return false;
  if (change.kind === "delete") {
    return change.deleted_at_ms !== null && change.ciphertext_b64 === null;
  }
  return change.format_version === 1 && change.ciphertext_b64 !== null &&
    change.created_at_ms !== null && change.updated_at_ms !== null;
}

/**
 * Whether a server echo reproduces the operation's applicable fields: the base version
 * the operation was built on, and the encrypted payload and timestamps for an upsert, or
 * the deletion time for a delete. Every field is compared exactly. A mismatch means the
 * server holds different content under our operation ID.
 */
function echoMatchesContent(change: SyncWirePullChange, own: PendingLocalOperation): boolean {
  if (change.base_version !== deriveBaseVersion(own.kind, own.recordVersion)) return false;
  if (own.kind === "delete") return change.deleted_at_ms === own.content.deletedAtMs;
  return change.format_version === 1 &&
    change.ciphertext_b64 === own.content.ciphertextB64 &&
    change.created_at_ms === own.content.createdAtMs &&
    change.updated_at_ms === own.content.updatedAtMs;
}

/**
 * Decides what to do with one remote change, in the order the server delivered
 * it. The rules, in priority order:
 *
 * 1. A change carrying one of our own pending operation IDs is a candidate
 *    confirmation. It is acknowledged only when the version, kind, and all applicable
 *    content match, and this device has attempted the operation. Any mismatch is a
 *    conflict that keeps the local operation pending. Nothing is acknowledged silently
 *    and nothing is discarded.
 * 2. Any other unacknowledged local operation for the record means the local
 *    edit would be overwritten, so it is a conflict.
 * 3. An unknown local record accepts the change (upsert or delete).
 * 4. Otherwise the higher version wins. A lower version is stale. An equal version
 *    is a replay (skip), unless the kind differs, which is a conflict.
 *
 * Deletes never resurrect: a tombstone blocks any change at an equal or lower version.
 */
export function decidePullChange(input: PullDecisionInput): PullDecision {
  const { change, local, pending } = input;
  if (!isWellFormed(change)) return { action: "invalid", reason: "malformed-change" };

  const own = pending.find((operation) => operation.operationId === change.operation_id);
  if (own !== undefined) {
    // The server echoes the version it assigned (base + 1 for a delete), not the
    // version the local operation ID was built from. Compare against that.
    if (serverRecordVersion(own.kind, own.recordVersion) !== change.version || own.kind !== change.kind) {
      return { action: "conflict", reason: "operation-id-version-mismatch" };
    }
    // An operation ID is derived from vault, record, and version only. Another device
    // can produce the same ID with different content, so identity alone is not proof.
    if (!echoMatchesContent(change, own)) return { action: "conflict", reason: "echo-content-mismatch" };
    if (own.state === "rejected" || own.state === "failed") {
      return { action: "conflict", reason: "echo-after-terminal-state" };
    }
    if (!own.attempted && own.state !== "inFlight") {
      return { action: "conflict", reason: "acknowledged-unsent-operation" };
    }
    return { action: "acknowledgeOwn", operationId: own.operationId };
  }

  if (pending.length > 0) {
    // A remote change at or below every pending operation's base version is history the
    // pending edit was already built on (typically this device's own earlier, acknowledged
    // write, delivered because pushing does not advance the pull cursor). Applying it would
    // regress the local edit and flagging it would raise a false conflict, so it is stale.
    // A pending create has no base: any remote change to that record is a real conflict.
    const bases = pending.map((operation) => deriveBaseVersion(operation.kind, operation.recordVersion));
    if (bases.every((base): base is number => base !== null) && change.version <= Math.min(...bases)) {
      return { action: "skip", reason: "stale-remote" };
    }
    return { action: "conflict", reason: "pending-local-operation" };
  }

  if (local === null) return { action: "apply" };

  if (change.version > local.version) return { action: "apply" };
  if (change.version < local.version) return { action: "skip", reason: "stale-remote" };

  const remoteIsDelete = change.kind === "delete";
  if (remoteIsDelete === local.tombstone) return { action: "skip", reason: "already-current" };
  return { action: "conflict", reason: "version-kind-mismatch" };
}

export interface PullPageCheck {
  ok: boolean;
  /** Sequence number of the last change in the page, or the previous sequence when the page is empty. */
  lastChangeSeq: number;
  problems: string[];
}

/**
 * Validates a pull page before any of it is applied, using only fields the server
 * exposes. The cursor itself is opaque and is not parsed here. Rejecting a bad page
 * as a whole keeps the caller from applying part of it and advancing past it.
 */
export function checkPullPage(
  page: { snapshot_seq: number; changes: readonly SyncWirePullChange[]; has_more: boolean; end_of_stream: boolean },
  previousChangeSeq: number,
): PullPageCheck {
  const problems: string[] = [];
  let previous = previousChangeSeq;

  for (const change of page.changes) {
    if (change.change_seq <= previous) {
      problems.push(`change_seq ${change.change_seq} is not after ${previous}`);
    }
    if (change.change_seq > page.snapshot_seq) {
      problems.push(`change_seq ${change.change_seq} is beyond snapshot ${page.snapshot_seq}`);
    }
    previous = change.change_seq;
  }

  if (page.has_more && page.changes.length === 0) {
    problems.push("page reports more changes but contains none");
  }
  if (!page.has_more && !page.end_of_stream) {
    // The server reports no further changes yet the stream is not finished, so
    // polling again would never make progress. Refuse rather than loop forever.
    problems.push("no further changes but the stream is not finished");
  }
  if (page.end_of_stream) {
    if (page.has_more) problems.push("end_of_stream is set while has_more is set");
    if (previous !== page.snapshot_seq) {
      problems.push(`end_of_stream at ${previous} does not match snapshot ${page.snapshot_seq}`);
    }
  }

  return { ok: problems.length === 0, lastChangeSeq: previous, problems };
}
