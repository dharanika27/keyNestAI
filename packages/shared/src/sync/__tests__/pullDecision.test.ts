import { describe, expect, it } from "vitest";
import { checkPullPage, decidePullChange, type PendingLocalOperation, type PendingOperationContent } from "../pullDecision.js";
import type { SyncWirePullChange } from "../wire.js";

const RECORD = "7d2c1f0a-9e8b-4c3d-a1f2-3b4c5d6e7f80";
const VAULT = "0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a";
const CIPHERTEXT = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function upsertChange(version: number, overrides: Partial<SyncWirePullChange> = {}): SyncWirePullChange {
  return {
    change_seq: version,
    operation_id: `upsert:${VAULT}:${RECORD}:${version}`,
    record_id: RECORD,
    version,
    base_version: version > 1 ? version - 1 : null,
    kind: "upsert",
    format_version: 1,
    created_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_000_001,
    deleted_at_ms: null,
    ciphertext_b64: CIPHERTEXT,
    ...overrides,
  };
}

function deleteChange(version: number, overrides: Partial<SyncWirePullChange> = {}): SyncWirePullChange {
  return {
    change_seq: version,
    operation_id: `delete:${VAULT}:${RECORD}:${version - 1}`,
    record_id: RECORD,
    version,
    base_version: version - 1,
    kind: "delete",
    format_version: null,
    created_at_ms: null,
    updated_at_ms: null,
    deleted_at_ms: 1_700_000_000_500,
    ciphertext_b64: null,
    ...overrides,
  };
}

const live = (version: number) => ({ version, tombstone: false });
const dead = (version: number) => ({ version, tombstone: true });

const UPSERT_CONTENT: PendingOperationContent = {
  ciphertextB64: CIPHERTEXT,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_001,
  deletedAtMs: null,
};
const DELETE_CONTENT: PendingOperationContent = {
  ciphertextB64: null,
  createdAtMs: null,
  updatedAtMs: null,
  deletedAtMs: 1_700_000_000_500,
};

/** Our own upsert at `version`, sent and in flight unless overridden. */
function ownUpsert(version: number, overrides: Partial<PendingLocalOperation> = {}): PendingLocalOperation {
  return {
    operationId: upsertChange(version).operation_id,
    kind: "upsert",
    recordVersion: version,
    state: "inFlight",
    attempted: true,
    content: UPSERT_CONTENT,
    ...overrides,
  };
}

/** Our own delete of `base`, which the server echoes at base + 1. */
function ownDelete(base: number, overrides: Partial<PendingLocalOperation> = {}): PendingLocalOperation {
  return {
    operationId: deleteChange(base + 1).operation_id,
    kind: "delete",
    recordVersion: base,
    state: "inFlight",
    attempted: true,
    content: DELETE_CONTENT,
    ...overrides,
  };
}

describe("decidePullChange — safe application", () => {
  it("applies a change for a record unknown locally", () => {
    expect(decidePullChange({ change: upsertChange(1), local: null, pending: [] })).toEqual({ action: "apply" });
  });

  it("applies a newer version", () => {
    expect(decidePullChange({ change: upsertChange(3), local: live(2), pending: [] })).toEqual({ action: "apply" });
  });

  it("applies a delete at a newer version, creating the tombstone", () => {
    expect(decidePullChange({ change: deleteChange(3), local: live(2), pending: [] })).toEqual({ action: "apply" });
  });

  it("applies a delete for an unknown record so later replays cannot resurrect it", () => {
    expect(decidePullChange({ change: deleteChange(2), local: null, pending: [] })).toEqual({ action: "apply" });
  });
});

describe("decidePullChange — skipping replays and stale changes", () => {
  it("skips an exact replay of the version already held", () => {
    expect(decidePullChange({ change: upsertChange(2), local: live(2), pending: [] })).toEqual({
      action: "skip",
      reason: "already-current",
    });
  });

  it("skips a stale remote change below the local version", () => {
    expect(decidePullChange({ change: upsertChange(1), local: live(2), pending: [] })).toEqual({
      action: "skip",
      reason: "stale-remote",
    });
  });

  it("does not let an older upsert resurrect a tombstone", () => {
    expect(decidePullChange({ change: upsertChange(2), local: dead(3), pending: [] })).toEqual({
      action: "skip",
      reason: "stale-remote",
    });
  });

  it("skips a replayed delete the local tombstone already reflects", () => {
    expect(decidePullChange({ change: deleteChange(3), local: dead(3), pending: [] })).toEqual({
      action: "skip",
      reason: "already-current",
    });
  });
});

describe("decidePullChange — acknowledging our own operations", () => {
  it("acknowledges an own in-flight operation when identity, version, kind, and content all match", () => {
    const own = ownUpsert(2);
    expect(decidePullChange({ change: upsertChange(2), local: live(2), pending: [own] })).toEqual({
      action: "acknowledgeOwn",
      operationId: own.operationId,
    });
  });

  it("treats an own operation ID with a different version as a conflict, not an acknowledgement", () => {
    const own = ownUpsert(2);
    expect(decidePullChange({ change: upsertChange(3, { operation_id: own.operationId }), local: live(2), pending: [own] })).toEqual({
      action: "conflict",
      reason: "operation-id-version-mismatch",
    });
  });

  it("acknowledges a delete whose push response was lost, when the pull echo arrives at base + 1", () => {
    // Operation ID is built from the base version (3); the server assigns 4.
    const own = ownDelete(3);
    expect(decidePullChange({ change: deleteChange(4), local: dead(3), pending: [own] })).toEqual({
      action: "acknowledgeOwn",
      operationId: own.operationId,
    });
  });

  it("still refuses a delete echo at the base version itself", () => {
    const own = ownDelete(3);
    expect(decidePullChange({ change: deleteChange(3, { operation_id: own.operationId }), local: dead(3), pending: [own] })).toEqual({
      action: "conflict",
      reason: "operation-id-version-mismatch",
    });
  });
});

describe("decidePullChange — lost-response echoes", () => {
  it("acknowledges a pending upsert that was attempted, when the echo matches its content exactly", () => {
    // A lost response leaves the operation pending with an attempt recorded.
    const own = ownUpsert(2, { state: "pending", attempted: true });
    expect(decidePullChange({ change: upsertChange(2), local: live(1), pending: [own] })).toEqual({
      action: "acknowledgeOwn",
      operationId: own.operationId,
    });
  });

  it("acknowledges a pending delete that was attempted, when the deletion time matches", () => {
    const own = ownDelete(3, { state: "pending", attempted: true });
    expect(decidePullChange({ change: deleteChange(4), local: dead(3), pending: [own] })).toEqual({
      action: "acknowledgeOwn",
      operationId: own.operationId,
    });
  });

  it("refuses an echo whose ciphertext differs, and does not acknowledge the local operation", () => {
    const own = ownUpsert(2, { state: "pending" });
    const other = upsertChange(2, { ciphertext_b64: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB" });
    expect(decidePullChange({ change: other, local: live(1), pending: [own] })).toEqual({
      action: "conflict",
      reason: "echo-content-mismatch",
    });
  });

  it("refuses an echo whose creation or update timestamp differs", () => {
    const own = ownUpsert(2, { state: "pending" });
    expect(decidePullChange({ change: upsertChange(2, { created_at_ms: 1 }), local: live(1), pending: [own] })).toEqual({
      action: "conflict",
      reason: "echo-content-mismatch",
    });
    expect(decidePullChange({ change: upsertChange(2, { updated_at_ms: 1 }), local: live(1), pending: [own] })).toEqual({
      action: "conflict",
      reason: "echo-content-mismatch",
    });
  });

  it("refuses a delete echo whose deletion time differs", () => {
    const own = ownDelete(3, { state: "pending" });
    expect(decidePullChange({ change: deleteChange(4, { deleted_at_ms: 1 }), local: dead(3), pending: [own] })).toEqual({
      action: "conflict",
      reason: "echo-content-mismatch",
    });
  });

  it("refuses an echo whose base version differs from the one the operation was built on", () => {
    const own = ownUpsert(2, { state: "pending" });
    expect(decidePullChange({ change: upsertChange(2, { base_version: 0 }), local: live(1), pending: [own] })).toEqual({
      action: "conflict",
      reason: "echo-content-mismatch",
    });
  });

  it("refuses to acknowledge an operation that already reached a terminal state", () => {
    for (const state of ["rejected", "failed"] as const) {
      const own = ownUpsert(2, { state, attempted: true });
      expect(decidePullChange({ change: upsertChange(2), local: live(1), pending: [own] })).toEqual({
        action: "conflict",
        reason: "echo-after-terminal-state",
      });
    }
  });

  it("keeps the existing conflict for an identical echo of an operation this device never sent", () => {
    const own = ownUpsert(2, { state: "pending", attempted: false });
    expect(decidePullChange({ change: upsertChange(2), local: live(1), pending: [own] })).toEqual({
      action: "conflict",
      reason: "acknowledged-unsent-operation",
    });
  });

  it("confirms an in-flight operation even when its attempt flag is unset, since in flight means sent", () => {
    const own = ownUpsert(2, { state: "inFlight", attempted: false });
    expect(decidePullChange({ change: upsertChange(2), local: live(1), pending: [own] })).toEqual({
      action: "acknowledgeOwn",
      operationId: own.operationId,
    });
  });
});

describe("decidePullChange — conflicts", () => {
  it("does not overwrite a record with an unacknowledged local operation", () => {
    const pending = ownUpsert(2, { state: "pending" });
    expect(decidePullChange({ change: upsertChange(2, { operation_id: "upsert:other:op:2" }), local: live(1), pending: [pending] })).toEqual({
      action: "conflict",
      reason: "pending-local-operation",
    });
  });

  it("REGRESSION: skips a remote change at or below the pending edit's base version (this device's own earlier write echoed back) instead of raising a false conflict", () => {
    const pending = ownUpsert(2, { state: "pending" }); // base version 1
    expect(decidePullChange({ change: upsertChange(1, { operation_id: "upsert:other:op:1" }), local: live(2), pending: [pending] })).toEqual({
      action: "skip",
      reason: "stale-remote",
    });
  });

  it("still conflicts when the remote change is newer than the pending edit's base, and for a pending create, which has no base", () => {
    expect(decidePullChange({ change: upsertChange(2, { operation_id: "upsert:other:op:2" }), local: live(2), pending: [ownUpsert(2, { state: "pending" })] }))
      .toMatchObject({ action: "conflict", reason: "pending-local-operation" });
    expect(decidePullChange({ change: upsertChange(1, { operation_id: "upsert:other:op:1" }), local: live(1), pending: [ownUpsert(1, { state: "pending" })] }))
      .toMatchObject({ action: "conflict", reason: "pending-local-operation" });
  });

  it("treats a rejected or held local operation as still blocking an unrelated change", () => {
    for (const state of ["rejected", "held", "failed"] as const) {
      const pending = ownUpsert(2, { operationId: "upsert:x:op:2", state, attempted: true });
      expect(decidePullChange({ change: upsertChange(3), local: live(2), pending: [pending] })).toEqual({
        action: "conflict",
        reason: "pending-local-operation",
      });
    }
  });

  it("flags a change whose kind disagrees with a local record at the same version", () => {
    expect(decidePullChange({ change: deleteChange(2), local: live(2), pending: [] })).toEqual({
      action: "conflict",
      reason: "version-kind-mismatch",
    });
    expect(decidePullChange({ change: upsertChange(2), local: dead(2), pending: [] })).toEqual({
      action: "conflict",
      reason: "version-kind-mismatch",
    });
  });
});

describe("decidePullChange — malformed changes", () => {
  it("refuses an upsert without ciphertext or format version", () => {
    expect(decidePullChange({ change: upsertChange(1, { ciphertext_b64: null }), local: null, pending: [] })).toEqual({
      action: "invalid",
      reason: "malformed-change",
    });
    expect(decidePullChange({ change: upsertChange(1, { format_version: null }), local: null, pending: [] })).toEqual({
      action: "invalid",
      reason: "malformed-change",
    });
  });

  it("refuses a delete without a deletion timestamp", () => {
    expect(decidePullChange({ change: deleteChange(2, { deleted_at_ms: null }), local: live(1), pending: [] })).toEqual({
      action: "invalid",
      reason: "malformed-change",
    });
  });
});

describe("checkPullPage", () => {
  const page = (overrides: Partial<{ snapshot_seq: number; changes: SyncWirePullChange[]; has_more: boolean; end_of_stream: boolean }> = {}) => ({
    snapshot_seq: 3,
    changes: [upsertChange(1, { change_seq: 1 }), upsertChange(2, { change_seq: 2 }), upsertChange(3, { change_seq: 3 })],
    has_more: false,
    end_of_stream: true,
    ...overrides,
  });

  it("accepts a complete, ordered page and reports the last sequence", () => {
    expect(checkPullPage(page(), 0)).toEqual({ ok: true, lastChangeSeq: 3, problems: [] });
  });

  it("refuses a page that does not advance past the previous cursor", () => {
    const result = checkPullPage(page(), 2);
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toMatch(/is not after 2/);
  });

  it("refuses changes beyond the snapshot", () => {
    const result = checkPullPage(page({ snapshot_seq: 2 }), 0);
    expect(result.problems.some((problem) => problem.includes("beyond snapshot 2"))).toBe(true);
  });

  it("refuses a page that claims more changes but contains none", () => {
    const result = checkPullPage(page({ changes: [], has_more: true, end_of_stream: false }), 0);
    expect(result.problems).toContain("page reports more changes but contains none");
  });

  it("refuses an unfinished stream with no further changes, which would otherwise loop forever", () => {
    const result = checkPullPage(page({ changes: [], has_more: false, end_of_stream: false, snapshot_seq: 5 }), 0);
    expect(result.problems).toContain("no further changes but the stream is not finished");
  });

  it("refuses end_of_stream when the last change is not the snapshot", () => {
    const result = checkPullPage(page({ snapshot_seq: 5 }), 0);
    expect(result.problems).toContain("end_of_stream at 3 does not match snapshot 5");
  });

  it("accepts an empty page that is already at the snapshot", () => {
    expect(checkPullPage(page({ changes: [], snapshot_seq: 4 }), 4)).toEqual({ ok: true, lastChangeSeq: 4, problems: [] });
  });
});
