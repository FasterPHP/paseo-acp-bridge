// paseo-acp-bridge: an ACP agent over stdio for the agents of a Paseo daemon.
//
//   paseo-acp-bridge [--provider <id>] [--home <dir> | --host <host>] [--workspace <name or path>] [--workspaces all|folder] [--debug]
//
// Start-up: the target is chosen (a mistake there, such as TARGET_AMBIGUOUS, is printed to stderr
// with exit status 2 before any input is read), detection starts at once (`initialize` waits for
// it), and the ACP agent serves stdin and stdout. When stdin closes the bridge detaches (releases
// its subscriptions, leaves every agent running) and exits.
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { startBridge } from "./agent.ts";
import { Daemon } from "./daemon.ts";
import { processIo, runImportCommand } from "./import/command.ts";
import { DebugLog } from "./log.ts";
import { runInstallSkillCommand } from "./skill/install.ts";
import { createSessionHandler } from "./session-handler.ts";
import type { SessionHandler } from "./sessions.ts";
import { secretsOf, selectTarget, TargetError, type Target } from "./target.ts";
import type { WorkspaceScope } from "./workspaces.ts";
import { BRIDGE_VERSION, CLIENT_VERSION } from "./version.ts";

export interface CliOptions {
  provider?: string;
  home?: string;
  host?: string;
  workspace?: string;
  workspaces?: WorkspaceScope;
  debug: boolean;
  help: boolean;
  version: boolean;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

export const USAGE = `Usage: paseo-acp-bridge [--provider <id>] [--home <dir> | --host <host>] [--workspace <name or path>] [--workspaces all|folder] [--debug]
       paseo-acp-bridge import <session id> | --current | --latest --provider <p> [--cwd <dir>] [--new-workspace | --workspace <name>] [--yes] [--json]
       paseo-acp-bridge install-skill [--yes] [--uninstall] [--json]

An ACP agent over stdio that exposes the agents of a Paseo daemon as ACP sessions.

  --provider <id>            the default Paseo provider for new sessions
  --home <dir>               the daemon of this Paseo home (else PASEO_HOME, else ~/.paseo)
  --host <host>              the daemon at this host (else PASEO_HOST)
  --workspace <name or path> the folder for new sessions' workspaces (a workspace's name, title or host path; each new session
                             gets its own new workspace there). Locally the client's folder comes first, and this serves
                             only where it cannot be read; on a remote target it serves every new session
  --workspaces all|folder    which existing workspaces the Workspace option offers to join: those of the client's folder
                             (the default), or all the daemon has (on a remote target, always all)
  --debug                    log to stderr (also PASEO_ACP_BRIDGE_DEBUG=1)
  --version                  print the version
  --help                     print this text

import <session id> | --current | --latest --provider <p> [--cwd <dir>] [--new-workspace | --workspace <name>] [--yes] [--json]
  brings a session of a provider's own store into Paseo (with the target options above). --latest picks the newest
  session of the directory that is not open; --current, run inside a harness, imports nothing and prints the command
  to run after exiting it. --new-workspace gives the session a new workspace in its directory; --workspace <name>
  joins an existing one (by name, title or host path); with neither, Paseo uses the directory's existing workspace.

install-skill [--yes] [--uninstall] [--json]
  installs (or removes) the move-to-paseo skill for Claude Code, Codex, OpenCode and Auggie; it lists what it will do and asks first.
`;

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { debug: false, help: false, version: false };
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const inline = arg.startsWith("--") && eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = args[++i];
      if (next === undefined) throw new UsageError(`The option \`${name}\` needs a value`);
      return next;
    };
    switch (name) {
      case "--provider":
        options.provider = value();
        break;
      case "--home":
        options.home = value();
        break;
      case "--host":
        options.host = value();
        break;
      case "--workspace":
        options.workspace = value();
        break;
      case "--workspaces": {
        const scope = value();
        if (scope !== "all" && scope !== "folder") throw new UsageError(`The option \`--workspaces\` takes \`all\` or \`folder\`, not ${JSON.stringify(scope)}`);
        options.workspaces = scope;
        break;
      }
      case "--debug":
        options.debug = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--version":
        options.version = true;
        break;
      default:
        throw new UsageError(`Unknown argument ${JSON.stringify(arg.startsWith("--") ? name : arg)}`);
    }
  }
  return options;
}

export interface MainOptions {
  readonly argv: readonly string[];
  readonly env?: Record<string, string | undefined>;
  /** The session handler (default: the real one, src/session-handler.ts). */
  readonly handler?: SessionHandler;
}

/** Runs the bridge; resolves with the exit status. */
export async function main(options: MainOptions): Promise<number> {
  const env = options.env ?? process.env;
  if (options.argv[0] === "import" || (options.argv[0] === "--" && options.argv[1] === "import")) {
    return runImportCommand(options.argv.slice(options.argv[0] === "--" ? 2 : 1), processIo(), env);
  }
  if (options.argv[0] === "install-skill" || (options.argv[0] === "--" && options.argv[1] === "install-skill")) {
    return runInstallSkillCommand(options.argv.slice(options.argv[0] === "--" ? 2 : 1), processIo(), env);
  }
  let cli: CliOptions;
  let target: Target;
  try {
    cli = parseArgs(options.argv);
    if (cli.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (cli.version) {
      process.stdout.write(`paseo-acp-bridge ${BRIDGE_VERSION} (@getpaseo/client ${CLIENT_VERSION})\n`);
      return 0;
    }
    target = selectTarget({ ...(cli.home !== undefined ? { home: cli.home } : {}), ...(cli.host !== undefined ? { host: cli.host } : {}) }, env);
  } catch (error) {
    if (error instanceof TargetError) {
      process.stderr.write(`paseo-acp-bridge: ${error.code}: ${error.message}\n`);
      return 2;
    }
    if (error instanceof UsageError) {
      process.stderr.write(`paseo-acp-bridge: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }

  const debug = cli.debug || env.PASEO_ACP_BRIDGE_DEBUG === "1";
  const log = new DebugLog(debug, () => secretsOf(target, env));
  const daemon = new Daemon({ target, env, log, appVersion: BRIDGE_VERSION });
  log.log("starting", { version: BRIDGE_VERSION, runtime: typeof Bun === "undefined" ? `node ${process.version}` : `bun ${Bun.version}`, target: target.kind === "host" ? target.description : target.home, source: target.source, provider: cli.provider ?? null });
  const detection = daemon.detect();

  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const bridge = startBridge({
    stream: ndJsonStream(output, input),
    daemon,
    handler: options.handler ?? createSessionHandler(),
    ...(cli.provider !== undefined ? { defaultProvider: cli.provider } : {}),
    ...(cli.workspace !== undefined ? { workspace: cli.workspace } : {}),
    ...(cli.workspaces !== undefined ? { workspaceScope: cli.workspaces } : {}),
    log,
    detection,
  });
  await bridge.finished;
  return 0;
}

if (import.meta.main) {
  main({ argv: process.argv.slice(2) }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`paseo-acp-bridge: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
