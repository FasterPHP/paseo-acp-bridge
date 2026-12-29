// `import --latest` and the harnesses' store listings (bridge-import "Latest session after exit",
// "Latest session question", "Store listing per harness", "Handover rows per harness"), against
// fixture stores built in temporary directories: SQLite files made here, JSON Lines files with
// placeholder content in the shapes the probes recorded.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runImportCommand, withHandoverRows, withRows, type HandoverRow, type ImportCommandIo, type OpenCheck } from "../src/import/index.ts";
import { rowProviderFor } from "../src/import/handover.ts";
import { auggieSessions, claudeSessions, codexSessions, opencodeSessions, printable, workspaceRoot } from "../src/import/stores.ts";
import type { PaseoConnection } from "../src/paseo-adapter.ts";
import { tempDir } from "./bridge-process.ts";

/** Directories made directly under the system temporary directory (outside any git checkout), removed after each test. */
const outsideTemps: string[] = [];
function outsideTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  outsideTemps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of outsideTemps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const root = resolve(import.meta.dir, "..");

function terminal(answer: string | null = null, cwd = "/tmp/here") {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const io: ImportCommandIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), isTerminal: answer !== null, ask: async (q) => (questions.push(q), answer ?? ""), cwd };
  return { io, out, err, questions };
}

function counting() {
  const state = { connects: 0, imports: [] as { provider: string; sessionId: string; cwd: string; newWorkspace?: boolean }[] };
  const connect = async (): Promise<PaseoConnection> => {
    state.connects++;
    return {
      api: {},
      serverId: () => "srv",
      serverVersion: () => "0.18.1",
      connectionState: () => ({ status: "connected" }),
      subscribeConnectionStatus: () => () => undefined,
      importAgent: async (r: { provider: string; sessionId: string; cwd: string; newWorkspace?: boolean }) => (state.imports.push(r), { id: "new" }),
      close: async () => undefined,
    } as unknown as PaseoConnection;
  };
  return { state, connect };
}

async function latest(argv: string[], env: Record<string, string | undefined>, cwd = "/tmp/here", answer: string | null = "y") {
  const t = terminal(answer, cwd);
  const c = counting();
  const code = await runImportCommand(["--latest", ...argv], t.io, env, { connect: c.connect });
  return { code, out: t.out.join(""), err: t.err.join(""), questions: t.questions, ...c.state };
}

/** A SQLite file made from statements. */
function sqlite(path: string, statements: string[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new Database(path);
  for (const sql of statements) db.run(sql);
  db.close();
}

function jsonl(path: string, records: unknown[], mtimeSeconds?: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  if (mtimeSeconds !== undefined) utimesSync(path, mtimeSeconds, mtimeSeconds);
}

const promptOf = async (list: { firstPrompt?: string | (() => string | undefined) }[]) => list.map((s) => (typeof s.firstPrompt === "function" ? s.firstPrompt() : s.firstPrompt));

describe("printable", () => {
  test("strips escape sequences and controls, collapses white space and cuts to 60", () => {
    expect(printable("a\x1b[31mred\x1b[0m\tb\n\nc\x07d")).toBe("a red b c d");
    expect(printable("x\x1b]52;c;QUJD\x07y")).toBe("x y");
    expect(printable("x\x1b]52;c;QUJD")).toBe("x");
    expect(printable("x\x9d52;c;QUJD\x9cy")).toBe("x y");
    const cut = printable("word ".repeat(40));
    expect([...cut].length).toBeLessThanOrEqual(60);
    expect(cut.endsWith("...")).toBe(true);
  });
});

describe("Store listing per harness", () => {
  test("Claude Code: transcripts by directory, newest first, first user record as the prompt; / and . become -", async () => {
    const home = tempDir("home");
    const dir = join(home, ".claude", "projects", "-tmp-my-proj-v1-2");
    const user = (text: unknown) => ({ type: "user", message: { role: "user", content: text }, sessionId: "x" });
    jsonl(join(dir, "old.jsonl"), [{ type: "session-owner" }, user("first old")], 1_000_000);
    jsonl(join(dir, "new.jsonl"), [{ type: "queue-operation" }, user([{ type: "text", text: "first new" }])], 2_000_000);
    jsonl(join(dir, "empty.jsonl"), [{ type: "session-owner" }], 3_000_000);
    writeFileSync(join(dir, "notes.txt"), "x");
    const list = claudeSessions("/tmp/my.proj/v1.2".replace("my.proj", "my-proj"), { HOME: home });
    expect(list.map((s) => s.id)).toEqual(["new", "old"]);
    expect(list[0]!.modified).toBe(2_000_000_000);
    expect(await promptOf(list)).toEqual(["first new", "first old"]);
    expect(claudeSessions("/tmp/elsewhere", { HOME: home })).toEqual([]);
  });

  test("Claude Code: CLAUDE_CONFIG_DIR is honoured", () => {
    const cfg = tempDir("cfg");
    jsonl(join(cfg, "projects", "-tmp-w", "a.jsonl"), [{ type: "user", message: { content: "p" } }]);
    expect(claudeSessions("/tmp/w", { HOME: tempDir("h"), CLAUDE_CONFIG_DIR: cfg }).map((s) => s.id)).toEqual(["a"]);
  });

  test("Codex: threads by cwd, newest update first, archived skipped, first_user_message as the prompt", async () => {
    const codexHome = tempDir("codex");
    sqlite(join(codexHome, "state_5.sqlite"), [
      "CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, updated_at_ms INTEGER, first_user_message TEXT, archived INTEGER)",
      "INSERT INTO threads VALUES ('a', '/tmp/w', '', 1000, 'prompt a', 0)",
      "INSERT INTO threads VALUES ('b', '/tmp/w', '', 2000, 'prompt b', 0)",
      "INSERT INTO threads VALUES ('c', '/tmp/w', '', 3000, 'prompt c', 1)",
      "INSERT INTO threads VALUES ('d', '/tmp/other', '', 4000, 'prompt d', 0)",
    ]);
    const list = await codexSessions("/tmp/w", { HOME: tempDir("h"), CODEX_HOME: codexHome });
    expect(list.map((s) => s.id)).toEqual(["b", "a"]);
    expect(list[0]!.modified).toBe(2000);
    expect(await promptOf(list)).toEqual(["prompt b", "prompt a"]);
  });

  test("OpenCode: session_v2 by directory under XDG_DATA_HOME, archived and child sessions skipped, first user message as the prompt", async () => {
    const data = tempDir("data");
    sqlite(join(data, "opencode", "opencode.db"), [
      "CREATE TABLE session_v2 (id TEXT, directory TEXT, parent_id TEXT, time_updated INTEGER, time_archived INTEGER)",
      "CREATE TABLE session_message (session_id TEXT, seq INTEGER, type TEXT, data TEXT)",
      "INSERT INTO session_v2 VALUES ('ses_1', '/tmp/w', NULL, 100, NULL)",
      "INSERT INTO session_v2 VALUES ('ses_2', '/tmp/w', NULL, 200, NULL)",
      "INSERT INTO session_v2 VALUES ('ses_3', '/tmp/w', NULL, 300, 5)",
      "INSERT INTO session_v2 VALUES ('ses_4', '/tmp/w', 'ses_1', 400, NULL)",
      "INSERT INTO session_message VALUES ('ses_2', 5, 'assistant', '{}')",
      "INSERT INTO session_message VALUES ('ses_2', 4, 'user', '{\"text\":\"hello two\"}')",
    ]);
    const list = await opencodeSessions("/tmp/w", { HOME: tempDir("h"), XDG_DATA_HOME: data });
    expect(list.map((s) => s.id)).toEqual(["ses_2", "ses_1"]);
    expect(await promptOf(list)).toEqual(["hello two", undefined]);
  });

  test("OpenCode: a messages table that differs still lists the sessions, without prompts", async () => {
    const data = tempDir("data");
    sqlite(join(data, "opencode", "opencode.db"), [
      "CREATE TABLE session_v2 (id TEXT, directory TEXT, parent_id TEXT, time_updated INTEGER, time_archived INTEGER)",
      "INSERT INTO session_v2 VALUES ('ses_1', '/tmp/w', NULL, 100, NULL)",
    ]);
    const list = await opencodeSessions("/tmp/w", { HOME: tempDir("h"), XDG_DATA_HOME: data });
    expect(list.map((s) => s.id)).toEqual(["ses_1"]);
  });

  test("Auggie: sessions-v2 by workspace root (the git root of the directory), the first user message as the prompt", async () => {
    const home = tempDir("home");
    const repo = outsideTemp("mtp-repo-");
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "sub", "deeper"), { recursive: true });
    expect(workspaceRoot(join(repo, "sub", "deeper"))).toBe(repo);
    const dashed = `--${repo.replace(/^\//, "").replace(/\//g, "-")}--`;
    const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
    jsonl(join(home, ".augment", "sessions-v2", dashed, "s-old.jsonl"), [{ type: "session", cwd: repo }, user("old prompt")], 1_000_000);
    jsonl(join(home, ".augment", "sessions-v2", dashed, "s-new.jsonl"), [{ type: "session", cwd: repo }, { type: "message", message: { role: "assistant", content: [] } }, user("new prompt")], 2_000_000);
    const list = auggieSessions(join(repo, "sub"), { HOME: home });
    expect(list.map((s) => s.id)).toEqual(["s-new", "s-old"]);
    expect(await promptOf(list)).toEqual(["new prompt", "old prompt"]);
  });

  test("a directory with no .git is its own workspace root", () => {
    const dir = outsideTemp("mtp-nogit-");
    expect(workspaceRoot(dir)).toBe(dir);
  });

  test("Unrecognised store: Codex threads without a cwd column refuses with the ID message, exit 1, no connection", async () => {
    const codexHome = tempDir("codex");
    sqlite(join(codexHome, "state_5.sqlite"), ["CREATE TABLE threads (id TEXT, updated_at_ms INTEGER)"]);
    const r = await latest(["--provider", "codex", "--cwd", "/tmp/w", "--yes"], { HOME: tempDir("h"), CODEX_HOME: codexHome, PASEO_HOST: "127.0.0.1:16790" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot list Codex sessions");
    expect(r.err).toContain("pass the session's ID");
    expect(r.connects).toBe(0);
  });
});

describe("Latest session after exit", () => {
  const FAKE_ROW = (sessions: { id: string; modified: number; firstPrompt?: string }[]): HandoverRow => ({ harness: "Fake", latest: async () => sessions, importable: { importable: true } });
  const env = () => ({ HOME: tempDir("home"), PASEO_HOST: "127.0.0.1:16790" });

  test("the newest session is picked, imported with --yes, and the cwd passed unchanged", async () => {
    await withHandoverRows({ fake: FAKE_ROW([{ id: "old", modified: 1 }, { id: "new", modified: 2 }]) }, async () => {
      const r = await latest(["--provider", "fake", "--yes"], env(), "/tmp/here", null);
      expect(r.code).toBe(0);
      expect(r.imports).toEqual([{ provider: "fake", sessionId: "new", cwd: "/tmp/here", newWorkspace: true }]);
      expect(r.out).toContain("Imported session new from fake");
    });
  });

  test("a session the check reports open is skipped", async () => {
    await withHandoverRows({ fake: FAKE_ROW([{ id: "old", modified: 1 }, { id: "new", modified: 2 }]) }, async () => {
      await withRows({ fake: (id): OpenCheck => (id === "new" ? { state: "open", program: "Fake", pid: 1, cwd: "/x" } : { state: "not_open" }) }, async () => {
        const r = await latest(["--provider", "fake", "--yes"], env(), "/tmp/here", null);
        expect(r.imports.map((i) => i.sessionId)).toEqual(["old"]);
      });
    });
  });

  test("Nothing to import: every session open, or none: exit 1, the ID message, no connection", async () => {
    await withHandoverRows({ fake: FAKE_ROW([{ id: "only", modified: 1 }]) }, async () => {
      await withRows({ fake: (): OpenCheck => ({ state: "open", program: "Fake", pid: 1, cwd: "/x" }) }, async () => {
        const r = await latest(["--provider", "fake", "--yes"], env(), "/tmp/here", null);
        expect(r.code).toBe(1);
        expect(r.err).toContain("No fake session for /tmp/here that is not open; pass its ID instead");
        expect(r.connects).toBe(0);
      });
    });
    await withHandoverRows({ fake: FAKE_ROW([]) }, async () => {
      const r = await latest(["--provider", "fake", "--yes"], env(), "/tmp/here", null);
      expect(r.code).toBe(1);
      expect(r.err).toContain("pass its ID instead");
    });
  });

  test("Codex archived and newer: the archived thread is never picked", async () => {
    const codexHome = tempDir("codex");
    sqlite(join(codexHome, "state_5.sqlite"), [
      "CREATE TABLE threads (id TEXT, cwd TEXT, updated_at_ms INTEGER, first_user_message TEXT, archived INTEGER)",
      "INSERT INTO threads VALUES ('a', '/tmp/w', 1000, 'pa', 0)",
      "INSERT INTO threads VALUES ('b', '/tmp/w', 2000, 'pb', 0)",
      "INSERT INTO threads VALUES ('c', '/tmp/w', 3000, 'pc', 1)",
    ]);
    const r = await latest(["--provider", "codex", "--cwd", "/tmp/w", "--yes"], { ...env(), CODEX_HOME: codexHome });
    expect(r.imports.map((i) => i.sessionId)).toEqual(["b"]);
  });

  test("Auggie: the workspace root is the cwd of the listing and of the import", async () => {
    const home = tempDir("home");
    const repo = outsideTemp("mtp-repo-");
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "sub"));
    const dashed = `--${repo.replace(/^\//, "").replace(/\//g, "-")}--`;
    jsonl(join(home, ".augment", "sessions-v2", dashed, "abc-123.jsonl"), [{ type: "session" }, { type: "message", message: { role: "user", content: [{ type: "text", text: "go" }] } }]);
    const r = await latest(["--provider", "auggie", "--cwd", join(repo, "sub"), "--yes"], { HOME: home, PASEO_HOST: "127.0.0.1:16790" });
    expect(r.imports).toEqual([{ provider: "auggie", sessionId: "abc-123", cwd: repo, newWorkspace: true }]);
  });

  test("a custom provider is listed through its harness's rows: claude-acp lists Claude Code's transcripts", async () => {
    const home = tempDir("home");
    const paseo = tempDir("paseo");
    writeFileSync(join(paseo, "config.json"), JSON.stringify({ agents: { providers: { "claude-acp": { extends: "acp", command: ["claude-agent-acp"] } } } }));
    jsonl(join(home, ".claude", "projects", "-tmp-w", "s1.jsonl"), [{ type: "user", message: { content: "hi" } }]);
    expect(rowProviderFor("claude-acp", paseo)).toBe("claude");
    expect(rowProviderFor("claude-acp")).toBe("claude-acp");
    // The local daemon is not running here: reaching that message means the listing found a candidate.
    const r = await latest(["--provider", "claude-acp", "--cwd", "/tmp/w", "--yes"], { HOME: home, PASEO_HOME: paseo });
    expect(r.err).toContain("Paseo is not running");
    expect(r.err).not.toContain("cannot list");
    expect(r.err).not.toContain("that is not open");
  });

  test("Session named in the question: ID, time and at most 60 printable characters; no part of an OSC 52 sequence reaches the terminal", async () => {
    const hostile = `\x1b]52;c;QUJDREVGR0hJSktMTU5PUA==\x07${"x".repeat(200)}`;
    await withHandoverRows({ fake: FAKE_ROW([{ id: "sess-9", modified: Date.now(), firstPrompt: hostile }]) }, async () => {
      const r = await latest(["--provider", "fake"], env(), "/tmp/here", "y");
      expect(r.code).toBe(0);
      const question = r.questions[0]!;
      expect(question).toContain("Import session sess-9 (last active ");
      expect(question).not.toContain("\x1b");
      expect(question).not.toContain("\x07");
      expect(question).not.toContain("QUJD");
      const quoted = /"([^"]*)"/.exec(question)![1]!;
      expect([...quoted].length).toBeLessThanOrEqual(60);
      expect(quoted).toMatch(/^[\x20-\x7e]+$/);
    });
  });

  test("an ID that is not plain is never a candidate", async () => {
    await withHandoverRows({ fake: FAKE_ROW([{ id: "bad id;rm", modified: 5 }, { id: "good", modified: 1 }]) }, async () => {
      const r = await latest(["--provider", "fake", "--yes"], env(), "/tmp/here", null);
      expect(r.imports.map((i) => i.sessionId)).toEqual(["good"]);
    });
  });

  test("no terminal and no --yes: refused before connecting, naming the picked session", async () => {
    await withHandoverRows({ fake: FAKE_ROW([{ id: "new", modified: 2 }]) }, async () => {
      const r = await latest(["--provider", "fake"], env(), "/tmp/here", null);
      expect(r.code).toBe(1);
      expect(r.err).toContain("session new");
      expect(r.connects).toBe(0);
    });
  });
});

describe("under Node", () => {
  const node = Bun.which("node");
  test.skipIf(node === null)("the SQLite listing runs under Node's node:sqlite", () => {
    const codexHome = tempDir("codex");
    sqlite(join(codexHome, "state_5.sqlite"), [
      "CREATE TABLE threads (id TEXT, cwd TEXT, updated_at_ms INTEGER, first_user_message TEXT, archived INTEGER)",
      "INSERT INTO threads VALUES ('n1', '/tmp/w', 1000, 'under node', 0)",
    ]);
    const script = `import { codexSessions } from ${JSON.stringify(join(root, "src/import/stores.ts"))};
      console.log(JSON.stringify(await codexSessions("/tmp/w", { HOME: "/nonexistent", CODEX_HOME: ${JSON.stringify(codexHome)} })));`;
    const run = Bun.spawnSync([node!, "--input-type=module", "-e", script], { env: { PATH: process.env.PATH ?? "" }, timeout: 20_000 });
    expect(run.stderr.toString()).not.toContain("Error");
    expect(JSON.parse(run.stdout.toString())).toEqual([{ id: "n1", modified: 1000, firstPrompt: "under node" }]);
  });
});
