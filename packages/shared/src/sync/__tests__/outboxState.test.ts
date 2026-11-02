import { describe, expect, it } from "vitest";
import {
  IllegalOutboxTransitionError,
  blocksLaterOperations,
  nextOutboxState,
  type SyncOutboxEvent,
  type SyncOutboxState,
} from "../outboxState.js";

const STATES: SyncOutboxState[] = ["pending", "inFlight", "rejected", "failed", "held"];
const EVENTS: SyncOutboxEvent["type"][] = ["send", "acknowledge", "retryLater", "reject", "fail", "hold", "release"];

const EXPECTED: Record<string, string> = {
  "pending:send": "inFlight",
  "pending:fail": "failed",
  "pending:hold": "held",
  "inFlight:acknowledge": "acknowledged",
  "inFlight:retryLater": "pending",
  "inFlight:reject": "rejected",
  "inFlight:fail": "failed",
  "held:release": "pending",
};

describe("outbox state machine", () => {
  it("allows exactly the documented transitions and rejects every other state/event pair", () => {
    for (const state of STATES) {
      for (const type of EVENTS) {
        const key = `${state}:${type}`;
        if (key in EXPECTED) {
          expect(nextOutboxState(state, { type } as SyncOutboxEvent)).toBe(EXPECTED[key]);
        } else {
          expect(() => nextOutboxState(state, { type } as SyncOutboxEvent)).toThrow(IllegalOutboxTransitionError);
        }
      }
    }
  });

  it("treats rejected and failed as terminal until a resolution exists", () => {
    for (const state of ["rejected", "failed"] as const) {
      for (const type of EVENTS) {
        expect(() => nextOutboxState(state, { type } as SyncOutboxEvent)).toThrow(IllegalOutboxTransitionError);
      }
    }
  });

  it("cannot acknowledge an operation that was never sent", () => {
    expect(() => nextOutboxState("pending", { type: "acknowledge" })).toThrow(IllegalOutboxTransitionError);
  });

  it("names the illegal transition in the error", () => {
    try {
      nextOutboxState("held", { type: "send" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(IllegalOutboxTransitionError);
      expect((error as IllegalOutboxTransitionError).message).toBe("Illegal outbox transition: send from held");
    }
  });

  it("blocks later operations only after a rejection or a permanent failure", () => {
    expect(blocksLaterOperations("rejected")).toBe(true);
    expect(blocksLaterOperations("failed")).toBe(true);
    expect(blocksLaterOperations("pending")).toBe(false);
    expect(blocksLaterOperations("inFlight")).toBe(false);
    expect(blocksLaterOperations("held")).toBe(false);
  });
});
