// `import --current`, the handover table, and the refusal of providers Paseo cannot import.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { importSession, runImportCommand, withHandoverRows, type HandoverRow, type ImportCommandIo } from "../src/import/index.ts";
import type { PaseoConnection } from "../src/paseo-adapter.ts";
import { tempDir } from "./bridge-process.ts";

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

  test("Several candidates: one command per candidate, each under its label", async () => {
    const home = paseoHomeWith({ claude: { enabled: true }, "claude-native": { extends: "claude", label: "Claude (host)", command: ["/opt/claude-native"] }, opencode: { enabled: true } });
    const r = await current(["--provider", "claude"], claudeEnv(home));
    expect(r.out).toContain("  2. In a terminal, run one of these (Paseo here has several Claude Code providers):");
    expect(r.out).toContain("     [claude]\n     paseo-acp-bridge import abc --provider claude --cwd /tmp/w\n");
    expect(r.out).toContain("     [Claude (host)]\n     paseo-acp-bridge import abc --provider claude-native --cwd /tmp/w\n");
    const json = JSON.parse((await current(["--provider", "claude", "--json"], claudeEnv(home))).out);
    expect(json.command).toBe("paseo-acp-bridge import abc --provider claude --cwd /tmp/w");
    expect(json.candidates).toEqual([
      { provider: "claude", command: "paseo-acp-bridge import abc --provider claude --cwd /tmp/w" },
      { provider: "claude-native", label: "Claude (host)", command: "paseo-acp-bridge import abc --provider claude-native --cwd /tmp/w" },
    ]);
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
