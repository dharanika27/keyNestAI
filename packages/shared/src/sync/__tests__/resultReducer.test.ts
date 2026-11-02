import { describe, expect, it } from "vitest";
import type { SyncOutboxEntry } from "../entry.js";
import { deleteOperationId, upsertOperationId } from "../operationIds.js";
import type { SyncOutboxState } from "../outboxState.js";
import { reducePushResults } from "../resultReducer.js";
import type { SyncWirePushResponse, SyncWirePushResult } from "../wire.js";

const VAULT = "0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a";
const RECORD_A = "7d2c1f0a-9e8b-4c3d-a1f2-3b4c5d6e7f80";
const RECORD_B = "8e3d2a1b-0f9c-4d4e-b2a3-4c5d6e7f8091";

function entry(recordId: string, recordVersion: number, overrides: Partial<SyncOutboxEntry> = {}): SyncOutboxEntry {
  return {
    operationId: upsertOperationId(VAULT, recordId, recordVersion),
    vaultId: VAULT,
    recordId,
    kind: "upsert",
    recordVersion,
    enqueueSeq: recordVersion,
    state: "inFlight" as SyncOutboxState,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_001,
    deletedAtMs: null,
    ciphertext: new Uint8Array(41).fill(1),
    ...overrides,
  };
}

function applied(operationId: string, recordVersion: number, changeSeq: number, status: "applied" | "already_applied" = "applied"): SyncWirePushResult {
  return {
    operation_id: operationId,
    status,
    record_version: recordVersion,
    change_seq: changeSeq,
    format_version: 1,
    created_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_000_001,
    deleted_at_ms: null,
    ciphertext_b64: null,
  };
}

function rejected(operationId: string, status: "conflict" | "not_found", recordVersion: number | null, ciphertextB64: string | null = null): SyncWirePushResult {
  return {
    operation_id: operationId,
    status,
    record_version: recordVersion,
    change_seq: null,
    format_version: recordVersion === null ? null : 1,
    created_at_ms: null,
    updated_at_ms: null,
    deleted_at_ms: null,
    ciphertext_b64: ciphertextB64,
  };
}

function response(results: SyncWirePushResult[]): SyncWirePushResponse {
  return { results };
}

describe("reducePushResults — acknowledgements", () => {
  it("acknowledges an applied operation only when its version and sequence confirm it", () => {
    const first = entry(RECORD_A, 1);
    const { outcomes, violations } = reducePushResults([first], response([applied(first.operationId, 1, 7)]), 200);
    expect(violations).toEqual([]);
    expect(outcomes).toEqual([
      { action: "acknowledge", operationId: first.operationId, recordVersion: 1, changeSeq: 7 },
    ]);
  });

  it("acknowledges an already_applied replay with its original sequence", () => {
    const update = entry(RECORD_A, 2);
    const { outcomes } = reducePushResults([update], response([applied(update.operationId, 2, 4, "already_applied")]), 200);
    expect(outcomes).toEqual([
      { action: "acknowledge", operationId: update.operationId, recordVersion: 2, changeSeq: 4 },
    ]);
  });

  it("confirms a delete at its base plus one", () => {
    const deletion = { ...entry(RECORD_A, 3), kind: "delete" as const, ciphertext: null, createdAtMs: null, updatedAtMs: null, deletedAtMs: 1_700_000_000_500, operationId: deleteOperationId(VAULT, RECORD_A, 3) };
    const { outcomes } = reducePushResults([deletion], response([applied(deletion.operationId, 4, 9)]), 200);
    expect(outcomes[0]).toMatchObject({ action: "acknowledge", recordVersion: 4, changeSeq: 9 });
  });

  it("never acknowledges on the batch-level status alone", () => {
    const first = entry(RECORD_A, 1);
    const { outcomes } = reducePushResults([first], response([]), 200);
    expect(outcomes).toEqual([{ action: "retryLater", operationId: first.operationId, reason: "no-result" }]);
  });

  it("fails rather than acknowledges when the server's version disagrees", () => {
    const first = entry(RECORD_A, 1);
    const { outcomes } = reducePushResults([first], response([applied(first.operationId, 5, 7)]), 200);
    expect(outcomes).toEqual([{ action: "fail", operationId: first.operationId, reason: "result-mismatch" }]);
  });

  it("fails rather than acknowledges an applied result without a change sequence", () => {
    const first = entry(RECORD_A, 1);
    const result = { ...applied(first.operationId, 1, 0), change_seq: null };
    const { outcomes } = reducePushResults([first], response([result]), 200);
    expect(outcomes).toEqual([{ action: "fail", operationId: first.operationId, reason: "missing-change-seq" }]);
  });

  it("fails an operation whose result appears twice", () => {
    const first = entry(RECORD_A, 1);
    const { outcomes } = reducePushResults([first], response([applied(first.operationId, 1, 1), applied(first.operationId, 1, 1)]), 200);
    expect(outcomes).toEqual([{ action: "fail", operationId: first.operationId, reason: "duplicate-result" }]);
  });
});

describe("reducePushResults — partial 409 responses", () => {
  it("returns one outcome per in-flight operation, in request order, mixing acknowledgements and rejections", () => {
    const create = entry(RECORD_A, 1);
    const conflicting = entry(RECORD_B, 2);
    const missing = entry(RECORD_B, 3, { operationId: "upsert:missing:op:3" });
    const body = response([
      applied(create.operationId, 1, 10),
      rejected(conflicting.operationId, "conflict", 5, "AQID"),
      rejected(missing.operationId, "not_found", null),
    ]);

    const { outcomes, violations } = reducePushResults([create, conflicting, missing], body, 409);

    expect(violations).toEqual([]);
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["acknowledge", "reject", "reject"]);
    expect(outcomes[1]).toEqual({
      action: "reject",
      operationId: conflicting.operationId,
      reason: "conflict",
      remote: {
        recordVersion: 5,
        formatVersion: 1,
        createdAtMs: null,
        updatedAtMs: null,
        deletedAtMs: null,
        ciphertextB64: "AQID",
      },
    });
    expect(outcomes[2]).toEqual({
      action: "reject",
      operationId: missing.operationId,
      reason: "not_found",
      remote: {
        recordVersion: null,
        formatVersion: null,
        createdAtMs: null,
        updatedAtMs: null,
        deletedAtMs: null,
        ciphertextB64: null,
      },
    });
  });

  it("retries, rather than acknowledges, an operation missing from a 409 response", () => {
    const create = entry(RECORD_A, 1);
    const conflicting = entry(RECORD_B, 2);
    const { outcomes } = reducePushResults([create, conflicting], response([rejected(conflicting.operationId, "conflict", 3)]), 409);
    expect(outcomes[0]).toEqual({ action: "retryLater", operationId: create.operationId, reason: "no-result" });
  });

  it("reports a replayed rejection as a rejection", () => {
    const stored = entry(RECORD_A, 2);
    const { outcomes } = reducePushResults([stored], response([rejected(stored.operationId, "conflict", 3)]), 409);
    expect(outcomes[0]).toMatchObject({ action: "reject", reason: "conflict" });
  });
});

describe("reducePushResults — protocol violations", () => {
  it("flags a conflict inside a 200 response", () => {
    const first = entry(RECORD_A, 1);
    const { violations } = reducePushResults([first], response([rejected(first.operationId, "conflict", 1)]), 200);
    expect(violations).toEqual([{ kind: "rejection-in-success-response", operationId: first.operationId }]);
  });

  it("flags a 409 response that contains no rejection", () => {
    const first = entry(RECORD_A, 1);
    const { violations } = reducePushResults([first], response([applied(first.operationId, 1, 1)]), 409);
    expect(violations).toEqual([{ kind: "no-rejection-in-conflict-response" }]);
  });

  it("flags a result for an operation that was not sent", () => {
    const first = entry(RECORD_A, 1);
    const { violations } = reducePushResults([first], response([applied("upsert:unknown:op:1", 1, 1), applied(first.operationId, 1, 1)]), 200);
    expect(violations).toEqual([{ kind: "unknown-operation-id", operationId: "upsert:unknown:op:1" }]);
  });
});

describe("reducePushResults — states", () => {
  it("uses only in-flight entries; pending and held entries are never acknowledged by a stray result", () => {
    const pending = entry(RECORD_A, 1, { state: "pending" });
    const { outcomes, violations } = reducePushResults([], response([applied(pending.operationId, 1, 1)]), 200);
    expect(outcomes).toEqual([]);
    expect(violations).toEqual([{ kind: "unknown-operation-id", operationId: pending.operationId }]);
  });
});
