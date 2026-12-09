// The Claude row of the open-session check (bridge-import "Claude sessions checked from Claude
// Code's session files" and "Claude session files the bridge cannot judge"), against fixture files
// under the preload's temporary HOME and child processes the tests start themselves.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkOpenSession, providersWithRows } from "../src/import/index.ts";
import { claudeConfigDir, defaultDeps, makeClaudeRow, parseProcStat, UNRECOGNISED } from "../src/import/claude.ts";

const linux = process.platform === "linux";
const home = process.env.HOME!;
const sessions = join(home, ".claude", "sessions");
const context = () => ({ env: { HOME: home } });
const SESSION = "5d1c7a40-0000-4000-8000-000000000001";
const children: ChildProcess[] = [];

function fixture(pid: number, extra: Record<string, unknown> = {}, name = `${pid}.json`, dir = sessions): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, name),
    JSON.stringify({ pid, sessionId: SESSION, cwd: "/tmp/w", startedAt: 1, procStart: "1", version: "2.1.332", kind: "interactive", entrypoint: "cli", pidDomain: defaultDeps().domain() ?? "linux", ...extra }),
  );
}

function liveChild(): ChildProcess {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  children.push(child);
  return child;
}

async function exitedPid(): Promise<number> {
  const child = spawn("true", [], { stdio: "ignore" });
  await new Promise((resolve) => child.on("exit", resolve));
  return child.pid!;
}

/** The session's transcript in a config directory's store: the session's files are on this machine. */
function transcript(configDir = join(home, ".claude")): void {
  mkdirSync(join(configDir, "projects", "-tmp-w"), { recursive: true });
  writeFileSync(join(configDir, "projects", "-tmp-w", `${SESSION}.jsonl`), "");
}

beforeEach(() => {
  rmSync(join(home, ".claude"), { recursive: true, force: true });
  transcript();
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

describe("Claude sessions checked from Claude Code's session files", () => {
  test("the Claude row is registered for provider claude", () => {
    expect(providersWithRows()).toContain("claude");
  });

  test.skipIf(!linux)("Live Claude Code process: open with that pid and the file's cwd", async () => {
    const child = liveChild();
    const start = await defaultDeps().startTime(child.pid!);
    fixture(child.pid!, { procStart: start });
    expect(await checkOpenSession("claude", SESSION, context())).toEqual({ state: "open", program: "Claude Code", pid: child.pid!, cwd: "/tmp/w" });
  });

  test.skipIf(!linux)("Stale file: a process that has exited, or a live process with another start time, is not_open", async () => {
    const gone = await exitedPid();
    fixture(gone, { procStart: "12345" });
    expect(await checkOpenSession("claude", SESSION, context())).toEqual({ state: "not_open" });
    const child = liveChild();
    const start = await defaultDeps().startTime(child.pid!);
    fixture(child.pid!, { procStart: String(Number(start) + 1) });
    expect(await checkOpenSession("claude", SESSION, context())).toEqual({ state: "not_open" });
  });

  test.skipIf(!linux)("Agent SDK process: sdk-cli and sdk-ts entrypoints count, as does any other", async () => {
    for (const entrypoint of ["sdk-cli", "sdk-ts", "cli", "something-new"]) {
      rmSync(sessions, { recursive: true, force: true });
      const child = liveChild();
      fixture(child.pid!, { procStart: await defaultDeps().startTime(child.pid!), entrypoint });
      expect((await checkOpenSession("claude", SESSION, context())).state).toBe("open");
    }
  });

  test.skipIf(!linux)("a file of another session, no files and no directory are not_open; only *.json files are read", async () => {
    expect(await checkOpenSession("claude", SESSION, context())).toEqual({ state: "not_open" });
    const child = liveChild();
    const start = await defaultDeps().startTime(child.pid!);
    fixture(child.pid!, { procStart: start, sessionId: "another" });
    fixture(child.pid!, { procStart: start }, `${child.pid}.abcd.key`);
    expect(await checkOpenSession("claude", SESSION, context())).toEqual({ state: "not_open" });
  });

  test("No transcript on this machine: unknown, naming the store, never not_open (Claude Code in a container)", async () => {
    rmSync(join(home, ".claude"), { recursive: true, force: true });
    const empty = await checkOpenSession("claude", SESSION, context());
    expect(empty).toEqual({
      state: "unknown",
      reason: `This session's files are not on this machine (no transcript under ${join(home, ".claude", "projects")}), so the bridge cannot tell whether Claude Code still has it open; make sure it has ended.`,
    });
    // Another session's transcript does not count; a session file of a dead process does not make it local.
    mkdirSync(join(home, ".claude", "projects", "-tmp-w"), { recursive: true });
    writeFileSync(join(home, ".claude", "projects", "-tmp-w", "another.jsonl"), "");
    expect((await checkOpenSession("claude", SESSION, context())).state).toBe("unknown");
    // With the transcript here and nothing holding it: not_open.
    transcript();
    expect(await checkOpenSession("claude", SESSION, context())).toEqual({ state: "not_open" });
  });

  test.skipIf(!linux)("CLAUDE_CONFIG_DIR is read when set, and ~/.claude is not", async () => {
    const custom = join(home, "claude-config");
    const child = liveChild();
    fixture(child.pid!, { procStart: await defaultDeps().startTime(child.pid!) }, undefined, join(custom, "sessions"));
    expect(claudeConfigDir({ HOME: home, CLAUDE_CONFIG_DIR: custom })).toBe(custom);
    expect((await checkOpenSession("claude", SESSION, { env: { HOME: home, CLAUDE_CONFIG_DIR: custom } })).state).toBe("open");
    expect((await checkOpenSession("claude", SESSION, context())).state).toBe("not_open");
    // The transcript is looked for under the same configuration directory.
    expect((await checkOpenSession("claude", SESSION, { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, "nowhere") } })).state).toBe("unknown");
    rmSync(custom, { recursive: true, force: true });
  });

  test.skipIf(!linux)("a live file wins over a stale one for the same session", async () => {
    fixture(await exitedPid(), { procStart: "1" });
    const child = liveChild();
    fixture(child.pid!, { procStart: await defaultDeps().startTime(child.pid!) });
    expect((await checkOpenSession("claude", SESSION, context())).state).toBe("open");
  });

  test("field 22 of /proc/<pid>/stat is read after the last parenthesis, whatever the command name holds", () => {
    const stat = (name: string) => `42 (${name}) S 1 42 42 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 98765 1000 100 18446744073709551615`;
    expect(parseProcStat(stat("sleep"))).toBe("98765");
    expect(parseProcStat(stat("a b) (c"))).toBe("98765");
    expect(parseProcStat("garbage")).toBeNull();
  });

  test("macOS: the start time is the text of ps -o lstart=, compared with white space normalised, and the domain is the bare linux", async () => {
    const asked: number[] = [];
    const row = makeClaudeRow({
      platform: "darwin",
      domain: () => "linux",
      startTime: (pid) => {
        asked.push(pid);
        return Promise.resolve(pid === 777 ? "Sat Nov 29 10:00:00 2026" : null);
      },
    });
    fixture(777, { procStart: "Sat Nov  29 10:00:00 2026", pidDomain: "linux" });
    expect(await row(SESSION, context())).toEqual({ state: "open", program: "Claude Code", pid: 777, cwd: "/tmp/w" });
    rmSync(sessions, { recursive: true, force: true });
    // A dead pid is not_open; a live pid whose time does not compare is unknown, never not_open.
    fixture(777, { procStart: "Sat Nov 29 11:00:00 2026", pidDomain: "linux" });
    const mismatch = await row(SESSION, context());
    expect(mismatch.state).toBe("unknown");
    if (mismatch.state === "unknown") expect(mismatch.reason).toContain("could not compare the process start time");
    rmSync(sessions, { recursive: true, force: true });
    fixture(778, { procStart: "Sat Nov 29 10:00:00 2026", pidDomain: "linux" });
    expect(await row(SESSION, context())).toEqual({ state: "not_open" });
    expect(asked).toEqual([777, 777, 778]);
  });
});

describe("Claude session files the bridge cannot judge", () => {
  test("Container entry: another pidDomain is unknown and the reason names it; the process is never asked about", async () => {
    let asked = false;
    const row = makeClaudeRow({ platform: "linux", domain: () => "linux:abc:pid:[1]", startTime: () => ((asked = true), Promise.resolve("1")) });
    fixture(4242, { pidDomain: "linux:def:pid:[2]" });
    const result = await row(SESSION, context());
    expect(result.state).toBe("unknown");
    if (result.state === "unknown") expect(result.reason).toContain("linux:def:pid:[2]");
    expect(asked).toBe(false);
  });

  test("this machine's own domain is computed as linux:<machine-id>:<pid namespace>", () => {
    if (!linux) return;
    expect(defaultDeps().domain()).toMatch(/^linux:[0-9a-f]*:pid:\[\d+\]$/);
  });

  test("Unrecognised format: a file lacking procStart (or with a wrong type) is unknown with the reason, never not_open", async () => {
    const row = makeClaudeRow({ platform: "linux", domain: () => "linux", startTime: () => Promise.resolve(null) });
    for (const missing of ["procStart", "pidDomain", "cwd", "pid"]) {
      rmSync(sessions, { recursive: true, force: true });
      fixture(4242, { [missing]: undefined });
      expect(await row(SESSION, context())).toEqual({ state: "unknown", reason: UNRECOGNISED });
    }
    rmSync(sessions, { recursive: true, force: true });
    fixture(4242, { procStart: 12345 });
    expect(await row(SESSION, context())).toEqual({ state: "unknown", reason: UNRECOGNISED });
    rmSync(sessions, { recursive: true, force: true });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "4242.json"), "{ not json");
    expect(await row(SESSION, context())).toEqual({ state: "unknown", reason: UNRECOGNISED });
  });

  test("a stray file beside a recognised non-matching one is ignored: not_open", async () => {
    const row = makeClaudeRow({ platform: "linux", domain: () => "linux", startTime: () => Promise.resolve("1") });
    fixture(11, { sessionId: "another", pidDomain: "linux" });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "stray.json"), "{ not json");
    writeFileSync(join(sessions, "nosession.json"), JSON.stringify({ pid: 3 }));
    expect(await row(SESSION, context())).toEqual({ state: "not_open" });
  });

  test("only unrecognised files: unknown (the format has probably changed)", async () => {
    const row = makeClaudeRow({ platform: "linux", domain: () => "linux", startTime: () => Promise.resolve("1") });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "a.json"), "{ not json");
    writeFileSync(join(sessions, "b.json"), JSON.stringify({ pid: 3, sessionId: "another" }));
    expect(await row(SESSION, context())).toEqual({ state: "unknown", reason: UNRECOGNISED });
  });

  test("a matching file that is unrecognised is unknown even beside recognised files", async () => {
    const row = makeClaudeRow({ platform: "linux", domain: () => "linux", startTime: () => Promise.resolve("1") });
    fixture(11, { sessionId: "another", pidDomain: "linux" });
    fixture(12, { pidDomain: "linux", procStart: undefined });
    expect(await row(SESSION, context())).toEqual({ state: "unknown", reason: UNRECOGNISED });
  });

  test("extra or missing fields beyond the five do not matter (Claude Code 2.1.280 and 2.1.332 differ)", async () => {
    const row = makeClaudeRow({ platform: "linux", domain: () => "linux", startTime: () => Promise.resolve("55") });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "9.json"), JSON.stringify({ pid: 9, sessionId: SESSION, cwd: "/w", procStart: "55", pidDomain: "linux", status: "idle", updatedAt: 1 }));
    expect(await row(SESSION, context())).toEqual({ state: "open", program: "Claude Code", pid: 9, cwd: "/w" });
  });

  test("an unreliable own domain (cannot be computed) is unknown, not not_open", async () => {
    const row = makeClaudeRow({ platform: "linux", domain: () => null, startTime: () => Promise.resolve("1") });
    fixture(4242);
    expect((await row(SESSION, context())).state).toBe("unknown");
  });
});
