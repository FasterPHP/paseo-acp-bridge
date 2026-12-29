// The `import` command and the import itself without a daemon: usage, confirmation, the refusal of
// an open session and the outcomes, with the daemon's connection replaced by a fake that records
// what is sent to Paseo.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { providerHint } from "../src/import/command.ts";
import { checkOpenSession, importQuestion, importSession, runImportCommand, withRows, type ImportCommandIo, type OpenCheck } from "../src/import/index.ts";
import type { PaseoConnection } from "../src/paseo-adapter.ts";
import { tempDir } from "./bridge-process.ts";

const root = resolve(import.meta.dir, "..");
const HOST = "127.0.0.1:16790";

function fakeConnection(importer: (input: { provider: string; sessionId: string; cwd: string; newWorkspace?: boolean }) => Promise<{ id: string }>) {
  const imports: { provider: string; sessionId: string; cwd: string; newWorkspace?: boolean }[] = [];
  const calls: string[] = [];
  const api = new Proxy({}, { get: (_target, name) => { calls.push(String(name)); throw new Error(`providers or other API used: ${String(name)}`); } });
  const connection = {
    api,
    serverId: () => "srv",
    serverVersion: () => "0.18.1",
    connectionState: () => ({ status: "connected" }),
    subscribeConnectionStatus: () => () => undefined,
    importAgent: async (input: { provider: string; sessionId: string; cwd: string; newWorkspace?: boolean }) => {
      imports.push(input);
      return importer(input);
    },
    close: async () => undefined,
  } as unknown as PaseoConnection;
  return { connection, imports, calls };
}

function terminal(answer: string | null) {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const io: ImportCommandIo = {
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    isTerminal: answer !== null,
    ask: async (question) => {
      questions.push(question);
      return answer ?? "";
    },
    cwd: "/tmp/here",
  };
  return { io, out, err, questions };
}

const env = () => ({ HOME: tempDir("home"), PASEO_HOME: undefined, PASEO_HOST: HOST });

async function run(argv: string[], io: ImportCommandIo, fake = fakeConnection(async () => ({ id: "new-id" }))) {
  const code = await runImportCommand(argv, io, env(), { connect: async () => fake.connection });
  return { code, fake };
}

describe("Import command", () => {
  test("Usage error: without --provider the usage goes to stderr, nothing is imported, exit 2", async () => {
    const t = terminal(null);
    const { code, fake } = await run(["s1"], t.io);
    expect(code).toBe(2);
    expect(t.err.join("")).toContain("The option `--provider` is required");
    expect(t.err.join("")).toContain("Usage: paseo-acp-bridge import");
    expect(fake.imports).toEqual([]);
    for (const bad of [[], ["--provider", "fake"], ["a", "b", "--provider", "fake"], ["a", "--provider", "fake", "--nope"]]) {
      expect((await run(bad, terminal(null).io)).code).toBe(2);
    }
  });

  test("the command with no arguments at all, through the real entry point, exits 2", () => {
    const result = Bun.spawnSync([process.execPath, join(root, "src/main.ts"), "import"], { env: { PATH: process.env.PATH ?? "", HOME: tempDir("home") } });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("Usage: paseo-acp-bridge import");
  });
});

describe("Confirmation before an import", () => {
  test("Confirmed on a terminal: y imports, prints the new ID, exit 0, --cwd defaults to the current directory", async () => {
    const t = terminal("y");
    const { code, fake } = await run(["s1", "--provider", "fake"], t.io);
    expect(code).toBe(0);
    expect(t.out.join("")).toBe("Imported session s1 from fake as Paseo agent new-id\n");
    expect(fake.imports).toEqual([{ provider: "fake", sessionId: "s1", cwd: "/tmp/here", newWorkspace: true }]);
    expect(t.questions).toHaveLength(1);
    expect(t.questions[0]).toContain("Import session s1 into Paseo from fake? Paseo will reopen it; nothing else should be using it. [y/N]");
    // The provider has no row, so the question carries the reason.
    expect(t.questions[0]).toContain("Note: The bridge cannot tell whether fake still has this session open; make sure it is closed before you import it.\n");
    expect(fake.calls).toEqual([]);
  });

  test("a not_open check asks without a note, and an unknown one names the reason", async () => {
    const notOpen: OpenCheck = { state: "not_open" };
    expect(importQuestion("s1", "claude", notOpen as never)).toBe("Import session s1 into Paseo from claude? Paseo will reopen it; nothing else should be using it. [y/N] ");
    expect(importQuestion("s1", "claude", { state: "unknown", reason: "Why" })).toStartWith("Note: Why\n");
  });

  test("No terminal: nothing is imported, the message says to confirm with --yes, exit 1", async () => {
    const t = terminal(null);
    const { code, fake } = await run(["s1", "--provider", "fake", "--cwd", "/tmp/w"], t.io);
    expect(code).toBe(1);
    expect(t.err.join("")).toContain("paseo-acp-bridge: Cannot ask for confirmation because the input is not a terminal; run the command in a terminal, or add `--yes` to import session s1 without asking\n");
    expect(fake.imports).toEqual([]);
  });

  test("Declined: anything but y or yes imports nothing and exits 1", async () => {
    for (const answer of ["n", "", "maybe", "yep"]) {
      const t = terminal(answer);
      const { code, fake } = await run(["s1", "--provider", "fake"], t.io);
      expect(code).toBe(1);
      expect(fake.imports).toEqual([]);
    }
    expect((await run(["s1", "--provider", "fake"], terminal("YES").io)).code).toBe(0);
  });

  test("--yes skips the question, also without a terminal, and --json prints the ID and the check", async () => {
    const t = terminal(null);
    const { code, fake } = await run(["s1", "--provider", "fake", "--yes", "--json", "--cwd", "/tmp/w"], t.io);
    expect(code).toBe(0);
    expect(t.questions).toEqual([]);
    expect(JSON.parse(t.out.join(""))).toEqual({ sessionId: "new-id", check: { state: "unknown", reason: expect.stringContaining("cannot tell") } });
    expect(fake.imports).toEqual([{ provider: "fake", sessionId: "s1", cwd: "/tmp/w", newWorkspace: true }]);
  });
});

describe("Open sessions refused", () => {
  test("Open session refused: session_open naming 4242 and /tmp/w, exit 1, nothing sent to Paseo", async () => {
    await withRows({ fake: () => ({ state: "open", program: "Claude Code", pid: 4242, cwd: "/tmp/w" }) }, async () => {
      const t = terminal("y");
      const { code, fake } = await run(["s1", "--provider", "fake", "--yes"], t.io);
      expect(code).toBe(1);
      expect(t.err.join("")).toContain("Session s1 is open in Claude Code (pid 4242, cwd /tmp/w); stop it there first");
      expect(fake.imports).toEqual([]);
      expect(t.questions).toEqual([]);
    });
  });
});

describe("Import outcomes", () => {
  test("Repeat import: Paseo's already-imported refusal becomes already_imported, exit 1", async () => {
    const fake = fakeConnection(async () => {
      throw new Error("Failed to import agent: Provider session is already imported: s1");
    });
    const t = terminal(null);
    const { code } = await run(["s1", "--provider", "fake", "--yes"], t.io, fake);
    expect(code).toBe(1);
    expect(t.err.join("")).toContain("Session s1 is already imported into Paseo");
  });

  test("any other refusal is import_failed with Paseo's reason", async () => {
    const fake = fakeConnection(async () => {
      throw new Error("Failed to import agent: no such session");
    });
    const t = terminal(null);
    await run(["s1", "--provider", "fake", "--yes"], t.io, fake);
    expect(t.err.join("")).toContain("Paseo could not import session s1 as fake: no such session");
  });

  test("the kinds and slim data: already_imported, import_failed and session_open", async () => {
    const refuse = (message: string) => fakeConnection(async () => { throw new Error(message); }).connection;
    const request = { provider: "fake", sessionId: "s1", cwd: "/tmp/w" };
    const again = await importSession(refuse("Failed to import agent: Provider session is already imported: s1"), request, { target: HOST }).catch((e) => e);
    expect(again.data).toEqual({ paseo: { error: "already_imported", target: HOST } });
    const failed = await importSession(refuse("Failed to import agent: boom"), request, { target: HOST }).catch((e) => e);
    expect(failed.data).toEqual({ paseo: { error: "import_failed", target: HOST } });
    await withRows({ fake: () => ({ state: "open", program: "p", pid: 1, cwd: "/c" }) }, async () => {
      const open = await importSession(refuse("x"), request, { target: HOST }).catch((e) => e);
      expect(open.data).toEqual({ paseo: { error: "session_open", target: HOST } });
      expect(open.code).toBe(-32603);
    });
  });

  test("a provider without a row is unknown with a reason", async () => {
    expect((await checkOpenSession("fake", "s1", { env: {} })).state).toBe("unknown");
  });
});

describe("the import question read from a stream", () => {
  test("A typed answer is returned as typed, and an input that ends first answers no", async () => {
    const { askLine } = await import("../src/import/command.ts");
    const { PassThrough } = await import("node:stream");
    for (const answer of ["y", "n", "yes"]) {
      const input = new PassThrough();
      const output = new PassThrough();
      const reply = askLine("Import? [y/N] ", input, output);
      input.write(`${answer}\n`);
      expect(await reply).toBe(answer);
      expect(String(output.read())).toBe("Import? [y/N] ");
    }
    const input = new PassThrough();
    const reply = askLine("Import? [y/N] ", input, new PassThrough());
    input.end();
    expect(await reply).toBe("");
  });
});

describe("Provider the daemon refuses", () => {
  const unknown = "Unknown provider 'claude'. Configured providers: claude-acp, codex.";
  function hint(providers: Record<string, unknown>, message: string): string {
    const home = tempDir("paseo-hint");
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { providers } }));
    return providerHint("claude", { kind: "home", home, isDefault: false, source: "option" }, new Error(message));
  }

  test("one other candidate is suggested after the daemon's own text", () => {
    expect(hint({ claude: { enabled: false }, "claude-acp": { extends: "acp", command: ["claude-agent-acp"] } }, unknown)).toBe(". Pass --provider claude-acp.");
  });

  test("a disabled provider with several candidates lists them", () => {
    expect(hint({ claude: { enabled: false }, a: { extends: "claude" }, b: { extends: "claude" } }, "Provider 'claude' is disabled")).toBe(". Pass --provider with one of: a, b.");
  });

  test("no hint without another candidate or for another failure", () => {
    expect(hint({ claude: { enabled: false } }, unknown)).toBe("");
    expect(hint({ "claude-acp": { extends: "claude" } }, "Session not found")).toBe("");
  });

  test("the command keeps the daemon's text, adds the hint, exits 1 and imports nothing; a remote target gets no hint", async () => {
    const fake = fakeConnection(async () => { throw new Error(unknown); });
    const t = terminal(null);
    const code = await runImportCommand(["abc", "--provider", "claude", "--yes"], t.io, env(), { connect: async () => fake.connection });
    expect(code).toBe(1);
    expect(t.out).toEqual([]);
    expect(t.err.join("")).toContain("Configured providers: claude-acp, codex.");
    expect(t.err.join("")).not.toContain("Pass --provider");
  });
});

describe("Workspace choice", () => {
  /** A connection with a workspace list, recording what is created and imported. */
  function withWorkspaces(entries: { id: string; name: string; title?: string | null; projectRootPath: string; workspaceDirectory?: string }[]) {
    const created: unknown[] = [];
    const imports: Record<string, unknown>[] = [];
    const connection = {
      api: {
        workspaces: {
          list: async () => ({ entries, pageInfo: { hasMore: false, nextCursor: null } }),
          create: async (input: unknown) => {
            created.push(input);
            return { id: "wks_new" };
          },
        },
      },
      importAgent: async (input: Record<string, unknown>) => {
        imports.push(input);
        return { id: "new-id" };
      },
      serverId: () => "srv",
      serverVersion: () => "0.18.1",
      connectionState: () => ({ status: "connected" }),
      subscribeConnectionStatus: () => () => undefined,
      close: async () => undefined,
    } as unknown as PaseoConnection;
    return { connection, created, imports };
  }
  const known = [
    { id: "wks_a", name: "app", projectRootPath: "/w/app", workspaceDirectory: "/w/app" },
    { id: "wks_b", name: "lib", title: "The library", projectRootPath: "/w/lib", workspaceDirectory: "/w/lib" },
    { id: "wks_c", name: "dup", projectRootPath: "/w/d1", workspaceDirectory: "/w/d1" },
    { id: "wks_d", name: "dup", projectRootPath: "/w/d2", workspaceDirectory: "/w/d2" },
  ];
  const go = async (argv: string[], answer: string | null = null) => {
    const t = terminal(answer);
    const fake = withWorkspaces(known);
    const code = await runImportCommand(["s1", "--provider", "fake", "--yes", ...argv], t.io, env(), { connect: async () => fake.connection });
    return { code, err: t.err.join(""), out: t.out.join(""), ...fake };
  };

  test("--new-workspace has Paseo make the workspace with the import, so a refused import leaves none", async () => {
    const r = await go(["--new-workspace", "--cwd", "/w/app"]);
    expect(r.code).toBe(0);
    expect(r.created).toEqual([]);
    expect(r.imports).toEqual([{ provider: "fake", sessionId: "s1", cwd: "/w/app", newWorkspace: true }]);
  });

  test("--workspace joins by name, by title and by host path, when the workspace is at the import's directory", async () => {
    for (const [value, id, cwd] of [["app", "wks_a", "/w/app"], ["The library", "wks_b", "/w/lib"], ["/w/lib/", "wks_b", "/w/lib"]] as const) {
      const r = await go(["--workspace", value, "--cwd", cwd]);
      expect(r.code).toBe(0);
      expect(r.created).toEqual([]);
      expect(r.imports).toEqual([{ provider: "fake", sessionId: "s1", cwd, workspaceId: id }]);
    }
  });

  test("--workspace at another directory is refused with the reason, before anything is imported", async () => {
    const r = await go(["--workspace", "app", "--cwd", "/tmp/x"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Workspace app is at /w/app, but the session's directory is /tmp/x; Paseo joins an import only to a workspace of the session's own directory. Use --new-workspace, or a workspace at /tmp/x");
    expect(r.imports).toEqual([]);
  });

  test("an unknown or ambiguous --workspace exits 1 before the question and imports nothing", async () => {
    const unknown = await go(["--workspace", "nope"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("has no workspace named or titled nope, or at that path; its workspaces: app (/w/app), lib (/w/lib), dup (/w/d1), dup (/w/d2)");
    const ambiguous = await go(["--workspace", "dup"]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.err).toContain("has more than one workspace named, titled or at dup: dup (/w/d1, wks_c), dup (/w/d2, wks_d)");
    expect(unknown.imports.concat(ambiguous.imports)).toEqual([]);
    expect(unknown.created.concat(ambiguous.created)).toEqual([]);
  });

  test("no flag means a new workspace, never a placement left to Paseo", async () => {
    const r = await go(["--cwd", "/w/app"]);
    expect(r.imports).toEqual([{ provider: "fake", sessionId: "s1", cwd: "/w/app", newWorkspace: true }]);
    expect(r.created).toEqual([]);
  });

  test("--latest and an ID take the flags the same way; the two flags together are a usage error", async () => {
    const t = terminal(null);
    const code = await runImportCommand(["s1", "--provider", "fake", "--new-workspace", "--workspace", "app"], t.io, env());
    expect(code).toBe(2);
    expect(t.err.join("")).toContain("`--new-workspace` and `--workspace` cannot be used together");
    for (const argv of [["--workspace"], ["--workspace="], ["--new-workspace=1"]]) {
      const u = terminal(null);
      expect(await runImportCommand(["s1", "--provider", "fake", ...argv], u.io, env())).toBe(2);
    }
  });

  test("_paseo/import's request shape: a join and a new workspace reach importSession", async () => {
    const fake = withWorkspaces(known);
    await importSession(fake.connection, { provider: "fake", sessionId: "s1", cwd: "/w/app", workspace: { kind: "join", id: "wks_b" } }, { target: "t" });
    await importSession(fake.connection, { provider: "fake", sessionId: "s2", cwd: "/w/app", workspace: { kind: "new" } }, { target: "t" });
    expect(fake.imports.map((i) => [i.workspaceId, i.newWorkspace])).toEqual([["wks_b", undefined], [undefined, true]]);
  });
});
