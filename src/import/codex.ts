// The Codex row of the open-session check: Codex holds an exclusive `flock` on
// `${CODEX_HOME:-$HOME/.codex}/thread-writer-locks/<thread id>.lock` for as long as a process
// writes the thread (the interactive client, `codex exec` and `codex app-server` alike). A clean
// exit removes the file; a killed process leaves it behind with no lock held (the kernel releases
// a `flock` with its process), and the next Codex start sweeps it.
//
// - No file: `not_open` when the thread is in this machine's Codex store (`state_5.sqlite`), else
//   `unknown`: a thread whose files are elsewhere (Codex in a container) says nothing here.
//   (No file and a thread that is here:) `not_open`. A file nobody holds: `not_open` (stale).
// - A held file: `open` with the holder's pid and working directory. The holder is found without
//   touching the lock (taking it, even for a moment, could make a Codex that is starting fail):
//   on Linux from `/proc/locks` (kind `FLOCK`, matched by the file's inode and device; where only
//   the inode matches, as on btrfs, whose subvolumes report another device than `/proc/locks`, the
//   holder is confirmed by an open descriptor on the file in `/proc/<pid>/fd`) and
//   `readlink /proc/<pid>/cwd`; on macOS from `lsof -t -- <file>` (a stale file is open in no
//   process) and `lsof -a -p <pid> -d cwd -Fn` (unprobed there).
// - Held, but the holder cannot be seen (another PID namespace shows pid 0 in `/proc/locks`, a
//   missing `lsof`, an unreadable `cwd`): `unknown` with the reason, never `not_open`.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CheckContext, CheckRow } from "./check.ts";
import { codexStatePath, queryStore } from "./stores.ts";

/** Who holds the lock: nobody, a process, or someone this process cannot name (with the reason). */
export type LockHolder = { readonly kind: "none" } | { readonly kind: "held"; readonly pid: number } | { readonly kind: "hidden"; readonly reason: string };

export interface CodexRowDeps {
  readonly platform: string;
  readonly holder: (file: string) => Promise<LockHolder>;
  /** The process's working directory, or null when it cannot be read. */
  readonly cwd: (pid: number) => Promise<string | null>;
}

export function codexLockPath(env: CheckContext["env"], sessionId: string): string {
  const configured = env.CODEX_HOME;
  const dir = configured !== undefined && configured !== "" ? configured : join(env.HOME ?? homedir(), ".codex");
  return join(dir, "thread-writer-locks", `${sessionId}.lock`);
}

/** glibc's `major(dev)` and `minor(dev)`, as `/proc/locks` prints them (hexadecimal). */
function devParts(dev: bigint): [number, number] {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return [Number(major), Number(minor)];
}

/** The pids holding an `FLOCK` on the file in the text of `/proc/locks`; pid 0 or less is one that cannot be named. */
export function parseProcLocks(text: string, ino: number, major: number, minor: number): number[] {
  const pids: number[] = [];
  for (const line of text.split("\n")) {
    // `1: FLOCK  ADVISORY  WRITE 12345 08:01:131074 0 EOF`; a waiting request starts `1: ->`.
    const fields = line.trim().split(/\s+/);
    if (fields[1] !== "FLOCK" || fields.length < 6) continue;
    const [maj, min, node] = (fields[5] ?? "").split(":");
    if (node === undefined || Number.parseInt(maj ?? "", 16) !== major || Number.parseInt(min ?? "", 16) !== minor || Number(node) !== ino) continue;
    pids.push(Number(fields[4]));
  }
  return pids;
}

/** The pids in `/proc/locks` holding an `FLOCK` on the inode, whatever the device. */
export function parseProcLocksByInode(text: string, ino: number): number[] {
  const pids: number[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] !== "FLOCK" || fields.length < 6) continue;
    const node = (fields[5] ?? "").split(":")[2];
    if (node === undefined || Number(node) !== ino) continue;
    pids.push(Number(fields[4]));
  }
  return pids;
}

/** Whether the process has the file open: true or false, or null when its descriptors cannot be read. */
export type FdLookup = (pid: number, realPath: string) => boolean | null;

function procFdLookup(pid: number, realPath: string): boolean | null {
  let names: string[];
  try {
    names = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      if (readlinkSync(`/proc/${pid}/fd/${name}`) === realPath) return true;
    } catch {}
  }
  return false;
}

/** The holder from the text of `/proc/locks`; `fdOpen` confirms a holder whose device does not match. */
export function holderFromProcLocks(text: string, ino: number, major: number, minor: number, realPath: string, fdOpen: FdLookup): LockHolder {
  const exact = parseProcLocks(text, ino, major, minor);
  if (exact.length > 0) {
    const pid = exact.find((candidate) => candidate > 0);
    return pid === undefined ? { kind: "hidden", reason: "the lock is held by a process in another PID namespace" } : { kind: "held", pid };
  }
  const sameInode = parseProcLocksByInode(text, ino);
  if (sameInode.length === 0) return { kind: "none" };
  // Only the inode matches: another file on another filesystem, or this one with the device
  // `/proc/locks` reports differing from `stat`'s (btrfs subvolumes).
  let unsure = false;
  for (const pid of sameInode) {
    if (pid <= 0) {
      unsure = true;
      continue;
    }
    const open = fdOpen(pid, realPath);
    if (open === true) return { kind: "held", pid };
    if (open === null) unsure = true;
  }
  return unsure ? { kind: "hidden", reason: "a lock on a file with the same inode on another device is held, and whether it is this file could not be confirmed" } : { kind: "none" };
}

function linuxHolder(file: string): Promise<LockHolder> {
  try {
    const stat = statSync(file, { bigint: true });
    const [major, minor] = devParts(stat.dev);
    return Promise.resolve(holderFromProcLocks(readFileSync("/proc/locks", "utf8"), Number(stat.ino), major, minor, realpathSync(file), procFdLookup));
  } catch (error) {
    return Promise.resolve({ kind: "hidden", reason: `the lock holders could not be read (${error instanceof Error ? error.message : String(error)})` });
  }
}

function linuxCwd(pid: number): Promise<string | null> {
  try {
    return Promise.resolve(readlinkSync(`/proc/${pid}/cwd`));
  } catch {
    return Promise.resolve(null);
  }
}

function lsof(args: string[]): Promise<{ ok: boolean; missing: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile("lsof", args, { timeout: 5000 }, (error, stdout) => {
      const code = (error as (Error & { code?: string | number }) | null)?.code;
      resolve({ ok: error === null, missing: code === "ENOENT", out: String(stdout) });
    });
  });
}

async function lsofHolder(file: string): Promise<LockHolder> {
  const result = await lsof(["-t", "--", file]);
  if (result.missing) return { kind: "hidden", reason: "lsof is not installed, so the lock's holder cannot be found" };
  const pid = Number.parseInt(result.out.trim().split("\n")[0] ?? "", 10);
  return Number.isInteger(pid) && pid > 0 ? { kind: "held", pid } : { kind: "none" };
}

async function lsofCwd(pid: number): Promise<string | null> {
  const result = await lsof(["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
  const line = result.out.split("\n").find((candidate) => candidate.startsWith("n"));
  return line === undefined ? null : line.slice(1);
}

export function defaultCodexDeps(platform: string = process.platform): CodexRowDeps {
  if (platform === "linux") return { platform, holder: linuxHolder, cwd: linuxCwd };
  if (platform === "darwin") return { platform, holder: lsofHolder, cwd: lsofCwd };
  return { platform, holder: () => Promise.resolve({ kind: "hidden", reason: `lock holders cannot be found on ${platform}` }), cwd: () => Promise.resolve(null) };
}

export function makeCodexRow(deps: CodexRowDeps = defaultCodexDeps()): CheckRow {
  return async (sessionId, context) => {
    const file = codexLockPath(context.env, sessionId);
    try {
      statSync(file);
    } catch {
      let known: boolean;
      try {
        known = (await queryStore(codexStatePath(context.env), "SELECT id FROM threads WHERE id = ?", [sessionId])).length > 0;
      } catch (error) {
        return { state: "unknown", reason: `Codex's thread store on this machine could not be read (${error instanceof Error ? error.message : String(error)}), so the bridge cannot tell whether Codex still has this session open; make sure it has ended.` };
      }
      if (known) return { state: "not_open" };
      return { state: "unknown", reason: `This session's files are not on this machine (no thread ${sessionId} in ${codexStatePath(context.env)}, no lock file), so the bridge cannot tell whether Codex still has it open; make sure it has ended.` };
    }
    const holder = await deps.holder(file);
    if (holder.kind === "none") return { state: "not_open" };
    if (holder.kind === "hidden") return { state: "unknown", reason: `Codex holds a lock on this session, but ${holder.reason}` };
    const cwd = await deps.cwd(holder.pid);
    if (cwd === null) return { state: "unknown", reason: `Codex holds a lock on this session (process ${holder.pid}), but that process's working directory cannot be read` };
    return { state: "open", program: "Codex", pid: holder.pid, cwd };
  };
}
