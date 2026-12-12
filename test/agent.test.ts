// The ACP agent without a daemon: honest capabilities, `_meta.paseo`, the routing of session methods
// to the session handler, and `_paseo/connection` from the connection's state, with the daemon's
// connection replaced by a fake whose state the test drives.
import { describe, expect, test } from "bun:test";
import { client as clientApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { PASEO_EXTENSIONS, startBridge } from "../src/agent.ts";
import { Daemon } from "../src/daemon.ts";
import type { PaseoConnection, PaseoConnectionState } from "../src/paseo-adapter.ts";
import { stubSessionHandler, type SessionHandler } from "../src/sessions.ts";
import type { Target } from "../src/target.ts";
import { BRIDGE_VERSION } from "../src/version.ts";
import { caught, envWith, paseoMeta, spawnBridge, tempDir } from "./bridge-process.ts";

describe("Honest capabilities and Paseo metadata (no daemon)", () => {
  test("capabilities: protocol 1, loadSession, list and resume, text only, no close, delete or additionalDirectories", async () => {
    const paseoHome = tempDir("p1");
    const client = spawnBridge(["--provider", "fake"], envWith({ PASEO_HOME: paseoHome }));
    try {
      const response = await client.initialize();
      expect(response.protocolVersion).toBe(1);
      expect(response.agentInfo).toEqual({ name: "paseo-acp-bridge", title: "Paseo", version: BRIDGE_VERSION });
      const caps = response.agentCapabilities!;
      expect(caps.loadSession).toBe(true);
      expect(caps.sessionCapabilities?.list).toEqual({});
      expect(caps.sessionCapabilities?.resume).toEqual({});
      for (const absent of ["close", "delete", "additionalDirectories", "fork"] as const) expect((caps.sessionCapabilities as Record<string, unknown> | undefined)?.[absent]).toBeUndefined();
      expect(caps.promptCapabilities).toEqual({ image: false, audio: false, embeddedContext: false });
      expect(response.authMethods).toEqual([]);
      const meta = paseoMeta(response);
      expect(meta.version).toBe(BRIDGE_VERSION);
      expect(meta.provider).toBe("fake");
      expect(meta.extensions).toEqual([...PASEO_EXTENSIONS]);
      expect(meta.daemon).toMatchObject({ state: "unreachable", startCommand: `paseo daemon start --home ${paseoHome}`, target: `home ${paseoHome}` });
      expect(meta.serverId).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  test("an unknown extension method is method-not-found; --version and an unknown option", async () => {
    const client = spawnBridge([], envWith({ PASEO_HOME: tempDir("p1") }));
    try {
      await client.initialize();
      expect((await caught(client.agent.request("_paseo/nothing", {}))).code).toBe(-32601);
    } finally {
      await client.close();
    }
    const main = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/main.ts`, "--version"]);
    expect(main.stdout.toString()).toBe(`paseo-acp-bridge ${BRIDGE_VERSION} (@getpaseo/client 0.20.3)\n`);
    const bad = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/main.ts`, "--nope"]);
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr.toString()).toContain("Unknown argument");
  });

  test("no steering: initialize advertises no _meta.steering, and _session/steering is method-not-found", async () => {
    // Paseo's steer interrupts a running turn with an ACP provider, so the bridge does not offer
    // steering; a client queues instead. A later Paseo with a real mid-turn delivery could change this.
    const client = spawnBridge(["--provider", "fake"], envWith({ PASEO_HOME: tempDir("p1") }));
    try {
      const response = (await client.initialize()) as unknown as { _meta?: Record<string, unknown>; agentCapabilities?: { _meta?: Record<string, unknown> } };
      expect(response._meta?.steering).toBeUndefined();
      expect(response.agentCapabilities?._meta?.steering).toBeUndefined();
      const params = { sessionId: "sess_any", prompt: [{ type: "text", text: "and also check the tests" }], _meta: { steering: { idleBehavior: "promptRequired" } } };
      const error = await caught(client.agent.request("_session/steering", params));
      expect(error.code).toBe(-32601);
    } finally {
      await client.close();
    }
  });
});

/** A PaseoConnection stand-in whose connection state the test sets. */
function fakeConnection() {
  const listeners = new Set<(state: PaseoConnectionState) => void>();
  let state: PaseoConnectionState = { status: "connected" };
  let closed = false;
  const connection = {
    api: {} as PaseoConnection["api"],
    serverId: () => (state.status === "connected" ? "srv_fake" : null),
    serverVersion: () => "0.17.5",
    connectionState: () => state,
    subscribeConnectionStatus: (listener: (state: PaseoConnectionState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancelAgent: async () => undefined,
    setAgentMode: async () => undefined,
    setAgentModel: async () => undefined,
    setAgentThinkingOption: async () => undefined,
    importAgent: async () => undefined,
    close: async () => {
      closed = true;
    },
  } as unknown as PaseoConnection;
  return {
    connection,
    set(next: PaseoConnectionState) {
      state = next;
      for (const listener of [...listeners]) listener(next);
    },
    get closed() {
      return closed;
    },
  };
}

/** The bridge in process, over a pair of streams, with a fake daemon connection. */
function inProcess(handler: SessionHandler, options: { accepting?: boolean } = {}) {
  const fake = fakeConnection();
  /** Connections made without reconnecting are the probe's: they count and are accepted or refused. */
  let probes = 0;
  const target: Target = { kind: "host", host: "127.0.0.1:16790", description: "tcp://127.0.0.1:16790", source: "option" };
  const daemon = new Daemon({ target, env: { HOME: tempDir("home") }, connect: async (connectOptions) => {
      if (connectOptions.reconnect?.enabled === false) {
        probes++;
        if (options.accepting === false) throw new Error("nothing accepts");
        return fakeConnection().connection;
      }
      return fake.connection;
    },
  });
  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const notifications: { method: string; params: unknown }[] = [];
  const bridge = startBridge({ stream: { writable: toClient.writable, readable: toAgent.readable }, daemon, handler, defaultProvider: "fake", detection: daemon.detect() });
  const connection = clientApp()
    .onRequest("session/request_permission", async () => ({ outcome: { outcome: "cancelled" } }))
    .onNotification("session/update", async () => undefined)
    .onNotification("*", ({ method, params }) => void notifications.push({ method, params }))
    .connect({ writable: toAgent.writable, readable: toClient.readable }).agent;
  return { fake, daemon, bridge, connection, notifications, probes: () => probes };
}

describe("The agent in process", () => {
  test("session methods reach the handler with a live connection; serverId in _meta.paseo", async () => {
    const seen: string[] = [];
    const handler: SessionHandler = {
      ...stubSessionHandler,
      listSessions: async (_params, context) => {
        seen.push(`list ${context.connection().serverId()} ${context.defaultProvider}`);
        return { sessions: [] };
      },
    };
    const { connection, daemon } = inProcess(handler);
    const init = await connection.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    const meta = paseoMeta(init);
    expect(meta.serverId).toBe("srv_fake");
    expect(meta.daemon).toMatchObject({ state: "connected", serverId: "srv_fake", kind: "host" });
    expect(await connection.request("session/list", {})).toEqual({ sessions: [] });
    expect(seen).toEqual(["list srv_fake fake"]);
    // The stub refuses what is not built yet.
    expect((await caught(connection.request("session/new", { cwd: "/tmp", mcpServers: [] }))).code).toBe(-32601);
    // The bridge starts nothing: the method is gone.
    expect((await caught(connection.request("_paseo/daemon/start", {}))).code).toBe(-32601);
    await daemon.close();
  });

  test("while the SDK reconnects and nothing accepts, a daemon-needing call says the daemon is not running", async () => {
    const { connection, fake, probes, daemon } = inProcess(stubSessionHandler, { accepting: false });
    await connection.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    fake.set({ status: "disconnected", reason: "cut", nextRetryAt: new Date(Date.now() + 3000).toISOString() });
    const error = await caught(connection.request("session/list", {}));
    expect(error.message).toBe("Paseo is not reachable (tcp://127.0.0.1:16790); check the host and that its daemon is running");
    expect(error.message).not.toContain("reconnecting");
    expect(probes()).toBe(1);
    await daemon.close();
  });

  test("_paseo/connection: reconnecting once on a loss, connected on its return, disconnected when given up", async () => {
    const { connection, fake, notifications, daemon } = inProcess(stubSessionHandler);
    await connection.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    fake.set({ status: "disconnected", reason: "cut", nextRetryAt: new Date(Date.now() + 1500).toISOString() });
    fake.set({ status: "connecting", attempt: 1 });
    fake.set({ status: "disconnected", reason: "cut", nextRetryAt: new Date(Date.now() + 3000).toISOString() });
    await Bun.sleep(20);
    // While reconnecting the daemon-needing methods say so.
    const during = await caught(connection.request("session/list", {}));
    expect(during.message).toBe("Lost the connection to Paseo (tcp://127.0.0.1:16790); reconnecting, try again shortly");
    expect(during.data).toEqual({ paseo: { error: "daemon_unreachable", target: "tcp://127.0.0.1:16790" } });
    fake.set({ status: "connected" });
    fake.set({ status: "disconnected", reason: "Incorrect password" });
    await Bun.sleep(50);
    expect(notifications).toEqual([
      { method: "_paseo/connection", params: { state: "reconnecting", target: "tcp://127.0.0.1:16790" } },
      { method: "_paseo/connection", params: { state: "connected", target: "tcp://127.0.0.1:16790" } },
      { method: "_paseo/connection", params: { state: "disconnected", target: "tcp://127.0.0.1:16790" } },
    ]);
    expect(fake.closed).toBe(true);
    expect(daemon.status).toBe("unreachable");
    await daemon.close();
  });
});

const node = Bun.which("node");
describe.skipIf(node === null)(`under Node${node === null ? " (skipped: node is not on the PATH)" : ""}`, () => {
  test("src/main.ts runs under Node's type stripping and answers initialize", async () => {
    const paseoHome = tempDir("p1");
    const { AcpTestClient } = await import("./acp-client.ts");
    const client = AcpTestClient.spawn({ command: [node!, `${import.meta.dir}/../src/main.ts`, "--provider", "fake"], env: envWith({ PASEO_HOME: paseoHome }) });
    try {
      const response = await client.initialize();
      expect(response.agentInfo?.name).toBe("paseo-acp-bridge");
      expect(paseoMeta(response).daemon).toMatchObject({ state: "unreachable", target: `home ${paseoHome}` });
    } finally {
      await client.close();
    }
  });
});
