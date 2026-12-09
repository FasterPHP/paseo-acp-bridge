// The published package (bridge-install, "Published package" and "Launcher"): the bridge packed with
// `bun pm pack`, its file list, a global install into a scratch prefix and a run through `bunx`
// from the tarball. Nothing is installed into the user's own Bun or npm prefixes, and no registry
// package named paseo-acp-bridge is fetched: both installs name the local tarball. The
// dependencies come from the registry, so these tests need network access to it (about a second).
import { beforeAll, describe, expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { BRIDGE_VERSION, CLIENT_VERSION } from "../src/version.ts";
import { tempDir } from "./bridge-process.ts";

const root = resolve(import.meta.dir, "..");
const bun = process.execPath;

interface Ran {
  status: number;
  stdout: string;
  stderr: string;
}

async function run(cmd: string[], cwd: string, env: Record<string, string>): Promise<Ran> {
  const child = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { status, stdout, stderr };
}

/** A scratch environment: Bun's install prefix, cache and temporary files all inside one directory. */
function scratchEnv(dir: string): Record<string, string> {
  // The rest of the environment stays (a sandbox or CI proxy for the registry).
  const inherited = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return {
    ...inherited,
    PATH: `${dirname(bun)}:/usr/bin:/bin`,
    HOME: join(dir, "home"),
    BUN_INSTALL: join(dir, "bun"),
    BUN_TMPDIR: join(dir, "tmp"),
    BUN_INSTALL_CACHE_DIR: join(dir, "cache"),
    TMPDIR: join(dir, "tmp"),
  };
}

const scratch = tempDir("package");
const env = scratchEnv(scratch);
let tarball = "";
let files: string[] = [];
let setupError = "";

beforeAll(async () => {
  const { mkdirSync } = await import("node:fs");
  for (const sub of ["home", "tmp", "pack", "work"]) mkdirSync(join(scratch, sub), { recursive: true });
  const packed = await run([bun, "pm", "pack", "--destination", join(scratch, "pack")], root, env);
  if (packed.status !== 0) {
    setupError = `bun pm pack failed: ${packed.stderr}`;
    return;
  }
  tarball = join(scratch, "pack", `paseo-acp-bridge-${BRIDGE_VERSION}.tgz`);
  const listed = await run(["tar", "-tzf", tarball], root, env);
  files = listed.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.replace(/^package\//, ""));
}, 60_000);

describe("package", () => {
  test("Tarball contents: the launcher, the sources and the documents, and no tests, scripts or private paths", () => {
    expect(setupError).toBe("");
    for (const wanted of ["bin/paseo-acp-bridge", "src/main.ts", "src/version.ts", "src/skill/SKILL.md", "src/skill/openai.yaml", "README.md", "CHANGELOG.md", "LICENSE", "NOTICE", "package.json"]) {
      expect(files).toContain(wanted);
    }
    expect(files.filter((file) => file.startsWith("test/") || file.startsWith("scripts/") || file.startsWith(".") || file.startsWith("openspec"))).toEqual([]);
    expect(files.filter((file) => !/^(bin|src)\//.test(file) && !/^(README\.md|CHANGELOG\.md|LICENSE|NOTICE|package\.json)$/.test(file))).toEqual([]);
    expect(files.some((file) => file.includes("/home/") || file.includes(".claude"))).toBe(false);
  });

  test("Tarball contents: package.json names the repository, keeps the dependencies exact and holds no private path", async () => {
    const extracted = join(scratch, "extract");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(extracted, { recursive: true });
    expect((await run(["tar", "-xzf", tarball, "-C", extracted], root, env)).status).toBe(0);
    const text = await Bun.file(join(extracted, "package", "package.json")).text();
    const pkg = JSON.parse(text);
    expect(pkg.name).toBe("paseo-acp-bridge");
    expect(pkg.repository.url).toContain("github.com/FasterPHP/paseo-acp-bridge");
    expect(pkg.license).toBe("Apache-2.0");
    for (const version of Object.values(pkg.dependencies) as string[]) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(text).not.toMatch(/\/home\/|\.claude|Projects\//);
  });

  test("From a global install: the linked command runs --version", async () => {
    const install = await run([bun, "add", "-g", tarball], scratch, env);
    expect(install.stderr + install.stdout).not.toMatch(/error:/);
    expect(install.status).toBe(0);
    const command = join(scratch, "bun", "bin", "paseo-acp-bridge");
    const { lstatSync } = await import("node:fs");
    expect(lstatSync(command).isSymbolicLink()).toBe(true);
    const ran = await run([command, "--version"], scratch, env);
    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
    expect(ran.stdout.trim()).toBe(`paseo-acp-bridge ${BRIDGE_VERSION} (@getpaseo/client ${CLIENT_VERSION})`);
  }, 120_000);

  test("Used through bunx: --help lists the options and the import subcommand", async () => {
    const work = join(scratch, "work");
    const ran = await run([bun, "x", "--package", tarball, "paseo-acp-bridge", "--help"], work, env);
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain("--provider");
    expect(ran.stdout).toContain("import <session id>");
  }, 120_000);
});
