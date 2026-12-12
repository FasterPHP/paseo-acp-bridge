// A daemon connection the SDK gives up on (an authentication failure), without a daemon: the
// adapter's connection state is driven by the test, and the agents are fakes. The scenario against
// a real scratch daemon with a password is in test/given-up.paseo.test.ts.
import { describe, expect, test } from "bun:test";
import { client as clientApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { startBridge } from "../src/agent.ts";
import { Daemon } from "../src/daemon.ts";
import type { PaseoConnection, PaseoConnectionState } from "../src/paseo-adapter.ts";
import { createSessionHandler } from "../src/session-handler.ts";
import type { Target } from "../src/target.ts";
import { caught, tempDir } from "./bridge-process.ts";

const TARGET = "tcp://127.0.0.1:16790";

/** A connection whose state the test sets and whose one agent `a1` never ends its turn. */
function fakeConnection(label: string) {
  const listeners = new Set<(state: PaseoConnectionState) => void>();
  let state: PaseoConnectionState = { status: "connected" };
  const subscriptions: string[] = [];
  const sends: string[] = [];
  const agent = { id: "a1", provider: "fake", status: "idle", cwd: "/tmp", title: null, updatedAt: "2026-01-01T00:00:00Z", archivedAt: null, pendingPermissions: [] };
  const handle = {
    id: "a1",
    current: () => agent,
    refresh: async () => ({ agent }),
    send: async (text: string) => void sends.push(text),
    respondToPermission: async () => undefined,
    timeline: {
      subscribe: () => {
        subscriptions.push(label);
        const unsubscribe = () => undefined;
        return Object.assign(unsubscribe, { ready: Promise.resolve() });
      },
      refetch: async () => ({ epoch: "e1", endCursor: { seq: 0 }, window: { minSeq: 0, maxSeq: 0 }, entries: [], hasMore: false, agent }),
    },
  };
  const connection = {
    api: { agents: { ref: () => handle }, providers: { snapshot: async () => ({ entries: [{ provider: "fake", label: "Fake", models: [] }] }) } },
    serverId: () => "srv_fake",
    serverVersion: () => "0.18.1",
    connectionState: () => state,
    subscribeConnectionStatus: (listener: (state: PaseoConnectionState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancelAgent: async () => undefined,
    close: async () => undefined,
  } as unknown as PaseoConnection;
  return {
    connection,
    subscriptions,
    sends,
    set(next: PaseoConnectionState) {
      state = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}

function setup() {
  const first = fakeConnection("first");
  const second = fakeConnection("second");
  const queue = [first, second];
  const target: Target = { kind: "host", host: "127.0.0.1:16790", description: TARGET, source: "option" };
  const daemon = new Daemon({ target, env: { HOME: tempDir("home") }, connect: async () => queue.shift()!.connection });
  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const notifications: { method: string; params: unknown }[] = [];
  startBridge({ stream: { writable: toClient.writable, readable: toAgent.readable }, daemon, handler: createSessionHandler(), defaultProvider: "fake", detection: daemon.detect() });
  const connection = clientApp()
    .onRequest("session/request_permission", async () => ({ outcome: { outcome: "cancelled" } }))
    .onNotification("session/update", async () => undefined)
    .onNotification("*", ({ method, params }) => void notifications.push({ method, params }))
    .connect({ writable: toAgent.writable, readable: toClient.readable }).agent;
  return { first, second, daemon, connection, notifications };
}

const states = (notifications: { method: string; params: unknown }[]) => notifications.filter((n) => n.method === "_paseo/connection").map((n) => (n.params as { state: string }).state);

describe("A connection the SDK gives up on", () => {
  test("Given up: the client receives _paseo/connection disconnected exactly once", async () => {
    const { first, daemon, connection, notifications } = setup();
    await connection.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    first.set({ status: "disconnected", reason: "Incorrect password" });
    first.set({ status: "disconnected", reason: "Incorrect password" });
    await Bun.sleep(50);
    expect(states(notifications)).toEqual(["disconnected"]);
    expect(daemon.status).toBe("unreachable");
    await daemon.close();
  });

  test("Prompt open when the connection is given up: it fails with daemon_auth_failed naming the target and PASEO_PASSWORD, and nothing else is sent for it", async () => {
    const { first, daemon, connection, notifications } = setup();
    await connection.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    await connection.request("session/resume", { sessionId: "a1", cwd: "/tmp" });
    const prompt = caught(connection.request("session/prompt", { sessionId: "a1", prompt: [{ type: "text", text: "hello" }] }));
    await Bun.sleep(100);
    expect(first.sends).toEqual(["hello"]);
    first.set({ status: "disconnected", reason: "Incorrect password" });
    const error = await prompt;
    expect(error.data).toEqual({ paseo: { error: "daemon_auth_failed", target: TARGET } });
    expect(error.message).toContain(TARGET);
    expect(error.message).toContain("PASEO_PASSWORD");
    expect(error.code).toBe(-32603);
    await Bun.sleep(50);
    expect(states(notifications)).toEqual(["disconnected"]);
    await daemon.close();
  });

  test("a session is bound again on the next connection and its prompt goes out on it, after the connection is back", async () => {
    const { first, second, daemon, connection, notifications } = setup();
    await connection.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    await connection.request("session/resume", { sessionId: "a1", cwd: "/tmp" });
    expect(first.subscriptions).toEqual(["first"]);
    first.set({ status: "disconnected", reason: "Incorrect password" });
    await Bun.sleep(50);
    // The next daemon-needing call connects afresh and binds the session to the new connection.
    const prompt = connection.request("session/prompt", { sessionId: "a1", prompt: [{ type: "text", text: "again" }] });
    await Bun.sleep(300);
    expect(second.subscriptions).toEqual(["second"]);
    expect(second.sends).toEqual(["again"]);
    expect(first.sends).toEqual([]);
    expect(states(notifications)).toEqual(["disconnected", "connected"]);
    void prompt.catch(() => undefined);
    await daemon.close();
  });
});
