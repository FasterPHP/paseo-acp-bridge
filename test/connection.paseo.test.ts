// The bridge's connection against a real scratch daemon: `initialize` connected and unreachable,
// the start command named, a host target, and `_paseo/connection` through a cut.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PASEO_EXTENSIONS } from "../src/agent.ts";
import { AcpTestClient } from "./acp-client.ts";
import { BRIDGE_BIN, caught, envWith, paseoMeta, spawnBridge, tempDir } from "./bridge-process.ts";
import { CutProxy } from "./cut-proxy.ts";
import { daemonTestGate, startScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();
const cleanups: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
}, 60_000);

describe.skipIf(!gate.enabled)(`connection against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  test("initialize connected: serverId, provider and extensions, in under 1 s", async () => {
    const daemon = await startScratchDaemon();
    cleanups.push(() => daemon.stop());
    try {
      for (const [label, command] of [
        ["bun src/main.ts", undefined],
        ["bin/paseo-acp-bridge", [BRIDGE_BIN, "--provider", "fake"]],
      ] as const) {
        const spawned = Date.now();
        const client = command ? AcpTestClient.spawn({ command: [...command], env: daemon.env() }) : spawnBridge(["--provider", "fake"], daemon.env());
        try {
          const sent = Date.now();
          const response = await client.initialize();
          const ms = Date.now() - sent;
          const meta = paseoMeta(response);
          expect(meta.daemon).toMatchObject({ state: "connected", target: daemon.listen, serverId: daemon.serverId, startCommand: `paseo daemon start --home ${daemon.home}`, version: "0.18.1" });
          expect(meta.serverId).toBe(daemon.serverId);
          expect(meta.provider).toBe("fake");
          expect(meta.extensions).toEqual([...PASEO_EXTENSIONS]);
          expect(ms).toBeLessThan(1000);
          console.log(`${label}: initialize connected ${ms} ms after the request, ${Date.now() - spawned} ms after spawn`);
        } finally {
          await client.close();
        }
      }
    } finally {
      await daemon.stop();
    }
  }, 90_000);

  test("initialize unreachable once the scratch daemon is stopped: the start command, no serverId", async () => {
    const daemon = await startScratchDaemon();
    cleanups.push(() => rmSync(daemon.home, { recursive: true, force: true }));
    await daemon.stop({ keepHome: true });
    console.log(`after paseo daemon stop, paseo.pid ${existsSync(join(daemon.home, "paseo.pid")) ? "remains" : "is gone"}`);
    const client = spawnBridge(["--provider", "fake"], daemon.env());
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon.state).toBe("unreachable");
      expect(meta.daemon.startCommand).toBe(`paseo daemon start --home ${daemon.home}`);
      expect(meta.daemon.startable).toBeUndefined();
      expect(meta.daemon.serverId).toBeUndefined();
      expect(meta.serverId).toBeUndefined();
      const error = await caught(client.connection.listSessions({}));
      console.log(`session/list while stopped: ${error.message}`);
      expect(error.data).toEqual({ paseo: { error: "daemon_unreachable", target: `home ${daemon.home}` } });
    } finally {
      await client.close();
    }
    rmSync(daemon.home, { recursive: true, force: true });
  }, 90_000);

  test("Slim data for a stopped daemon: session/new fails with exactly the kind and the target, the start command in the message", async () => {
    const daemon = await startScratchDaemon();
    cleanups.push(() => rmSync(daemon.home, { recursive: true, force: true }));
    await daemon.stop({ keepHome: true });
    const client = spawnBridge(["--provider", "fake"], daemon.env());
    try {
      await client.initialize();
      const error = await caught(client.connection.newSession({ cwd: daemon.home, mcpServers: [] }));
      expect(error.data).toEqual({ paseo: { error: "daemon_unreachable", target: `home ${daemon.home}` } });
      expect(error.message).toBe(`Paseo is not running (home ${daemon.home}); start it with: paseo daemon start --home ${daemon.home}`);
    } finally {
      await client.close();
    }
  }, 90_000);

  test("a --host target reaches the daemon and names no start command", async () => {
    const daemon = await startScratchDaemon();
    cleanups.push(() => daemon.stop());
    const client = spawnBridge(["--host", daemon.listen], envWith({ PASEO_HOME: undefined }));
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon).toMatchObject({ state: "connected", kind: "host", serverId: daemon.serverId, target: `tcp://${daemon.listen}` });
      expect(meta.daemon.startCommand).toBeUndefined();
    } finally {
      await client.close();
      await daemon.stop();
    }
  }, 90_000);

  test("a cut and its end: _paseo/connection reconnecting, then connected", async () => {
    const daemon = await startScratchDaemon();
    cleanups.push(() => daemon.stop());
    const proxy = await CutProxy.start({ target: daemon.listen });
    cleanups.push(() => proxy.close());
    const client = spawnBridge(["--host", proxy.listen, "--debug"], envWith({ PASEO_HOME: undefined }));
    try {
      expect(paseoMeta(await client.initialize()).daemon.state).toBe("connected");
      const cutAt = Date.now();
      void proxy.cut(5000);
      const connection = () => client.notifications("_paseo/connection").map((entry) => entry.params as { state: string; target: string });
      await client.waitFor(() => (connection().some((n) => n.state === "reconnecting") ? true : undefined), 10_000, "reconnecting");
      const reconnectingMs = Date.now() - cutAt;
      await client.waitFor(() => (connection().some((n) => n.state === "connected") ? true : undefined), 30_000, "connected");
      const connectedMs = Date.now() - cutAt;
      console.log(`cut of 5 s: reconnecting after ${reconnectingMs} ms, connected after ${connectedMs} ms`);
      expect(connection()).toEqual([
        { state: "reconnecting", target: `tcp://${proxy.listen}` },
        { state: "connected", target: `tcp://${proxy.listen}` },
      ]);
      expect(connectedMs).toBeGreaterThanOrEqual(5000);
    } finally {
      await client.close();
      await proxy.close();
      await daemon.stop();
    }
  }, 120_000);

  test("Daemon gone under a running bridge: three seconds after the daemon stops, session/new says it is not running, not reconnecting", async () => {
    const daemon = await startScratchDaemon();
    cleanups.push(() => rmSync(daemon.home, { recursive: true, force: true }));
    const client = spawnBridge(["--provider", "fake", "--debug"], daemon.env());
    try {
      expect(paseoMeta(await client.initialize()).daemon.state).toBe("connected");
      await daemon.stop({ keepHome: true });
      const connection = () => client.notifications("_paseo/connection").map((entry) => (entry.params as { state: string }).state);
      await client.waitFor(() => (connection().includes("reconnecting") ? true : undefined), 15_000, "reconnecting");
      await Bun.sleep(3000);
      const error = await caught(client.connection.newSession({ cwd: daemon.home, mcpServers: [] }));
      expect(error.message).toBe(`Paseo is not running (home ${daemon.home}); start it with: paseo daemon start --home ${daemon.home}`);
      expect(error.message).not.toContain("reconnecting");
      expect(error.data).toEqual({ paseo: { error: "daemon_unreachable", target: `home ${daemon.home}` } });
      // The link state is the SDK's: still reconnecting, never started by the bridge.
      expect(connection()).toEqual(["reconnecting"]);
      expect(existsSync(join(daemon.home, "paseo.pid"))).toBe(false);
    } finally {
      await client.close();
    }
  }, 120_000);

  test("Link cut, daemon still there: the proxy accepts again before the SDK is back, and session/list says the connection is lost", async () => {
    const daemon = await startScratchDaemon();
    cleanups.push(() => daemon.stop());
    const proxy = await CutProxy.start({ target: daemon.listen });
    cleanups.push(() => proxy.close());
    const client = spawnBridge(["--host", proxy.listen, "--debug"], envWith({ PASEO_HOME: undefined }));
    try {
      expect(paseoMeta(await client.initialize()).daemon.state).toBe("connected");
      await proxy.cut(2500);
      const connection = () => client.notifications("_paseo/connection").map((entry) => (entry.params as { state: string }).state);
      await client.waitFor(() => (connection().includes("reconnecting") ? true : undefined), 10_000, "reconnecting");
      // While the proxy refuses, nothing accepts: the daemon looks gone.
      const during = await caught(client.connection.listSessions({}));
      expect(during.message).toBe(`Paseo is not reachable (tcp://${proxy.listen}); check the host and that its daemon is running`);
      await proxy.restored();
      const error = await caught(client.connection.listSessions({}));
      expect(error.message).toStartWith("Lost the connection to Paseo");
      expect(error.message).toContain("reconnecting");
      expect(error.data).toEqual({ paseo: { error: "daemon_unreachable", target: `tcp://${proxy.listen}` } });
      await client.waitFor(() => (connection().includes("connected") ? true : undefined), 30_000, "connected");
      expect((await client.connection.listSessions({})).sessions).toEqual([]);
    } finally {
      await client.close();
      await proxy.close();
      await daemon.stop();
    }
  }, 120_000);
});
