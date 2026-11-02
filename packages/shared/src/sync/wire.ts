/**
 * Wire shapes for sync API v1. Field names are snake_case to match the
 * FastAPI request and response models in services/api/app/api/vaults.py
 * exactly. Nothing here carries plaintext: `ciphertext_b64` is always an
 * AEAD blob produced on the client.
 */

export type SyncWireKind = "upsert" | "delete";

export interface SyncWireUpsertOperation {
  operation_id: string;
  kind: "upsert";
  record_id: string;
  base_version: number | null;
  record_version: number;
  format_version: 1;
  created_at_ms: number;
  updated_at_ms: number;
  ciphertext_b64: string;
}

export interface SyncWireDeleteOperation {
  operation_id: string;
  kind: "delete";
  record_id: string;
  base_version: number;
  record_version: number;
  deleted_at_ms: number;
}

export type SyncWireOperation = SyncWireUpsertOperation | SyncWireDeleteOperation;

export interface SyncWirePushRequest {
  operations: SyncWireOperation[];
}

export type SyncWireResultStatus = "applied" | "already_applied" | "conflict" | "not_found";

export interface SyncWirePushResult {
  operation_id: string;
  status: SyncWireResultStatus;
  record_version: number | null;
  change_seq: number | null;
  format_version: 1 | null;
  created_at_ms: number | null;
  updated_at_ms: number | null;
  deleted_at_ms: number | null;
  ciphertext_b64: string | null;
}

export interface SyncWirePushResponse {
  results: SyncWirePushResult[];
}

export interface SyncWirePullChange {
  change_seq: number;
  operation_id: string;
  record_id: string;
  version: number;
  base_version: number | null;
  kind: SyncWireKind;
  format_version: 1 | null;
  created_at_ms: number | null;
  updated_at_ms: number | null;
  deleted_at_ms: number | null;
  ciphertext_b64: string | null;
}

export interface SyncWirePullResponse {
  snapshot_seq: number;
  cursor: string;
  changes: SyncWirePullChange[];
  has_more: boolean;
  end_of_stream: boolean;
}
