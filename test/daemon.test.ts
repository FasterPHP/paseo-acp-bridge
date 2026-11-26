// Daemon detection, the unreachable error, and the start on a client's request, without a daemon:
// every start command here is a stub (first on the PATH, recording its arguments), so neither a
// real `paseo` nor a real `systemctl` ever runs.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { chooseStartMethod, Daemon, unitFilePath, unreachableMessage } from "../src/daemon.ts";
import { BRIDGE_ERROR_RPC_CODE } from "../src/errors.ts";
import type { Target } from "../src/target.ts";
import { caught, envWith, paseoMeta, spawnBridge, stubProgram, tempDir, type StubProgram } from "./bridge-process.ts";

const servers: Server[] = [];
const sockets = new Set<Socket>();
const children: { kill(): void }[] = [];
afterEach(() => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const server of servers.splice(0)) server.close();
  for (const child of children.splice(0)) child.kill();
});

async function server(onSocket: (socket: Socket) => void): Promise<number> {
  const srv = createServer((socket) => {
    sockets.add(socket);
    onSocket(socket);
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address();
  return typeof address === "object" && address ? address.port : 0;
}

/** A port nothing listens on (bound once, then released). */
async function closedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

/** A temporary HOME, a stub directory first on the PATH with `paseo` and `systemctl`, and the env. */
function sandbox(options: { unit?: boolean; paseo?: { status?: number; stderr?: string }; systemctl?: { status?: number; stderr?: string } } = {}) {
  const home = tempDir("home");
  if (options.unit) {
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(join(home, ".config", "systemd", "user", "paseo.service"), "[Service]\nExecStart=/bin/false\n");
  }
  const bin = tempDir("stubs");
  const paseo = stubProgram(bin, "paseo", options.paseo ?? { status: 1, stderr: "stub paseo\\n" });
  const systemctl = stubProgram(bin, "systemctl", options.systemctl ?? { status: 1, stderr: "stub systemctl\\n" });
  const env = envWith({ HOME: home, PASEO_HOME: undefined, PASEO_HOST: undefined, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
  return { home, bin, paseo, systemctl, env };
}

function noCalls(...stubs: StubProgram[]): void {
  for (const stub of stubs) expect(stub.calls()).toEqual([]);
}

function writePid(home: string, listen: string, pid = 1): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid, listen, serverId: "srv_stale" }));
}

describe("Daemon detection by connecting", () => {
  async function initialiseTimed(args: string[], env: Record<string, string | undefined>) {
    const spawned = Date.now();
    const client = spawnBridge(args, env);
    try {
      const sent = Date.now();
      const initialize = await client.initialize();
      return { meta: paseoMeta(initialize), fromRequest: Date.now() - sent, fromSpawn: Date.now() - spawned };
    } finally {
      await client.close();
    }
  }

  test("no paseo.pid: unreachable within 2 s", async () => {
    const box = sandbox();
    const paseoHome = tempDir("p-none");
    const result = await initialiseTimed([], { ...box.env, PASEO_HOME: paseoHome });
    expect(result.meta.daemon).toMatchObject({ state: "unreachable", target: `home ${paseoHome}`, startable: true });
    expect(result.meta.daemon.serverId).toBeUndefined();
    expect(result.fromRequest).toBeLessThan(2000);
    console.log(`no pid file: initialize ${result.fromRequest} ms after the request, ${result.fromSpawn} ms after spawn`);
    noCalls(box.paseo, box.systemctl);
  });

  test("stale pid file: its process is alive, nothing accepts at its listen; unreachable within 2 s", async () => {
    const box = sandbox();
    const paseoHome = tempDir("p-stale");
    const sleeper = Bun.spawn(["sleep", "30"]);
    children.push(sleeper);
    const port = await closedPort();
    writePid(paseoHome, `127.0.0.1:${port}`, sleeper.pid);
    const result = await initialiseTimed([], { ...box.env, PASEO_HOME: paseoHome });
    expect(result.meta.daemon).toMatchObject({ state: "unreachable", target: `127.0.0.1:${port}`, startable: true });
    expect(result.meta.daemon.serverId).toBeUndefined();
    expect(result.fromRequest).toBeLessThan(2000);
    console.log(`stale pid file: initialize ${result.fromRequest} ms after the request, ${result.fromSpawn} ms after spawn`);
    noCalls(box.paseo, box.systemctl);
  });

  test("an endpoint that accepts and closes at once: unreachable within 2 s", async () => {
    const box = sandbox();
    const paseoHome = tempDir("p-refuse");
    const port = await server((socket) => socket.destroy());
    writePid(paseoHome, `127.0.0.1:${port}`);
    const result = await initialiseTimed([], { ...box.env, PASEO_HOME: paseoHome });
    expect(result.meta.daemon).toMatchObject({ state: "unreachable", target: `127.0.0.1:${port}` });
    expect(result.fromRequest).toBeLessThan(2000);
    console.log(`refusing endpoint: initialize ${result.fromRequest} ms after the request, ${result.fromSpawn} ms after spawn`);
  });

  test("an endpoint that accepts and never answers: unreachable within 2 s", async () => {
    const box = sandbox();
    const paseoHome = tempDir("p-silent");
    const port = await server(() => undefined);
    writePid(paseoHome, `127.0.0.1:${port}`);
    const result = await initialiseTimed([], { ...box.env, PASEO_HOME: paseoHome });
    expect(result.meta.daemon).toMatchObject({ state: "unreachable", target: `127.0.0.1:${port}` });
    expect(result.fromRequest).toBeLessThan(2000);
    console.log(`silent endpoint: initialize ${result.fromRequest} ms after the request, ${result.fromSpawn} ms after spawn`);
  });
});

describe("Methods that need the daemon fail readably while it is unreachable", () => {
  test("a plain client asks for sessions (default home, unit file, nothing at 127.0.0.1:16704)", async () => {
    const box = sandbox({ unit: true });
    writePid(join(box.home, ".paseo"), "127.0.0.1:16704");
    const client = spawnBridge([], box.env);
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon).toMatchObject({ state: "unreachable", target: "127.0.0.1:16704", startable: true, start: { method: "systemd", command: "systemctl --user start paseo.service" } });
      const error = await caught(client.connection.listSessions({}));
      expect(error.message).toBe("Paseo is not running (127.0.0.1:16704); start it with: systemctl --user start paseo.service");
      expect(error.code).toBe(BRIDGE_ERROR_RPC_CODE);
      expect(error.code).not.toBe(-32000);
      expect(error.data).toMatchObject({ paseo: { error: "daemon_unreachable", target: "127.0.0.1:16704", startable: true } });
    } finally {
      await client.close();
    }
    noCalls(box.paseo, box.systemctl);
  });

  test("no endpoint published: the message names the home and paseo daemon start with it, no port", async () => {
    const box = sandbox();
    const paseoHome = tempDir("p1");
    const client = spawnBridge([], { ...box.env, PASEO_HOME: paseoHome });
    try {
      await client.initialize();
      const error = await caught(client.connection.listSessions({}));
      expect(error.message).toBe(`Paseo is not running (home ${paseoHome}); start it with: paseo daemon start --home ${paseoHome}`);
      expect(error.message).not.toMatch(/:\d{2,5}\b/);
      expect(error.data).toMatchObject({ paseo: { error: "daemon_unreachable" } });
    } finally {
      await client.close();
    }
  });

  test("session/new, session/load and session/resume fail the same way", async () => {
    const box = sandbox();
    const paseoHome = tempDir("p1");
    const client = spawnBridge([], { ...box.env, PASEO_HOME: paseoHome });
    try {
      await client.initialize();
      const errors = [
        await caught(client.connection.newSession({ cwd: paseoHome, mcpServers: [] })),
        await caught(client.connection.loadSession({ sessionId: "a", cwd: paseoHome, mcpServers: [] })),
        await caught(client.connection.resumeSession({ sessionId: "a", cwd: paseoHome })),
      ];
      for (const error of errors) {
        expect(error.data).toMatchObject({ paseo: { error: "daemon_unreachable" } });
        expect(error.message).toContain("Paseo is not running");
      }
    } finally {
      await client.close();
    }
  });

  test("messages by target", () => {
    const home: Target = { kind: "home", home: "/tmp/p1", isDefault: false, source: "environment" };
    expect(unreachableMessage(home, chooseStartMethod(home, { HOME: "/nowhere" }))).toBe("Paseo is not running (home /tmp/p1); start it with: paseo daemon start --home /tmp/p1");
    const spaced: Target = { kind: "home", home: "/tmp/my home", isDefault: false, source: "option" };
    expect(unreachableMessage(spaced, chooseStartMethod(spaced, {}))).toBe("Paseo is not running (home /tmp/my home); start it with: paseo daemon start --home '/tmp/my home'");
    const host: Target = { kind: "host", host: "127.0.0.1:16703", description: "tcp://127.0.0.1:16703", source: "option" };
    expect(unreachableMessage(host, undefined)).toBe("Paseo is not reachable (tcp://127.0.0.1:16703); check the host and that its daemon is running");
  });
});

describe("Start method by home", () => {
  test("default home with the unit: systemd", () => {
    const box = sandbox({ unit: true });
    const target: Target = { kind: "home", home: join(box.home, ".paseo"), isDefault: true, source: "default" };
    expect(unitFilePath(box.env)).toBe(join(box.home, ".config", "systemd", "user", "paseo.service"));
    expect(chooseStartMethod(target, box.env)).toMatchObject({ method: "systemd", argv: ["systemctl", "--user", "start", "paseo.service"] });
  });

  test("default home without the unit: paseo daemon start", () => {
    const box = sandbox();
    const target: Target = { kind: "home", home: join(box.home, ".paseo"), isDefault: true, source: "default" };
    expect(chooseStartMethod(target, box.env)).toMatchObject({ method: "cli", argv: ["paseo", "daemon", "start", "--home", join(box.home, ".paseo")] });
  });

  test("scratch home, even with the unit present: paseo daemon start with that PASEO_HOME", () => {
    const box = sandbox({ unit: true });
    const target: Target = { kind: "home", home: "/tmp/p1", isDefault: false, source: "environment" };
    expect(chooseStartMethod(target, box.env)).toMatchObject({ method: "cli", argv: ["paseo", "daemon", "start", "--home", "/tmp/p1"], env: { PASEO_HOME: "/tmp/p1" } });
  });

  test("default home with the unit and stub programs: _paseo/daemon/start runs systemctl, not paseo", async () => {
    const box = sandbox({ unit: true, systemctl: { status: 1, stderr: "Failed to start paseo.service: stub\\n" } });
    const client = spawnBridge([], box.env);
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon.start).toEqual({ method: "systemd", command: "systemctl --user start paseo.service" });
      const error = await caught(client.connection.extMethod("_paseo/daemon/start", {}));
      expect(error.data).toMatchObject({ paseo: { error: "daemon_start_failed", method: "systemd", reason: "Failed to start paseo.service: stub" } });
      expect(error.message).toBe("Paseo could not be started (systemctl --user start paseo.service): Failed to start paseo.service: stub");
    } finally {
      await client.close();
    }
    expect(box.systemctl.calls()).toEqual(["--user start paseo.service"]);
    expect(box.paseo.calls()).toEqual([]);
  });

  test("scratch home with the unit present: _paseo/daemon/start runs paseo daemon start with that home", async () => {
    const box = sandbox({ unit: true, paseo: { status: 1, stderr: "stub refused\\n" } });
    const paseoHome = tempDir("p1");
    const client = spawnBridge([], { ...box.env, PASEO_HOME: paseoHome });
    try {
      await client.initialize();
      await caught(client.connection.extMethod("_paseo/daemon/start", {}));
    } finally {
      await client.close();
    }
    expect(box.paseo.calls()).toEqual([`daemon start --home ${paseoHome}`]);
    expect(box.systemctl.calls()).toEqual([]);
  });
});

describe("Daemon start on a client's request", () => {
  test("never on its own: initialize and session/list run no start command", async () => {
    const box = sandbox({ unit: true });
    writePid(join(box.home, ".paseo"), `127.0.0.1:${await closedPort()}`);
    const client = spawnBridge([], box.env);
    try {
      await client.initialize();
      await caught(client.connection.listSessions({}));
      await caught(client.connection.listSessions({}));
    } finally {
      await client.close();
    }
    noCalls(box.paseo, box.systemctl);
  });

  test("host target: unreachable and not startable; _paseo/daemon/start fails without running anything", async () => {
    const box = sandbox({ unit: true });
    const port = await closedPort();
    const client = spawnBridge(["--host", `127.0.0.1:${port}`], box.env);
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon).toMatchObject({ state: "unreachable", target: `tcp://127.0.0.1:${port}`, kind: "host", startable: false });
      expect(meta.daemon.start).toBeUndefined();
      const list = await caught(client.connection.listSessions({}));
      expect(list.message).toBe(`Paseo is not reachable (tcp://127.0.0.1:${port}); check the host and that its daemon is running`);
      const start = await caught(client.connection.extMethod("_paseo/daemon/start", {}));
      expect(start.data).toMatchObject({ paseo: { error: "daemon_start_failed", startable: false } });
      expect(start.message).toBe(`Paseo at tcp://127.0.0.1:${port} cannot be started from here: the bridge starts only a local home's daemon`);
    } finally {
      await client.close();
    }
    noCalls(box.paseo, box.systemctl);
  });

  test("start fails: status 1 and the stderr line `address in use`, sanitised, and nothing retried", async () => {
    const box = sandbox({ paseo: { status: 1, stderr: "starting\\n\\033[31maddress in use\\033[0m\\n" } });
    const paseoHome = tempDir("p1");
    const client = spawnBridge([], { ...box.env, PASEO_HOME: paseoHome });
    try {
      await client.initialize();
      const error = await caught(client.connection.extMethod("_paseo/daemon/start", {}));
      expect(error.code).not.toBe(-32000);
      expect(error.data).toMatchObject({ paseo: { error: "daemon_start_failed", method: "cli", reason: "address in use", status: 1 } });
      expect(error.message).toBe(`Paseo could not be started (paseo daemon start --home ${paseoHome}): address in use`);
      // A following daemon-needing call does not start it again.
      await caught(client.connection.listSessions({}));
      await Bun.sleep(300);
    } finally {
      await client.close();
    }
    expect(box.paseo.calls()).toEqual([`daemon start --home ${paseoHome}`]);
  });

  test("the start program missing from the PATH: daemon_start_failed naming it", async () => {
    const empty = tempDir("empty-path");
    const target: Target = { kind: "home", home: tempDir("p1"), isDefault: false, source: "environment" };
    const daemon = new Daemon({ target, env: { HOME: tempDir("home"), PATH: empty } });
    const error = await caught(daemon.start());
    expect(error.data).toMatchObject({ paseo: { error: "daemon_start_failed", reason: "paseo was not found on the PATH" } });
  });

  test("the command succeeds but nothing is published: daemon_start_failed after the readiness bound", async () => {
    const box = sandbox({ paseo: { status: 0 } });
    const target: Target = { kind: "home", home: tempDir("p1"), isDefault: false, source: "environment" };
    const daemon = new Daemon({ target, env: box.env, startTimeoutMs: 1500 });
    const started = Date.now();
    const error = await caught(daemon.start());
    expect(Date.now() - started).toBeLessThan(5000);
    expect(error.data).toMatchObject({ paseo: { error: "daemon_start_failed" } });
    expect(error.message).toContain(`did not accept connections at home ${target.kind === "home" ? target.home : ""} within 2 s`);
    expect(box.paseo.calls()).toHaveLength(1);
  });
});
