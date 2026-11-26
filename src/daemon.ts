// The bridge's daemon: detection by connecting, the live connection and its state, and the start
// on a client's request.
//
// - Detection: a home with no published endpoint (`paseo.pid`) is unreachable at once; otherwise
//   the bridge connects for at most `connectTimeoutMs` (1.5 s, so that with the bridge's own
//   start-up `initialize` is answered within 2 s). Whether the pid file's process is alive is never
//   asked: from a sandbox or another namespace it misleads.
// - The connection: once made, the SDK reconnects on its own; its states are mapped to `connected`,
//   `reconnecting` and `disconnected` (given up) and reported to listeners, which the agent turns
//   into `_paseo/connection` notifications.
// - Start: only on `start()`, which the agent calls for `_paseo/daemon/start`, never on its own.
//   The default home with the user unit `paseo.service` starts through systemd; any other home
//   with `paseo daemon start --home <home>`; a host target is never startable. After the command
//   the bridge waits at most `startTimeoutMs` (120 s) for the endpoint to accept a connection.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { bridgeError } from "./errors.ts";
import { DebugLog, lastLine } from "./log.ts";
import { connect as adapterConnect, type PaseoConnectOptions, type PaseoConnection, type PaseoConnectionState } from "./paseo-adapter.ts";
import { describeTarget, publishedEndpoint, resolveCredentials, targetEndpoint, type Target } from "./target.ts";

type Env = Record<string, string | undefined>;

export const DETECT_TIMEOUT_MS = 1500;
export const START_TIMEOUT_MS = 120_000;
export const SYSTEMD_UNIT = "paseo.service";

/** The user unit file that makes the default home start through systemd. */
export function unitFilePath(env: Env = process.env): string {
  return join(env.HOME ?? "", ".config", "systemd", "user", SYSTEMD_UNIT);
}

export interface StartMethod {
  readonly method: "systemd" | "cli";
  /** The program and its arguments. */
  readonly argv: readonly string[];
  /** The command as a user would type it, for messages. */
  readonly command: string;
  /** Variables the command runs with, beside the bridge's own environment. */
  readonly env: Readonly<Record<string, string>>;
}

/** Quotes a word for a POSIX shell, only when it needs it. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_\/.:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** How this target's daemon would be started; undefined for a host target (never startable). */
export function chooseStartMethod(target: Target, env: Env = process.env): StartMethod | undefined {
  if (target.kind === "host") return undefined;
  if (target.isDefault && existsSync(unitFilePath(env))) {
    const argv = ["systemctl", "--user", "start", SYSTEMD_UNIT];
    return { method: "systemd", argv, command: argv.join(" "), env: {} };
  }
  const argv = ["paseo", "daemon", "start", "--home", target.home];
  return { method: "cli", argv, command: argv.map(shellWord).join(" "), env: { PASEO_HOME: target.home } };
}

/** The message for a daemon-needing method while the daemon is unreachable. */
export function unreachableMessage(target: Target, start: StartMethod | undefined, reconnecting = false): string {
  const where = describeTarget(target);
  if (reconnecting) return `Lost the connection to Paseo (${where}); reconnecting, try again shortly`;
  if (target.kind === "host") return `Paseo is not reachable (${where}); check the host and that its daemon is running`;
  return start ? `Paseo is not running (${where}); start it with: ${start.command}` : `Paseo is not running (${where})`;
}

/** A program on the PATH (or an absolute path), executable; undefined when there is none. */
export function findProgram(name: string, env: Env = process.env): string | undefined {
  const executable = (path: string) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (isAbsolute(name)) return executable(name) ? name : undefined;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

/** `_meta.paseo.daemon` at initialisation. */
export interface DaemonInfo {
  state: "connected" | "unreachable";
  /** The endpoint, or `home <path>` when none is published, or the host's description. */
  target: string;
  kind: "home" | "host";
  home?: string;
  startable: boolean;
  start?: { method: "systemd" | "cli"; command: string };
  serverId?: string;
  version?: string;
}

/** What `_paseo/connection` carries. */
export interface ConnectionNotice {
  state: "connected" | "reconnecting" | "disconnected";
  target: string;
}

export interface StartResult {
  started: true;
  method: "systemd" | "cli" | "none";
  target: string;
  [key: string]: unknown;
}

export type DaemonStatus = "connected" | "reconnecting" | "unreachable";

export interface DaemonOptions {
  readonly target: Target;
  readonly env?: Env;
  readonly log?: DebugLog;
  readonly appVersion?: string;
  readonly connectTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  /** The adapter's `connect`, replaceable in tests. */
  readonly connect?: (options: PaseoConnectOptions) => Promise<PaseoConnection>;
}

function mapState(state: PaseoConnectionState): ConnectionNotice["state"] {
  if (state.status === "connected") return "connected";
  if (state.status === "connecting" || state.status === "idle") return "reconnecting";
  if (state.status === "disconnected" && state.nextRetryAt) return "reconnecting";
  return "disconnected";
}

export class Daemon {
  readonly target: Target;
  private readonly env: Env;
  private readonly log: DebugLog;
  private readonly connectTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly connectImpl: (options: PaseoConnectOptions) => Promise<PaseoConnection>;
  private readonly appVersion: string | undefined;
  private current: PaseoConnection | null = null;
  private unsubscribe: (() => void) | undefined;
  private statusValue: DaemonStatus = "unreachable";
  private lastServerId: string | undefined;
  private detecting: Promise<boolean> | undefined;
  private starting: Promise<StartResult> | undefined;
  private closed = false;
  private readonly listeners = new Set<(notice: ConnectionNotice) => void>();
  /** Every start command run, in order (for tests and the debug log). */
  readonly startsRun: StartMethod[] = [];

  constructor(options: DaemonOptions) {
    this.target = options.target;
    this.env = options.env ?? process.env;
    this.log = options.log ?? new DebugLog(false);
    this.connectTimeoutMs = options.connectTimeoutMs ?? DETECT_TIMEOUT_MS;
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    this.connectImpl = options.connect ?? adapterConnect;
    this.appVersion = options.appVersion;
  }

  get status(): DaemonStatus {
    return this.statusValue;
  }

  /** The live connection, or null while unreachable. */
  get connection(): PaseoConnection | null {
    return this.current;
  }

  get startMethod(): StartMethod | undefined {
    return chooseStartMethod(this.target, this.env);
  }

  /** Calls `listener` with every connection state change after the first connection. */
  onConnectionChange(listener: (notice: ConnectionNotice) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Tries to connect once (single flight); leaves the status `connected` or `unreachable`. */
  async detect(timeoutMs = this.connectTimeoutMs): Promise<void> {
    if (this.current !== null || this.closed) return;
    this.detecting ??= this.tryConnect(timeoutMs).finally(() => {
      this.detecting = undefined;
    });
    await this.detecting;
  }

  private async tryConnect(timeoutMs: number): Promise<boolean> {
    const endpoint = targetEndpoint(this.target);
    const where = describeTarget(this.target);
    if (endpoint === undefined) {
      this.log.log("no endpoint published", { target: where });
      this.statusValue = "unreachable";
      return false;
    }
    const started = Date.now();
    try {
      const connection = await this.connectImpl({
        endpoint,
        ...resolveCredentials(this.target, endpoint, this.env),
        connectTimeoutMs: timeoutMs,
        ...(this.appVersion === undefined ? {} : { appVersion: this.appVersion }),
      });
      if (this.closed) {
        await connection.close().catch(() => undefined);
        return false;
      }
      if (this.current !== null) {
        // Another attempt won meanwhile: keep its connection.
        await connection.close().catch(() => undefined);
        return true;
      }
      this.adopt(connection);
      this.log.log("connected", { target: where, ms: Date.now() - started, serverId: connection.serverId() });
      return true;
    } catch (error) {
      this.statusValue = "unreachable";
      this.log.log("unreachable", { target: where, ms: Date.now() - started, reason: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  private adopt(connection: PaseoConnection): void {
    this.current = connection;
    this.statusValue = "connected";
    this.lastServerId = connection.serverId() ?? this.lastServerId;
    let last: ConnectionNotice["state"] = "connected";
    this.unsubscribe = connection.subscribeConnectionStatus((state) => {
      if (this.current !== connection) return;
      const mapped = mapState(state);
      if (mapped === last) return;
      last = mapped;
      this.log.log("connection state", { state: mapped, sdk: state.status });
      if (mapped === "connected") {
        this.statusValue = "connected";
        this.lastServerId = connection.serverId() ?? this.lastServerId;
      } else if (mapped === "reconnecting") {
        this.statusValue = "reconnecting";
      } else {
        // Given up (disposed, or a failure the SDK does not retry, such as a refused password).
        this.statusValue = "unreachable";
        this.drop(connection);
      }
      this.emit({ state: mapped, target: describeTarget(this.target) });
    });
  }

  private drop(connection: PaseoConnection): void {
    if (this.current !== connection) return;
    this.current = null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    void connection.close().catch(() => undefined);
  }

  private emit(notice: ConnectionNotice): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(notice);
      } catch (error) {
        this.log.log("connection listener failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /**
   * The connection for a method that needs the daemon. While unreachable it tries once more (the
   * user may have started the daemon by hand), then fails with `daemon_unreachable`.
   */
  async require(): Promise<PaseoConnection> {
    if (this.current === null && !this.closed) await this.detect();
    if (this.current !== null && this.statusValue === "connected") return this.current;
    throw this.unreachableError();
  }

  unreachableError() {
    const start = this.startMethod;
    const reconnecting = this.current !== null && this.statusValue === "reconnecting";
    return bridgeError("daemon_unreachable", unreachableMessage(this.target, start, reconnecting), {
      target: describeTarget(this.target),
      startable: start !== undefined,
      ...(start ? { start: { method: start.method, command: start.command } } : {}),
      ...(reconnecting ? { reconnecting: true } : {}),
    });
  }

  /** `_meta.paseo.daemon`. */
  info(): DaemonInfo {
    const start = this.startMethod;
    const connected = this.current !== null && this.statusValue !== "unreachable";
    const serverId = connected ? (this.current?.serverId() ?? this.lastServerId) : undefined;
    const version = connected ? this.current?.serverVersion() : undefined;
    return {
      state: connected ? "connected" : "unreachable",
      target: describeTarget(this.target),
      kind: this.target.kind,
      ...(this.target.kind === "home" ? { home: this.target.home } : {}),
      startable: start !== undefined,
      ...(start ? { start: { method: start.method, command: start.command } } : {}),
      ...(serverId ? { serverId } : {}),
      ...(version ? { version } : {}),
    };
  }

  /** Starts the daemon on a client's request (single flight). Already connected: answers at once. */
  start(): Promise<StartResult> {
    if (this.current !== null && this.statusValue !== "unreachable") {
      return Promise.resolve({ started: true, method: "none", target: describeTarget(this.target), alreadyRunning: true });
    }
    this.starting ??= this.runStart().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async runStart(): Promise<StartResult> {
    const method = this.startMethod;
    if (method === undefined) {
      throw bridgeError("daemon_start_failed", `Paseo at ${describeTarget(this.target)} cannot be started from here: the bridge starts only a local home's daemon`, {
        target: describeTarget(this.target),
        startable: false,
      });
    }
    // The user may have started it meanwhile.
    await this.detecting;
    if (this.current !== null) return { started: true, method: "none", target: describeTarget(this.target), alreadyRunning: true };
    if (await this.tryConnect(this.connectTimeoutMs)) {
      return { started: true, method: "none", target: describeTarget(this.target), alreadyRunning: true };
    }
    const deadline = Date.now() + this.startTimeoutMs;
    const failed = (reason: string, extra: Record<string, unknown> = {}) =>
      bridgeError("daemon_start_failed", `Paseo could not be started (${method.command}): ${reason}`, {
        method: method.method,
        command: method.command,
        target: describeTarget(this.target),
        reason,
        ...extra,
      });
    const program = findProgram(method.argv[0]!, this.env);
    if (program === undefined) throw failed(`${method.argv[0]} was not found on the PATH`);
    this.startsRun.push(method);
    this.log.log("starting the daemon", { method: method.method, command: method.command });
    const outcome = await this.runCommand(program, method, deadline);
    if (outcome.kind === "error") throw failed(outcome.reason);
    if (outcome.kind === "timeout") throw failed(`the command did not finish within ${Math.round(this.startTimeoutMs / 1000)} s`);
    if (outcome.code !== 0) {
      const line = lastLine(outcome.stderr) || lastLine(outcome.stdout) || `exit status ${outcome.code}`;
      throw failed(line, { status: outcome.code });
    }
    while (!this.closed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (publishedEndpoint(this.target.kind === "home" ? this.target.home : "") !== undefined) {
        if (await this.tryConnect(Math.min(2000, remaining))) {
          return { started: true, method: method.method, target: describeTarget(this.target) };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
    }
    throw failed(`Paseo did not accept connections at ${describeTarget(this.target)} within ${Math.round(this.startTimeoutMs / 1000)} s`);
  }

  private runCommand(
    program: string,
    method: StartMethod,
    deadline: number,
  ): Promise<{ kind: "exit"; code: number; stdout: string; stderr: string } | { kind: "error"; reason: string } | { kind: "timeout" }> {
    return new Promise((resolve) => {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(this.env)) if (value !== undefined) env[key] = value;
      if (method.method === "cli") delete env.PASEO_HOST;
      Object.assign(env, method.env);
      let stdout = "";
      let stderr = "";
      let settled = false;
      const child = spawn(program, method.argv.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] });
      const finish = (value: Parameters<typeof resolve>[0]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // The daemon the command leaves behind may hold the pipes open: let go of them.
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve(value);
      };
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("error", (error) => finish({ kind: "error", reason: error.message }));
      // `exit`, not `close`: a daemonised child may keep the pipes open long after the command ends.
      child.on("exit", (code, signal) => {
        // Give the last output a moment to arrive.
        setTimeout(() => finish({ kind: "exit", code: code ?? (signal ? 128 : 1), stdout, stderr }), 20);
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ kind: "timeout" });
      }, Math.max(0, deadline - Date.now()));
    });
  }

  /** Closes the connection (detach: agents are left running). */
  async close(): Promise<void> {
    this.closed = true;
    const connection = this.current;
    this.current = null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.statusValue = "unreachable";
    if (connection) await connection.close().catch(() => undefined);
  }
}
