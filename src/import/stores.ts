// Readers for the harnesses' own session stores, behind the handover table's `current` and
// `latest` parts. Read-only and best effort: a store that is missing a table, a column or a
// directory it was expected to have is reported as an error (the caller says "cannot list"), never
// guessed at. Nothing here reads a client's own data.
//
// SQLite is opened read-only through `bun:sqlite` under Bun and `node:sqlite` under Node, chosen at
// run time and loaded only when a SQLite store is actually read, so this module loads under both.
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/** One session of a store, as a row of the handover table's `latest` lists it. */
export interface StoredSession {
  readonly id: string;
  /** Last modification, milliseconds since the epoch. */
  readonly modified: number;
  /** The start of the first prompt, or a function reading it (for stores where that costs a file read). */
  readonly firstPrompt?: string | (() => string | undefined);
}

function homeOf(env: Env): string {
  return env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
}

// ---------------------------------------------------------------------------------------------
// SQLite

interface Statement {
  all(...params: unknown[]): unknown[];
}
interface Handle {
  prepare(sql: string): Statement;
  close(): void;
}

async function openReadOnly(path: string): Promise<Handle> {
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" || process.versions.bun !== undefined) {
    const specifier = "bun:sqlite";
    const { Database } = (await import(specifier)) as { Database: new (path: string, options: { readonly: boolean }) => { query(sql: string): Statement; close(): void } };
    const db = new Database(path, { readonly: true });
    return { prepare: (sql) => db.query(sql), close: () => db.close() };
  }
  const specifier = "node:sqlite";
  const { DatabaseSync } = (await import(specifier)) as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => { prepare(sql: string): Statement; close(): void } };
  const db = new DatabaseSync(path, { readOnly: true });
  return { prepare: (sql) => db.prepare(sql), close: () => db.close() };
}

/**
 * Runs one query against a SQLite file opened read-only. A missing file gives no rows (the harness
 * has stored nothing); a missing table or column, an unreadable file or no SQLite module throws.
 */
export async function queryStore(path: string, sql: string, params: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
  if (!existsSync(path)) return [];
  let db: Handle;
  try {
    db = await openReadOnly(path);
  } catch (error) {
    throw new Error(`cannot open ${path} read-only: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    try {
      db.close();
    } catch {
      // nothing to do
    }
  }
}

function asNumber(value: unknown): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isFinite(n)) throw new Error("a time column holds something that is not a number");
  return n;
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

// ---------------------------------------------------------------------------------------------
// Text for people

/**
 * Printable text from a store's prompt: escape sequences (CSI, OSC to its end or to the end of the
 * text, other two-byte sequences) and control characters removed, white space collapsed, at most
 * `max` characters (cut with `...` when longer). Never passes anything a terminal would act on.
 */
export function printable(text: string, max = 60): string {
  const clean = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, " ")
    .replace(/\x9d[^\x07\x9c]*(?:\x07|\x9c|$)/g, " ")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, " ")
    .replace(/\x9b[0-?]*[ -/]*[@-~]?/g, " ")
    .replace(/\x1b[P^_X][^\x1b]*(?:\x1b\\|$)/g, " ")
    .replace(/\x1b[ -~]?/g, " ")
    .replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...clean];
  return chars.length <= max ? clean : `${chars.slice(0, Math.max(0, max - 3)).join("").trimEnd()}...`;
}

// ---------------------------------------------------------------------------------------------
// Files

/** Up to `limit` bytes from the start of a file, as text, and whether that was all of it. */
function readHead(path: string, limit = 262144): { text: string; whole: boolean } {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(limit);
    const read = readSync(fd, buffer, 0, limit, 0);
    return { text: buffer.subarray(0, read).toString("utf8"), whole: read < limit };
  } finally {
    closeSync(fd);
  }
}

/** The JSON records of the start of a JSON Lines file; a cut-off last line is dropped unless the file ended there. */
function* records(path: string): Generator<Record<string, unknown>> {
  const { text, whole } = readHead(path);
  const lines = text.split("\n");
  if (!whole) lines.pop();
  for (const line of lines) {
    if (line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) yield value as Record<string, unknown>;
    } catch {
      // not a record
    }
  }
}

function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return asText(content);
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
        const text = asText((part as { text?: unknown }).text);
        if (text !== undefined) return text;
      }
    }
  }
  return undefined;
}

/** The `<id>.jsonl` files directly in a directory, newest first; none when it does not exist. */
function jsonlFiles(dir: string): { id: string; path: string; modified: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw error;
  }
  const out: { id: string; path: string; modified: number }[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      if (stat.isFile()) out.push({ id: name.slice(0, -".jsonl".length), path, modified: stat.mtimeMs });
    } catch {
      // gone meanwhile
    }
  }
  return out.sort((a, b) => b.modified - a.modified);
}

// ---------------------------------------------------------------------------------------------
// Claude Code: <config dir>/projects/<cwd with "/" and "." as "-">/<session id>.jsonl

/** Claude Code's configuration directory, as the check reads it. */
export function claudeDir(env: Env): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  return configured !== undefined && configured !== "" ? configured : join(homeOf(env), ".claude");
}

function firstClaudePrompt(path: string): { prompt?: string; none: boolean } {
  let sawWhole = false;
  const { whole } = readHead(path);
  sawWhole = whole;
  for (const record of records(path)) {
    if (record.type !== "user") continue;
    const message = record.message as { content?: unknown } | undefined;
    const prompt = textOf(message?.content);
    if (prompt !== undefined) return { prompt, none: false };
  }
  return { none: sawWhole };
}

export function claudeSessions(cwd: string, env: Env): StoredSession[] {
  const projects = join(claudeDir(env), "projects");
  // Claude Code names the directory after the working directory with "/" and "." as "-"; other
  // characters (a space, an underscore) it may replace as well, so the broader spelling is the fallback.
  const strict = cwd.replace(/[/.]/g, "-");
  const broad = cwd.replace(/[^A-Za-z0-9]/g, "-");
  let files = jsonlFiles(join(projects, strict));
  if (files.length === 0 && broad !== strict) files = jsonlFiles(join(projects, broad));
  const out: StoredSession[] = [];
  for (const file of files) {
    // A transcript with no user record at all is a session nobody has said anything in.
    if (out.length < 10 && firstClaudePrompt(file.path).none) continue;
    out.push({ id: file.id, modified: file.modified, firstPrompt: () => firstClaudePrompt(file.path).prompt });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Auggie: ~/.augment/sessions-v2/--<workspace root, "/" as "-">--/<session id>.jsonl

/** The workspace root Auggie keys its sessions by: the nearest directory holding `.git` (a file or a directory), else the directory. */
export function workspaceRoot(cwd: string): string {
  let dir = cwd;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return cwd;
    dir = parent;
  }
}

/** Auggie's state directory: `AUGMENT_HOME`-less default `~/.augment`. */
function augmentDir(env: Env): string {
  return join(homeOf(env), ".augment");
}

export function auggieSessions(cwd: string, env: Env): StoredSession[] {
  const root = workspaceRoot(cwd);
  const dashed = `--${root.replace(/^\/+/, "").replace(/\//g, "-")}--`;
  return jsonlFiles(join(augmentDir(env), "sessions-v2", dashed)).map((file) => ({
    id: file.id,
    modified: file.modified,
    firstPrompt: () => {
      for (const record of records(file.path)) {
        const message = record.message as { role?: unknown; content?: unknown } | undefined;
        if (record.type === "message" && message?.role === "user") return textOf(message.content);
      }
      return undefined;
    },
  }));
}

// ---------------------------------------------------------------------------------------------
// Codex: ${CODEX_HOME:-~/.codex}/state_5.sqlite, table `threads`

export function codexStatePath(env: Env): string {
  const configured = env.CODEX_HOME;
  return join(configured !== undefined && configured !== "" ? configured : join(homeOf(env), ".codex"), "state_5.sqlite");
}

export async function codexSessions(cwd: string, env: Env): Promise<StoredSession[]> {
  const rows = await queryStore(
    codexStatePath(env),
    "SELECT id, updated_at_ms, first_user_message FROM threads WHERE cwd = ? AND (archived IS NULL OR archived = 0) ORDER BY updated_at_ms DESC LIMIT 50",
    [cwd],
  );
  return rows.map((row) => {
    const prompt = asText(row.first_user_message);
    return { id: String(row.id), modified: asNumber(row.updated_at_ms), ...(prompt !== undefined ? { firstPrompt: prompt } : {}) };
  });
}

/** The directory of one Codex thread, or undefined when the store does not hold it. */
export async function codexThreadDirectory(id: string, env: Env): Promise<string | undefined> {
  const rows = await queryStore(codexStatePath(env), "SELECT cwd FROM threads WHERE id = ?", [id]);
  return asText(rows[0]?.cwd);
}

// ---------------------------------------------------------------------------------------------
// OpenCode: ${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db, table `session_v2`

export function opencodeDbPath(env: Env): string {
  const data = env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== "" ? env.XDG_DATA_HOME : join(homeOf(env), ".local", "share");
  return join(data, "opencode", "opencode.db");
}

export async function opencodeSessions(cwd: string, env: Env): Promise<StoredSession[]> {
  const path = opencodeDbPath(env);
  const where = "FROM session_v2 s WHERE s.directory = ? AND s.time_archived IS NULL AND s.parent_id IS NULL ORDER BY s.time_updated DESC LIMIT 50";
  let rows: Record<string, unknown>[];
  try {
    rows = await queryStore(
      path,
      `SELECT s.id AS id, s.time_updated AS time_updated, (SELECT json_extract(m.data, '$.text') FROM session_message m WHERE m.session_id = s.id AND m.type = 'user' ORDER BY m.seq LIMIT 1) AS first_prompt ${where}`,
      [cwd],
    );
  } catch {
    // The messages' table may differ: list the sessions without their first prompts.
    rows = await queryStore(path, `SELECT s.id AS id, s.time_updated AS time_updated ${where}`, [cwd]);
  }
  return rows.map((row) => {
    const prompt = asText(row.first_prompt);
    return { id: String(row.id), modified: asNumber(row.time_updated), ...(prompt !== undefined ? { firstPrompt: prompt } : {}) };
  });
}

/** The directory of one OpenCode session, or undefined when the store does not hold it. */
export async function opencodeSessionDirectory(id: string, env: Env): Promise<string | undefined> {
  const rows = await queryStore(opencodeDbPath(env), "SELECT directory FROM session_v2 WHERE id = ?", [id]);
  return asText(rows[0]?.directory);
}
