// The bridge's daemon target, chosen as the Paseo CLI chooses it:
//
//   1. `--home` or `--host` (both together: TARGET_AMBIGUOUS);
//   2. else `PASEO_HOME` or `PASEO_HOST` (both together: TARGET_AMBIGUOUS);
//   3. else the default home, `~/.paseo`.
//
// An option wins over the environment at every level. A home's endpoint is the `listen` address
// its daemon publishes in `<home>/paseo.pid`; there is no fallback to `config.json` or to a default
// port, so a home without that file has no endpoint (the daemon is not running).
//
// A home's daemon is reached first through its owner endpoint, when it publishes one (Paseo 0.22 and
// later: a private Unix socket only this user can open, which admits its owner without a password),
// then at the `listen` address, as the CLI does (`connectionRoutes`). A host target is reached only
// at the address given. The `listen` address stays the name of the target in messages.
//
// Credentials at an address: `PASEO_PASSWORD` or a password in the host URI, else the home's
// `local-credential` (Paseo up to 0.21.6 writes it) when the endpoint is the one that home publishes.
// Passwords and credentials are never part of a description, a log line or an error message.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseHost } from "./paseo-adapter.ts";

type Env = Record<string, string | undefined>;

/**
 * The default Paseo home, `~/.paseo`, of `HOME` as the environment gives it now. (Bun's
 * `os.homedir()` keeps the value HOME had at start-up, so HOME is read first.)
 */
export function defaultPaseoHome(env: Env = process.env): string {
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  return resolve(join(home, ".paseo"));
}

/** The home a target without `--host` or `--home` resolves to: `PASEO_HOME`, else the default home. */
export function homeFromEnvironment(env: Env = process.env): string {
  return env.PASEO_HOME !== undefined && env.PASEO_HOME !== "" ? resolve(env.PASEO_HOME) : defaultPaseoHome(env);
}

/** Where a target came from. */
export type TargetSource = "option" | "environment" | "default";

export type Target =
  | {
      readonly kind: "home";
      readonly home: string;
      /** True only for `~/.paseo` reached by default (no `--home`, no `PASEO_HOME`). */
      readonly isDefault: boolean;
      readonly source: TargetSource;
    }
  | {
      readonly kind: "host";
      /** The host as given (it may hold a password: never print it; use `description`). */
      readonly host: string;
      /** The host without any password, for messages and logs. */
      readonly description: string;
      readonly source: Exclude<TargetSource, "default">;
    };

export type TargetErrorCode = "TARGET_AMBIGUOUS" | "TARGET_INVALID";

/** A mistake in the bridge's options or environment: printed to stderr, exit status 2. */
export class TargetError extends Error {
  override readonly name = "TargetError";
  readonly code: TargetErrorCode;
  constructor(code: TargetErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface TargetOptions {
  readonly home?: string;
  readonly host?: string;
}

function describeHost(host: string): string {
  try {
    return parseHost(host).description;
  } catch {
    throw new TargetError("TARGET_INVALID", "The daemon host is not a valid Paseo host target");
  }
}

function hostTarget(host: string, source: "option" | "environment"): Target {
  return { kind: "host", host, description: describeHost(host), source };
}

/** Chooses the target; throws TargetError for an ambiguous or empty choice. */
export function selectTarget(options: TargetOptions, env: Env = process.env): Target {
  for (const key of ["home", "host"] as const) {
    const value = options[key];
    if (value !== undefined && value.trim() === "") throw new TargetError("TARGET_INVALID", `The option \`--${key}\` needs a non-empty value`);
  }
  if (options.home !== undefined && options.host !== undefined) {
    throw new TargetError("TARGET_AMBIGUOUS", "The options `--home` and `--host` are both given; choose one");
  }
  if (options.home !== undefined) return { kind: "home", home: resolve(options.home), isDefault: false, source: "option" };
  if (options.host !== undefined) return hostTarget(options.host, "option");
  const envHome = env.PASEO_HOME !== undefined && env.PASEO_HOME !== "" ? env.PASEO_HOME : undefined;
  const envHost = env.PASEO_HOST !== undefined && env.PASEO_HOST !== "" ? env.PASEO_HOST : undefined;
  if (envHome !== undefined && envHost !== undefined) {
    throw new TargetError("TARGET_AMBIGUOUS", "The variables `PASEO_HOME` and `PASEO_HOST` are both set; choose `--home` or `--host` explicitly");
  }
  if (envHost !== undefined) return hostTarget(envHost, "environment");
  if (envHome !== undefined) return { kind: "home", home: resolve(envHome), isDefault: false, source: "environment" };
  return { kind: "home", home: defaultPaseoHome(env), isDefault: true, source: "default" };
}

function readRecord(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The `listen` address a home's daemon publishes in `paseo.pid`, if any. */
export function publishedEndpoint(home: string): string | undefined {
  return text(readRecord(join(home, "paseo.pid"))?.listen);
}

/**
 * The owner endpoint a home's daemon publishes, if any: `ownerEndpoint` in `paseo.pid`, else the one
 * its worker wrote beside it (`worker-owner-endpoint.json`: a daemon upgraded in place keeps an older
 * supervisor, whose `paseo.pid` has none), when both name the same supervisor and server.
 */
export function publishedOwnerEndpoint(home: string): string | undefined {
  const pid = readRecord(join(home, "paseo.pid"));
  if (pid === undefined || text(pid.listen) === undefined) return undefined;
  const own = text(pid.ownerEndpoint);
  if (own !== undefined) return own;
  const worker = readRecord(join(home, "worker-owner-endpoint.json"));
  if (worker === undefined || text(pid.serverId) === undefined) return undefined;
  return worker.supervisorPid === pid.pid && worker.serverId === pid.serverId ? text(worker.ownerEndpoint) : undefined;
}

/**
 * Which daemon process holds a home's `paseo.pid` (its `pid` and `startedAt`), read from the file
 * only: whether that process is alive is never asked, since from a sandbox or another namespace it
 * misleads. Undefined when no daemon publishes one (the file is gone or unreadable).
 */
export function publishedDaemon(home: string): string | undefined {
  const path = join(home, "paseo.pid");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; startedAt?: unknown };
    if (typeof parsed.pid !== "number" && typeof parsed.pid !== "string") return undefined;
    return `${String(parsed.pid)}@${typeof parsed.startedAt === "string" ? parsed.startedAt : ""}`;
  } catch {
    return undefined;
  }
}

/** The endpoint to connect to: the host, or the home's published endpoint (undefined: none). */
export function targetEndpoint(target: Target): string | undefined {
  return target.kind === "host" ? target.host : publishedEndpoint(target.home);
}

/**
 * The target for messages: the endpoint a home publishes when it has one (`127.0.0.1:16704`), else
 * `home <path>`; for a host, its description without a password.
 */
export function describeTarget(target: Target): string {
  if (target.kind === "host") return target.description;
  return publishedEndpoint(target.home) ?? `home ${target.home}`;
}

/** The home whose `local-credential` may apply: the target's, or for a host the environment's. */
export function credentialHome(target: Target, env: Env = process.env): string {
  return target.kind === "home" ? target.home : homeFromEnvironment(env);
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** A comparable form of an endpoint (the CLI's rule: loopback names are one, a bare port is local). */
export function normaliseEndpoint(value: string): string | undefined {
  let text = value.trim();
  if (text.startsWith("unix://") || text.startsWith("pipe://")) return text;
  if (text.startsWith("/")) return `unix://${text}`;
  if (text.startsWith("tcp://")) {
    try {
      const url = new URL(text.replace(/^tcp:/, "http:"));
      text = `${url.hostname}:${url.port}`;
    } catch {
      return undefined;
    }
  }
  if (/^\d+$/.test(text)) return `localhost:${text}`;
  const index = text.lastIndexOf(":");
  if (index <= 0) return undefined;
  const host = text.slice(0, index);
  const port = text.slice(index + 1);
  return `${LOOPBACK.has(host) ? "localhost" : host.toLowerCase()}:${port}`;
}

/** A home's `local-credential`, when it holds a well-formed token. */
export function readLocalCredential(home: string): string | undefined {
  try {
    const token = readFileSync(join(home, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

export interface Credentials {
  /** From the host URI, else `PASEO_PASSWORD`. */
  readonly password?: string;
  /** Reads the home's `local-credential`, when no password is given. */
  readonly localCredential?: () => string | undefined;
}

/** The credentials for a connection to `endpoint` of `target`. Never logged. */
export function resolveCredentials(target: Target, endpoint: string, env: Env = process.env): Credentials {
  let fromUri: string | undefined;
  if (target.kind === "host") {
    try {
      fromUri = parseHost(target.host).password;
    } catch {
      fromUri = undefined;
    }
  }
  const password = fromUri ?? (env.PASEO_PASSWORD !== undefined && env.PASEO_PASSWORD !== "" ? env.PASEO_PASSWORD : undefined);
  if (password !== undefined) return { password };
  const home = credentialHome(target, env);
  return {
    localCredential: () => {
      const published = publishedEndpoint(home);
      // A home with an owner endpoint writes no credential: one lying there is an older daemon's.
      if (published === undefined || publishedOwnerEndpoint(home) !== undefined) return undefined;
      const a = normaliseEndpoint(published);
      const b = normaliseEndpoint(endpoint);
      return a !== undefined && a === b ? readLocalCredential(home) : undefined;
    },
  };
}

/** One way to reach a target's daemon. */
export interface Route extends Credentials {
  readonly endpoint: string;
  /** Whether this is a home's owner endpoint (it takes no credentials; the target is still named by its address). */
  readonly owner: boolean;
}

/** The ways to reach a target's daemon, in the order to try them; none when a home publishes no address. */
export function connectionRoutes(target: Target, env: Env = process.env): Route[] {
  const endpoint = targetEndpoint(target);
  if (endpoint === undefined) return [];
  const owner = target.kind === "home" ? publishedOwnerEndpoint(target.home) : undefined;
  return [...(owner === undefined ? [] : [{ endpoint: owner, owner: true }]), { endpoint, owner: false, ...resolveCredentials(target, endpoint, env) }];
}

/** The secrets a log line or message must never contain (the password, the local credential). */
export function secretsOf(target: Target, env: Env = process.env): string[] {
  const secrets: string[] = [];
  if (env.PASEO_PASSWORD) secrets.push(env.PASEO_PASSWORD);
  if (target.kind === "host") {
    try {
      const password = parseHost(target.host).password;
      if (password) secrets.push(password, encodeURIComponent(password));
    } catch {
      // not a valid host; nothing to add
    }
  }
  const credential = readLocalCredential(credentialHome(target, env));
  if (credential) secrets.push(credential);
  return secrets;
}
