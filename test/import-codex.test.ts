// The Codex row of the open-session check: Codex's thread writer lock, held by a child process
// the test starts with flock(1), under a temporary CODEX_HOME.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { checkOpenSession, providersWithRows } from "../src/import/index.ts";
import { codexLockPath, holderFromProcLocks, makeCodexRow, parseProcLocks } from "../src/import/codex.ts";

const linux = process.platform === "linux";
const hasFlock = linux && spawnSync("flock", ["--version"]).status === 0;
const SESSION = "0199aaaa-0000-7000-8000-000000000002";
let codexHome = "";
const children: ChildProcess[] = [];
const context = () => ({ env: { HOME: process.env.HOME, CODEX_HOME: codexHome } });
const lockFile = () => codexLockPath(context().env, SESSION);

beforeEach(() => {
  codexHome = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "codex-home-"));
  mkdirSync(join(codexHome, "thread-writer-locks"), { recursive: true });
});
afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}
  }
  rmSync(codexHome, { recursive: true, force: true });
});

/** The thread in this machine's Codex store, so the session's files are here. */
function seedThread(): void {
  const db = new Database(join(codexHome, "state_5.sqlite"));
  db.run("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, cwd TEXT)");
  db.run("INSERT OR REPLACE INTO threads (id, cwd) VALUES (?, ?)", [SESSION, "/tmp/w"]);
  db.close();
}

/** Holds an exclusive flock on the lock file from a child (cwd /) until killed; resolves when it holds it. */
async function holder(): Promise<ChildProcess> {
  // flock(1) forks the command, which inherits the locked file, so the test kills the whole group.
  const child = spawn("flock", ["-x", lockFile(), "sh", "-c", "echo held; exec sleep 60"], { cwd: "/", stdio: ["ignore", "pipe", "ignore"], detached: true });
  children.push(child);
  await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
  return child;
}

describe("Codex sessions checked from Codex's thread writer lock", () => {
  test("the Codex row is registered; OpenCode, Auggie and others have none and are unknown", async () => {
    expect(providersWithRows()).toContain("codex");
    expect(providersWithRows()).not.toContain("opencode");
    expect(providersWithRows()).not.toContain("auggie");
    const result = await checkOpenSession("opencode", SESSION, context());
    expect(result.state).toBe("unknown");
    if (result.state === "unknown") expect(result.reason).toContain("cannot tell whether");
  });

  test("the lock path honours CODEX_HOME, else HOME/.codex", () => {
    expect(codexLockPath({ HOME: "/h", CODEX_HOME: "/c" }, "s")).toBe("/c/thread-writer-locks/s.lock");
    expect(codexLockPath({ HOME: "/h" }, "s")).toBe("/h/.codex/thread-writer-locks/s.lock");
  });

  test.skipIf(!hasFlock)("held, then killed, then removed: open with pid and cwd, then not_open (stale), then not_open", async () => {
    seedThread();
    expect(await checkOpenSession("codex", SESSION, context())).toEqual({ state: "not_open" });
    writeFileSync(lockFile(), "");
    expect(await checkOpenSession("codex", SESSION, context())).toEqual({ state: "not_open" });
    rmSync(lockFile());
    const child = await holder();
    expect(await checkOpenSession("codex", SESSION, context())).toEqual({ state: "open", program: "Codex", pid: child.pid!, cwd: "/" });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    process.kill(-child.pid!, "SIGKILL");
    await exited;
    expect(await checkOpenSession("codex", SESSION, context())).toEqual({ state: "not_open" });
    rmSync(lockFile());
    expect(await checkOpenSession("codex", SESSION, context())).toEqual({ state: "not_open" });
  });

  test("a thread that is not in this machine's store and has no lock file is unknown, never not_open (Codex in a container)", async () => {
    const result = await checkOpenSession("codex", SESSION, context());
    expect(result).toEqual({
      state: "unknown",
      reason: `This session's files are not on this machine (no thread ${SESSION} in ${join(codexHome, "state_5.sqlite")}, no lock file), so the bridge cannot tell whether Codex still has it open; make sure it has ended.`,
    });
    // A store holding other threads only is the same.
    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT)");
    db.run("INSERT INTO threads (id, cwd) VALUES ('other', '/x')");
    db.close();
    expect((await checkOpenSession("codex", SESSION, context())).state).toBe("unknown");
    seedThread();
    expect(await checkOpenSession("codex", SESSION, context())).toEqual({ state: "not_open" });
  });

  test("/proc/locks lines are matched by inode and device, and waiting requests are skipped", () => {
    const text = ["1: FLOCK  ADVISORY  WRITE 4242 08:01:777 0 EOF", "2: -> FLOCK  ADVISORY  WRITE 9 08:01:777 0 EOF", "3: FLOCK  ADVISORY  WRITE 55 08:01:778 0 EOF", "4: POSIX  ADVISORY  WRITE 66 08:01:777 0 EOF", "5: FLOCK  ADVISORY  WRITE 77 00:2a:777 0 EOF"].join("\n");
    expect(parseProcLocks(text, 777, 8, 1)).toEqual([4242]);
    expect(parseProcLocks(text, 777, 0, 42)).toEqual([77]);
  });

  test("same inode on another device (btrfs): confirmed by the holder's open descriptor, else unknown, else none", () => {
    const text = ["1: FLOCK  ADVISORY  WRITE 4242 00:20:777 0 EOF", "2: FLOCK  ADVISORY  WRITE 55 00:20:778 0 EOF"].join("\n");
    const run = (fdOpen: (pid: number, path: string) => boolean | null, input = text) => holderFromProcLocks(input, 777, 0, 0x3a, "/h/.codex/thread-writer-locks/s.lock", fdOpen);
    expect(run((pid, path) => pid === 4242 && path === "/h/.codex/thread-writer-locks/s.lock")).toEqual({ kind: "held", pid: 4242 });
    expect(run(() => null).kind).toBe("hidden");
    expect(run(() => false)).toEqual({ kind: "none" });
    expect(run(() => true, "1: FLOCK  ADVISORY  WRITE 0 00:20:777 0 EOF").kind).toBe("hidden");
    expect(run(() => true, text.replace("777", "999").replace("778", "999"))).toEqual({ kind: "none" });
    expect(holderFromProcLocks("1: FLOCK  ADVISORY  WRITE 9 00:3a:777 0 EOF", 777, 0, 0x3a, "/x", () => null)).toEqual({ kind: "held", pid: 9 });
  });

  test("macOS and hidden holders by injection: lsof's pid and cwd, a hidden holder is unknown, no holder is not_open", async () => {
    writeFileSync(lockFile(), "");
    const base = { platform: "darwin" };
    expect(await makeCodexRow({ ...base, holder: async () => ({ kind: "held", pid: 321 }), cwd: async (pid) => (pid === 321 ? "/Users/m/proj" : null) })(SESSION, context())).toEqual({ state: "open", program: "Codex", pid: 321, cwd: "/Users/m/proj" });
    expect(await makeCodexRow({ ...base, holder: async () => ({ kind: "none" }), cwd: async () => null })(SESSION, context())).toEqual({ state: "not_open" });
    const hidden = await makeCodexRow({ ...base, holder: async () => ({ kind: "hidden", reason: "lsof is not installed" }), cwd: async () => null })(SESSION, context());
    expect(hidden.state).toBe("unknown");
    const nocwd = await makeCodexRow({ ...base, holder: async () => ({ kind: "held", pid: 5 }), cwd: async () => null })(SESSION, context());
    expect(nocwd.state).toBe("unknown");
  });
});
