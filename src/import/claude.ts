// The Claude row of the open-session check: Claude Code writes `<configDir>/sessions/<pid>.json`
// for every live process (the interactive CLI, `claude -p`, Agent SDK processes such as Paseo's
// and `claude-agent-acp`, whatever their `entrypoint`) and removes it when the process ends. A
// file whose `sessionId` is the session imported names the process that has it open, if that
// process is alive and was started at the file's `procStart`.
//
// Read-only and best effort. Only `*.json` files are read (never the `.key` files beside them).
// The guard is the five fields this check reads, not the whole set of one Claude Code version
// (2.1.280 and 2.1.332 differ): `pid` (number), `sessionId`, `cwd`, `procStart` and `pidDomain`
// (strings).
//
// - `configDir` is `$CLAUDE_CONFIG_DIR` when set, else `<HOME>/.claude`, with the `HOME` the bridge
//   sees.
// - `procStart` is field 22 of `/proc/<pid>/stat` on Linux (clock ticks since boot; the command
//   name may hold spaces and brackets, so the fields count from after the last `)`), and on macOS
//   the text of `ps -o lstart= -p <pid>` (unprobed there, compared with white space normalised).
// - `pidDomain` is `linux:<contents of /etc/machine-id>:<readlink /proc/self/ns/pid>` on Linux
//   (with an empty machine ID where the file is missing), the bare `linux` on macOS. A file of
//   another domain is `unknown`, naming it: another PID namespace (a container, a sandbox) means
//   the pid and start time say nothing about this machine's processes.
// - A file that cannot be read as a session (bad JSON, no string `sessionId`) or lacks a field, and
//   is not this session's, is ignored; but when no file in the directory is recognised and some
//   are not, the format has probably changed and the result is `unknown`.
// - Where the session's own files are not on this machine (no `<configDir>/projects/*/<id>.jsonl`
//   transcript: Claude Code runs in a container or another machine) a `not_open` answer would
//   mean nothing, so it is `unknown`, naming the directory. `open` is unchanged.
// - Several files for one session: `open` wins over `unknown`, which wins over `not_open`.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CheckContext, CheckRow, OpenCheck } from "./check.ts";

export const UNRECOGNISED = "Unrecognised Claude Code session file";

/** What the row asks of the machine; tests replace parts of it. */
export interface ClaudeRowDeps {
  readonly platform: string;
  /** This machine's `pidDomain` as Claude Code writes it, or null when it cannot be worked out. */
  readonly domain: () => string | null;
  /** The process's start time as written in `procStart`, or null when no such process exists. */
  readonly startTime: (pid: number) => Promise<string | null>;
}

/** Field 22 of `/proc/<pid>/stat` (the text after the last `)` starts at field 3). */
export function parseProcStat(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  return stat.slice(close + 1).trim().split(/\s+/)[19] ?? null;
}

function linuxDomain(): string | null {
  let machine = "";
  try {
    machine = readFileSync("/etc/machine-id", "utf8").trim();
  } catch {
    // none: Claude Code writes an empty ID
  }
  try {
    return `linux:${machine}:${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    return null;
  }
}

function linuxStartTime(pid: number): Promise<string | null> {
  try {
    return Promise.resolve(parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8")));
  } catch {
    return Promise.resolve(null);
  }
}

function psStartTime(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 5000 }, (error, stdout) => {
      const text = String(stdout).trim().replace(/\s+/g, " ");
      resolve(error || text === "" ? null : text);
    });
  });
}

export function defaultDeps(platform: string = process.platform): ClaudeRowDeps {
  if (platform === "linux") return { platform, domain: linuxDomain, startTime: linuxStartTime };
  if (platform === "darwin") return { platform, domain: () => "linux", startTime: psStartTime };
  return { platform, domain: () => null, startTime: () => Promise.resolve(null) };
}

interface SessionFile {
  readonly pid: number;
  readonly sessionId: string;
  readonly cwd: string;
  readonly procStart: string;
  readonly pidDomain: string;
}

/** The five fields, or null when any is missing or of another type. */
function recognised(value: unknown): SessionFile | null {
  if (typeof value !== "object" || value === null) return null;
  const file = value as Record<string, unknown>;
  const { pid, sessionId, cwd, procStart, pidDomain } = file;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof sessionId !== "string" || typeof cwd !== "string" || typeof procStart !== "string" || typeof pidDomain !== "string") return null;
  return { pid, sessionId, cwd, procStart, pidDomain };
}

export function claudeConfigDir(env: CheckContext["env"]): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  return configured !== undefined && configured !== "" ? configured : join(env.HOME ?? homedir(), ".claude");
}

/** Whether the session's transcript is in the local store (a `.jsonl` named by its ID in a project directory under `<configDir>/projects`). */
function hasLocalTranscript(configDir: string, sessionId: string): boolean {
  if (sessionId === "" || /[\\/]/.test(sessionId)) return false;
  try {
    return readdirSync(join(configDir, "projects")).some((project) => existsSync(join(configDir, "projects", project, `${sessionId}.jsonl`)));
  } catch {
    return false;
  }
}

export function makeClaudeRow(deps: ClaudeRowDeps = defaultDeps()): CheckRow {
  const inner = makeSessionFilesRow(deps);
  return async (sessionId, context) => {
    const result = await inner(sessionId, context);
    if (result.state !== "not_open") return result;
    const configDir = claudeConfigDir(context.env);
    if (hasLocalTranscript(configDir, sessionId)) return result;
    return {
      state: "unknown",
      reason: `This session's files are not on this machine (no transcript under ${join(configDir, "projects")}), so the bridge cannot tell whether Claude Code still has it open; make sure it has ended.`,
    };
  };
}

function makeSessionFilesRow(deps: ClaudeRowDeps): CheckRow {
  return async (sessionId, context) => {
    const dir = join(claudeConfigDir(context.env), "sessions");
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".json"));
    } catch {
      return { state: "not_open" };
    }
    if (deps.platform !== "linux" && deps.platform !== "darwin") {
      return { state: "unknown", reason: `The bridge cannot tell whether a Claude Code session is open on ${deps.platform}` };
    }
    let unknown: OpenCheck | null = null;
    let recognisedFiles = 0;
    let unrecognisedFiles = 0;
    for (const name of names.sort()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
      } catch {
        unrecognisedFiles++;
        continue;
      }
      const file = recognised(parsed);
      if (file === null) {
        unrecognisedFiles++;
        // A file with this session's ID but a missing or wrong-typed field is judged on its own.
        const claimed = typeof parsed === "object" && parsed !== null ? (parsed as { sessionId?: unknown }).sessionId : undefined;
        if (claimed === sessionId) unknown ??= { state: "unknown", reason: UNRECOGNISED };
        continue;
      }
      recognisedFiles++;
      if (file.sessionId !== sessionId) continue;
      const own = deps.domain();
      if (own === null) {
        unknown ??= { state: "unknown", reason: "The bridge cannot work out this machine's process domain to compare with the Claude Code session file" };
        continue;
      }
      if (file.pidDomain !== own) {
        unknown ??= { state: "unknown", reason: `The Claude Code session file is from another process domain (${file.pidDomain}), so whether its process is running cannot be checked from here` };
        continue;
      }
      const started = await deps.startTime(file.pid);
      if (started === null) continue;
      if (started === file.procStart.trim().replace(/\s+/g, " ")) return { state: "open", program: "Claude Code", pid: file.pid, cwd: file.cwd };
      // Linux's field 22 is probed, so another start time is a stale file. macOS's `lstart` text is
      // not: a live process whose time does not compare could be the session's, so it is not stale.
      if (deps.platform === "darwin") unknown ??= { state: "unknown", reason: "The bridge could not compare the process start time of the Claude Code session file with the running process" };
    }
    // No file recognised, some not: the format has probably changed.
    if (unknown === null && recognisedFiles === 0 && unrecognisedFiles > 0) return { state: "unknown", reason: UNRECOGNISED };
    return unknown ?? { state: "not_open" };
  };
}
