// A scratch Paseo daemon for tests and manual runs: a temporary PASEO_HOME with its own
// `config.json` (a listen port between 16700 and 16799, relay off, no resume on start-up, the
// `fake` and `fake2` providers), started with `paseo daemon start`, waited for (its `paseo.pid` and a TCP
// connection to the published endpoint), then stopped and removed.
//
// Guards, checked before anything runs: it refuses a home that resolves to the default home
// (`~/.paseo`, of HOME or of the real account), port 6767, and a set PASEO_HOST.
//
// The Paseo CLI is `PASEO_BIN` when set, else `paseo` on the PATH; without either the daemon tests
// are skipped with the reason (`daemonTestGate()`).
//
// As a command:
//   bun test/scratch-daemon.ts start [--port <n>]   start one; prints its env lines and records it
//   bun test/scratch-daemon.ts env                  print the recorded daemon's env lines
//   bun test/scratch-daemon.ts stop                 stop the recorded daemon and remove its home
// The record is `scratch-daemon.json` in TMPDIR (or the system temporary directory).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { connectionRoutes } from "../src/target.ts";

export const PORT_MIN = 16700;
export const PORT_MAX = 16799;
export const LIVE_PORT = 6767;

/**
 * The built-in provider IDs a scratch daemon switches off when the installed Paseo cannot be asked:
 * Paseo's own (`@getpaseo/protocol` provider-config) and the providers its built-in plugins add
 * (antigravity, fx, goose, hermes, hoplite and muse; mistral-vibe since 0.22.2).
 */
export const BUILTIN_PROVIDERS = ["claude", "codex", "copilot", "opencode", "pi", "omp", "antigravity", "fx", "goose", "hermes", "hoplite", "muse", "mistral-vibe"] as const;

/**
 * The built-in providers of the installed Paseo: its own six plus one for each built-in provider
 * plugin (`<id>-provider` under `builtin-plugins`), found beside the CLI. Without an installed
 * package to read (a CLI on the PATH, say) it is the explicit list.
 */
export function builtinProviders(bin: string): string[] {
  const found = new Set<string>(["claude", "codex", "copilot", "opencode", "pi", "omp"]);
  const tail = join("@getpaseo", "server", "dist", "server", "builtin-plugins");
  try {
    // Walk up from the CLI's real path to the node_modules that holds the server package.
    for (let dir = dirname(realpathSync(bin)), previous = ""; dir !== previous; previous = dir, dir = dirname(dir)) {
      for (const root of [join(dir, tail), join(dir, "node_modules", tail)]) {
        if (!existsSync(root)) continue;
        const plugins = readdirSync(root).filter((name) => name.endsWith("-provider"));
        if (plugins.length === 0) return [...BUILTIN_PROVIDERS];
        for (const name of plugins) found.add(name.slice(0, -"-provider".length));
        return [...found];
      }
    }
  } catch {
    // fall through to the explicit list
  }
  return [...BUILTIN_PROVIDERS];
}

/** The fake provider's entry point, for a provider's `command`. */
export const FAKE_PROVIDER_MAIN = resolve(import.meta.dir, "fake-provider", "main.ts");

/**
 * A provider entry that runs the fake provider under another provider ID, with its own log and
 * options (for example `--discovery config --commands`), for tests that need a second fake.
 */
export function fakeProviderEntry(label: string, log: string, args: string[] = []): ProviderEntry {
  return { extends: "acp", label, command: [process.execPath, FAKE_PROVIDER_MAIN, "--log", log, ...args] };
}

export class ScratchDaemonRefused extends Error {
  override readonly name = "ScratchDaemonRefused";
}

export interface ProviderEntry {
  extends?: string;
  label?: string;
  command?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface PaseoPidFile {
  pid: number;
  startedAt?: string;
  listen: string;
  serverId?: string;
  [key: string]: unknown;
}

export interface ScratchDaemon {
  readonly home: string;
  readonly port: number;
  /** `127.0.0.1:<port>`, as published in `paseo.pid`. */
  readonly listen: string;
  readonly pid: number;
  readonly serverId: string | undefined;
  /** The fake provider's log (`--log`), one JSON object a line. */
  readonly fakeLog: string;
  /** The second fake provider's log (`fake2`). */
  readonly fake2Log: string;
  /** The environment for a process that should target this daemon (PASEO_HOME, no PASEO_HOST). */
  env(base?: Record<string, string | undefined>): Record<string, string>;
  /** Stops the daemon (and, unless `keepHome`, removes its home). Safe to call twice. */
  stop(options?: { keepHome?: boolean }): Promise<void>;
}

export interface StartOptions {
  /** A fixed port; else the first free one from a random start in 16700 to 16799. */
  port?: number;
  /** An existing directory to use as the home (it is created when missing). */
  home?: string;
  /** Extra or replacing provider entries for `agents.providers`. */
  providers?: Record<string, ProviderEntry>;
  /** Arguments added to the `fake` provider's command (for example `--sessions <file>`). */
  fakeArgs?: string[];
  /** A bcrypt hash for `daemon.auth.password`: the daemon then wants that password at its address (its owner endpoint, or an older one's local credential, still works). */
  passwordHash?: string;
  /** Seconds `paseo daemon start` may wait (default 60). */
  timeoutSeconds?: number;
  /** The environment the CLI runs with (default `process.env`). */
  env?: Record<string, string | undefined>;
}

/** Where the Paseo CLI is: `PASEO_BIN`, else `paseo` on the PATH; `skip` names why there is none. */
export function paseoBin(env: Record<string, string | undefined> = process.env): { bin: string } | { skip: string } {
  const configured = env.PASEO_BIN;
  if (configured !== undefined && configured !== "") {
    return existsSync(configured) ? { bin: configured } : { skip: `PASEO_BIN is ${configured}, which does not exist` };
  }
  const found = Bun.which("paseo", { PATH: env.PATH ?? "" });
  return found ? { bin: found } : { skip: "the Paseo CLI was not found (set PASEO_BIN or put paseo on the PATH)" };
}

/** Whether the daemon tests run: `PASEO_BRIDGE_DAEMON_TESTS=1` and a Paseo CLI. */
export function daemonTestGate(env: Record<string, string | undefined> = process.env): { enabled: true; bin: string } | { enabled: false; reason: string } {
  if (env.PASEO_BRIDGE_DAEMON_TESTS !== "1") {
    return { enabled: false, reason: "daemon tests are off (bun run test:paseo, or PASEO_BRIDGE_DAEMON_TESTS=1)" };
  }
  const bin = paseoBin(env);
  return "bin" in bin ? { enabled: true, bin: bin.bin } : { enabled: false, reason: bin.skip };
}

function canonical(path: string): string {
  // Resolve symbolic links of the longest existing prefix, so a home that does not exist yet still compares.
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(existing.slice(parent.length + 1));
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

/** The guards: throws ScratchDaemonRefused for the default home, port 6767 or a set PASEO_HOST. */
export function checkGuards(input: { home: string; port: number; env?: Record<string, string | undefined> }): void {
  const env = input.env ?? process.env;
  if (env.PASEO_HOST !== undefined && env.PASEO_HOST !== "") {
    throw new ScratchDaemonRefused(`refusing to run: PASEO_HOST is set (${env.PASEO_HOST})`);
  }
  if (input.port === LIVE_PORT) {
    throw new ScratchDaemonRefused(`refusing to run: port ${LIVE_PORT} is the default daemon's port`);
  }
  const home = canonical(input.home);
  const defaults = new Set<string>();
  for (const userHome of [env.HOME, env.PASEO_BRIDGE_TEST_REAL_HOME, userInfo().homedir]) {
    if (userHome) defaults.add(canonical(join(userHome, ".paseo")));
  }
  if (defaults.has(home)) {
    throw new ScratchDaemonRefused(`refusing to run: ${input.home} is the default Paseo home`);
  }
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once("error", () => resolvePort(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePort(true)));
  });
}

export async function choosePort(): Promise<number> {
  const span = PORT_MAX - PORT_MIN + 1;
  const start = Math.floor(Math.random() * span);
  for (let i = 0; i < span; i++) {
    const port = PORT_MIN + ((start + i) % span);
    if (await portFree(port)) return port;
  }
  throw new Error(`no free port between ${PORT_MIN} and ${PORT_MAX}`);
}

/** Tries a TCP connection to `host:port` within `timeoutMs`. */
export function canConnect(listen: string, timeoutMs = 1000): Promise<boolean> {
  const index = listen.lastIndexOf(":");
  const host = listen.slice(0, index);
  const port = Number(listen.slice(index + 1));
  return new Promise((resolveConnect) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolveConnect(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export function readPidFile(home: string): PaseoPidFile | undefined {
  const path = join(home, "paseo.pid");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PaseoPidFile;
  } catch {
    return undefined;
  }
}

/**
 * How a client that owns a scratch home reaches its daemon whatever its password, for `connect`: the
 * owner endpoint the home publishes, else its address with its `local-credential` (before 0.22).
 */
export function ownerConnection(home: string): { endpoint: string; localCredential?: () => string | undefined } {
  const [route] = connectionRoutes({ kind: "home", home, isDefault: false, source: "option" }, {});
  if (route === undefined) throw new Error(`${home}/paseo.pid publishes no listen address`);
  const { owner: _owner, ...options } = route;
  return options;
}

export function scratchConfig(port: number, providers: Record<string, ProviderEntry>, passwordHash?: string): Record<string, unknown> {
  return {
    daemon: { listen: `127.0.0.1:${port}`, relay: { enabled: false }, ...(passwordHash === undefined ? {} : { auth: { password: passwordHash } }) },
    agents: { resumeOnStartup: false, providers },
  };
}

function cliEnv(home: string, env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  delete out.PASEO_HOST;
  delete out.PASEO_PASSWORD;
  out.PASEO_HOME = home;
  // Paseo 0.22 and later puts its owner socket in `$XDG_RUNTIME_DIR/paseo`, the live daemon's
  // directory too: a scratch daemon keeps its own inside its home.
  out.XDG_RUNTIME_DIR = join(home, "run");
  return out;
}

function runCli(bin: string, args: string[], env: Record<string, string>, timeoutMs: number): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([bin, ...args], { env, stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  return { code: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number, intervalMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await Bun.sleep(intervalMs);
  }
  return check();
}

export async function startScratchDaemon(options: StartOptions = {}): Promise<ScratchDaemon> {
  const env = options.env ?? process.env;
  const port = options.port ?? (await choosePort());
  const ownHome = options.home === undefined;
  if (!ownHome) checkGuards({ home: options.home!, port, env });
  const home = options.home ?? mkdtempSync(join(env.TMPDIR ?? tmpdir(), "paseo-scratch-"));
  try {
    checkGuards({ home, port, env });
  } catch (error) {
    if (ownHome) rmSync(home, { recursive: true, force: true });
    throw error;
  }
  const bin = paseoBin(env);
  if (!("bin" in bin)) {
    if (ownHome) rmSync(home, { recursive: true, force: true });
    throw new Error(bin.skip);
  }
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  const fakeLog = join(home, "fake-provider.log");
  const fake2Log = join(home, "fake2-provider.log");
  const providers: Record<string, ProviderEntry> = {
    // Every built-in provider the test does not name in `options.providers` is switched off, so the scratch daemon starts and probes nothing but the fakes.
    ...Object.fromEntries(builtinProviders(bin.bin).map((id) => [id, { enabled: false }])),
    fake: { extends: "acp", label: "Fake", command: [process.execPath, FAKE_PROVIDER_MAIN, "--log", fakeLog, "--discovery", "rich", ...(options.fakeArgs ?? [])] },
    // A second provider with another label, other models and commands.
    fake2: fakeProviderEntry("Fake two", fake2Log, ["--discovery", "rich", "--model-prefix", "fake2", "--static-commands"]),
    ...options.providers,
  };
  writeFileSync(join(home, "config.json"), `${JSON.stringify(scratchConfig(port, providers, options.passwordHash), null, 2)}\n`);
  const runEnv = cliEnv(home, env);
  const timeoutSeconds = options.timeoutSeconds ?? 60;
  let pid: number | undefined;
  const cleanup = async () => {
    runCli(bin.bin, ["daemon", "stop", "--home", home], runEnv, 30_000);
    const recorded = pid ?? readPidFile(home)?.pid;
    if (recorded !== undefined && processAlive(recorded)) {
      if (!(await waitFor(() => !processAlive(recorded), 10_000))) {
        try {
          process.kill(recorded, "SIGKILL");
        } catch {
          // gone already
        }
      }
    }
  };
  try {
    const started = runCli(bin.bin, ["daemon", "start", "--home", home, "--timeout", String(timeoutSeconds)], runEnv, (timeoutSeconds + 10) * 1000);
    if (started.code !== 0) {
      throw new Error(`paseo daemon start failed (status ${started.code}): ${(started.stderr || started.stdout).trim()}`);
    }
    const listen = `127.0.0.1:${port}`;
    const ready = await waitFor(async () => readPidFile(home)?.listen === listen && (await canConnect(listen, 500)), timeoutSeconds * 1000, 200);
    const pidFile = readPidFile(home);
    if (!ready || pidFile === undefined) {
      throw new Error(`the scratch daemon did not publish ${listen} in ${home}/paseo.pid (pid file: ${JSON.stringify(pidFile)})`);
    }
    pid = pidFile.pid;
    let stopped = false;
    return {
      home,
      port,
      listen,
      pid: pidFile.pid,
      serverId: pidFile.serverId,
      fakeLog,
      fake2Log,
      env(base = process.env) {
        return cliEnv(home, base);
      },
      async stop(stopOptions = {}) {
        if (stopped) return;
        stopped = true;
        await cleanup();
        if (!stopOptions.keepHome) rmSync(home, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await cleanup();
    if (ownHome) rmSync(home, { recursive: true, force: true });
    throw error;
  }
}

/** Runs `body` with a scratch daemon, always stopping it and removing its home afterwards. */
export async function withScratchDaemon<T>(body: (daemon: ScratchDaemon) => Promise<T>, options: StartOptions = {}): Promise<T> {
  const daemon = await startScratchDaemon(options);
  try {
    return await body(daemon);
  } finally {
    await daemon.stop();
  }
}

function recordPath(): string {
  return join(process.env.TMPDIR ?? tmpdir(), "scratch-daemon.json");
}

function envLines(record: { home: string; listen: string; serverId?: string }): string {
  return [`PASEO_HOME=${record.home}`, `PASEO_LISTEN=${record.listen}`, ...(record.serverId ? [`PASEO_SERVER_ID=${record.serverId}`] : [])].join("\n");
}

async function command(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  const path = recordPath();
  if (verb === "start") {
    if (existsSync(path)) {
      console.error(`a scratch daemon is already recorded in ${path}; run stop first`);
      return 1;
    }
    const portIndex = rest.indexOf("--port");
    const port = portIndex >= 0 ? Number(rest[portIndex + 1]) : undefined;
    const daemon = await startScratchDaemon(port === undefined ? {} : { port });
    writeFileSync(path, JSON.stringify({ home: daemon.home, listen: daemon.listen, pid: daemon.pid, serverId: daemon.serverId }));
    console.log(envLines(daemon));
    return 0;
  }
  if (verb === "env" || verb === "stop") {
    if (!existsSync(path)) {
      console.error(`no scratch daemon is recorded in ${path}`);
      return 1;
    }
    const record = JSON.parse(readFileSync(path, "utf8")) as { home: string; listen: string; pid: number; serverId?: string };
    if (verb === "env") {
      console.log(envLines(record));
      return 0;
    }
    checkGuards({ home: record.home, port: Number(record.listen.split(":").pop()) });
    const bin = paseoBin();
    if ("bin" in bin) runCli(bin.bin, ["daemon", "stop", "--home", record.home], cliEnv(record.home, process.env), 30_000);
    if (processAlive(record.pid) && !(await waitFor(() => !processAlive(record.pid), 10_000))) process.kill(record.pid, "SIGKILL");
    rmSync(record.home, { recursive: true, force: true });
    rmSync(path, { force: true });
    console.log(`stopped ${record.listen} and removed ${record.home}`);
    return 0;
  }
  console.error("usage: bun test/scratch-daemon.ts start [--port <n>] | env | stop");
  return 2;
}

if (import.meta.main) {
  process.exit(await command(process.argv.slice(2)));
}
