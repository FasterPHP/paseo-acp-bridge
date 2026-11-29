// A cancelled end of this bridge's own turn that nobody asked for (bridge-sessions "Cancelled turns
// end their requests"): a daemon shutting down cancels its running turns before the connection
// drops, so the end is held briefly; a lost connection makes it `turn_failed`, else `cancelled`.
import { describe, expect, test } from "bun:test";
import { BridgedSession, DAEMON_STOPPED_MESSAGE, UNREQUESTED_CANCEL_HOLD_MS } from "../src/bridged-session.ts";
import { DebugLog } from "../src/log.ts";

function setup(options: { up?: boolean; withConnection?: boolean } = {}) {
  const lost = new Set<() => void>();
  let up = options.up ?? true;
  const handle = { refresh: async () => ({ agent: null }), timeline: { subscribe: () => Object.assign(() => undefined, { ready: Promise.resolve() }) } };
  const session = new BridgedSession({
    agentId: "a1",
    handle: handle as never,
    io: {
      client: { sessionUpdate: async () => undefined } as never,
      notify: async () => undefined,
      log: new DebugLog(false),
      connection: () => ({}) as never,
      ...(options.withConnection === false ? {} : { connectionUp: () => up, onConnectionLost: (listener: () => void) => (lost.add(listener), () => lost.delete(listener)) }),
    } as never,
  });
  const internals = session as unknown as { prompt: unknown; onTurn(params: unknown): Promise<void> };
  function open(cancelRequested: boolean) {
    const outcome: { value?: unknown; error?: { message: string; data: unknown } } = {};
    internals.prompt = {
      clientMessageId: "m1",
      delivery: "sent",
      turnId: "t1",
      cancelRequested,
      resolve: (value: unknown) => void (outcome.value = value),
      reject: (error: { message: string; data: unknown }) => void (outcome.error = error),
    };
    return outcome;
  }
  const end = () => internals.onTurn({ sessionId: "a1", turnId: "t1", state: "cancelled", origin: "self" });
  return {
    open,
    end,
    outcome: undefined as never,
    lose: () => {
      for (const listener of [...lost]) listener();
    },
    setUp: (value: boolean) => void (up = value),
    listeners: () => lost.size,
    session,
  };
}

describe("A cancelled end nobody asked for", () => {
  test("The connection is lost within the window: turn_failed, Paseo stopped", async () => {
    const h = setup();
    const outcome = h.open(false);
    await h.end();
    expect(outcome.value).toBeUndefined();
    expect(outcome.error).toBeUndefined();
    h.setUp(false);
    h.lose();
    expect(outcome.value).toBeUndefined();
    expect(outcome.error?.message).toBe(DAEMON_STOPPED_MESSAGE);
    expect(outcome.error?.data).toMatchObject({ paseo: { error: "turn_failed" } });
    expect(h.listeners()).toBe(0);
  });

  test("The connection is already down when the end arrives: turn_failed at once", async () => {
    const h = setup({ up: false });
    const outcome = h.open(false);
    await h.end();
    expect(outcome.error?.message).toBe(DAEMON_STOPPED_MESSAGE);
  });

  test("The connection stays up: cancelled once the window passes", async () => {
    const h = setup();
    const outcome = h.open(false);
    await h.end();
    await Bun.sleep(UNREQUESTED_CANCEL_HOLD_MS + 200);
    expect(outcome.value).toEqual({ stopReason: "cancelled" });
    expect(outcome.error).toBeUndefined();
    expect(h.listeners()).toBe(0);
  });

  test("A cancel this bridge asked for always resolves cancelled, even with the connection down", async () => {
    const h = setup({ up: false });
    const outcome = h.open(true);
    await h.end();
    expect(outcome.value).toEqual({ stopReason: "cancelled" });
  });

  test("Closing the session releases a held end as cancelled", async () => {
    const h = setup();
    const outcome = h.open(false);
    await h.end();
    h.session.close();
    expect(outcome.value).toEqual({ stopReason: "cancelled" });
    expect(h.listeners()).toBe(0);
  });
});
