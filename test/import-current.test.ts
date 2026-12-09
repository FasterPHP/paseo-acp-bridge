// `import --current`, the handover table, and the refusal of providers Paseo cannot import.
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { defaultDeps as claudeDefaultDeps } from "../src/import/claude.ts";
import { join, resolve } from "node:path";
import { importSession, runImportCommand, withHandoverRows, type HandoverRow, type ImportCommandIo } from "../src/import/index.ts";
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
  const io: ImportCommandIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), isTerminal: answer !== null, ask: async () => answer ?? "", cwd };
  return { io, out, err };
}

/** Counts connection attempts: `--current` must make none. */
function counting() {
  const state = { connects: 0, imports: 0 };
  const connect = async (): Promise<PaseoConnection> => {
    state.connects++;
    return { importAgent: async () => { state.imports++; return { id: "new" }; }, close: async () => undefined } as unknown as PaseoConnection;
  };
  return { state, connect };
}

/** A temporary HOME with Claude Code's session file for pid 4242. */
function claudeHome(sessionId: string, cwd: string) {
  const home = tempDir("home");
  mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
  writeFileSync(join(home, ".claude", "sessions", "4242.json"), JSON.stringify({ pid: 4242, sessionId, cwd, procStart: "1", pidDomain: "x" }));
  return home;
}

/** A PASEO_HOME naming a daemon nobody listens on. */
function deadPaseoHome() {
  const home = tempDir("paseo");
  writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 999999, listen: "127.0.0.1:16799" }));
  return home;
}

async function current(argv: string[], env: Record<string, string | undefined>, cwd = "/tmp/here") {
  const t = terminal(null, cwd);
  const c = counting();
  const code = await runImportCommand(["--current", ...argv], t.io, env, { connect: c.connect });
  return { code, out: t.out.join(""), err: t.err.join(""), ...c.state };
}

describe("Current session handover", () => {
  const claudeEnv = () => ({ HOME: claudeHome("abc", "/tmp/w"), PASEO_HOME: deadPaseoHome(), CLAUDE_CODE_SESSION_ID: "abc", CLAUDE_PID: "4242" });

  test("Without a workspace flag the steps end with the hint; the flags are carried into both commands", async () => {
    const plain = await current(["--provider", "claude"], claudeEnv());
    expect(plain.out).toContain("\nAdd --new-workspace to give it a workspace of its own, or --workspace <name> to join another of this folder's workspaces.\n");
    expect(plain.out.indexOf("Add --new-workspace")).toBeGreaterThan(plain.out.indexOf("import --latest"));
    expect(plain.out.indexOf("Add --new-workspace")).toBeLessThan(plain.out.indexOf("It then shows"));
    const fresh = await current(["--provider", "claude", "--new-workspace"], claudeEnv());
    expect(fresh.out).toContain("paseo-acp-bridge import abc --provider claude --cwd /tmp/w --new-workspace\n");
    expect(fresh.out).toContain("(or, from /tmp/w: paseo-acp-bridge import --latest --provider claude --new-workspace)");
    expect(fresh.out).not.toContain("Add --new-workspace");
    const joined = await current(["--provider", "claude", "--workspace", "my app"], claudeEnv());
    expect(joined.out).toContain("--cwd /tmp/w --workspace 'my app'\n");
    expect(joined.out).toContain("import --latest --provider claude --workspace 'my app')");
    expect(joined.out).not.toContain("Add --new-workspace");
    const json = JSON.parse((await current(["--provider", "claude", "--new-workspace", "--json"], claudeEnv())).out) as { command: string };
    expect(json.command).toBe("paseo-acp-bridge import abc --provider claude --cwd /tmp/w --new-workspace");
    expect(json.command).not.toContain("Add");
    expect(await current(["--provider", "claude", "--yes"], claudeEnv())).toMatchObject({ code: 2 });
    expect((await current(["--provider", "claude", "--new-workspace", "--workspace", "x"], claudeEnv())).code).toBe(2);
  });

  test("Claude Code session: the import command, no connection, exit 0", async () => {
    const r = await current(["--provider", "claude"], claudeEnv());
    expect(r.code).toBe(0);
    expect(r.out).toContain("paseo-acp-bridge import abc --provider claude --cwd /tmp/w");
    expect(r.connects).toBe(0);
    expect(r.imports).toBe(0);
    expect(r.out).toBe(
      [
        "To move this Claude Code session to Paseo:",
        "  1. Exit Claude Code.",
        "  2. In a terminal, run:",
        "     paseo-acp-bridge import abc --provider claude --cwd /tmp/w",
        "     (or, from /tmp/w: paseo-acp-bridge import --latest --provider claude)",
        "Add --new-workspace to give it a workspace of its own, or --workspace <name> to join another of this folder's workspaces.",
        "It then shows in Paseo Desktop, on the phone, and in any ACP client through paseo-acp-bridge (acp-tui -r).",
        "Do not run the import before exiting: importing an open session forks it.",
        "",
      ].join("\n"),
    );
  });

  test("JSON answer", async () => {
    const r = await current(["--provider", "claude", "--json"], claudeEnv());
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ provider: "claude", sessionId: "abc", cwd: "/tmp/w", importable: true, command: "paseo-acp-bridge import abc --provider claude --cwd /tmp/w" });
  });

  test("a directory with a space is single-quoted", async () => {
    const env = { ...claudeEnv(), HOME: claudeHome("abc", "/tmp/my project") };
    const r = await current(["--provider", "claude"], env);
    expect(r.out).toContain("paseo-acp-bridge import abc --provider claude --cwd '/tmp/my project'");
  });

  test("a session file for another session: the process's directory, with a note that it may differ", async () => {
    const env = { ...claudeEnv(), CLAUDE_CODE_SESSION_ID: "other" };
    const r = await current(["--provider", "claude"], env, "/tmp/proc");
    expect(r.out).toContain("paseo-acp-bridge import other --provider claude --cwd /tmp/proc");
    expect(r.out).toContain("may differ");
  });

  test("CLAUDE_CONFIG_DIR is honoured", async () => {
    const dir = tempDir("cfg");
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(join(dir, "sessions", "4242.json"), JSON.stringify({ sessionId: "abc", cwd: "/tmp/cfgdir" }));
    const r = await current(["--provider", "claude"], { ...claudeEnv(), CLAUDE_CONFIG_DIR: dir });
    expect(r.out).toContain("--cwd /tmp/cfgdir");
  });

  test("--current makes no connection even when the daemon's pid file names a dead port", async () => {
    const r = await current(["--provider", "claude"], claudeEnv());
    expect(r.connects).toBe(0);
    expect(r.out).not.toContain("daemon");
  });
});

describe("Current session limits", () => {
  test("Never with --yes: usage error, exit 2, says the session is still open", async () => {
    const r = await current(["--provider", "claude", "--yes"], { HOME: tempDir("home") });
    expect(r.code).toBe(2);
    expect(r.err).toContain("still open and cannot be imported from inside it");
    expect(r.out).toBe("");
    expect(r.connects).toBe(0);
  });

  test("No session ID found: the --latest line is the step", async () => {
    const r = await current(["--provider", "claude"], { HOME: tempDir("home") }, "/tmp/here");
    expect(r.code).toBe(0);
    expect(r.out).toContain("paseo-acp-bridge import --latest --provider claude");
    expect(r.out).not.toContain("paseo-acp-bridge import abc");
    expect(r.imports).toBe(0);
  });

  test("Provider and environment disagree: a first line names Claude Code, the steps use the given provider", async () => {
    const r = await current(["--provider", "codex"], { HOME: tempDir("home"), CLAUDE_CODE_SESSION_ID: "abc" });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toContain("looks like Claude Code");
    expect(r.out).toContain("--provider codex");
    expect(r.out).not.toContain("--provider claude");
  });

  test("the usage errors: two forms at once, no form, no provider", async () => {
    for (const argv of [["abc", "--latest", "--provider", "claude"], ["abc", "--current", "--provider", "claude"], ["--current", "--latest", "--provider", "claude"], ["--provider", "claude"], ["--current"], ["--latest"]]) {
      const t = terminal(null);
      const c = counting();
      expect(await runImportCommand(argv, t.io, { HOME: tempDir("home") }, { connect: c.connect })).toBe(2);
      expect(t.err.join("")).toContain("Usage: paseo-acp-bridge import");
      expect(c.state.connects).toBe(0);
    }
  });
});

describe("Handover table", () => {
  test("Provider without a row: cannot find the ID, gives the --latest step, exit 0", async () => {
    const r = await current(["--provider", "fake"], { HOME: tempDir("home") });
    expect(r.code).toBe(0);
    expect(r.out).toContain("cannot find this session's ID for fake");
    expect(r.out).toContain("paseo-acp-bridge import --latest --provider fake");
    expect(r.connects).toBe(0);
  });

  test("--latest for a provider without a row refuses before connecting, exit 1, asking for the ID", async () => {
    const t = terminal("y");
    const c = counting();
    const code = await runImportCommand(["--latest", "--provider", "fake", "--yes"], t.io, { HOME: tempDir("home") }, { connect: c.connect });
    expect(code).toBe(1);
    expect(t.err.join("")).toContain("pass the session's ID");
    expect(c.state.connects).toBe(0);
  });

  test("a test row's current() is used", async () => {
    const row: HandoverRow = { harness: "Fake Harness", current: (env, cwd) => ({ found: true, sessionId: env.FAKE_SESSION ?? "none", cwd }), importable: { importable: true } };
    await withHandoverRows({ fake: row }, async () => {
      const r = await current(["--provider", "fake"], { HOME: tempDir("home"), FAKE_SESSION: "f1" }, "/tmp/x");
      expect(r.out).toContain("To move this Fake Harness session to Paseo:");
      expect(r.out).toContain("paseo-acp-bridge import f1 --provider fake --cwd /tmp/x");
    });
    const after = await current(["--provider", "fake"], { HOME: tempDir("home") });
    expect(after.out).toContain("cannot find this session's ID for fake");
  });

  test("Client data not read: an index under XDG_STATE_HOME as a FIFO is never opened", async () => {
    const stateHome = tempDir("state");
    const home = tempDir("home");
    mkdirSync(join(stateHome, "acp-tui"), { recursive: true });
    expect(Bun.spawnSync(["mkfifo", join(stateHome, "acp-tui", "sessions.json")]).exitCode).toBe(0);
    const script = `
      import { runImportCommand } from ${JSON.stringify(join(root, "src/import/index.ts"))};
      const out = [];
      const io = { stdout: (t) => out.push(t), stderr: (t) => out.push(t), isTerminal: false, ask: async () => "", cwd: "/tmp/here" };
      const env = { HOME: ${JSON.stringify(home)}, XDG_STATE_HOME: ${JSON.stringify(stateHome)} };
      const codes = [await runImportCommand(["--current", "--provider", "fake"], io, env), await runImportCommand(["--latest", "--provider", "fake", "--yes"], io, env)];
      console.log(JSON.stringify({ codes, out }));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], { env: { PATH: process.env.PATH ?? "", HOME: home, XDG_STATE_HOME: stateHome }, timeout: 15_000 });
    expect(run.exitCode).toBe(0);
    const result = JSON.parse(run.stdout.toString()) as { codes: number[]; out: string[] };
    expect(result.codes).toEqual([0, 1]);
    // The same as with no index at all.
    const t = terminal(null);
    await runImportCommand(["--current", "--provider", "fake"], t.io, { HOME: home }, {});
    expect(result.out[0]).toBe(t.out.join(""));
  });
});

describe("Providers Paseo cannot import", () => {
  const rows: Record<string, HandoverRow> = {
    fake2: { harness: "Fake Two", importable: { importable: false, alternative: "start a new Paseo agent in this directory" } },
  };

  test("Not importable: --current prints the sentence and the alternative, no import command", async () => {
    await withHandoverRows(rows, async () => {
      const r = await current(["--provider", "fake2"], { HOME: tempDir("home") });
      expect(r.code).toBe(0);
      expect(r.out).toContain("Paseo cannot import Fake Two sessions");
      expect(r.out).toContain("start a new Paseo agent in this directory");
      expect(r.out).not.toContain("paseo-acp-bridge import");
      expect(r.imports).toBe(0);
      const j = await current(["--provider", "fake2", "--json"], { HOME: tempDir("home") });
      expect(JSON.parse(j.out)).toMatchObject({ provider: "fake2", importable: false, command: null });
    });
  });

  test("import <id> and --latest refuse before connecting, exit 1", async () => {
    await withHandoverRows(rows, async () => {
      for (const form of [["s1"], ["--latest"]]) {
        const t = terminal("y");
        const c = counting();
        const code = await runImportCommand([...form, "--provider", "fake2", "--yes"], t.io, { HOME: tempDir("home") }, { connect: c.connect });
        expect(code).toBe(1);
        expect(t.err.join("")).toContain("Paseo cannot import Fake Two sessions");
        expect(t.err.join("")).toContain("start a new Paseo agent in this directory");
        expect(c.state.connects).toBe(0);
      }
    });
  });

  test("the import itself (as _paseo/import calls it) refuses before asking Paseo", async () => {
    await withHandoverRows(rows, async () => {
      let asked = 0;
      const connection = { importAgent: async () => { asked++; return { id: "x" }; } } as unknown as PaseoConnection;
      await expect(importSession(connection, { provider: "fake2", sessionId: "s", cwd: "/tmp" }, { target: "scratch" })).rejects.toThrow("Paseo cannot import Fake Two sessions");
      expect(asked).toBe(0);
    });
  });
});

describe("Provider from Paseo's configuration", () => {
  /** A Paseo home whose config.json holds `providers`. */
  function paseoHomeWith(providers: Record<string, unknown>) {
    const home = tempDir("paseo-config");
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { providers } }));
    return home;
  }
  const claudeEnv = (paseoHome: string) => ({ HOME: claudeHome("abc", "/tmp/w"), PASEO_HOME: paseoHome, CLAUDE_CODE_SESSION_ID: "abc", CLAUDE_PID: "4242" });

  test("Custom provider found: claude disabled and claude-acp running claude-agent-acp, so the command names claude-acp", async () => {
    const home = paseoHomeWith({ claude: { enabled: false }, "claude-acp": { extends: "acp", label: "Claude (ACP)", command: ["ms", "exec", "web", "claude-agent-acp"] } });
    const r = await current(["--provider", "claude"], claudeEnv(home));
    expect(r.code).toBe(0);
    expect(r.out).toContain("paseo-acp-bridge import abc --provider claude-acp --cwd /tmp/w");
    expect(r.out).toContain("paseo-acp-bridge import --latest --provider claude-acp");
    expect(r.out).not.toContain("--provider claude ");
    expect(r.connects).toBe(0);
  });

  test("Several candidates: custom providers first in file order, the built-in last, each under its label", async () => {
    const home = paseoHomeWith({ "claude-local": { extends: "claude", label: "Claude (local)", command: ["/opt/claude-local"] }, "claude-plain": { extends: "claude" }, opencode: { enabled: true } });
    const r = await current(["--provider", "claude"], claudeEnv(home));
    const cmd = (p: string) => `paseo-acp-bridge import abc --provider ${p} --cwd /tmp/w`;
    const latest = (p: string) => `(or, from /tmp/w: paseo-acp-bridge import --latest --provider ${p})`;
    expect(r.out).toContain(
      [
        "  2. In a terminal, run one of these (Paseo here has several Claude Code providers):",
        "     [claude-local: Claude (local)]",
        `     ${cmd("claude-local")}`,
        `     ${latest("claude-local")}`,
        "     [claude-plain]",
        `     ${cmd("claude-plain")}`,
        `     ${latest("claude-plain")}`,
        "     [claude: built in, if installed where Paseo runs]",
        `     ${cmd("claude")}`,
        `     ${latest("claude")}`,
        "",
      ].join("\n"),
    );
    const json = JSON.parse((await current(["--provider", "claude", "--json"], claudeEnv(home))).out);
    expect(json.command).toBe(cmd("claude-local"));
    expect(json.candidates).toEqual([
      { provider: "claude-local", label: "claude-local: Claude (local)", command: cmd("claude-local") },
      { provider: "claude-plain", label: "claude-plain", command: cmd("claude-plain") },
      { provider: "claude", label: "claude: built in, if installed where Paseo runs", command: cmd("claude") },
    ]);
  });

  test("A built-in the configuration names and does not disable is labelled built in, and still comes last", async () => {
    const home = paseoHomeWith({ claude: { enabled: true, label: "Mine" }, "claude-local": { extends: "claude", label: "Claude (local)", command: ["/opt/claude-local"] } });
    const r = await current(["--provider", "claude"], claudeEnv(home));
    expect(r.out.indexOf("[claude-local: Claude (local)]")).toBeGreaterThan(-1);
    expect(r.out.indexOf("[claude: built in]")).toBeGreaterThan(r.out.indexOf("[claude-local: Claude (local)]"));
    expect(r.out).not.toContain("if installed where Paseo runs");
  });

  test("No configuration file, an unreadable one and an unrecognised one: the provider as given", async () => {
    const empty = tempDir("paseo-empty");
    const broken = tempDir("paseo-broken");
    writeFileSync(join(broken, "config.json"), "{ not json");
    const odd = tempDir("paseo-odd");
    writeFileSync(join(odd, "config.json"), JSON.stringify({ agents: { providers: "nope" } }));
    for (const home of [empty, broken, odd]) {
      const r = await current(["--provider", "claude"], claudeEnv(home));
      expect(r.out).toContain("paseo-acp-bridge import abc --provider claude --cwd /tmp/w");
      expect(r.out).not.toContain("several");
    }
  });

  test("a disabled built-in and no other candidate: the provider as given; an adapter named only as a word in a path matches, a lookalike does not", async () => {
    const home = paseoHomeWith({ claude: { enabled: false }, a: { extends: "acp", command: ["claude-agent-acp-wrapper"] }, b: { extends: "acp", command: ["sh", "-c", "exec /x/claude-agent-acp --flag"] }, c: { extends: "acp", enabled: false, command: ["claude-agent-acp"] } });
    const r = await current(["--provider", "claude"], claudeEnv(home));
    expect(r.out).toContain("--provider b --cwd /tmp/w");
    expect(r.out).not.toContain("--provider a ");
    expect(r.out).not.toContain("--provider c ");
  });

  test("a remote target uses the provider as given, and the file is not read", async () => {
    // The home's config would change the answer; --host and PASEO_HOST both mean a remote daemon.
    const home = paseoHomeWith({ claude: { enabled: false }, "claude-acp": { extends: "acp", command: ["claude-agent-acp"] } });
    const env = { HOME: claudeHome("abc", "/tmp/w"), CLAUDE_CODE_SESSION_ID: "abc", CLAUDE_PID: "4242" };
    const viaOption = await current(["--provider", "claude", "--host", "example.invalid:6767"], { ...env, PASEO_HOME: home });
    expect(viaOption.out).toContain("--provider claude --cwd /tmp/w");
    const viaEnv = await current(["--provider", "claude"], { ...env, PASEO_HOST: "example.invalid:6767" });
    expect(viaEnv.out).toContain("--provider claude --cwd /tmp/w");
    // --home chooses the home to read.
    const viaHome = await current(["--provider", "claude", "--home", home], env);
    expect(viaHome.out).toContain("--provider claude-acp --cwd /tmp/w");
  });

  test("the configuration file is read only through Paseo's home: a FIFO in place of a client's index is never touched, and a FIFO config.json is not opened for a remote target", async () => {
    const home = tempDir("paseo-fifo");
    expect(Bun.spawnSync(["mkfifo", join(home, "config.json")]).exitCode).toBe(0);
    const script = `
      import { runImportCommand } from ${JSON.stringify(join(root, "src/import/index.ts"))};
      const out = [];
      const io = { stdout: (t) => out.push(t), stderr: (t) => out.push(t), isTerminal: false, ask: async () => "", cwd: "/tmp/here" };
      const code = await runImportCommand(["--current", "--provider", "claude", "--host", "example.invalid:6767"], io, { HOME: ${JSON.stringify(tempDir("home"))}, PASEO_HOME: ${JSON.stringify(home)} });
      console.log(JSON.stringify({ code, out }));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], { env: { PATH: process.env.PATH ?? "" }, timeout: 15_000 });
    expect(run.exitCode).toBe(0);
    expect((JSON.parse(run.stdout.toString()) as { code: number }).code).toBe(0);
  });
});

describe("Handover rows per harness", () => {
  const sqliteFile = (path: string, statements: string[]) => {
    mkdirSync(join(path, ".."), { recursive: true });
    const db = new Database(path);
    for (const sql of statements) db.run(sql);
    db.close();
  };

  test("Codex session: the thread ID, the directory from threads.cwd", async () => {
    const codexHome = tempDir("codex");
    sqliteFile(join(codexHome, "state_5.sqlite"), ["CREATE TABLE threads (id TEXT, cwd TEXT)", "INSERT INTO threads VALUES ('t1', '/tmp/codexdir')"]);
    const r = await current(["--provider", "codex"], { HOME: tempDir("home"), PASEO_HOME: deadPaseoHome(), CODEX_THREAD_ID: "t1", CODEX_HOME: codexHome });
    expect(r.out).toContain("paseo-acp-bridge import t1 --provider codex --cwd /tmp/codexdir");
    expect(r.out).not.toContain("may differ");
    expect(r.connects).toBe(0);
  });

  test("Codex session without a store: the process's directory, with a note that it may differ", async () => {
    const r = await current(["--provider", "codex"], { HOME: tempDir("home"), CODEX_THREAD_ID: "t1" }, "/tmp/proc");
    expect(r.out).toContain("paseo-acp-bridge import t1 --provider codex --cwd /tmp/proc");
    expect(r.out).toContain("may differ");
  });

  test("Codex store that is not recognised: the same fallback, no crash", async () => {
    const codexHome = tempDir("codex");
    sqliteFile(join(codexHome, "state_5.sqlite"), ["CREATE TABLE other (x TEXT)"]);
    const r = await current(["--provider", "codex"], { HOME: tempDir("home"), CODEX_THREAD_ID: "t1", CODEX_HOME: codexHome }, "/tmp/proc");
    expect(r.code).toBe(0);
    expect(r.out).toContain("--cwd /tmp/proc");
  });

  test("OpenCode session: the ID, the directory from session_v2 under XDG_DATA_HOME", async () => {
    const data = tempDir("data");
    sqliteFile(join(data, "opencode", "opencode.db"), ["CREATE TABLE session_v2 (id TEXT, directory TEXT)", "INSERT INTO session_v2 VALUES ('ses_1', '/tmp/ocdir')"]);
    const r = await current(["--provider", "opencode"], { HOME: tempDir("home"), XDG_DATA_HOME: data, OPENCODE_SESSION_ID: "ses_1" });
    expect(r.out).toContain("paseo-acp-bridge import ses_1 --provider opencode --cwd /tmp/ocdir");
  });

  test("OpenCode session without a store: the ID and the process's directory", async () => {
    const r = await current(["--provider", "opencode"], { HOME: tempDir("home"), OPENCODE_SESSION_ID: "ses_1" }, "/tmp/proc");
    expect(r.out).toContain("paseo-acp-bridge import ses_1 --provider opencode --cwd /tmp/proc");
  });

  test("Auggie in a git repository: the step is --latest with --cwd the git root", async () => {
    const repo = outsideTemp("mtp-repo-");
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "sub"));
    const r = await current(["--provider", "auggie"], { HOME: tempDir("home"), PI_CODING_AGENT: "true" }, join(repo, "sub"));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`paseo-acp-bridge import --latest --provider auggie --cwd ${repo}`);
    expect(r.out).toContain("Auggie does not give its session's ID, so step 2 imports its latest session for this folder.");
    expect(r.out).not.toContain("cannot find");
    expect(r.out).not.toContain("looks like");
    expect(JSON.parse((await current(["--provider", "auggie", "--json"], { HOME: tempDir("home") }, join(repo, "sub"))).out)).toMatchObject({ sessionId: null, cwd: repo });
  });

  test("Auggie outside a repository: its own directory", async () => {
    const dir = outsideTemp("mtp-nogit-");
    const r = await current(["--provider", "auggie"], { HOME: tempDir("home") }, dir);
    expect(r.out).toContain(`--latest --provider auggie --cwd ${dir}`);
  });

  test("the environment cross-check knows Codex and OpenCode", async () => {
    expect((await current(["--provider", "claude"], { HOME: tempDir("home"), CODEX_THREAD_ID: "t" })).out.split("\n")[0]).toContain("looks like Codex");
    expect((await current(["--provider", "codex"], { HOME: tempDir("home"), OPENCODE_SESSION_ID: "s" })).out.split("\n")[0]).toContain("looks like OpenCode");
    expect((await current(["--provider", "codex"], { HOME: tempDir("home"), CODEX_THREAD_ID: "t" })).out).not.toContain("looks like");
  });
});

describe("Custom providers use their harness's rows", () => {
  test("--current for claude-acp reads Claude Code's row and prints the custom provider", async () => {
    const paseo = tempDir("paseo-config");
    writeFileSync(join(paseo, "config.json"), JSON.stringify({ agents: { providers: { "claude-acp": { extends: "acp", command: ["claude-agent-acp"] } } } }));
    const r = await current(["--provider", "claude-acp"], { HOME: claudeHome("abc", "/tmp/w"), PASEO_HOME: paseo, CLAUDE_CODE_SESSION_ID: "abc", CLAUDE_PID: "4242" });
    expect(r.out).toContain("paseo-acp-bridge import abc --provider claude-acp --cwd /tmp/w");
    expect(r.out).not.toContain("cannot find");
  });

  test.skipIf(process.platform !== "linux")("claude-acp checked as Claude: an open session file refuses the import before anything is imported", async () => {
    const home = tempDir("home");
    const paseo = tempDir("paseo-config");
    writeFileSync(join(paseo, "config.json"), JSON.stringify({ agents: { providers: { "claude-acp": { extends: "acp", command: ["claude-agent-acp"] } } } }));
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
      writeFileSync(join(home, ".claude", "sessions", `${child.pid}.json`), JSON.stringify({ pid: child.pid, sessionId: "abc", cwd: "/tmp/w", procStart: await claudeDefaultDeps().startTime(child.pid!), pidDomain: claudeDefaultDeps().domain() ?? "linux" }));
      let imported = 0;
      const connection = { importAgent: async () => (imported++, { id: "x" }) } as unknown as PaseoConnection;
      const context = { env: { HOME: home }, paseoHome: paseo };
      await expect(importSession(connection, { provider: "claude-acp", sessionId: "abc", cwd: "/tmp/w" }, { target: "scratch", context })).rejects.toThrow("is open in Claude Code");
      expect(imported).toBe(0);
      // Without the configuration the provider has no row: the check cannot tell, and the import goes ahead.
      await importSession(connection, { provider: "claude-acp", sessionId: "abc", cwd: "/tmp/w" }, { target: "scratch", context: { env: { HOME: home } } });
      expect(imported).toBe(1);
    } finally {
      child.kill();
    }
  });
});

describe("Already in Paseo hint", () => {
  test("PASEO_AGENT_ID set: one line saying so, then the usual steps; never a refusal", async () => {
    const env = { HOME: claudeHome("abc", "/tmp/w"), PASEO_HOME: deadPaseoHome(), CLAUDE_CODE_SESSION_ID: "abc", CLAUDE_PID: "4242", PASEO_AGENT_ID: "agent-1" };
    const r = await current(["--provider", "claude"], env);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toContain("may already be one Paseo runs");
    expect(lines[1]).toBe("To move this Claude Code session to Paseo:");
    expect(r.out).toContain("paseo-acp-bridge import abc --provider claude --cwd /tmp/w");
    expect(JSON.parse((await current(["--provider", "claude", "--json"], env)).out)).toMatchObject({ alreadyInPaseo: true });
  });

  test("not set: no such line", async () => {
    const r = await current(["--provider", "claude"], { HOME: claudeHome("abc", "/tmp/w"), CLAUDE_CODE_SESSION_ID: "abc", CLAUDE_PID: "4242" });
    expect(r.out).not.toContain("Paseo runs");
  });
});
