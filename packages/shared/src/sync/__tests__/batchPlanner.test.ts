import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUSH_LIMITS,
  bodyBytesForSizes,
  orderEntries,
  planHolds,
  planPushBatches,
  toWireOperation,
  type PushLimits,
} from "../batchPlanner.js";
import type { SyncOutboxEntry } from "../entry.js";
import { deleteOperationId, upsertOperationId } from "../operationIds.js";
import { SYNC_MAX_CIPHERTEXT_BYTES, SYNC_MAX_PUSH_BODY_BYTES } from "../limits.js";
import type { SyncOutboxState } from "../outboxState.js";

const VAULT = "0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a";

function recordId(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function upsert(n: number, overrides: Partial<SyncOutboxEntry> = {}): SyncOutboxEntry {
  const recordVersion = overrides.recordVersion ?? 1;
  return {
    operationId: upsertOperationId(VAULT, recordId(n), recordVersion),
    vaultId: VAULT,
    recordId: recordId(n),
    kind: "upsert",
    recordVersion,
    enqueueSeq: n,
    state: "pending" as SyncOutboxState,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_001,
    deletedAtMs: null,
    ciphertext: new Uint8Array(41).fill(9),
    ...overrides,
  };
}

function remove(n: number, recordVersion: number, enqueueSeq: number, overrides: Partial<SyncOutboxEntry> = {}): SyncOutboxEntry {
  return {
    operationId: deleteOperationId(VAULT, recordId(n), recordVersion),
    vaultId: VAULT,
    recordId: recordId(n),
    kind: "delete",
    recordVersion,
    enqueueSeq,
    state: "pending",
    createdAtMs: null,
    updatedAtMs: null,
    deletedAtMs: 1_700_000_000_500,
    ciphertext: null,
    ...overrides,
  };
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

describe("planPushBatches — ordering and eligibility", () => {
  it("orders by enqueue sequence regardless of input order", () => {
    const entries = [upsert(3), upsert(1), upsert(2)];
    const plan = planPushBatches(entries);
    expect(plan.batches).toHaveLength(1);
    expect(plan.batches[0]?.entries.map((entry) => entry.enqueueSeq)).toEqual([1, 2, 3]);
    expect(planPushBatches([...entries].reverse())).toEqual(plan);
  });

  it("breaks equal enqueue sequences by operation ID", () => {
    const first = upsert(1, { enqueueSeq: 5 });
    const second = upsert(2, { enqueueSeq: 5 });
    expect(orderEntries([second, first]).map((entry) => entry.operationId)).toEqual(
      [first.operationId, second.operationId].sort(),
    );
  });

  it("sends only the oldest pending entry for each record", () => {
    const plan = planPushBatches([
      upsert(1, { recordVersion: 1, enqueueSeq: 1 }),
      upsert(1, { recordVersion: 2, enqueueSeq: 2 }),
    ]);
    expect(plan.batches).toHaveLength(1);
    expect(plan.batches[0]?.entries.map((entry) => entry.recordVersion)).toEqual([1]);
  });

  it("holds a later edit while its predecessor is in flight", () => {
    const plan = planPushBatches([
      upsert(1, { recordVersion: 1, enqueueSeq: 1, state: "inFlight" }),
      upsert(1, { recordVersion: 2, enqueueSeq: 2 }),
    ]);
    expect(plan.batches).toHaveLength(0);
  });

  it("does not send a record whose head is rejected, failed, or held", () => {
    for (const state of ["rejected", "failed", "held"] as const) {
      const plan = planPushBatches([upsert(1, { state })]);
      expect(plan.batches).toHaveLength(0);
    }
  });

  it("is deterministic: the same entries always produce the same plan", () => {
    const entries = Array.from({ length: 30 }, (_, index) => upsert(index + 1));
    expect(planPushBatches(entries)).toEqual(planPushBatches([...entries].reverse()));
  });
});

describe("planPushBatches — count and byte limits", () => {
  it("splits 250 operations into batches of at most 100", () => {
    const entries = Array.from({ length: 250 }, (_, index) => upsert(index + 1));
    const plan = planPushBatches(entries);
    expect(plan.batches.map((batch) => batch.entries.length)).toEqual([100, 100, 50]);
    expect(plan.invalid).toEqual([]);
  });

  it("reports the exact serialized body size of every batch", () => {
    const entries = [upsert(1), upsert(2), upsert(3)];
    const plan = planPushBatches(entries);
    expect(plan.batches).toHaveLength(1);
    const batch = plan.batches[0];
    expect(batch?.bodyBytes).toBe(jsonBytes(batch?.request));
  });

  it("packs by serialized bytes and never exceeds the budget", () => {
    const entries = [upsert(1), upsert(2), upsert(3), upsert(4)];
    const ops = entries.map((entry) => toWireOperation(entry));
    const twoOperationBody = jsonBytes({ operations: [ops[0], ops[1]] });
    const limits: PushLimits = { maxOperations: 100, maxBodyBytes: twoOperationBody };

    const plan = planPushBatches(entries, limits);

    expect(plan.batches.map((batch) => batch.entries.length)).toEqual([2, 2]);
    for (const batch of plan.batches) {
      expect(batch.bodyBytes).toBeLessThanOrEqual(limits.maxBodyBytes);
      expect(batch.bodyBytes).toBe(jsonBytes(batch.request));
    }
  });

  it("computes the body size of n operations from their individual sizes", () => {
    const ops = [upsert(1), upsert(2), upsert(3)].map((entry) => toWireOperation(entry));
    const sizes = ops.map((operation) => jsonBytes(operation));
    expect(bodyBytesForSizes(sizes)).toBe(jsonBytes({ operations: ops }));
    expect(bodyBytesForSizes([])).toBe(jsonBytes({ operations: [] }));
  });

  it("keeps maximum-size ciphertext batches within the 8 MiB budget", () => {
    const largest = new Uint8Array(SYNC_MAX_CIPHERTEXT_BYTES).fill(3);
    const entries = Array.from({ length: 12 }, (_, index) => upsert(index + 1, { ciphertext: largest }));
    const plan = planPushBatches(entries);

    expect(plan.invalid).toEqual([]);
    expect(plan.batches.reduce((total, batch) => total + batch.entries.length, 0)).toBe(12);
    for (const batch of plan.batches) {
      expect(batch.bodyBytes).toBeLessThanOrEqual(SYNC_MAX_PUSH_BODY_BYTES);
      expect(batch.bodyBytes).toBe(jsonBytes(batch.request));
    }
  });
});

describe("planPushBatches — explicit invalid operations", () => {
  it("reports an oversized ciphertext and never sends it", () => {
    const oversized = upsert(1, { ciphertext: new Uint8Array(SYNC_MAX_CIPHERTEXT_BYTES + 1) });
    const plan = planPushBatches([oversized, upsert(2)]);
    expect(plan.invalid.map((item) => item.reason)).toEqual(["oversized-ciphertext"]);
    expect(plan.batches[0]?.entries.map((entry) => entry.recordId)).toEqual([recordId(2)]);
  });

  it("reports a ciphertext below the minimum size", () => {
    const plan = planPushBatches([upsert(1, { ciphertext: new Uint8Array(40) })]);
    expect(plan.invalid.map((item) => item.reason)).toEqual(["ciphertext-too-small"]);
  });

  it("reports an operation that alone exceeds the body budget instead of splitting it", () => {
    const plan = planPushBatches([upsert(1)], { maxOperations: 100, maxBodyBytes: 200 });
    expect(plan.batches).toEqual([]);
    expect(plan.invalid.map((item) => item.reason)).toEqual(["operation-exceeds-body-budget"]);
  });

  it("reports malformed identifiers", () => {
    const badRecord = planPushBatches([upsert(1, { recordId: "00000000-0000-4000-8000-00000000000A" })]);
    expect(badRecord.invalid.map((item) => item.reason)).toEqual(["invalid-record-id"]);

    const badOperation = planPushBatches([upsert(1, { operationId: "has a space" })]);
    expect(badOperation.invalid.map((item) => item.reason)).toEqual(["invalid-operation-id"]);
  });

  it("reports a missing ciphertext or timestamp", () => {
    expect(planPushBatches([upsert(1, { ciphertext: null })]).invalid.map((item) => item.reason)).toEqual(["missing-ciphertext"]);
    expect(planPushBatches([upsert(1, { updatedAtMs: null })]).invalid.map((item) => item.reason)).toEqual(["missing-timestamp"]);
    expect(planPushBatches([remove(1, 1, 1, { deletedAtMs: null })]).invalid.map((item) => item.reason)).toEqual(["missing-timestamp"]);
  });
});

describe("planPushBatches — wire shapes", () => {
  it("builds create, update, and delete operations with the server's base and record versions", () => {
    const create = toWireOperation(upsert(1, { recordVersion: 1 }));
    expect(create).toMatchObject({ kind: "upsert", base_version: null, record_version: 1, format_version: 1 });

    const update = toWireOperation(upsert(2, { recordVersion: 3 }));
    expect(update).toMatchObject({ kind: "upsert", base_version: 2, record_version: 3 });

    const deletion = toWireOperation(remove(3, 4, 3));
    expect(deletion).toEqual({
      operation_id: deleteOperationId(VAULT, recordId(3), 4),
      kind: "delete",
      record_id: recordId(3),
      base_version: 4,
      record_version: 5,
      deleted_at_ms: 1_700_000_000_500,
    });
  });

  it("encodes the ciphertext as the padded base64 the server validates", () => {
    const operation = toWireOperation(upsert(1, { ciphertext: new Uint8Array([1, 2, 3, 4]) }));
    expect(operation).toMatchObject({ ciphertext_b64: "AQIDBA==" });
  });

  it("produces an identical request on retry, so a replay never changes intent", () => {
    const entries = [upsert(1), remove(2, 2, 2)];
    const first = planPushBatches(entries);
    const retry = planPushBatches(entries.map((entry) => ({ ...entry, state: "pending" as const })));
    expect(JSON.stringify(retry.batches[0]?.request)).toBe(JSON.stringify(first.batches[0]?.request));
    expect(retry.batches[0]?.bodyBytes).toBe(first.batches[0]?.bodyBytes);
  });
});

describe("planHolds", () => {
  it("holds later pending edits behind a rejected head, and not other records", () => {
    const holds = planHolds([
      upsert(1, { recordVersion: 1, enqueueSeq: 1, state: "rejected" }),
      upsert(1, { recordVersion: 2, enqueueSeq: 2 }),
      upsert(2, { recordVersion: 1, enqueueSeq: 3 }),
    ]);
    expect(holds).toEqual([upsert(1, { recordVersion: 2 }).operationId]);
  });

  it("holds behind a failed head too", () => {
    const holds = planHolds([
      upsert(1, { recordVersion: 1, enqueueSeq: 1, state: "failed" }),
      upsert(1, { recordVersion: 2, enqueueSeq: 2 }),
    ]);
    expect(holds).toHaveLength(1);
  });

  it("does not hold anything when no head is blocked", () => {
    expect(planHolds([upsert(1, { enqueueSeq: 1 }), upsert(1, { recordVersion: 2, enqueueSeq: 2 })])).toEqual([]);
  });
});

describe("default limits", () => {
  it("match the documented client contract", () => {
    expect(DEFAULT_PUSH_LIMITS).toEqual({ maxOperations: 100, maxBodyBytes: 8 * 1024 * 1024 });
  });
});
