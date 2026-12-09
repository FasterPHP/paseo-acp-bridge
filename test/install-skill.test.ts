// The skill and `install-skill`: rendering, the listing and question, ownership, upgrade and
// removal, against temporary homes only (never the real `~/.agents`, `~/.claude` or `~/.codex`).
import { describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/main.ts";
import { renderOpenaiYaml, renderSkill, runInstallSkillCommand, SKILL_MARKER, YAML_MARKER, type SkillIo } from "../src/skill/install.ts";
import { BRIDGE_VERSION } from "../src/version.ts";
import { tempDir } from "./bridge-process.ts";

function home(harnesses: readonly (".claude" | ".codex")[] = [".claude", ".codex"]): string {
  const dir = tempDir("skill-home");
  for (const name of harnesses) mkdirSync(join(dir, name), { recursive: true });
  return dir;
}

const envOf = (dir: string, extra: Record<string, string> = {}) => ({ HOME: dir, ...extra });

function terminal(answer: string | null) {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const io: SkillIo = {
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    isTerminal: answer !== null,
    ask: async (q) => {
      questions.push(q);
      return answer ?? "";
    },
  };
  return { io, out, err, questions };
}

async function run(argv: string[], dir: string, answer: string | null = null, extra: Record<string, string> = {}) {
  const t = terminal(answer);
  const status = await runInstallSkillCommand(argv, t.io, envOf(dir, extra));
  return { status, out: t.out.join(""), err: t.err.join(""), questions: t.questions };
}

const skillDir = (dir: string) => join(dir, ".agents", "skills", "move-to-paseo");
const skillFile = (dir: string) => join(skillDir(dir), "SKILL.md");
const yamlFile = (dir: string) => join(skillDir(dir), "agents", "openai.yaml");
const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

describe("the skill text", () => {
  test("Skill frontmatter: names move-to-paseo, disables model invocation, and the marker holds the version", () => {
    const text = renderSkill();
    const front = text.split("---\n")[1]!;
    expect(front).toContain("name: move-to-paseo\n");
    expect(front).toContain("disable-model-invocation: true\n");
    expect(front).toMatch(/description: Move this session to Paseo/);
    expect(text).toContain(`${SKILL_MARKER} ${BRIDGE_VERSION}.`);
    expect(text).not.toContain("{{version}}");
    expect(renderSkill("9.9.9")).toContain(`${SKILL_MARKER} 9.9.9.`);
  });

  test("Skill text: the command, the install lines and the README address; --yes only in the prohibition", () => {
    const text = renderSkill();
    expect(text).toContain("paseo-acp-bridge import --current --provider <provider>");
    expect(text).toContain("npm install -g paseo-acp-bridge");
    expect(text).toContain("https://github.com/FasterPHP/paseo-acp-bridge#readme");
    const yes = text.split("\n").filter((line) => line.includes("--yes"));
    expect(yes.length).toBe(1);
    expect(yes[0]).toContain("never add a session ID, `--latest` or `--yes`");
  });

  test("openai.yaml: the user-only policy and a marker holding the version", () => {
    const text = renderOpenaiYaml();
    expect(text).toContain("policy:\n  allow_implicit_invocation: false\n");
    expect(text).toContain(`${YAML_MARKER} ${BRIDGE_VERSION}.`);
    expect(text).not.toContain("{{version}}");
    expect(text).not.toContain("\r");
  });

  test("rendering has LF line endings only", () => {
    expect(renderSkill()).not.toContain("\r");
  });
});

describe("install-skill", () => {
  test("Fresh install: SKILL.md, openai.yaml, a Claude Code link, nothing under .codex, exit 0", async () => {
    const dir = home();
    const r = await run(["--yes"], dir);
    expect(r.status).toBe(0);
    expect(readFileSync(skillFile(dir), "utf8")).toBe(renderSkill());
    expect(readFileSync(skillFile(dir), "utf8")).toContain(SKILL_MARKER);
    expect(readFileSync(yamlFile(dir), "utf8")).toBe(renderOpenaiYaml());
    expect(readFileSync(yamlFile(dir), "utf8")).toContain("allow_implicit_invocation: false");
    const link = join(dir, ".claude", "skills", "move-to-paseo");
    expect(isLink(link)).toBe(true);
    expect(readlinkSync(link)).toBe(skillDir(dir));
    expect(readdirSync(join(dir, ".codex"))).toEqual([]);
    expect(r.out).toContain(`write: ${skillFile(dir)}`);
    expect(r.out).toContain(`write: ${yamlFile(dir)}`);
    expect(r.out).toContain(`link: ${link} -> ${skillDir(dir)}`);
    expect(r.questions).toEqual([]);
  });

  test("Harness not present: no .claude directory is created, the skill is still written", async () => {
    const dir = home([]);
    const r = await run(["--yes"], dir);
    expect(r.status).toBe(0);
    expect(existsSync(join(dir, ".claude"))).toBe(false);
    expect(existsSync(skillFile(dir))).toBe(true);
    expect(existsSync(yamlFile(dir))).toBe(true);
  });

  test("CLAUDE_CONFIG_DIR is honoured; CODEX_HOME gets nothing", async () => {
    const dir = home([]);
    const claude = tempDir("claude-cfg");
    const codex = tempDir("codex-cfg");
    const r = await run(["--yes"], dir, null, { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex });
    expect(r.status).toBe(0);
    expect(isLink(join(claude, "skills", "move-to-paseo"))).toBe(true);
    expect(readdirSync(codex)).toEqual([]);
    expect(existsSync(join(dir, ".claude"))).toBe(false);
    expect(existsSync(join(dir, ".codex"))).toBe(false);
  });

  test("with no harness configuration directory only the file is written", async () => {
    const dir = home([]);
    expect((await run(["--yes"], dir)).status).toBe(0);
    expect(readdirSync(dir)).toEqual([".agents"]);
    expect(existsSync(yamlFile(dir))).toBe(true);
  });

  test("The listing and the question come before any change; yes installs, anything else changes nothing", async () => {
    const dir = home();
    const declined = await run([], dir, "n");
    expect(declined.status).toBe(1);
    expect(declined.questions).toEqual(["Install the move-to-paseo skill? [y/N] "]);
    expect(declined.out).toContain(`write: ${skillFile(dir)}`);
    expect(existsSync(join(dir, ".agents"))).toBe(false);
    expect(existsSync(join(dir, ".claude", "skills"))).toBe(false);

    const accepted = await run([], dir, "y");
    expect(accepted.status).toBe(0);
    expect(existsSync(skillFile(dir))).toBe(true);
  });

  test("No terminal: nothing is written, the message says to confirm with --yes, exit 1", async () => {
    const dir = home();
    const r = await run([], dir, null);
    expect(r.status).toBe(1);
    expect(r.err).toContain("`--yes`");
    expect(existsSync(join(dir, ".agents"))).toBe(false);
    expect(existsSync(join(dir, ".claude", "skills"))).toBe(false);
  });

  test("Foreign skill of the same name: unchanged, reported, exit 1; no yaml or links are made", async () => {
    const dir = home();
    mkdirSync(skillDir(dir), { recursive: true });
    writeFileSync(skillFile(dir), "my own skill\n");
    const r = await run(["--yes"], dir);
    expect(r.status).toBe(1);
    expect(readFileSync(skillFile(dir), "utf8")).toBe("my own skill\n");
    expect(r.out).toContain(`skip: ${skillFile(dir)} exists and was not written by paseo-acp-bridge`);
    expect(existsSync(join(dir, ".claude", "skills"))).toBe(false);
    expect(existsSync(yamlFile(dir))).toBe(false);
  });

  test("A foreign openai.yaml is kept and reported, and does not make the exit status 1", async () => {
    const dir = home();
    mkdirSync(join(skillDir(dir), "agents"), { recursive: true });
    writeFileSync(yamlFile(dir), "mine: true\n");
    const r = await run(["--yes"], dir);
    expect(r.status).toBe(0);
    expect(readFileSync(yamlFile(dir), "utf8")).toBe("mine: true\n");
    expect(r.out).toContain(`skip: ${yamlFile(dir)} exists and was not written by paseo-acp-bridge`);
    expect(existsSync(skillFile(dir))).toBe(true);
    const un = await run(["--uninstall", "--yes"], dir);
    expect(un.status).toBe(0);
    expect(readFileSync(yamlFile(dir), "utf8")).toBe("mine: true\n");
    expect(existsSync(skillFile(dir))).toBe(false);
  });

  test("A foreign directory at the Claude Code path is skipped while the rest proceeds", async () => {
    const dir = home();
    const claude = join(dir, ".claude", "skills", "move-to-paseo");
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, "SKILL.md"), "theirs\n");
    const r = await run(["--yes"], dir);
    expect(r.status).toBe(0);
    expect(readFileSync(join(claude, "SKILL.md"), "utf8")).toBe("theirs\n");
    expect(r.out).toContain(`skip: ${claude} exists and was not written by paseo-acp-bridge`);
    expect(existsSync(skillFile(dir))).toBe(true);
  });

  test("A dangling foreign link at a target is left alone", async () => {
    const dir = home([".claude"]);
    mkdirSync(join(dir, ".claude", "skills"), { recursive: true });
    const link = join(dir, ".claude", "skills", "move-to-paseo");
    symlinkSync(join(dir, "does-not-exist"), link, "dir");
    const r = await run(["--yes"], dir);
    expect(r.status).toBe(0);
    expect(readlinkSync(link)).toBe(join(dir, "does-not-exist"));
    expect(r.out).toContain(`skip: ${link}`);
    expect((await run(["--uninstall", "--yes"], dir)).status).toBe(0);
    expect(readlinkSync(link)).toBe(join(dir, "does-not-exist"));
  });

  test("Upgrade: the bridge's own older file is rewritten and reported updated; a re-run is already current", async () => {
    const dir = home();
    mkdirSync(skillDir(dir), { recursive: true });
    mkdirSync(join(skillDir(dir), "agents"), { recursive: true });
    writeFileSync(skillFile(dir), renderSkill("0.0.1"));
    writeFileSync(yamlFile(dir), renderOpenaiYaml("0.0.1"));
    const r = await run(["--yes"], dir);
    expect(r.status).toBe(0);
    expect(r.out).toContain(`update: ${skillFile(dir)}`);
    expect(r.out).toContain(`update: ${yamlFile(dir)}`);
    expect(readFileSync(skillFile(dir), "utf8")).toBe(renderSkill());
    expect(readFileSync(yamlFile(dir), "utf8")).toBe(renderOpenaiYaml());
    const again = await run([], dir, null);
    expect(again.status).toBe(0);
    expect(again.out).toContain("already installed and current");
    expect(again.out).not.toContain("update:");
  });

  test("--json prints the actions and the outcome as one object", async () => {
    const dir = home([".claude"]);
    const r = await run(["--yes", "--json"], dir);
    const parsed = JSON.parse(r.out);
    expect(parsed.action).toBe("install");
    expect(parsed.applied).toBe(true);
    expect(parsed.exitStatus).toBe(0);
    expect(parsed.actions.map((a: { kind: string }) => a.kind)).toEqual(["write", "write", "link"]);
  });

  test("an unknown argument is a usage error", async () => {
    const r = await run(["--nope"], home());
    expect(r.status).toBe(2);
  });
});

describe("install-skill --uninstall", () => {
  test("Uninstall keeps foreign files: the bridge's file, links and empty directory go, nothing else", async () => {
    const dir = home();
    await run(["--yes"], dir);
    mkdirSync(join(dir, ".claude", "skills", "other"), { recursive: true });
    writeFileSync(join(dir, ".claude", "skills", "other", "SKILL.md"), "other\n");
    const r = await run(["--uninstall", "--yes"], dir);
    expect(r.status).toBe(0);
    expect(existsSync(skillDir(dir))).toBe(false);
    expect(existsSync(join(dir, ".agents", "skills"))).toBe(true);
    expect(lstatSync(join(dir, ".claude", "skills", "move-to-paseo"), { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(join(skillDir(dir), "agents"))).toBe(false);
    expect(readFileSync(join(dir, ".claude", "skills", "other", "SKILL.md"), "utf8")).toBe("other\n");
  });

  test("Uninstall removes a bridge-owned Codex link from a pre-release build, and leaves a foreign one", async () => {
    const dir = home();
    await run(["--yes"], dir);
    mkdirSync(join(dir, ".codex", "skills"), { recursive: true });
    const old = join(dir, ".codex", "skills", "move-to-paseo");
    symlinkSync(skillDir(dir), old, "dir");
    const r = await run(["--uninstall", "--yes"], dir);
    expect(r.status).toBe(0);
    expect(lstatSync(old, { throwIfNoEntry: false })).toBeUndefined();
    await run(["--yes"], dir);
    const other = tempDir("elsewhere");
    symlinkSync(other, old, "dir");
    expect((await run(["--uninstall", "--yes"], dir)).status).toBe(0);
    expect(readlinkSync(old)).toBe(other);
  });

  test("asks its own question, and a foreign file or extra file in the directory stays", async () => {
    const dir = home([".claude"]);
    await run(["--yes"], dir);
    writeFileSync(join(skillDir(dir), "notes.txt"), "mine\n");
    const declined = await run(["--uninstall"], dir, "n");
    expect(declined.questions).toEqual(["Remove the move-to-paseo skill? [y/N] "]);
    expect(declined.status).toBe(1);
    expect(existsSync(skillFile(dir))).toBe(true);
    expect((await run(["--uninstall"], dir, "y")).status).toBe(0);
    expect(existsSync(skillFile(dir))).toBe(false);
    expect(existsSync(yamlFile(dir))).toBe(false);
    expect(readFileSync(join(skillDir(dir), "notes.txt"), "utf8")).toBe("mine\n");
  });

  test("a foreign skill file is never removed", async () => {
    const dir = home([]);
    mkdirSync(skillDir(dir), { recursive: true });
    writeFileSync(skillFile(dir), "theirs\n");
    const r = await run(["--uninstall", "--yes"], dir);
    expect(r.status).toBe(0);
    expect(r.out).toContain("skip:");
    expect(readFileSync(skillFile(dir), "utf8")).toBe("theirs\n");
  });

  test("nothing installed: nothing to remove, no question", async () => {
    const r = await run(["--uninstall"], home(), null);
    expect(r.status).toBe(0);
    expect(r.out).toContain("nothing to remove");
  });

  test("no terminal and no --yes refuses", async () => {
    const dir = home();
    await run(["--yes"], dir);
    const r = await run(["--uninstall"], dir, null);
    expect(r.status).toBe(1);
    expect(existsSync(skillFile(dir))).toBe(true);
  });
});

describe("help", () => {
  test("Subcommands in help: --help names import and install-skill, exit 0", async () => {
    const chunks: string[] = [];
    const original = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    let status: number;
    try {
      status = await main({ argv: ["--help"], env: { HOME: tempDir("help-home") } });
    } finally {
      process.stdout.write = original;
    }
    const text = chunks.join("");
    expect(status).toBe(0);
    expect(text).toContain("paseo-acp-bridge import");
    expect(text).toContain("paseo-acp-bridge install-skill");
  });
});
