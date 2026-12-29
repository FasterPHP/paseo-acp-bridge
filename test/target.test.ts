// The daemon target: precedence, TARGET_AMBIGUOUS, the endpoint from `paseo.pid` and credentials.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { DebugLog } from "../src/log.ts";
import type { PaseoConnectOptions, PaseoConnection } from "../src/paseo-adapter.ts";
import {
  connectionRoutes,
  describeTarget,
  normaliseEndpoint,
  publishedEndpoint,
  publishedOwnerEndpoint,
  resolveCredentials,
  selectTarget,
  type Target,
  TargetError,
} from "../src/target.ts";
import { caught, envWith, spawnBridge, tempDir, BRIDGE_MAIN } from "./bridge-process.ts";

const HOME = process.env.HOME!;
const TOKEN = "A".repeat(43);

function errorOf(run: () => unknown): TargetError {
  try {
    run();
  } catch (error) {
    if (error instanceof TargetError) return error;
    throw error;
  }
  throw new Error("expected a TargetError");
}

describe("Daemon target precedence", () => {
  const env = (vars: Record<string, string>) => ({ HOME, ...vars });

  test("nothing given: the default home of HOME", () => {
    expect(selectTarget({}, env({}))).toEqual({ kind: "home", home: join(HOME, ".paseo"), isDefault: true, source: "default" });
  });

  test("home from the environment", () => {
    expect(selectTarget({}, env({ PASEO_HOME: "/tmp/p1" }))).toEqual({ kind: "home", home: "/tmp/p1", isDefault: false, source: "environment" });
  });

  test("host from the environment", () => {
    expect(selectTarget({}, env({ PASEO_HOST: "127.0.0.1:16701" }))).toMatchObject({ kind: "host", host: "127.0.0.1:16701", source: "environment" });
  });

  test("option wins: --host over PASEO_HOME", () => {
    expect(selectTarget({ host: "127.0.0.1:16701" }, env({ PASEO_HOME: "/tmp/p1" }))).toMatchObject({ kind: "host", host: "127.0.0.1:16701", source: "option" });
  });

  test("option wins: --home over PASEO_HOST, and over both variables", () => {
    expect(selectTarget({ home: "/tmp/p2" }, env({ PASEO_HOST: "127.0.0.1:16701" }))).toEqual({ kind: "home", home: "/tmp/p2", isDefault: false, source: "option" });
    expect(selectTarget({ home: "/tmp/p2" }, env({ PASEO_HOST: "127.0.0.1:16701", PASEO_HOME: "/tmp/p1" }))).toMatchObject({ kind: "home", home: "/tmp/p2" });
  });

  test("option wins: --home over PASEO_HOME, --host over PASEO_HOST", () => {
    expect(selectTarget({ home: "/tmp/p2" }, env({ PASEO_HOME: "/tmp/p1" }))).toMatchObject({ kind: "home", home: "/tmp/p2", isDefault: false });
    expect(selectTarget({ host: "127.0.0.1:16702" }, env({ PASEO_HOST: "127.0.0.1:16701" }))).toMatchObject({ kind: "host", host: "127.0.0.1:16702" });
  });

  test("a home given as --home ~/.paseo is not the default home for the start method", () => {
    expect(selectTarget({ home: join(HOME, ".paseo") }, env({}))).toMatchObject({ isDefault: false });
  });

  test("ambiguous: both variables", () => {
    const error = errorOf(() => selectTarget({}, env({ PASEO_HOME: "/tmp/p1", PASEO_HOST: "127.0.0.1:16701" })));
    expect(error.code).toBe("TARGET_AMBIGUOUS");
    expect(error.message).toContain("PASEO_HOME");
    expect(error.message).toContain("PASEO_HOST");
  });

  test("ambiguous: both options", () => {
    const error = errorOf(() => selectTarget({ home: "/tmp/p1", host: "127.0.0.1:16701" }, env({})));
    expect(error.code).toBe("TARGET_AMBIGUOUS");
    expect(error.message).toContain("--home");
    expect(error.message).toContain("--host");
  });

  test("an empty option is invalid, an empty variable is ignored", () => {
    expect(errorOf(() => selectTarget({ home: " " }, env({}))).code).toBe("TARGET_INVALID");
    expect(selectTarget({}, env({ PASEO_HOME: "", PASEO_HOST: "" }))).toMatchObject({ kind: "home", isDefault: true });
  });

  test("a host's description never holds its password", () => {
    const target = selectTarget({ host: "tcp://127.0.0.1:16701?password=s3cret" }, env({}));
    expect(describeTarget(target)).toBe("tcp://127.0.0.1:16701");
    expect(JSON.stringify({ ...target, host: undefined })).not.toContain("s3cret");
  });
});

describe("TARGET_AMBIGUOUS as a start-up error", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function listening(): Promise<{ port: number; accepted: () => number }> {
    let accepted = 0;
    server = createServer((socket) => {
      accepted++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    return { port: typeof address === "object" && address ? address.port : 0, accepted: () => accepted };
  }

  for (const [label, args, vars] of [
    ["the variables", [], (port: number) => ({ PASEO_HOME: "/tmp/p1", PASEO_HOST: `127.0.0.1:${port}` })],
    ["the options", ["--home", "/tmp/p1", "--host", "127.0.0.1:PORT"], () => ({})],
  ] as const) {
    test(`${label}: exit status 2, stderr names both, no connection attempted, stdin never read`, async () => {
      const { port, accepted } = await listening();
      const child = Bun.spawn([process.execPath, BRIDGE_MAIN, ...args.map((arg) => arg.replace("PORT", String(port)))], {
        env: envWith(vars(port)) as Record<string, string>,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      // stdin stays open: the bridge exits on its own, before reading any input.
      const code = await Promise.race([child.exited, Bun.sleep(5000).then(() => "still running")]);
      if (code === "still running") child.kill();
      expect(code).toBe(2);
      const stderr = await new Response(child.stderr).text();
      expect(stderr).toContain("TARGET_AMBIGUOUS");
      if (label === "the variables") {
        expect(stderr).toContain("PASEO_HOME");
        expect(stderr).toContain("PASEO_HOST");
      } else {
        expect(stderr).toContain("--home");
        expect(stderr).toContain("--host");
      }
      expect(await new Response(child.stdout).text()).toBe("");
      await Bun.sleep(100);
      expect(accepted()).toBe(0);
    });
  }
});

/** A Daemon whose connect records the endpoint and credentials it was given, and fails. */
function recordingDaemon(target: Target, env: Record<string, string | undefined>) {
  const calls: PaseoConnectOptions[] = [];
  const daemon = new Daemon({
    target,
    env,
    connect: async (options) => {
      calls.push(options);
      throw new Error("refused");
    },
  });
  return { daemon, calls };
}

describe("Home endpoint from the published pid file", () => {
  test("endpoint read: the bridge connects to paseo.pid's listen", async () => {
    const home = tempDir("p1");
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 1, listen: "127.0.0.1:16702" }));
    expect(publishedEndpoint(home)).toBe("127.0.0.1:16702");
    const { daemon, calls } = recordingDaemon({ kind: "home", home, isDefault: false, source: "environment" }, { HOME });
    await daemon.detect();
    expect(calls.map((call) => call.endpoint)).toEqual(["127.0.0.1:16702"]);
    expect(daemon.info()).toMatchObject({ state: "unreachable", target: "127.0.0.1:16702" });
  });

  test("no pid file: unreachable, nothing from config.json is tried", async () => {
    const home = tempDir("p1");
    writeFileSync(join(home, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:16705" } }));
    const { daemon, calls } = recordingDaemon({ kind: "home", home, isDefault: false, source: "environment" }, { HOME });
    await daemon.detect();
    expect(calls).toEqual([]);
    expect(daemon.info()).toMatchObject({ state: "unreachable", target: `home ${home}` });
    expect(JSON.stringify(daemon.info())).not.toContain("16705");
  });

  test("a pid file without listen, or unreadable, publishes nothing", () => {
    const home = tempDir("p1");
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 1 }));
    expect(publishedEndpoint(home)).toBeUndefined();
    writeFileSync(join(home, "paseo.pid"), "not json");
    expect(publishedEndpoint(home)).toBeUndefined();
  });
});

describe("Owner endpoint of a home", () => {
  const listen = "127.0.0.1:16702";
  const pid = { pid: 10, listen, serverId: "srv_a" };
  const worker = { pid: 11, supervisorPid: 10, serverId: "srv_a", ownerEndpoint: "/run/worker.sock", startedAt: "2026-01-01T00:00:00Z" };
  function homeWith(pidFile: object, workerFile?: object): string {
    const home = tempDir("owner");
    writeFileSync(join(home, "paseo.pid"), JSON.stringify(pidFile));
    if (workerFile) writeFileSync(join(home, "worker-owner-endpoint.json"), JSON.stringify(workerFile));
    return home;
  }
  const target = (home: string): Target => ({ kind: "home", home, isDefault: false, source: "environment" });

  test("the one in paseo.pid comes first, without the password; the address follows with it", () => {
    const home = homeWith({ ...pid, ownerEndpoint: "/run/owner.sock" }, worker);
    expect(connectionRoutes(target(home), { HOME, PASEO_PASSWORD: "pw" })).toEqual([
      { endpoint: "/run/owner.sock", owner: true },
      { endpoint: listen, owner: false, password: "pw" },
    ]);
    expect(describeTarget(target(home))).toBe(listen);
  });

  test("else the worker's record, only when it names the same supervisor and server", () => {
    expect(publishedOwnerEndpoint(homeWith(pid, worker))).toBe("/run/worker.sock");
    expect(publishedOwnerEndpoint(homeWith(pid, { ...worker, supervisorPid: 9 }))).toBeUndefined();
    expect(publishedOwnerEndpoint(homeWith(pid, { ...worker, serverId: "srv_b" }))).toBeUndefined();
    expect(publishedOwnerEndpoint(homeWith(pid))).toBeUndefined();
  });

  test("a home that publishes no address has no route; a host has only its own", () => {
    expect(connectionRoutes(target(tempDir("none")), { HOME })).toEqual([]);
    const home = homeWith({ ...pid, ownerEndpoint: "/run/owner.sock" });
    const env = { HOME, PASEO_HOME: home };
    expect(connectionRoutes(selectTarget({ host: listen }, env), env).map(({ endpoint, owner }) => ({ endpoint, owner }))).toEqual([{ endpoint: listen, owner: false }]);
  });
});

describe("Credentials", () => {
  const home = tempDir("cred");
  writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 1, listen: "127.0.0.1:16702" }));
  writeFileSync(join(home, "local-credential"), `${TOKEN}\n`);
  const homeTarget: Target = { kind: "home", home, isDefault: false, source: "environment" };

  test("PASEO_PASSWORD is used when given", () => {
    expect(resolveCredentials(homeTarget, "127.0.0.1:16702", { HOME, PASEO_PASSWORD: "pw" })).toEqual({ password: "pw" });
  });

  test("a password in the host URI wins over PASEO_PASSWORD", () => {
    const target = selectTarget({ host: "tcp://127.0.0.1:16702?password=fromuri" }, { HOME });
    expect(resolveCredentials(target, target.kind === "host" ? target.host : "", { HOME, PASEO_PASSWORD: "pw" })).toEqual({ password: "fromuri" });
  });

  test("else the home's local-credential, for the endpoint that home publishes", () => {
    const credentials = resolveCredentials(homeTarget, "127.0.0.1:16702", { HOME });
    expect(credentials.password).toBeUndefined();
    expect(credentials.localCredential?.()).toBe(TOKEN);
  });

  test("a host target gets PASEO_HOME's local-credential only when it is that home's endpoint", () => {
    const env = { HOME, PASEO_HOME: home };
    const same = selectTarget({ host: "localhost:16702" }, env);
    expect(resolveCredentials(same, "localhost:16702", env).localCredential?.()).toBe(TOKEN);
    const other = selectTarget({ host: "127.0.0.1:16799" }, env);
    expect(resolveCredentials(other, "127.0.0.1:16799", env).localCredential?.()).toBeUndefined();
  });

  test("a malformed local-credential is not sent", () => {
    const bad = tempDir("cred-bad");
    writeFileSync(join(bad, "paseo.pid"), JSON.stringify({ pid: 1, listen: "127.0.0.1:16702" }));
    writeFileSync(join(bad, "local-credential"), "short\n");
    expect(resolveCredentials({ kind: "home", home: bad, isDefault: false, source: "environment" }, "127.0.0.1:16702", { HOME }).localCredential?.()).toBeUndefined();
  });

  test("a local-credential left by an older daemon is not sent once the home publishes an owner endpoint", () => {
    const upgraded = tempDir("cred-old");
    writeFileSync(join(upgraded, "paseo.pid"), JSON.stringify({ pid: 1, listen: "127.0.0.1:16702", ownerEndpoint: "/run/owner.sock" }));
    writeFileSync(join(upgraded, "local-credential"), `${TOKEN}\n`);
    const env = { HOME, PASEO_HOME: upgraded };
    expect(resolveCredentials({ kind: "home", home: upgraded, isDefault: false, source: "environment" }, "127.0.0.1:16702", env).localCredential?.()).toBeUndefined();
    expect(resolveCredentials(selectTarget({ host: "127.0.0.1:16702" }, env), "127.0.0.1:16702", env).localCredential?.()).toBeUndefined();
  });

  test("endpoints compare as the CLI compares them", () => {
    expect(normaliseEndpoint("127.0.0.1:16702")).toBe("localhost:16702");
    expect(normaliseEndpoint("tcp://localhost:16702")).toBe("localhost:16702");
    expect(normaliseEndpoint("16702")).toBe("localhost:16702");
    expect(normaliseEndpoint("/run/paseo.sock")).toBe("unix:///run/paseo.sock");
  });

  test("the debug log redacts every known secret", () => {
    const lines: string[] = [];
    const log = new DebugLog(true, () => ["s3cret", TOKEN], (line) => lines.push(line));
    log.log("failed", { reason: `ws://x?password=s3cret token ${TOKEN}` });
    expect(lines.join("")).not.toContain("s3cret");
    expect(lines.join("")).not.toContain(TOKEN);
    expect(lines.join("")).toContain("[redacted]");
  });

  test("password never logged: debug on, the connection fails, neither log nor errors hold it", async () => {
    const pidHome = tempDir("pw");
    writeFileSync(join(pidHome, "paseo.pid"), JSON.stringify({ pid: 1, listen: "127.0.0.1:16797" }));
    for (const [args, vars] of [
      [["--debug"], { PASEO_HOME: pidHome, PASEO_PASSWORD: "s3cret" }],
      [["--debug", "--host", "tcp://127.0.0.1:16797?password=s3cret"], { PASEO_HOME: undefined, PASEO_PASSWORD: "s3cret" }],
    ] as const) {
      const client = spawnBridge([...args], envWith(vars));
      try {
        const initialize = await client.initialize();
        const list = await caught(client.agent.request("session/list", {}));
        const everything = JSON.stringify({ initialize, list }) + client.stderr;
        expect(client.stderr).toContain("unreachable");
        expect(everything).not.toContain("s3cret");
      } finally {
        await client.close();
      }
    }
  }, 20_000);
});
