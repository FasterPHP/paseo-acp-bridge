// The handover table: what the bridge can say about a session that is still open in a harness run
// directly, so that its user can move it to Paseo after leaving the harness.
//
// Like the open-session check (`check.ts`) it is keyed by Paseo provider ID, and like it, it reads
// only the environment the bridge sees and the provider's own files, never a client's own data
// (an ACP client's session index, say), and nothing here may name one. A row holds up to three
// parts:
//
// - `current(env, cwd)`: this session's ID and directory, from inside the harness.
// - `latest(cwd, env)`: the provider's own sessions for a directory, newest first (the seam for
//   `import --latest`).
// - `importable`: whether Paseo can import the provider's sessions, and if not, what to do instead.
//
// A provider without a row gets the generic answers: the session's ID cannot be found, its
// sessions cannot be listed, and importing is assumed possible.
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { claudeConfigDir } from "./claude.ts";
import { harnessOf } from "./provider-config.ts";
import { auggieSessions, claudeSessions, codexSessions, codexThreadDirectory, opencodeSessionDirectory, opencodeSessions, workspaceRoot } from "./stores.ts";

/** What a row reads: the environment, as in `CheckContext`. */
export type HandoverEnv = Readonly<Record<string, string | undefined>>;

/** The session a harness is running, as `current` finds it. */
export type CurrentSession =
  /** The ID and, when known, the directory; `note` says where a directory came from when it may be wrong. */
  | { readonly found: true; readonly sessionId: string; readonly cwd: string; readonly note?: string }
  /** Nothing the row could use, with a reason for the log. */
  | { readonly found: false; readonly reason: string; /** The directory the `--latest` step should name, when it is not the one the command runs in (Auggie's workspace root). */ readonly latestCwd?: string };

/** One of a provider's own sessions, as `latest` lists them. */
export interface LatestSession {
  readonly id: string;
  /** Last modification, milliseconds since the epoch. */
  readonly modified: number;
  /** The start of the first prompt, from the provider's own store; the caller sanitises it. */
  readonly firstPrompt?: string | (() => string | undefined);
}

export type Importable = { readonly importable: true } | { readonly importable: false; readonly alternative: string };

export interface HandoverRow {
  /** The harness as a person names it ("Claude Code"); the provider ID when absent. */
  readonly harness?: string;
  /** Why this row has no `current` ID by design (Auggie), as a whole sentence for the output. */
  readonly noIdReason?: string;
  readonly current?: (env: HandoverEnv, cwd: string) => CurrentSession | Promise<CurrentSession>;
  /** The directory the harness keys its sessions by, for a directory inside it (Auggie: the git root). */
  readonly workspaceRoot?: (cwd: string) => string;
  /** Newest first. A throw, or an absent part, means the bridge cannot list this provider's sessions. */
  readonly latest?: (cwd: string, env: HandoverEnv) => LatestSession[] | Promise<LatestSession[]>;
  readonly importable: Importable;
}

const YES: Importable = { importable: true };

/**
 * The ACP adapter each harness runs under when Paseo reaches it through an `acp` provider of its
 * own (so `--current` can find that provider in Paseo's configuration): the program a provider's
 * command names. Kept beside the rows; keyed by the harness's standard Paseo provider ID.
 */
export const ACP_ADAPTERS: Readonly<Record<string, string>> = {
  claude: "claude-agent-acp",
  codex: "codex-acp",
  auggie: "auggie",
  opencode: "opencode",
};

const DIRECTORY_NOTE = "the directory is the one this command runs in, which may differ from the session's if you changed directory during it";

function claudeCurrent(env: HandoverEnv, cwd: string): CurrentSession {
  const sessionId = env.CLAUDE_CODE_SESSION_ID;
  if (sessionId === undefined || sessionId === "") return { found: false, reason: "CLAUDE_CODE_SESSION_ID is not set" };
  const pid = env.CLAUDE_PID;
  if (pid !== undefined && /^[0-9]+$/.test(pid)) {
    try {
      const file = JSON.parse(readFileSync(join(claudeConfigDir(env), "sessions", `${pid}.json`), "utf8")) as { sessionId?: unknown; cwd?: unknown };
      if (file.sessionId === sessionId && typeof file.cwd === "string" && file.cwd !== "") return { found: true, sessionId, cwd: file.cwd };
    } catch {
      // unreadable or absent: fall back to the process's directory
    }
  }
  return { found: true, sessionId, cwd, note: DIRECTORY_NOTE };
}

async function codexCurrent(env: HandoverEnv, cwd: string): Promise<CurrentSession> {
  const sessionId = env.CODEX_THREAD_ID;
  if (sessionId === undefined || sessionId === "") return { found: false, reason: "CODEX_THREAD_ID is not set" };
  try {
    const directory = await codexThreadDirectory(sessionId, env);
    if (directory !== undefined) return { found: true, sessionId, cwd: directory };
  } catch {
    // an unreadable or unrecognised store: fall back to the process's directory
  }
  return { found: true, sessionId, cwd, note: DIRECTORY_NOTE };
}

async function opencodeCurrent(env: HandoverEnv, cwd: string): Promise<CurrentSession> {
  const sessionId = env.OPENCODE_SESSION_ID;
  if (sessionId === undefined || sessionId === "") return { found: false, reason: "OPENCODE_SESSION_ID is not set" };
  try {
    const directory = await opencodeSessionDirectory(sessionId, env);
    if (directory !== undefined) return { found: true, sessionId, cwd: directory };
  } catch {
    // an unreadable or unrecognised store: fall back to the process's directory
  }
  return { found: true, sessionId, cwd, note: DIRECTORY_NOTE };
}

/** Auggie sets no variable naming its session, so the step is `--latest` from the workspace root it keys sessions by. */
function auggieCurrent(_env: HandoverEnv, cwd: string): CurrentSession {
  return { found: false, reason: "Auggie sets no variable naming its session", latestCwd: workspaceRoot(cwd) };
}

/** The rows, by Paseo provider ID. */
const ROWS: Record<string, HandoverRow> = {
  claude: { harness: "Claude Code", current: claudeCurrent, latest: (cwd, env) => claudeSessions(cwd, env), importable: YES },
  codex: { harness: "Codex", current: codexCurrent, latest: (cwd, env) => codexSessions(cwd, env), importable: YES },
  opencode: { harness: "OpenCode", current: opencodeCurrent, latest: (cwd, env) => opencodeSessions(cwd, env), importable: YES },
  auggie: { harness: "Auggie", noIdReason: "Auggie does not give its session's ID, so step 2 imports its latest session for this folder.", current: auggieCurrent, workspaceRoot, latest: (cwd, env) => auggieSessions(cwd, env), importable: YES },
};

/** What an environment says about the harness it belongs to, to cross-check `--provider`. */
interface EnvironmentHint {
  readonly provider: string;
  readonly harness: string;
  readonly present: (env: HandoverEnv) => boolean;
}

const HINTS: EnvironmentHint[] = [
  { provider: "claude", harness: "Claude Code", present: (env) => (env.CLAUDE_CODE_SESSION_ID ?? "") !== "" },
  { provider: "codex", harness: "Codex", present: (env) => (env.CODEX_THREAD_ID ?? "") !== "" },
  { provider: "opencode", harness: "OpenCode", present: (env) => (env.OPENCODE_SESSION_ID ?? "") !== "" },
  // Auggie has none: its only variable, PI_CODING_AGENT, belongs to Pi and every harness built on it.
];

export function getHandoverRow(provider: string): HandoverRow | undefined {
  return Object.hasOwn(ROWS, provider) ? ROWS[provider] : undefined;
}

/**
 * The provider ID whose rows apply to `provider`: itself when it has a row, else the harness
 * Paseo's configuration says it runs (a local home only), else itself.
 */
export function rowProviderFor(provider: string, paseoHome?: string): string {
  if (getHandoverRow(provider) !== undefined || paseoHome === undefined) return provider;
  const harness = harnessOf(provider, paseoHome);
  return harness !== undefined && getHandoverRow(harness) !== undefined ? harness : provider;
}

/** The harness's name for messages: the row's, else the provider ID. */
export function harnessName(provider: string): string {
  return getHandoverRow(provider)?.harness ?? provider;
}

/** Whether Paseo can import the provider's sessions; a provider without a row is assumed importable. */
export function importableOf(provider: string): Importable {
  return getHandoverRow(provider)?.importable ?? YES;
}

/** The refusal for a provider Paseo cannot import: the sentence and the row's alternative. */
export function notImportableMessage(provider: string, alternative: string): string {
  return `Paseo cannot import ${harnessName(provider)} sessions. ${alternative}`;
}

/** The first harness the environment names that is not `provider`'s, or undefined. */
export function environmentMismatch(provider: string, env: HandoverEnv): { provider: string; harness: string } | undefined {
  const own = HINTS.find((hint) => hint.provider === provider);
  if (own?.present(env)) return undefined;
  const other = HINTS.find((hint) => hint.provider !== provider && hint.present(env));
  return other === undefined ? undefined : { provider: other.provider, harness: other.harness };
}

/** This session's ID and directory, through the provider's row. */
export async function currentSessionOf(provider: string, env: HandoverEnv, cwd: string): Promise<CurrentSession> {
  const row = getHandoverRow(provider);
  if (row?.current === undefined) return { found: false, reason: `the bridge cannot find this session's ID for ${harnessName(provider)}` };
  try {
    return await row.current(env, cwd);
  } catch (error) {
    return { found: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** For tests: runs `body` with extra rows registered, removing them afterwards. */
export async function withHandoverRows<T>(rows: Record<string, HandoverRow>, body: () => Promise<T>): Promise<T> {
  const added = Object.keys(rows).filter((key) => !Object.hasOwn(ROWS, key));
  const replaced = Object.keys(rows).filter((key) => Object.hasOwn(ROWS, key)).map((key) => [key, ROWS[key]!] as const);
  Object.assign(ROWS, rows);
  try {
    return await body();
  } finally {
    for (const key of added) delete ROWS[key];
    for (const [key, row] of replaced) ROWS[key] = row;
  }
}
