import type { SyncOperationKind } from "../vault/repository.js";
import type { SyncOutboxState } from "./outboxState.js";

/**
 * Storage-independent view of one outbox operation. The IndexedDB layer will
 * produce these in a later milestone. `ciphertext` is the AEAD blob only; the
 * entry holds no password, master password, or key material.
 */
export interface SyncOutboxEntry {
  operationId: string;
  vaultId: string;
  recordId: string;
  kind: SyncOperationKind;
  /** The local record version the operation ID is built from. For an upsert this is the new version; for a delete it is the version being deleted. */
  recordVersion: number;
  /** Monotonic per-device enqueue order. Used for deterministic ordering. */
  enqueueSeq: number;
  state: SyncOutboxState;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  deletedAtMs: number | null;
  ciphertext: Uint8Array | null;
}

/**
 * The base version the server must match for an operation.
 * - upsert at version 1 creates the record, so its base is absent.
 * - upsert at version n > 1 updates version n - 1.
 * - delete of version n is based on version n.
 */
export function deriveBaseVersion(kind: SyncOperationKind, recordVersion: number): number | null {
  if (kind === "delete") return recordVersion;
  return recordVersion > 1 ? recordVersion - 1 : null;
}

/** The record version the server assigns on success: base + 1 (or 1 for a create). */
export function serverRecordVersion(kind: SyncOperationKind, recordVersion: number): number {
  return (deriveBaseVersion(kind, recordVersion) ?? 0) + 1;
}
