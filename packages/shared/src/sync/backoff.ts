export interface BackoffPolicy {
  baseMs: number;
  capMs: number;
}

export const DEFAULT_BACKOFF_POLICY: BackoffPolicy = { baseMs: 1_000, capMs: 60_000 };

/** Upper bound of the delay before retry `attempt` (0-based): min(cap, base × 2^attempt). */
export function backoffCeilingMs(attempt: number, policy: BackoffPolicy = DEFAULT_BACKOFF_POLICY): number {
  if (!Number.isSafeInteger(attempt) || attempt < 0) {
    throw new RangeError("attempt must be a non-negative integer");
  }
  // Clamp the exponent so very large attempt counts cannot overflow.
  const exponent = Math.min(attempt, 30);
  return Math.min(policy.capMs, policy.baseMs * 2 ** exponent);
}

/**
 * Exponential backoff with full jitter: a delay drawn uniformly from [0, ceiling).
 * `random` must return a value in [0, 1). It is injected so tests are deterministic
 * and production code can pass Math.random.
 */
export function backoffDelayMs(
  attempt: number,
  random: () => number,
  policy: BackoffPolicy = DEFAULT_BACKOFF_POLICY,
): number {
  const sample = random();
  if (!(sample >= 0 && sample < 1)) {
    throw new RangeError("random() must return a value in [0, 1)");
  }
  return Math.floor(sample * backoffCeilingMs(attempt, policy));
}

export type FailureAction =
  | { action: "results" }
  | { action: "retryWithBackoff"; reason: "network" | "rate-limited" | "server-error" }
  | { action: "refreshSessionThenRetry" }
  | { action: "splitBatch" }
  | { action: "permanent"; reason: "vault-not-found" | "request-rejected" | "operation-exceeds-body-budget" | "unexpected-status" };

/**
 * Maps a push HTTP outcome to the next action. `status` is an HTTP status, or
 * "network" when no response was received. 200 and 409 carry per-operation
 * results and are handled by the result reducer, not as failures.
 *
 * `batchSize` decides between retrying and splitting. An error on a batch of one
 * operation cannot be isolated further, so it becomes permanent for that operation.
 */
export function classifyPushFailure(status: number | "network", batchSize: number): FailureAction {
  if (status === "network") return { action: "retryWithBackoff", reason: "network" };
  if (status === 200 || status === 409) return { action: "results" };
  if (status === 401) return { action: "refreshSessionThenRetry" };
  if (status === 429) return { action: "retryWithBackoff", reason: "rate-limited" };
  if (status === 413) {
    return batchSize > 1
      ? { action: "splitBatch" }
      : { action: "permanent", reason: "operation-exceeds-body-budget" };
  }
  if (status === 422) {
    return batchSize > 1
      ? { action: "splitBatch" }
      : { action: "permanent", reason: "request-rejected" };
  }
  if (status === 404) return { action: "permanent", reason: "vault-not-found" };
  if (status >= 500 && status <= 599) return { action: "retryWithBackoff", reason: "server-error" };
  return { action: "permanent", reason: "unexpected-status" };
}
