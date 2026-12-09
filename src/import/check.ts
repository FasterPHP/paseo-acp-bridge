// The open-session check of an import: before a session of a provider's own store is brought into
// Paseo, ask whether that provider's program has it open, since importing while it runs silently
// forks the session.
//
// The check is a table keyed by Paseo provider ID. Each row is a small module in this directory
// that answers `open` (with the process and its working directory), `not_open` or `unknown` (with
// a reason). It is best effort and read-only. It reads only what the provider's own program keeps
// (for Claude, Claude Code's session files); it never reads a client's own data, such as an ACP
// client's session index, and nothing here may name one. A provider without a row is `unknown`.
//
// Rows are added in `ROWS` below, one per provider whose program leaves a signal that tells an open
// session from a stale one.

import { makeClaudeRow } from "./claude.ts";
import { makeCodexRow } from "./codex.ts";
import { harnessOf } from "./provider-config.ts";

/** What a row needs: the environment it reads (`HOME`, `CLAUDE_CONFIG_DIR`, ...), never a client's data. */
export interface CheckContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The local Paseo home, whose configuration maps a custom provider (`claude-acp`) to its harness's row. */
  readonly paseoHome?: string;
}

/** The answer of a check. */
export type OpenCheck =
  /** The session is open in `program` (process `pid`, working directory `cwd`). */
  | { readonly state: "open"; readonly program: string; readonly pid: number; readonly cwd: string }
  | { readonly state: "not_open" }
  /** The check cannot tell, and says why in words a person can read. */
  | { readonly state: "unknown"; readonly reason: string };

/** One provider's check. It may be asynchronous; a throw is reported as `unknown`. */
export type CheckRow = (sessionId: string, context: CheckContext) => OpenCheck | Promise<OpenCheck>;

/** The rows, by Paseo provider ID. */
const ROWS: Record<string, CheckRow> = { claude: makeClaudeRow(), codex: makeCodexRow() };

/** The provider IDs that have a row. */
export function providersWithRows(): string[] {
  return Object.keys(ROWS);
}

/**
 * Asks the provider's row whether the session is open. A provider without a row, and a row that
 * fails, give `unknown` with a reason.
 */
export async function checkOpenSession(provider: string, sessionId: string, context: CheckContext = { env: process.env }): Promise<OpenCheck> {
  let row = Object.hasOwn(ROWS, provider) ? ROWS[provider] : undefined;
  if (row === undefined && context.paseoHome !== undefined) {
    const harness = harnessOf(provider, context.paseoHome);
    if (harness !== undefined && Object.hasOwn(ROWS, harness)) row = ROWS[harness];
  }
  if (row === undefined) {
    return { state: "unknown", reason: `The bridge cannot tell whether ${provider} still has this session open; make sure it is closed before you import it.` };
  }
  try {
    return await row(sessionId, context);
  } catch (error) {
    return { state: "unknown", reason: `The check for ${provider} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** For tests: runs `body` with extra rows registered, removing them afterwards. */
export async function withRows<T>(rows: Record<string, CheckRow>, body: () => Promise<T>): Promise<T> {
  const added = Object.keys(rows).filter((key) => !Object.hasOwn(ROWS, key));
  Object.assign(ROWS, rows);
  try {
    return await body();
  } finally {
    for (const key of added) delete ROWS[key];
  }
}
