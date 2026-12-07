// The `install-skill` subcommand: `paseo-acp-bridge install-skill [--yes] [--uninstall] [--json]`.
// It writes the `move-to-paseo` skill once, as ~/.agents/skills/move-to-paseo/SKILL.md (with
// agents/openai.yaml beside it, Codex's user-only policy), and links that directory into Claude
// Code's skills directory when its configuration directory exists (Codex, OpenCode and Auggie read
// ~/.agents/skills themselves). It lists every action, asks on its terminal (unless `--yes`), and never
// changes or removes a path it did not write: a file is the bridge's when it holds the marker, a
// link when it points at the bridge's skill directory.
//
// Exit status: 0 done (or nothing to do), 1 the skill's own SKILL.md was skipped (a skipped
// openai.yaml or link does not change it), declined, or no
// terminal and no `--yes`, 2 usage.
import { lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BRIDGE_VERSION } from "../version.ts";

export const INSTALL_SKILL_USAGE = `Usage: paseo-acp-bridge install-skill [--yes] [--uninstall] [--json]

Installs the move-to-paseo skill: it writes ~/.agents/skills/move-to-paseo/SKILL.md (Codex, OpenCode
and Auggie read that directory) and agents/openai.yaml beside it (Codex: only you can invoke it),
and links the directory into Claude Code's skills directory (CLAUDE_CONFIG_DIR, else ~/.claude)
when that configuration directory exists. It lists what it will do and asks first. Files and links it did not write are never changed or removed.

  --yes        do not ask for confirmation
  --uninstall  remove the skill and its links
  --json       print the actions and the outcome as one JSON object
`;

/** The marker that says the bridge wrote a skill file (the start of the comment in SKILL.md). */
export const SKILL_MARKER = "<!-- Written by paseo-acp-bridge install-skill";
/** The marker in agents/openai.yaml (a YAML comment). */
export const YAML_MARKER = "# Written by paseo-acp-bridge install-skill";
const SKILL_NAME = "move-to-paseo";

/** The skill's text for this version of the bridge, with LF line endings only. */
export function renderSkill(version: string = BRIDGE_VERSION): string {
  const template = readFileSync(new URL("./SKILL.md", import.meta.url), "utf8");
  return template.replace(/\r\n?/g, "\n").replaceAll("{{version}}", version);
}

/** The Codex policy file for this version of the bridge, with LF line endings only. */
export function renderOpenaiYaml(version: string = BRIDGE_VERSION): string {
  const template = readFileSync(new URL("./openai.yaml", import.meta.url), "utf8");
  return template.replace(/\r\n?/g, "\n").replaceAll("{{version}}", version);
}

type Env = Record<string, string | undefined>;

/** A harness that gets a link: its name and where its configuration directory is. More rows can be added. */
interface HarnessTarget {
  readonly name: string;
  readonly configDir: (env: Env, home: string) => string;
}

export const HARNESS_TARGETS: readonly HarnessTarget[] = [
  { name: "Claude Code", configDir: (env, home) => nonEmpty(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude") },
];

/** Where a pre-release bridge linked the skill for Codex; install leaves it, uninstall removes a bridge-owned one. */
function legacyCodexLink(env: Env, home: string): string {
  return join(nonEmpty(env.CODEX_HOME) ?? join(home, ".codex"), "skills", SKILL_NAME);
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

export type ActionKind = "write" | "update" | "link" | "current" | "skip" | "remove";

export interface SkillAction {
  readonly kind: ActionKind;
  readonly path: string;
  /** For a link, the directory it points at. */
  readonly target?: string;
  /** For a skip, why. */
  readonly reason?: string;
  /** Whether this is the skill's own file (as opposed to a link or its directory). */
  readonly main?: boolean;
}

export interface SkillIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly isTerminal: boolean;
  readonly ask: (question: string) => Promise<string>;
}

interface Args {
  yes: boolean;
  uninstall: boolean;
  json: boolean;
  help: boolean;
}

class SkillUsageError extends Error {}

export function parseSkillArgs(argv: readonly string[]): Args {
  const out: Args = { yes: false, uninstall: false, json: false, help: false };
  for (const arg of argv) {
    switch (arg) {
      case "--yes":
      case "-y":
        out.yes = true;
        break;
      case "--uninstall":
        out.uninstall = true;
        break;
      case "--json":
        out.json = true;
        break;
      case "--help":
      case "-h":
        out.help = true;
        break;
      default:
        throw new SkillUsageError(`${arg.startsWith("-") ? "Unknown argument" : "Unexpected argument"} ${JSON.stringify(arg)}`);
    }
  }
  return out;
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `path` is a symbolic link that points at `dir` (a relative target is read from the link's directory). */
function linksTo(path: string, dir: string): boolean {
  try {
    return resolve(dirname(path), readlinkSync(path)) === dir;
  } catch {
    return false;
  }
}

const NOT_OURS = "exists and was not written by paseo-acp-bridge";

export interface SkillPaths {
  readonly dir: string;
  readonly file: string;
  readonly yaml: string;
  readonly legacyLinks: readonly string[];
  readonly links: readonly { readonly harness: string; readonly path: string }[];
}

export function skillPaths(env: Env): SkillPaths {
  const home = nonEmpty(env.HOME) ?? homedir();
  const dir = join(home, ".agents", "skills", SKILL_NAME);
  const links = HARNESS_TARGETS.flatMap((harness) => {
    const config = harness.configDir(env, home);
    return isDirectory(config) ? [{ harness: harness.name, path: join(config, "skills", SKILL_NAME) }] : [];
  });
  return { dir, file: join(dir, "SKILL.md"), yaml: join(dir, "agents", "openai.yaml"), legacyLinks: [legacyCodexLink(env, home)], links };
}

/** Whether the file at `path` is a regular file holding the bridge's marker. */
function isOurFile(path: string, marker: string = SKILL_MARKER): boolean {
  const stat = lstatOrNull(path);
  if (stat === null || !stat.isFile()) return false;
  try {
    return readFileSync(path, "utf8").includes(marker);
  } catch {
    return false;
  }
}

/** The actions an install would take, without changing anything. */
export function planInstall(paths: SkillPaths, text: string, yamlText: string = renderOpenaiYaml()): SkillAction[] {
  const actions: SkillAction[] = [];
  const dirStat = lstatOrNull(paths.dir);
  const fileStat = lstatOrNull(paths.file);
  let mainOk = true;
  if (dirStat !== null && !dirStat.isDirectory()) {
    actions.push({ kind: "skip", path: paths.dir, reason: NOT_OURS, main: true });
    mainOk = false;
  } else if (fileStat === null) {
    actions.push({ kind: "write", path: paths.file, main: true });
  } else if (!isOurFile(paths.file)) {
    actions.push({ kind: "skip", path: paths.file, reason: NOT_OURS, main: true });
    mainOk = false;
  } else {
    actions.push({ kind: readFileSync(paths.file, "utf8") === text ? "current" : "update", path: paths.file, main: true });
  }
  const agentsDir = dirname(paths.yaml);
  const agentsStat = lstatOrNull(agentsDir);
  const yamlStat = lstatOrNull(paths.yaml);
  if (!mainOk) {
    actions.push({ kind: "skip", path: paths.yaml, reason: "not written because the skill's own file was not written by paseo-acp-bridge" });
  } else if (agentsStat !== null && !agentsStat.isDirectory()) {
    actions.push({ kind: "skip", path: agentsDir, reason: NOT_OURS });
  } else if (yamlStat === null) {
    actions.push({ kind: "write", path: paths.yaml });
  } else if (!isOurFile(paths.yaml, YAML_MARKER)) {
    actions.push({ kind: "skip", path: paths.yaml, reason: NOT_OURS });
  } else {
    actions.push({ kind: readFileSync(paths.yaml, "utf8") === yamlText ? "current" : "update", path: paths.yaml });
  }
  for (const link of paths.links) {
    if (!mainOk) {
      actions.push({ kind: "skip", path: link.path, reason: "not linked because the skill's own file was not written by paseo-acp-bridge" });
    } else if (lstatOrNull(link.path) === null) {
      actions.push({ kind: "link", path: link.path, target: paths.dir });
    } else if (linksTo(link.path, paths.dir)) {
      actions.push({ kind: "current", path: link.path, target: paths.dir });
    } else {
      actions.push({ kind: "skip", path: link.path, reason: NOT_OURS });
    }
  }
  return actions;
}

/** The actions an uninstall would take: only the bridge's own links and file, then the empty directory. */
export function planUninstall(paths: SkillPaths): SkillAction[] {
  const actions: SkillAction[] = [];
  const linkPaths = [...paths.links.map((l) => l.path), ...paths.legacyLinks.filter((p) => !paths.links.some((l) => l.path === p))];
  for (const path of linkPaths) {
    if (lstatOrNull(path) === null) continue;
    actions.push(linksTo(path, paths.dir) ? { kind: "remove", path, target: paths.dir } : { kind: "skip", path, reason: NOT_OURS });
  }
  if (lstatOrNull(paths.yaml) !== null) {
    actions.push(isOurFile(paths.yaml, YAML_MARKER) ? { kind: "remove", path: paths.yaml } : { kind: "skip", path: paths.yaml, reason: NOT_OURS });
  }
  if (lstatOrNull(paths.file) !== null) {
    actions.push(isOurFile(paths.file) ? { kind: "remove", path: paths.file, main: true } : { kind: "skip", path: paths.file, reason: NOT_OURS, main: true });
  }
  return actions;
}

function apply(actions: readonly SkillAction[], paths: SkillPaths, text: string, yamlText: string, uninstall: boolean): void {
  for (const action of actions) {
    if (action.kind === "write" || action.kind === "update") {
      mkdirSync(dirname(action.path), { recursive: true });
      writeFileSync(action.path, action.path === paths.yaml ? yamlText : text, { mode: 0o644 });
    } else if (action.kind === "link") {
      mkdirSync(dirname(action.path), { recursive: true });
      symlinkSync(paths.dir, action.path, "dir");
    } else if (action.kind === "remove") {
      rmSync(action.path);
    }
  }
  if (uninstall && actions.some((a) => a.kind === "remove" && (a.main === true || a.path === paths.yaml))) {
    // The `agents` and skill directories go only when nothing else is in them; `skills` directories are never removed.
    const agentsDir = dirname(paths.yaml);
    if (lstatOrNull(agentsDir)?.isDirectory() === true && readdirSync(agentsDir).length === 0) rmdirSync(agentsDir);
    if (lstatOrNull(paths.dir)?.isDirectory() === true && readdirSync(paths.dir).length === 0) rmdirSync(paths.dir);
  }
}

function describe(action: SkillAction): string {
  switch (action.kind) {
    case "write":
    case "update":
    case "remove":
      return `${action.kind}: ${action.path}`;
    case "link":
      return `link: ${action.path} -> ${action.target}`;
    case "current":
      return `current: ${action.path}`;
    case "skip":
      return `skip: ${action.path} ${action.reason}`;
  }
}

const CHANGING: readonly ActionKind[] = ["write", "update", "link", "remove"];

/** Runs the command; resolves with the exit status. */
export async function runInstallSkillCommand(argv: readonly string[], io: SkillIo, env: Env = process.env): Promise<number> {
  let args: Args;
  try {
    args = parseSkillArgs(argv);
  } catch (error) {
    if (error instanceof SkillUsageError) {
      io.stderr(`paseo-acp-bridge: ${error.message}\n\n${INSTALL_SKILL_USAGE}`);
      return 2;
    }
    throw error;
  }
  if (args.help) {
    io.stdout(INSTALL_SKILL_USAGE);
    return 0;
  }
  const paths = skillPaths(env);
  const text = renderSkill();
  const yamlText = renderOpenaiYaml();
  const actions = args.uninstall ? planUninstall(paths) : planInstall(paths, text, yamlText);
  const pending = actions.some((a) => CHANGING.includes(a.kind));
  const mainSkipped = !args.uninstall && actions.some((a) => a.main === true && a.kind === "skip");
  const status = mainSkipped ? 1 : 0;
  const finish = (applied: boolean, code: number, note?: string): number => {
    if (args.json) {
      io.stdout(`${JSON.stringify({ action: args.uninstall ? "uninstall" : "install", actions, applied, exitStatus: code })}\n`);
    } else if (note !== undefined) {
      io.stdout(`${note}\n`);
    }
    return code;
  };
  // The listing goes to stdout, or to stderr with `--json` so the object stays alone on stdout.
  const list = (line: string): void => (args.json ? io.stderr(line) : io.stdout(line));

  if (!pending) {
    if (!args.json) {
      for (const action of actions) io.stdout(`${describe(action)}\n`);
    }
    const note = args.uninstall ? (actions.length === 0 ? "The move-to-paseo skill is not installed; nothing to remove." : "Nothing to remove.") : mainSkipped ? undefined : "The move-to-paseo skill is already installed and current.";
    return finish(false, status, note);
  }

  // No terminal and no --yes: refuse before changing anything.
  if (!args.yes && !io.isTerminal) {
    io.stderr(`paseo-acp-bridge: Cannot ask for confirmation because the input is not a terminal; run the command in a terminal, or add \`--yes\` to ${args.uninstall ? "remove" : "install"} the skill without asking\n`);
    return 1;
  }
  for (const action of actions) list(`${describe(action)}\n`);
  if (!args.yes) {
    const answer = (await io.ask(args.uninstall ? "Remove the move-to-paseo skill? [y/N] " : "Install the move-to-paseo skill? [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.stderr(`paseo-acp-bridge: Not ${args.uninstall ? "removed" : "installed"}\n`);
      return finish(false, 1);
    }
  }
  try {
    apply(actions, paths, text, yamlText, args.uninstall);
  } catch (error) {
    io.stderr(`paseo-acp-bridge: ${error instanceof Error ? error.message : String(error)}\n`);
    return finish(false, 1);
  }
  return finish(true, status, args.uninstall ? "Removed the move-to-paseo skill." : mainSkipped ? undefined : "Installed the move-to-paseo skill.");
}
