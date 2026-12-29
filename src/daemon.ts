// The bridge's daemon: detection by connecting, the live connection and its state, and the
// command a user can run to start it (which the bridge never runs).
//
// - Detection: a home with no published endpoint (`paseo.pid`) is unreachable at once; otherwise
//   the bridge connects for at most `connectTimeoutMs` (1.5 s, so that with the bridge's own
//   start-up `initialize` is answered within 2 s): to the home's owner endpoint first, when it
//   publishes one, then to its address (src/target.ts `connectionRoutes`). Whether the pid file's
//   process is alive is never asked: from a sandbox or another namespace it misleads.
// - The connection: once made, the SDK reconnects on its own; its states are mapped to `connected`,
//   `reconnecting` and `disconnected` (given up) and reported to listeners, which the agent turns
//   into `_paseo/connection` notifications.
// - A stop told from a cut: a daemon that stops closes its connections without ending its running
//   turns (Paseo 0.20), which looks like a network cut. For a home target, while the SDK
//   reconnects, the home's `paseo.pid` is read (only read) every `STOP_WATCH_MS`: once it is gone
//   or names another process than the one connected to, the daemon has stopped (or restarted), and
//   the stop listeners are told, once per lost connection. A host target has no such signal and is
//   always taken as cut.
// - Start command: named for the user, never run. The default home with the user unit
//   `paseo.service` names systemd; any other home `paseo daemon start --home <home>`; a host
//   target names none. The bridge starts nothing.
import { existsSync, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { bridgeError } from "./errors.ts";
import { DebugLog } from "./log.ts";
import { connect as adapterConnect, PaseoConnectError, type PaseoConnectOptions, type PaseoConnection, type PaseoConnectionState } from "./paseo-adapter.ts";
import { connectionRoutes, describeTarget, publishedDaemon, type Route, type Target } from "./target.ts";
import { isRemoteTarget } from "./workspaces.ts";

type Env = Record<string, string | undefined>;

export const DETECT_TIMEOUT_MS = 1500;
/** How often a home's `paseo.pid` is read while the connection is lost (the stop check). */
export const STOP_WATCH_MS = 250;
export const SYSTEMD_UNIT = "paseo.service";

/** The user unit file that makes the default home start through systemd. */
export function unitFilePath(env: Env = process.env): string {
  return join(env.HOME ?? "", ".config", "systemd", "user", SYSTEMD_UNIT);
}

/** Quotes a word for a POSIX shell, only when it needs it. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_\/.:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The command to name for starting this target's daemon; undefined for a host target. Never run. */
export function startCommand(target: Target, env: Env = process.env): string | undefined {
  if (target.kind === "host") return undefined;
  if (target.isDefault && existsSync(unitFilePath(env))) return `systemctl --user start ${SYSTEMD_UNIT}`;
  return ["paseo", "daemon", "start", "--home", target.home].map(shellWord).join(" ");
}

/** Whether Paseo Desktop is installed: macOS the app bundle; Linux a `paseo-desktop` program on the `PATH` or a `paseo*.desktop` file in an `applications` directory. Checks are injectable. */
export function desktopInstalled(
  context: { platform?: string; env?: Env; exists?: (path: string) => boolean; list?: (dir: string) => string[] } = {},
): boolean {
  const env = context.env ?? process.env;
  const exists = context.exists ?? existsSync;
  const list =
    context.list ??
    ((dir: string) => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    });
  const home = env.HOME ?? "";
  if ((context.platform ?? process.platform) === "darwin") {
    return exists("/Applications/Paseo.app") || (home !== "" && exists(join(home, "Applications", "Paseo.app")));
  }
  if ((env.PATH ?? "").split(delimiter).some((dir) => dir !== "" && exists(join(dir, "paseo-desktop")))) return true;
  const dataDirs = (env.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share").split(":").filter((dir) => dir !== "");
  const dataHome = env.XDG_DATA_HOME ?? (home === "" ? "" : join(home, ".local", "share"));
  return [dataHome, ...dataDirs].filter((dir) => dir !== "").some((dir) => list(join(dir, "applications")).some((name) => /^paseo.*\.desktop$/i.test(name)));
}

/** The message for a daemon-needing method while the daemon is unreachable. */
export function unreachableMessage(target: Target, command: string | undefined, reconnecting = false, context: { platform?: string; env?: Env; desktop?: boolean } = {}): string {
  const where = describeTarget(target);
  // The default home on macOS: Paseo Desktop owns it, and the bare command starts it (no `--home`).
  if (!reconnecting && target.kind === "home" && target.isDefault && (context.platform ?? process.platform) === "darwin") {
    const home = (context.env ?? process.env).HOME;
    const shown = home !== undefined && home !== "" && (target.home === home || target.home.startsWith(`${home}/`)) ? `~${target.home.slice(home.length)}` : target.home;
    return `Paseo is not running (home ${shown}); open Paseo Desktop, or start it with: \`paseo daemon start\``;
  }
  if (reconnecting) return `Lost the connection to Paseo (${where}); reconnecting, try again shortly`;
  if (target.kind === "host") return `Paseo is not reachable (${where}); check the host and that its daemon is running`;
  return command ? `Paseo is not running (${where}); start it with: \`${command}\`${context.desktop === true ? ", or open Paseo Desktop" : ""}` : `Paseo is not running (${where})`;
}

/** `_meta.paseo.daemon` at initialisation. */
export interface DaemonInfo {
  state: "connected" | "unreachable";
  /** The endpoint, or `home <path>` when none is published, or the host's description. */
  target: string;
  kind: "home" | "host";
  /** Whether the target is on another machine (src/workspaces.ts): a new session then needs a workspace. */
  remote: boolean;
  home?: string;
  /** The command the user can run to start the daemon (a home target only). The bridge never runs it. */
  startCommand?: string;
  /** Paseo Desktop is installed and the target is the default local home, so opening it starts the daemon too. */
  desktop?: boolean;
  serverId?: string;
  version?: string;
}

/** What `_paseo/connection` carries. */
export interface ConnectionNotice {
  state: "connected" | "reconnecting" | "disconnected";
  target: string;
}

export type DaemonStatus = "connected" | "reconnecting" | "unreachable";

export interface DaemonOptions {
  readonly target: Target;
  readonly env?: Env;
  readonly log?: DebugLog;
  readonly appVersion?: string;
  readonly connectTimeoutMs?: number;
  /** Whether Paseo Desktop is installed, replaceable in tests. */
  readonly desktopInstalled?: () => boolean;
  /** The adapter's `connect`, replaceable in tests. */
  readonly connect?: (options: PaseoConnectOptions) => Promise<PaseoConnection>;
  /** Which daemon a home's `paseo.pid` names (`publishedDaemon`), replaceable in tests. */
  readonly publishedDaemon?: (home: string) => string | undefined;
  /** How often the stop check reads `paseo.pid` (default `STOP_WATCH_MS`). */
  readonly stopWatchMs?: number;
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
  private readonly connectImpl: (options: PaseoConnectOptions) => Promise<PaseoConnection>;
  private readonly appVersion: string | undefined;
  private readonly desktopCheck: () => boolean;
  private current: PaseoConnection | null = null;
  private unsubscribe: (() => void) | undefined;
  private statusValue: DaemonStatus = "unreachable";
  private lastServerId: string | undefined;
  private detecting: Promise<boolean> | undefined;
  private probing: Promise<boolean> | undefined;
  /** The last connection attempt, or the connection itself, was refused over its credentials. */
  private authFailed = false;
  /** A connection was given up on and not yet replaced (the next adoption says `connected` again). */
  private givenUp = false;
  private closed = false;
  private readonly listeners = new Set<(notice: ConnectionNotice) => void>();
  private readonly stopListeners = new Set<() => void>();
  private readonly readDaemon: (home: string) => string | undefined;
  private readonly stopWatchMs: number;
  /** The daemon `paseo.pid` named when the connection was last made (a home target only). */
  private connectedDaemon: string | undefined;
  private stopWatch: ReturnType<typeof setInterval> | undefined;

  constructor(options: DaemonOptions) {
    this.target = options.target;
    this.env = options.env ?? process.env;
    this.log = options.log ?? new DebugLog(false);
    this.connectTimeoutMs = options.connectTimeoutMs ?? DETECT_TIMEOUT_MS;
    this.connectImpl = options.connect ?? adapterConnect;
    this.appVersion = options.appVersion;
    this.desktopCheck = options.desktopInstalled ?? (() => desktopInstalled({ env: this.env }));
    this.readDaemon = options.publishedDaemon ?? publishedDaemon;
    this.stopWatchMs = options.stopWatchMs ?? STOP_WATCH_MS;
  }

  /** Paseo Desktop is installed and this is the default local home (not `--home` or `--host`). */
  get desktop(): boolean {
    return this.target.kind === "home" && this.target.isDefault && this.desktopCheck();
  }

  get status(): DaemonStatus {
    return this.statusValue;
  }

  /** The live connection, or null while unreachable. */
  get connection(): PaseoConnection | null {
    return this.current;
  }

  get startCommand(): string | undefined {
    return startCommand(this.target, this.env);
  }

  /** Calls `listener` with every connection state change after the first connection. */
  onConnectionChange(listener: (notice: ConnectionNotice) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Calls `listener` when a lost connection turns out to be the daemon stopping (see the stop check above). */
  onDaemonStopped(listener: () => void): () => void {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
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
    const routes = connectionRoutes(this.target, this.env);
    const where = describeTarget(this.target);
    if (routes.length === 0) {
      this.log.log("no endpoint published", { target: where });
      this.statusValue = "unreachable";
      return false;
    }
    const started = Date.now();
    try {
      const { connection, route } = await this.connectRoutes(routes, timeoutMs);
      if (this.closed) {
        await connection.close().catch(() => undefined);
        return false;
      }
      if (this.current !== null) {
        // Another attempt won meanwhile: keep its connection.
        await connection.close().catch(() => undefined);
        return true;
      }
      this.authFailed = false;
      this.adopt(connection);
      this.log.log("connected", { target: where, ms: Date.now() - started, serverId: connection.serverId(), via: route.owner ? "owner endpoint" : "address" });
      return true;
    } catch (error) {
      this.statusValue = "unreachable";
      this.authFailed = error instanceof PaseoConnectError && error.authFailure;
      this.log.log("unreachable", { target: where, ms: Date.now() - started, reason: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /** Connects by the first route that opens, all of them within `timeoutMs`; rejects with the last one's failure. */
  private async connectRoutes(routes: readonly Route[], timeoutMs: number, options: Pick<PaseoConnectOptions, "reconnect"> = {}): Promise<{ connection: PaseoConnection; route: Route }> {
    const deadline = Date.now() + timeoutMs;
    let failure: unknown = new PaseoConnectError("no endpoint");
    for (const { owner, ...route } of routes) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      try {
        const connection = await this.connectImpl({
          ...route,
          ...options,
          connectTimeoutMs: left,
          ...(this.appVersion === undefined ? {} : { appVersion: this.appVersion }),
        });
        return { connection, route: { owner, ...route } };
      } catch (error) {
        failure = error;
        if (owner) this.log.log("owner endpoint not reachable", { target: describeTarget(this.target), reason: error instanceof Error ? error.message : String(error) });
      }
    }
    throw failure;
  }

  private adopt(connection: PaseoConnection): void {
    const replacing = this.givenUp;
    this.givenUp = false;
    this.current = connection;
    this.statusValue = "connected";
    this.lastServerId = connection.serverId() ?? this.lastServerId;
    this.noteConnectedDaemon();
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
        this.endStopWatch();
        this.noteConnectedDaemon();
      } else if (mapped === "reconnecting") {
        this.statusValue = "reconnecting";
        this.startStopWatch();
      } else {
        this.endStopWatch();
        // Given up (disposed, or a failure the SDK does not retry, such as a refused password).
        this.statusValue = "unreachable";
        this.authFailed = true;
        this.givenUp = true;
        this.drop(connection);
      }
      this.emit({ state: mapped, target: describeTarget(this.target) });
    });
    // A connection replacing one that was given up: tell the client it is back.
    if (replacing) this.emit({ state: "connected", target: describeTarget(this.target) });
  }

  private noteConnectedDaemon(): void {
    this.connectedDaemon = this.target.kind === "home" ? this.readDaemon(this.target.home) : undefined;
  }

  /** The stop check: reads `paseo.pid` now and then every `stopWatchMs` until the connection is back or the daemon is found gone. */
  private startStopWatch(): void {
    if (this.stopWatch !== undefined || this.target.kind !== "home" || this.connectedDaemon === undefined) return;
    const home = this.target.home;
    const check = (): boolean => {
      const now = this.readDaemon(home);
      if (now === this.connectedDaemon) return false;
      this.endStopWatch();
      this.log.log("daemon stopped", { target: describeTarget(this.target), pidFile: now === undefined ? "gone" : "another process" });
      for (const listener of [...this.stopListeners]) {
        try {
          listener();
        } catch (error) {
          this.log.log("stop listener failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return true;
    };
    this.stopWatch = setInterval(check, this.stopWatchMs);
    (this.stopWatch as { unref?: () => void }).unref?.();
    check();
  }

  private endStopWatch(): void {
    if (this.stopWatch === undefined) return;
    clearInterval(this.stopWatch);
    this.stopWatch = undefined;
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
   * user may have started the daemon by hand), then fails with `daemon_unreachable`. While the
   * SDK reconnects it detects again by connecting (never starting anything): nothing accepting
   * means the daemon is gone, so the call says it is not running; only something accepting while
   * the SDK is not back yet makes it say the connection is lost and reconnecting.
   */
  async require(): Promise<PaseoConnection> {
    if (this.current === null && !this.closed) await this.detect();
    if (this.current !== null && this.statusValue === "reconnecting" && !this.closed) {
      const accepting = await this.probe();
      const back = this.status;
      if (this.current !== null && back === "connected") return this.current;
      if (!accepting) throw this.unreachableError(false);
    }
    if (this.current !== null && this.statusValue === "connected") return this.current;
    if (this.current === null && this.authFailed) throw this.authFailedError();
    throw this.unreachableError();
  }

  /** Whether something accepts a connection at the target now (a throwaway connection that does not reconnect; single flight). */
  private probe(): Promise<boolean> {
    this.probing ??= this.tryProbe().finally(() => {
      this.probing = undefined;
    });
    return this.probing;
  }

  private async tryProbe(): Promise<boolean> {
    const routes = connectionRoutes(this.target, this.env);
    if (routes.length === 0) {
      this.log.log("probe: no endpoint published", { target: describeTarget(this.target) });
      return false;
    }
    try {
      const { connection } = await this.connectRoutes(routes, this.connectTimeoutMs, { reconnect: { enabled: false } });
      await connection.close().catch(() => undefined);
      return true;
    } catch (error) {
      this.log.log("probe: nothing accepts", { target: describeTarget(this.target), reason: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /** `daemon_auth_failed`: the daemon is there and refuses the bridge's credentials. */
  authFailedError() {
    const where = describeTarget(this.target);
    return bridgeError("daemon_auth_failed", `Paseo refused the bridge's credentials (${where}); check \`PASEO_PASSWORD\``, where);
  }

  /** The error for a call that finds no live connection: the credentials were refused, or the daemon is unreachable. */
  connectionError() {
    return this.current === null && this.authFailed ? this.authFailedError() : this.unreachableError();
  }

  /** `daemon_unreachable`; while the SDK reconnects (and `reconnecting` allows) it says the connection is lost. */
  unreachableError(reconnecting = this.current !== null && this.statusValue === "reconnecting") {
    return bridgeError("daemon_unreachable", unreachableMessage(this.target, this.startCommand, reconnecting, { env: this.env, desktop: this.desktop }), describeTarget(this.target));
  }

  /** `_meta.paseo.daemon`. */
  info(): DaemonInfo {
    const command = this.startCommand;
    const connected = this.current !== null && this.statusValue !== "unreachable";
    const serverId = connected ? (this.current?.serverId() ?? this.lastServerId) : undefined;
    const version = connected ? this.current?.serverVersion() : undefined;
    return {
      state: connected ? "connected" : "unreachable",
      target: describeTarget(this.target),
      kind: this.target.kind,
      remote: isRemoteTarget(this.target, this.env),
      ...(this.target.kind === "home" ? { home: this.target.home } : {}),
      ...(command ? { startCommand: command } : {}),
      ...(this.desktop ? { desktop: true } : {}),
      ...(serverId ? { serverId } : {}),
      ...(version ? { version } : {}),
    };
  }

  /** Closes the connection (detach: agents are left running). */
  async close(): Promise<void> {
    this.closed = true;
    this.endStopWatch();
    const connection = this.current;
    this.current = null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.statusValue = "unreachable";
    if (connection) await connection.close().catch(() => undefined);
  }
}
