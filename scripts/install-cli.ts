// `bun run install-cli`: puts an executable `paseo-acp-bridge` on the PATH.
//
// Written again for this bridge after the install method of acp-tui's `install-cli` (a stub that
// points at the checkout, so `git pull` updates the command); no code is shared with it.
//
// What it writes is a small regular file, not a symlink and not a copy of the launcher: a `sh`
// stub that holds this checkout's absolute path and `exec`s the checkout's launcher
// (bin/paseo-acp-bridge). Because the stub only points at the checkout, updating the checkout
// updates the command and nothing needs reinstalling; it is needed again only if the checkout moves.
//
//   bun run install-cli [--dir <path>] [--force]     install (default ~/.local/bin)
//   bun run install-cli --uninstall [--dir <path>]   remove the stub it wrote
//
// It replaces a file only if the file carries its own marker; any other file is kept unless
// `--force`. `--uninstall` removes only a file carrying the marker. PASEO_ACP_BRIDGE_ROOT overrides
// the checkout path when the stub runs. Linux and macOS.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

/** The second line of every stub this script writes; what makes a file "its own". */
export const MARKER = "# paseo-acp-bridge-install-cli: written by `bun run install-cli`; rerun it to repoint, do not edit.";

const LAUNCHER_RELATIVE = "bin/paseo-acp-bridge";
const COMMAND = "paseo-acp-bridge";

export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

export function renderStub(root: string): string {
  return [
    "#!/bin/sh",
    MARKER,
    `root=\${PASEO_ACP_BRIDGE_ROOT:-${shellQuote(root)}}`,
    `launcher=$root/${LAUNCHER_RELATIVE}`,
    `[ -x "$launcher" ] || { echo "paseo-acp-bridge: $launcher was not found (did the checkout move?); rerun 'bun run install-cli' in the checkout" >&2; exit 127; }`,
    `exec "$launcher" "$@"`,
    "",
  ].join("\n");
}

/** Whether the file's first two lines are a stub of this script. */
export function isOwnStub(content: string): boolean {
  const [first, second] = content.split(/\r?\n/, 2);
  return first === "#!/bin/sh" && second === MARKER;
}

interface Parsed {
  dir: string;
  force: boolean;
  uninstall: boolean;
  help: boolean;
}

export function defaultDirectory(env: Record<string, string | undefined>): string {
  return join(env["HOME"] || homedir(), ".local/bin");
}

function parse(argv: readonly string[], dir: string): Parsed {
  const parsed: Parsed = { dir, force: false, uninstall: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--force") parsed.force = true;
    else if (arg === "--uninstall") parsed.uninstall = true;
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--dir") {
      const value = argv[++i];
      if (value === undefined || value === "") throw new Error("--dir needs a directory");
      parsed.dir = resolve(value);
    } else if (arg.startsWith("--dir=")) parsed.dir = resolve(arg.slice("--dir=".length));
    else throw new Error(`unknown argument ${arg}`);
  }
  return parsed;
}

const HELP = `Usage: bun run install-cli [--dir <path>] [--force]
       bun run install-cli --uninstall [--dir <path>]

Installs a \`paseo-acp-bridge\` command (default directory ~/.local/bin) that runs this checkout's
launcher. Run it once: updating the checkout updates the command, and it is needed again only if
the checkout moves. A file it did not write is kept unless --force. --uninstall removes only a
command this script wrote.
`;

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether `dir` is one of the PATH's entries. */
export function onPath(dir: string, pathVariable: string | undefined): boolean {
  const wanted = safeRealpath(dir);
  return (pathVariable ?? "")
    .split(delimiter)
    .filter(Boolean)
    .some((entry) => resolve(entry) === resolve(dir) || safeRealpath(entry) === wanted);
}

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Runs the installer; resolves to the process exit code. */
export async function main(
  argv: readonly string[],
  io: Io = { stdout: (t) => void process.stdout.write(t), stderr: (t) => void process.stderr.write(t) },
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  if (process.platform === "win32") {
    io.stderr("install-cli: Windows is not supported\n");
    return 1;
  }
  let parsed: Parsed;
  try {
    parsed = parse(argv, defaultDirectory(env));
  } catch (error) {
    io.stderr(`install-cli: ${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }
  if (parsed.help) {
    io.stdout(HELP);
    return 0;
  }

  const target = join(parsed.dir, COMMAND);
  const existing = lstatOrNull(target);

  if (parsed.uninstall) {
    if (!existing) {
      io.stdout(`install-cli: nothing to remove: ${target} does not exist\n`);
      return 0;
    }
    if (!existing.isFile() || !isOwnStub(readFileSync(target, "utf8"))) {
      io.stderr(`install-cli: ${target} was not written by install-cli; leaving it alone\n`);
      return 1;
    }
    rmSync(target);
    io.stdout(`install-cli: removed ${target}\n`);
    return 0;
  }

  const root = safeRealpath(resolve(import.meta.dir, ".."));
  const required = join(root, LAUNCHER_RELATIVE);
  if (!existsSync(required)) {
    io.stderr(`install-cli: ${required} does not exist; is this a complete checkout?\n`);
    return 1;
  }

  let foreign = false;
  if (existing) {
    foreign = !existing.isFile() || !isOwnStub(readFileSync(target, "utf8"));
    if (foreign && !parsed.force) {
      io.stderr(
        `install-cli: ${target} exists and was not written by install-cli; leaving it alone.\n` +
          `Run \`bun run install-cli --force\` to replace it, or \`--dir <path>\` to install elsewhere.\n`,
      );
      return 1;
    }
  }

  mkdirSync(parsed.dir, { recursive: true });
  // Write beside the target and rename over it, so a running copy is never half-written and a
  // forced replacement of a symlink replaces the link rather than its destination.
  const temporary = join(dirname(target), `.${COMMAND}.${process.pid}.tmp`);
  writeFileSync(temporary, renderStub(root));
  chmodSync(temporary, 0o755);
  renameSync(temporary, target);

  io.stdout(`install-cli: installed ${target}${foreign ? " (forced)" : ""}, running ${required}\n`);
  if (!onPath(parsed.dir, env["PATH"])) {
    io.stderr(`install-cli: warning: ${parsed.dir} is not on your PATH, so \`${COMMAND}\` will not be found until you add it\n`);
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
