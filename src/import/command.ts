// The `import` subcommand: `paseo-acp-bridge import <session id> | --current | --latest --provider
// <p> [--cwd <dir>] [--yes] [--json]`, with the bridge's target options. It runs the open-session
// check, asks on its terminal (unless `--yes`), imports through Paseo and reports the new Paseo
// agent. `--current` only prints how to move the session it runs in (see `current.ts`): it returns
// before any daemon is built.
//
// Exit status: 0 imported (or, for `--current`, steps printed), 1 refused or failed (open session,
// declined, no terminal and no `--yes`, daemon unreachable, Paseo's refusal, a provider Paseo cannot
// import), 2 usage.
import { createInterface } from "node:readline";
import { bridgeErrorCode } from "../errors.ts";
import { Daemon, type DaemonOptions } from "../daemon.ts";
import { DebugLog } from "../log.ts";
import { secretsOf, selectTarget, TargetError, describeTarget, type Target } from "../target.ts";
import { BRIDGE_VERSION } from "../version.ts";
import { ImportDeclined, importSession, resolveWorkspace, type ImportWorkspace } from "./import.ts";
import type { OpenCheck } from "./check.ts";
import { describeCurrent } from "./current.ts";
import { providerCandidates } from "./provider-config.ts";
import { getHandoverRow, harnessName, importableOf, notImportableMessage, rowProviderFor, type LatestSession } from "./handover.ts";
import { printable } from "./stores.ts";
import { checkOpenSession } from "./check.ts";

export const IMPORT_USAGE = `Usage: paseo-acp-bridge import <session id> | --current | --latest --provider <p> [--cwd <dir>] [--new-workspace | --workspace <name>] [--yes] [--json] [--home <dir> | --host <host>]

Brings a session of a provider's own store into Paseo, after checking that nothing has it open.
Name the session in exactly one way:

  <session id>    the session's ID
  --current       print how to move the session you are running in (never imports; it is still open)
  --latest        the provider's newest session for the directory that is not open

  --provider <p>  the Paseo provider the session belongs to (required)
  --cwd <dir>     the session's working directory (default: the current directory)
  --new-workspace give the session a new workspace in that directory (default: Paseo's existing workspace for it)
  --workspace <w> join an existing workspace of that directory, by name, title or host path
  --yes           do not ask for confirmation (not with --current)
  --json          print { "sessionId": ..., "check": ... } instead of a sentence
  --home <dir>    the daemon of this Paseo home (else PASEO_HOME, else ~/.paseo)
  --host <host>   the daemon at this host (else PASEO_HOST)
`;

interface ImportArgs {
  /** The session's ID; empty with `--current` and `--latest`. */
  sessionId: string;
  current: boolean;
  latest: boolean;
  provider: string;
  cwd?: string;
  newWorkspace: boolean;
  workspace?: string;
  yes: boolean;
  json: boolean;
  home?: string;
  host?: string;
  debug: boolean;
  help: boolean;
}

class ImportUsageError extends Error {}

/** Parses the arguments after `import`. */
export function parseImportArgs(argv: readonly string[]): ImportArgs {
  const out: Partial<ImportArgs> & { newWorkspace: boolean; yes: boolean; json: boolean; debug: boolean; help: boolean; current: boolean; latest: boolean } = { newWorkspace: false, yes: false, json: false, debug: false, help: false, current: false, latest: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const inline = arg.startsWith("--") && eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new ImportUsageError(`The option \`${name}\` needs a value`);
      return next;
    };
    switch (name) {
      case "--provider":
        out.provider = value();
        break;
      case "--cwd":
        out.cwd = value();
        break;
      case "--new-workspace":
        if (inline !== undefined) throw new ImportUsageError("The option `--new-workspace` takes no value");
        out.newWorkspace = true;
        break;
      case "--workspace": {
        const named = value();
        if (named === "") throw new ImportUsageError("The option `--workspace` needs a workspace name, title or path");
        out.workspace = named;
        break;
      }
      case "--home":
        out.home = value();
        break;
      case "--host":
        out.host = value();
        break;
      case "--yes":
      case "-y":
        out.yes = true;
        break;
      case "--json":
        out.json = true;
        break;
      case "--current":
        out.current = true;
        break;
      case "--latest":
        out.latest = true;
        break;
      case "--debug":
        out.debug = true;
        break;
      case "--help":
      case "-h":
        out.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new ImportUsageError(`Unknown argument ${JSON.stringify(name)}`);
        positional.push(arg);
    }
  }
  if (out.help) return { ...out, sessionId: "", provider: "" };
  if (positional.length > 1) throw new ImportUsageError(`Unexpected argument ${JSON.stringify(positional[1])}`);
  const forms = positional.length + (out.current ? 1 : 0) + (out.latest ? 1 : 0);
  if (forms === 0) throw new ImportUsageError("A session ID, `--current` or `--latest` is required");
  if (forms > 1) throw new ImportUsageError("Give the session in one way only: a session ID, `--current` or `--latest`");
  if (out.provider === undefined || out.provider === "") throw new ImportUsageError("The option `--provider` is required");
  if (out.newWorkspace && out.workspace !== undefined) throw new ImportUsageError("`--new-workspace` and `--workspace` cannot be used together: give the session a workspace of its own, or join an existing one");
  if (out.current && out.yes) throw new ImportUsageError("`--yes` cannot be used with `--current`: this session is still open and cannot be imported from inside it; exit it first, then import it");
  return { ...out, sessionId: positional[0] ?? "", provider: out.provider };
}

export interface ImportCommandIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Whether the input is a terminal (where a question can be asked). */
  readonly isTerminal: boolean;
  /** Writes the question and reads one line of answer. */
  readonly ask: (question: string) => Promise<string>;
  readonly cwd: string;
}

/** The real streams: a question on stderr (so `--json` output stays clean), the answer from stdin. */
export function processIo(): ImportCommandIo {
  return {
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    isTerminal: process.stdin.isTTY === true,
    ask: (question) => askLine(question, process.stdin, process.stderr),
    cwd: process.cwd(),
  };
}

/**
 * Writes the question and resolves with the first line read, or with "" when the input ends first.
 * The line is resolved before the reader is closed, since closing fires the end handler at once.
 */
export function askLine(question: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<string> {
  return new Promise((resolve) => {
    const reader = createInterface({ input, output, terminal: false });
    output.write(question);
    reader.once("line", (line) => {
      resolve(line);
      reader.close();
    });
    reader.once("close", () => resolve(""));
  });
}

/** `HH:MM` for today, else `YYYY-MM-DD HH:MM`, local time. */
export function formatTime(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? clock : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${clock}`;
}

/** What `--latest` says about the session it picked: when it was last active and the start of its first prompt, as printable text. */
export function latestDetail(session: { modified: number; excerpt?: string }): string {
  return `last active ${formatTime(session.modified)}${session.excerpt !== undefined && session.excerpt !== "" ? `, "${session.excerpt}"` : ""}`;
}

export function importQuestion(sessionId: string, provider: string, check: Exclude<OpenCheck, { state: "open" }>, detail?: string): string {
  const note = check.state === "unknown" ? `Note: ${check.reason}\n` : "";
  return `${note}Import session ${sessionId}${detail !== undefined ? ` (${detail})` : ""} into Paseo from ${provider}? Paseo will reopen it; nothing else should be using it. [y/N] `;
}

/**
 * When the daemon refused the provider (`Unknown provider ...` or `Provider ... is disabled`, whose
 * text already names what it has), the providers Paseo's own configuration offers for the harness,
 * as a hint to append. Empty for any other failure, a remote target, or no other candidate.
 */
export function providerHint(provider: string, target: Target, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (target.kind !== "home" || !/Unknown provider|Provider '[^']*' is disabled/.test(reason)) return "";
  const others = providerCandidates(provider, target.home).map((candidate) => candidate.provider).filter((id) => id !== provider);
  if (others.length === 0) return "";
  return others.length === 1 ? `. Pass --provider ${others[0]}.` : `. Pass --provider with one of: ${others.join(", ")}.`;
}

/** Runs the command; resolves with the exit status. */
export async function runImportCommand(argv: readonly string[], io: ImportCommandIo, env: Record<string, string | undefined> = process.env, daemonOptions: Partial<DaemonOptions> = {}): Promise<number> {
  let args: ImportArgs;
  try {
    args = parseImportArgs(argv);
  } catch (error) {
    if (error instanceof ImportUsageError) {
      io.stderr(`paseo-acp-bridge: ${error.message}\n\n${IMPORT_USAGE}`);
      return 2;
    }
    throw error;
  }
  if (args.help) {
    io.stdout(IMPORT_USAGE);
    return 0;
  }
  // `--current` never connects: it returns here, before a target or a daemon exists.
  if (args.current) {
    // Paseo's own configuration names the provider IDs to print; a remote target, or a home or
    // host choice that cannot be resolved, gets the provider as given.
    let paseoHome: string | undefined;
    try {
      const chosen = selectTarget({ ...(args.home !== undefined ? { home: args.home } : {}), ...(args.host !== undefined ? { host: args.host } : {}) }, env);
      paseoHome = chosen.kind === "home" ? chosen.home : undefined;
    } catch (error) {
      if (!(error instanceof TargetError)) throw error;
    }
    const outcome = await describeCurrent(args.provider, env, args.cwd ?? io.cwd, args.json, paseoHome, args.newWorkspace ? { kind: "new" } : args.workspace !== undefined ? { kind: "join", value: args.workspace } : undefined);
    io.stdout(outcome.stdout);
    return outcome.status;
  }
  let target;
  try {
    target = selectTarget({ ...(args.home !== undefined ? { home: args.home } : {}), ...(args.host !== undefined ? { host: args.host } : {}) }, env);
  } catch (error) {
    if (error instanceof TargetError) {
      io.stderr(`paseo-acp-bridge: ${error.code}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  // A custom provider (`claude-acp`) is read through its harness's rows, for a local target only.
  const paseoHome = target.kind === "home" ? target.home : undefined;
  const rows = rowProviderFor(args.provider, paseoHome);
  const importable = importableOf(rows);
  if (!importable.importable) {
    io.stderr(`paseo-acp-bridge: ${notImportableMessage(rows, importable.alternative)}\n`);
    return 1;
  }
  let sessionId = args.sessionId;
  let importCwd = args.cwd ?? io.cwd;
  let detail: string | undefined;
  if (args.latest) {
    const row = getHandoverRow(rows);
    if (row?.latest === undefined) {
      io.stderr(`paseo-acp-bridge: The bridge cannot list ${harnessName(rows)} sessions; pass the session's ID instead\n`);
      return 1;
    }
    const dir = row.workspaceRoot?.(importCwd) ?? importCwd;
    let sessions: LatestSession[];
    try {
      sessions = [...(await row.latest(dir, env))].sort((a, b) => b.modified - a.modified);
    } catch (error) {
      io.stderr(`paseo-acp-bridge: The bridge cannot list ${harnessName(rows)} sessions (${printable(error instanceof Error ? error.message : String(error), 200)}); pass the session's ID instead\n`);
      return 1;
    }
    let picked: LatestSession | undefined;
    for (const session of sessions) {
      // An ID is used in a command and a question: only plain ones are candidates.
      if (!/^[A-Za-z0-9._-]+$/.test(session.id)) continue;
      const state = await checkOpenSession(args.provider, session.id, { env, ...(paseoHome !== undefined ? { paseoHome } : {}) });
      if (state.state !== "open") {
        picked = session;
        break;
      }
    }
    if (picked === undefined) {
      io.stderr(`paseo-acp-bridge: No ${args.provider} session for ${dir} that is not open; pass its ID instead\n`);
      return 1;
    }
    let excerpt: string | undefined;
    try {
      const raw = typeof picked.firstPrompt === "function" ? picked.firstPrompt() : picked.firstPrompt;
      excerpt = raw === undefined ? undefined : printable(raw, 60);
    } catch {
      excerpt = undefined;
    }
    sessionId = picked.id;
    importCwd = dir;
    detail = latestDetail({ modified: picked.modified, ...(excerpt !== undefined ? { excerpt } : {}) });
  }
  const debug = args.debug || env.PASEO_ACP_BRIDGE_DEBUG === "1";
  const log = new DebugLog(debug, () => secretsOf(target, env));
  const daemon = new Daemon({ target, env, log, appVersion: BRIDGE_VERSION, ...daemonOptions });
  // No terminal and no --yes: refuse before touching the daemon.
  if (!args.yes && !io.isTerminal) {
    io.stderr(`paseo-acp-bridge: Cannot ask for confirmation because the input is not a terminal; run the command in a terminal, or add \`--yes\` to import session ${sessionId} without asking\n`);
    return 1;
  }
  try {
    const connection = await daemon.require();
    // An unknown or ambiguous workspace is refused before the open check, the question or anything sent to Paseo.
    const workspace: ImportWorkspace | undefined = args.newWorkspace ? { kind: "new" } : args.workspace !== undefined ? await resolveWorkspace(connection, args.workspace, describeTarget(target), importCwd) : undefined;
    const result = await importSession(
      connection,
      { provider: args.provider, sessionId, cwd: importCwd, ...(workspace !== undefined ? { workspace } : {}) },
      {
        target: describeTarget(target),
        context: { env, ...(paseoHome !== undefined ? { paseoHome } : {}) },
        confirm: args.yes
          ? undefined
          : async (check) => {
              const answer = (await io.ask(importQuestion(sessionId, args.provider, check, detail))).trim().toLowerCase();
              return answer === "y" || answer === "yes";
            },
      },
    );
    io.stdout(args.json ? `${JSON.stringify({ sessionId: result.sessionId, check: result.check })}\n` : `Imported session ${sessionId} from ${args.provider} as Paseo agent ${result.sessionId}\n`);
    return 0;
  } catch (error) {
    if (error instanceof ImportDeclined) {
      io.stderr("paseo-acp-bridge: Not imported\n");
      return 1;
    }
    const text = (error instanceof Error ? error.message : String(error)) + providerHint(args.provider, target, error);
    io.stderr(`paseo-acp-bridge: ${text}\n`);
    if (bridgeErrorCode(error) === undefined) log.log("import failed unexpectedly", { error: text });
    return 1;
  } finally {
    await daemon.close();
  }
}
