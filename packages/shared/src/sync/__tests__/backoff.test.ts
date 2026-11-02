import { describe, expect, it } from "vitest";
import { DEFAULT_BACKOFF_POLICY, backoffCeilingMs, backoffDelayMs, classifyPushFailure } from "../backoff.js";

describe("backoffCeilingMs", () => {
  it("doubles from the base and stops at the cap", () => {
    expect(backoffCeilingMs(0)).toBe(1_000);
    expect(backoffCeilingMs(1)).toBe(2_000);
    expect(backoffCeilingMs(2)).toBe(4_000);
    expect(backoffCeilingMs(5)).toBe(32_000);
    expect(backoffCeilingMs(6)).toBe(60_000);
    expect(backoffCeilingMs(40)).toBe(60_000);
  });

  it("uses the documented default policy", () => {
    expect(DEFAULT_BACKOFF_POLICY).toEqual({ baseMs: 1_000, capMs: 60_000 });
  });

  it("rejects negative or non-integer attempts", () => {
    expect(() => backoffCeilingMs(-1)).toThrow(RangeError);
    expect(() => backoffCeilingMs(1.5)).toThrow(RangeError);
  });
});

describe("backoffDelayMs (full jitter)", () => {
  it("draws a deterministic delay from [0, ceiling) using the injected random source", () => {
    expect(backoffDelayMs(2, () => 0)).toBe(0);
    expect(backoffDelayMs(2, () => 0.5)).toBe(2_000);
    expect(backoffDelayMs(2, () => 0.999)).toBe(3_996);
  });

  it("never exceeds the ceiling for any attempt", () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      expect(backoffDelayMs(attempt, () => 0.999999)).toBeLessThan(backoffCeilingMs(attempt));
    }
  });

  it("refuses a random source outside [0, 1)", () => {
    expect(() => backoffDelayMs(0, () => 1)).toThrow(RangeError);
    expect(() => backoffDelayMs(0, () => -0.1)).toThrow(RangeError);
    expect(() => backoffDelayMs(0, () => Number.NaN)).toThrow(RangeError);
  });
});

describe("classifyPushFailure", () => {
  it("treats 200 and 409 as per-operation results, not failures", () => {
    expect(classifyPushFailure(200, 5)).toEqual({ action: "results" });
    expect(classifyPushFailure(409, 5)).toEqual({ action: "results" });
  });

  it("retries transport errors, rate limits, and server errors with backoff", () => {
    expect(classifyPushFailure("network", 1)).toEqual({ action: "retryWithBackoff", reason: "network" });
    expect(classifyPushFailure(429, 1)).toEqual({ action: "retryWithBackoff", reason: "rate-limited" });
    expect(classifyPushFailure(500, 1)).toEqual({ action: "retryWithBackoff", reason: "server-error" });
    expect(classifyPushFailure(503, 3)).toEqual({ action: "retryWithBackoff", reason: "server-error" });
  });

  it("refreshes the session on 401 before retrying", () => {
    expect(classifyPushFailure(401, 2)).toEqual({ action: "refreshSessionThenRetry" });
  });

  it("splits oversized requests, and treats a single oversized operation as permanent", () => {
    expect(classifyPushFailure(413, 4)).toEqual({ action: "splitBatch" });
    expect(classifyPushFailure(413, 1)).toEqual({ action: "permanent", reason: "operation-exceeds-body-budget" });
  });

  it("isolates a validation error by splitting, and fails a single operation permanently", () => {
    expect(classifyPushFailure(422, 8)).toEqual({ action: "splitBatch" });
    expect(classifyPushFailure(422, 1)).toEqual({ action: "permanent", reason: "request-rejected" });
  });

  it("classifies an unknown vault and any other status as permanent", () => {
    expect(classifyPushFailure(404, 1)).toEqual({ action: "permanent", reason: "vault-not-found" });
    expect(classifyPushFailure(400, 1)).toEqual({ action: "permanent", reason: "unexpected-status" });
  });
});
