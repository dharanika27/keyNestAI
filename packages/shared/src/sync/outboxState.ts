/**
 * Explicit lifecycle for a local outbox operation.
 *
 *   pending  --send-->        inFlight
 *   inFlight --acknowledge--> acknowledged   (entry is removed; terminal)
 *   inFlight --retryLater-->  pending        (transient failure; same operation ID)
 *   inFlight --reject-->      rejected       (server conflict or not_found; terminal until resolved)
 *   inFlight --fail-->        failed         (permanent client or contract error)
 *   pending  --fail-->        failed         (invalid locally, e.g. oversized)
 *   pending  --hold-->        held           (an earlier operation for the same record is blocking)
 *   held     --release-->     pending        (the blocking operation was resolved)
 *
 * Any other event for a state is an error, so a bug cannot silently skip a step.
 * This module is pure: persistence is a separate concern.
 */

export type SyncOutboxState = "pending" | "inFlight" | "rejected" | "failed" | "held";

export type SyncOutboxEvent =
  | { type: "send" }
  | { type: "acknowledge" }
  | { type: "retryLater" }
  | { type: "reject" }
  | { type: "fail" }
  | { type: "hold" }
  | { type: "release" };

export type SyncOutboxTransition = SyncOutboxState | "acknowledged";

export class IllegalOutboxTransitionError extends Error {
  readonly state: SyncOutboxState;
  readonly eventType: SyncOutboxEvent["type"];

  constructor(state: SyncOutboxState, eventType: SyncOutboxEvent["type"]) {
    super(`Illegal outbox transition: ${eventType} from ${state}`);
    this.name = "IllegalOutboxTransitionError";
    this.state = state;
    this.eventType = eventType;
  }
}

const TRANSITIONS: Record<SyncOutboxState, Partial<Record<SyncOutboxEvent["type"], SyncOutboxTransition>>> = {
  pending: { send: "inFlight", fail: "failed", hold: "held" },
  inFlight: { acknowledge: "acknowledged", retryLater: "pending", reject: "rejected", fail: "failed" },
  held: { release: "pending" },
  rejected: {},
  failed: {},
};

export function nextOutboxState(state: SyncOutboxState, event: SyncOutboxEvent): SyncOutboxTransition {
  const next = TRANSITIONS[state][event.type];
  if (next === undefined) {
    throw new IllegalOutboxTransitionError(state, event.type);
  }
  return next;
}

/** Whether a record's later operations must wait behind this operation. */
export function blocksLaterOperations(state: SyncOutboxState): boolean {
  return state === "rejected" || state === "failed";
}
