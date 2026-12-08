// The installed command (bridge-install): `scripts/install-cli.ts` into a temporary directory, the
// stub it writes, `--version` and `--help` without a daemon.
import { describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isOwnStub, main as install, MARKER } from "../scripts/install-cli.ts";
import { BRIDGE_VERSION } from "../src/version.ts";
import { tempDir } from "./bridge-process.ts";
import { bound } from "./timing.ts";

const root = resolve(import.meta.dir, "..");
const installedClient = JSON.parse(readFileSync(join(root, "node_modules", "@getpaseo", "client", "package.json"), "utf8")).version as string;

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) } };
}

/** The environment for running the stub: Bun's directory on the PATH, a temporary HOME. */
function runEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tempDir("home"), ...extra };
}

describe("install-cli", () => {
  test("Install and run: a regular file, mode 0755, with the marker, whose --version prints the version", async () => {
    const dir = tempDir("bin");
    const { io: sink, err } = io();
    const code = await install(["--dir", dir], sink, { HOME: tempDir("home"), PATH: dir });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const file = join(dir, "paseo-acp-bridge");
    const stat = lstatSync(file);
    expect(stat.isFile()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.mode & 0o777).toBe(0o755);
    const text = readFileSync(file, "utf8");
    expect(text.split("\n")[1]).toBe(MARKER);
    expect(text).toContain(root);
    expect(isOwnStub(text)).toBe(true);
    const run = Bun.spawnSync([file, "--version"], { env: runEnv() });
    expect(run.stderr.toString()).toBe("");
    expect(run.stdout.toString()).toBe(`paseo-acp-bridge ${BRIDGE_VERSION} (@getpaseo/client ${installedClient})\n`);
    expect(run.exitCode).toBe(0);
  });

  test("Someone else's file: unchanged without --force, with a reason and a non-zero status; --force replaces it", async () => {
    const dir = tempDir("bin");
    const file = join(dir, "paseo-acp-bridge");
    writeFileSync(file, "#!/bin/sh\necho mine\n");
    chmodSync(file, 0o755);
    const { io: sink, err } = io();
    expect(await install(["--dir", dir], sink, { HOME: tempDir("home") })).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(err.join("")).toContain("was not written by install-cli");
    expect(await install(["--dir", dir, "--force"], io().io, { HOME: tempDir("home") })).toBe(0);
    expect(isOwnStub(readFileSync(file, "utf8"))).toBe(true);
  });

  test("an own stub is replaced without --force, and --uninstall removes only an own stub", async () => {
    const dir = tempDir("bin");
    const env = { HOME: tempDir("home") };
    expect(await install(["--dir", dir], io().io, env)).toBe(0);
    expect(await install(["--dir", dir], io().io, env)).toBe(0);
    const file = join(dir, "paseo-acp-bridge");
    expect(await install(["--dir", dir, "--uninstall"], io().io, env)).toBe(0);
    expect(lstatSyncOrNull(file)).toBeNull();
    writeFileSync(file, "not ours\n");
    const { io: sink, err } = io();
    expect(await install(["--dir", dir, "--uninstall"], sink, env)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("not ours\n");
    expect(err.join("")).toContain("leaving it alone");
  });

  test("a directory not on the PATH is warned about, the install still succeeds", async () => {
    const dir = tempDir("bin");
    const { io: sink, err } = io();
    expect(await install(["--dir", dir], sink, { HOME: tempDir("home"), PATH: "/usr/bin" })).toBe(0);
    expect(err.join("")).toContain("is not on your PATH");
    const quiet = io();
    expect(await install(["--dir", dir], quiet.io, { HOME: tempDir("home"), PATH: `/usr/bin:${dir}` })).toBe(0);
    expect(quiet.err).toEqual([]);
  });

  test("the default directory is ~/.local/bin under HOME (a temporary one here)", async () => {
    const home = tempDir("home");
    expect(await install([], io().io, { HOME: home, PATH: join(home, ".local/bin") })).toBe(0);
    expect(isOwnStub(readFileSync(join(home, ".local/bin/paseo-acp-bridge"), "utf8"))).toBe(true);
  });

  test("the stub with the checkout moved says so and exits 127", async () => {
    const dir = tempDir("bin");
    await install(["--dir", dir], io().io, { HOME: tempDir("home") });
    const run = Bun.spawnSync([join(dir, "paseo-acp-bridge"), "--version"], { env: runEnv({ PASEO_ACP_BRIDGE_ROOT: join(tempDir("nowhere"), "gone") }) });
    expect(run.exitCode).toBe(127);
    expect(run.stderr.toString()).toContain("rerun 'bun run install-cli'");
  });

  test("an unknown option is a usage error", async () => {
    const { io: sink, err } = io();
    expect(await install(["--nope"], sink, { HOME: tempDir("home") })).toBe(2);
    expect(err.join("")).toContain("unknown argument --nope");
  });
});

function lstatSyncOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

describe("--version and --help", () => {
  test("Version without a daemon: printed at once, exit 0, no daemon asked (an unreachable home, no connection)", () => {
    const started = Date.now();
    const run = Bun.spawnSync([process.execPath, join(root, "src/main.ts"), "--version"], { env: { ...runEnv(), PASEO_HOME: tempDir("no-daemon") } });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toBe(`paseo-acp-bridge ${BRIDGE_VERSION} (@getpaseo/client ${installedClient})\n`);
    expect(Date.now() - started).toBeLessThan(bound(2000));
  });

  test("--help lists the options and the import subcommand and exits 0", () => {
    const run = Bun.spawnSync([process.execPath, join(root, "src/main.ts"), "--help"], { env: { ...runEnv(), PASEO_HOME: tempDir("no-daemon") } });
    expect(run.exitCode).toBe(0);
    const text = run.stdout.toString();
    for (const option of ["--provider", "--host", "--home", "--workspace", "--debug", "--version"]) expect(text).toContain(option);
    expect(text).toContain("import <session id> | --current | --latest --provider <p> [--cwd <dir>] [--new-workspace | --workspace <name>] [--yes] [--json]");
  });
});

describe("Launcher", () => {
  test("No Bun: with no bun on the PATH and none in ~/.bun/bin the launcher exits 127 and names Bun", () => {
    const tools = tempDir("tools");
    for (const name of ["dirname", "readlink"]) symlinkSync(Bun.which(name)!, join(tools, name));
    const run = Bun.spawnSync(["/bin/sh", join(root, "bin/paseo-acp-bridge"), "--version"], { env: { PATH: tools, HOME: tempDir("home") } });
    expect(run.exitCode).toBe(127);
    expect(run.stderr.toString()).toContain("bun was not found");
  });
});
