// Daemon detection, the unreachable error and the start command the bridge names, without a
// daemon. The bridge starts nothing: `paseo` and `systemctl` are stubs first on the PATH that
// record their arguments, so a test that finds no recorded call proves neither was run, and a
// real one never could.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { Daemon, desktopInstalled, startCommand, unitFilePath, unreachableMessage } from "../src/daemon.ts";
import { BRIDGE_ERROR_RPC_CODE } from "../src/errors.ts";
import type { Target } from "../src/target.ts";
import { caught, envWith, paseoMeta, spawnBridge, stubProgram, tempDir, type StubProgram } from "./bridge-process.ts";
import { bound } from "./timing.ts";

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
function sandbox(options: { unit?: boolean; desktop?: boolean; paseo?: { status?: number; stderr?: string }; systemctl?: { status?: number; stderr?: string } } = {}) {
  const home = tempDir("home");
  if (options.unit) {
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(join(home, ".config", "systemd", "user", "paseo.service"), "[Service]\nExecStart=/bin/false\n");
  }
  const bin = tempDir("stubs");
  const data = tempDir("share");
  if (options.desktop) {
    mkdirSync(join(data, "applications"), { recursive: true });
    writeFileSync(join(data, "applications", "Paseo.desktop"), "[Desktop Entry]\nName=Paseo\n");
  }
  const paseo = stubProgram(bin, "paseo", options.paseo ?? { status: 1, stderr: "stub paseo\\n" });
  const systemctl = stubProgram(bin, "systemctl", options.systemctl ?? { status: 1, stderr: "stub systemctl\\n" });
  const env = envWith({ HOME: home, PASEO_HOME: undefined, PASEO_HOST: undefined, XDG_DATA_HOME: data, XDG_DATA_DIRS: join(data, "none"), PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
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
    expect(result.meta.daemon).toMatchObject({ state: "unreachable", target: `home ${paseoHome}`, startCommand: `paseo daemon start --home ${paseoHome}` });
    expect(result.meta.daemon.serverId).toBeUndefined();
    expect(result.fromRequest).toBeLessThan(bound(2000));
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
    expect(result.meta.daemon).toMatchObject({ state: "unreachable", target: `127.0.0.1:${port}`, startCommand: `paseo daemon start --home ${paseoHome}` });
    expect(result.meta.daemon.serverId).toBeUndefined();
    expect(result.fromRequest).toBeLessThan(bound(2000));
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
    expect(result.fromRequest).toBeLessThan(bound(2000));
    console.log(`refusing endpoint: initialize ${result.fromRequest} ms after the request, ${result.fromSpawn} ms after spawn`);
  });

  test("an endpoint that accepts and never answers: unreachable within 2 s", async () => {
    const box = sandbox();
    const paseoHome = tempDir("p-silent");
    const port = await server(() => undefined);
    writePid(paseoHome, `127.0.0.1:${port}`);
    const result = await initialiseTimed([], { ...box.env, PASEO_HOME: paseoHome });
    expect(result.meta.daemon).toMatchObject({ state: "unreachable", target: `127.0.0.1:${port}` });
    expect(result.fromRequest).toBeLessThan(bound(2000));
    console.log(`silent endpoint: initialize ${result.fromRequest} ms after the request, ${result.fromSpawn} ms after spawn`);
  });
});

describe("Methods that need the daemon fail readably while it is unreachable", () => {
  test("Desktop installed: the message ends with the Desktop hint and initialize says so", async () => {
    const box = sandbox({ unit: true, desktop: true });
    writePid(join(box.home, ".paseo"), "127.0.0.1:16704");
    const client = spawnBridge([], box.env);
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon).toMatchObject({ state: "unreachable", startCommand: "systemctl --user start paseo.service", desktop: true });
      const error = await caught(client.agent.request("session/list", {}));
      expect(error.message).toBe("Paseo is not running (127.0.0.1:16704); start it with: `systemctl --user start paseo.service`, or open Paseo Desktop");
    } finally {
      await client.close();
    }
  });

  test("a plain client asks for sessions (default home, unit file, nothing at 127.0.0.1:16704)", async () => {
    const box = sandbox({ unit: true });
    writePid(join(box.home, ".paseo"), "127.0.0.1:16704");
    const client = spawnBridge([], box.env);
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon).toMatchObject({ state: "unreachable", target: "127.0.0.1:16704", startCommand: "systemctl --user start paseo.service" });
      const error = await caught(client.agent.request("session/list", {}));
      expect(error.message).toBe("Paseo is not running (127.0.0.1:16704); start it with: `systemctl --user start paseo.service`");
      expect(error.code).toBe(BRIDGE_ERROR_RPC_CODE);
      expect(error.code).not.toBe(-32000);
      expect(error.data).toEqual({ paseo: { error: "daemon_unreachable", target: "127.0.0.1:16704" } });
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
      const error = await caught(client.agent.request("session/list", {}));
      expect(error.message).toBe(`Paseo is not running (home ${paseoHome}); start it with: \`paseo daemon start --home ${paseoHome}\``);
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
        await caught(client.agent.request("session/new", { cwd: paseoHome, mcpServers: [] })),
        await caught(client.agent.request("session/load", { sessionId: "a", cwd: paseoHome, mcpServers: [] })),
        await caught(client.agent.request("session/resume", { sessionId: "a", cwd: paseoHome })),
      ];
      for (const error of errors) {
        expect(error.data).toMatchObject({ paseo: { error: "daemon_unreachable" } });
        expect(error.message).toContain("Paseo is not running");
      }
    } finally {
      await client.close();
    }
  });

  test("the default home on macOS: open Paseo Desktop or run the bare command, with ~ for the home; Linux and other homes unchanged", () => {
    const env = { HOME: "/Users/m" };
    const home: Target = { kind: "home", home: "/Users/m/.paseo", isDefault: true, source: "default" };
    const mac = (target: Target) => unreachableMessage(target, startCommand(target, env), false, { platform: "darwin", env });
    expect(mac(home)).toBe("Paseo is not running (home ~/.paseo); open Paseo Desktop, or start it with: `paseo daemon start`");
    expect(startCommand(home, env)).toBe("paseo daemon start --home /Users/m/.paseo");
    expect(unreachableMessage(home, startCommand(home, env), false, { platform: "linux", env })).toBe("Paseo is not running (home /Users/m/.paseo); start it with: `paseo daemon start --home /Users/m/.paseo`");
    const other: Target = { kind: "home", home: "/tmp/p1", isDefault: false, source: "environment" };
    expect(mac(other)).toBe("Paseo is not running (home /tmp/p1); start it with: `paseo daemon start --home /tmp/p1`");
    expect(unreachableMessage(home, undefined, true, { platform: "darwin", env })).toBe("Lost the connection to Paseo (home /Users/m/.paseo); reconnecting, try again shortly");
  });

  test("Desktop named after the start command when installed", () => {
    const home: Target = { kind: "home", home: "/home/m/.paseo", isDefault: true, source: "default" };
    expect(unreachableMessage(home, "systemctl --user start paseo.service", false, { platform: "linux", desktop: true })).toBe(
      "Paseo is not running (home /home/m/.paseo); start it with: `systemctl --user start paseo.service`, or open Paseo Desktop",
    );
    expect(unreachableMessage(home, "systemctl --user start paseo.service", false, { platform: "linux", desktop: false })).toBe(
      "Paseo is not running (home /home/m/.paseo); start it with: `systemctl --user start paseo.service`",
    );
  });

  test("Desktop detection by platform, with injected checks", () => {
    const only = (...paths: string[]) => (path: string) => paths.includes(path);
    expect(desktopInstalled({ platform: "darwin", env: { HOME: "/Users/m" }, exists: only("/Applications/Paseo.app") })).toBe(true);
    expect(desktopInstalled({ platform: "darwin", env: { HOME: "/Users/m" }, exists: only("/Users/m/Applications/Paseo.app") })).toBe(true);
    expect(desktopInstalled({ platform: "darwin", env: { HOME: "/Users/m" }, exists: only() })).toBe(false);
    const none = () => [];
    expect(desktopInstalled({ platform: "linux", env: { HOME: "/h", PATH: "/usr/bin:/opt/bin" }, exists: only("/opt/bin/paseo-desktop"), list: none })).toBe(true);
    expect(desktopInstalled({ platform: "linux", env: { HOME: "/h", PATH: "/usr/bin" }, exists: only(), list: (d) => (d === "/usr/share/applications" ? ["Paseo.desktop"] : []) })).toBe(true);
    expect(desktopInstalled({ platform: "linux", env: { HOME: "/h", PATH: "/usr/bin" }, exists: only(), list: (d) => (d === "/h/.local/share/applications" ? ["paseo-beta.desktop"] : []) })).toBe(true);
    expect(desktopInstalled({ platform: "linux", env: { HOME: "/h", PATH: "/usr/bin" }, exists: only(), list: (d) => (d === "/usr/share/applications" ? ["firefox.desktop"] : []) })).toBe(false);
  });

  test("_meta.paseo.daemon.desktop only for the default home with Desktop installed", async () => {
    const mk = (target: Target, installed: boolean) => new Daemon({ target, env: {}, desktopInstalled: () => installed });
    const def: Target = { kind: "home", home: "/h/.paseo", isDefault: true, source: "default" };
    const other: Target = { kind: "home", home: "/tmp/p1", isDefault: false, source: "option" };
    const host: Target = { kind: "host", host: "127.0.0.1:16703", description: "tcp://127.0.0.1:16703", source: "option" };
    expect(mk(def, true).info().desktop).toBe(true);
    expect(mk(def, false).info().desktop).toBeUndefined();
    expect(mk(other, true).info().desktop).toBeUndefined();
    expect(mk(host, true).info().desktop).toBeUndefined();
    expect(mk(def, true).unreachableError().message).toContain(", or open Paseo Desktop");
  });

  test("messages by target", () => {
    const home: Target = { kind: "home", home: "/tmp/p1", isDefault: false, source: "environment" };
    expect(unreachableMessage(home, startCommand(home, { HOME: "/nowhere" }))).toBe("Paseo is not running (home /tmp/p1); start it with: `paseo daemon start --home /tmp/p1`");
    const spaced: Target = { kind: "home", home: "/tmp/my home", isDefault: false, source: "option" };
    expect(unreachableMessage(spaced, startCommand(spaced, {}))).toBe("Paseo is not running (home /tmp/my home); start it with: `paseo daemon start --home '/tmp/my home'`");
    const host: Target = { kind: "host", host: "127.0.0.1:16703", description: "tcp://127.0.0.1:16703", source: "option" };
    expect(unreachableMessage(host, undefined)).toBe("Paseo is not reachable (tcp://127.0.0.1:16703); check the host and that its daemon is running");
  });
});

describe("Start command shown", () => {
  test("Default home with the unit: systemctl --user start paseo.service, run by nobody", async () => {
    const box = sandbox({ unit: true });
    const target: Target = { kind: "home", home: join(box.home, ".paseo"), isDefault: true, source: "default" };
    expect(unitFilePath(box.env)).toBe(join(box.home, ".config", "systemd", "user", "paseo.service"));
    expect(startCommand(target, box.env)).toBe("systemctl --user start paseo.service");
    writePid(target.home, `127.0.0.1:${await closedPort()}`);
    const client = spawnBridge([], box.env);
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon.startCommand).toBe("systemctl --user start paseo.service");
      const error = await caught(client.agent.request("session/list", {}));
      expect(error.message).toEndWith("start it with: `systemctl --user start paseo.service`");
      await caught(client.agent.request("session/new", { cwd: box.home, mcpServers: [] }));
      await Bun.sleep(300);
    } finally {
      await client.close();
    }
    noCalls(box.paseo, box.systemctl);
  });

  test("default home without the unit: paseo daemon start with the home", () => {
    const box = sandbox();
    const target: Target = { kind: "home", home: join(box.home, ".paseo"), isDefault: true, source: "default" };
    expect(startCommand(target, box.env)).toBe(`paseo daemon start --home ${join(box.home, ".paseo")}`);
  });

  test("Scratch home, even with the unit present: paseo daemon start --home, run by nobody", async () => {
    const box = sandbox({ unit: true });
    const paseoHome = tempDir("p1");
    expect(startCommand({ kind: "home", home: "/tmp/p1", isDefault: false, source: "environment" }, box.env)).toBe("paseo daemon start --home /tmp/p1");
    const client = spawnBridge([], { ...box.env, PASEO_HOME: paseoHome });
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon.startCommand).toBe(`paseo daemon start --home ${paseoHome}`);
      const error = await caught(client.agent.request("session/list", {}));
      expect(error.message).toEndWith(`start it with: \`paseo daemon start --home ${paseoHome}\``);
      await Bun.sleep(300);
    } finally {
      await client.close();
    }
    noCalls(box.paseo, box.systemctl);
  });

  test("Host target: no command named, the check-the-host message, nothing run", async () => {
    const box = sandbox({ unit: true });
    const port = await closedPort();
    const client = spawnBridge(["--host", `127.0.0.1:${port}`], box.env);
    try {
      const meta = paseoMeta(await client.initialize());
      expect(meta.daemon).toMatchObject({ state: "unreachable", target: `tcp://127.0.0.1:${port}`, kind: "host" });
      expect(meta.daemon.startCommand).toBeUndefined();
      const list = await caught(client.agent.request("session/list", {}));
      expect(list.message).toBe(`Paseo is not reachable (tcp://127.0.0.1:${port}); check the host and that its daemon is running`);
      expect(list.data).toEqual({ paseo: { error: "daemon_unreachable", target: `tcp://127.0.0.1:${port}` } });
    } finally {
      await client.close();
    }
    noCalls(box.paseo, box.systemctl);
  });

  test("the daemon start is gone: initialize no longer carries startable, start or daemon_start, and _paseo/daemon/start is method not found", async () => {
    const box = sandbox({ unit: true });
    const client = spawnBridge([], box.env);
    try {
      const initialize = await client.initialize();
      const meta = paseoMeta(initialize);
      expect(meta.extensions).not.toContain("daemon_start");
      expect(meta.daemon.startable).toBeUndefined();
      expect(meta.daemon.start).toBeUndefined();
      const error = await caught(client.agent.request("_paseo/daemon/start", {}));
      expect(error.code).toBe(-32601);
    } finally {
      await client.close();
    }
    noCalls(box.paseo, box.systemctl);
  });
});
