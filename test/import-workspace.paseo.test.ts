// `import --new-workspace` and `import --workspace <name>` against a scratch daemon with the fake
// provider's `--sessions` store: a new workspace in the import folder is distinct from the folder's
// existing one, and a named workspace is joined.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type PaseoConnection } from "../src/paseo-adapter.ts";
import { AcpTestClient } from "./acp-client.ts";
import { BRIDGE_MAIN } from "./bridge-process.ts";
import { daemonTestGate, FAKE_PROVIDER_MAIN, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

describe.skipIf(!gate.enabled)(`import with a workspace choice against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let connection: PaseoConnection;
  let project: string;
  let other: string;
  const sessions: string[] = [];

  beforeAll(async () => {
    const base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "import-ws-"));
    project = join(base, "project");
    other = join(base, "elsewhere");
    mkdirSync(project);
    mkdirSync(other);
    const args = ["--sessions", join(base, "sessions.json")];
    const direct = AcpTestClient.spawn({ command: [process.execPath, FAKE_PROVIDER_MAIN, "--log", join(base, "direct.log"), ...args] });
    try {
      await direct.initialize();
      for (let i = 0; i < 5; i++) {
        const id = (await direct.agent.request("session/new", { cwd: project, mcpServers: [] })).sessionId;
        await direct.agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: `turn ${i}` }] });
        sessions.push(id);
      }
    } finally {
      await direct.close();
    }
    daemon = await startScratchDaemon({ fakeArgs: args });
    connection = await connect({ endpoint: daemon.listen, localCredential: () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim() });
  }, 90_000);

  afterAll(async () => {
    await connection?.close();
    await daemon?.stop();
  }, 60_000);

  function runImport(argv: string[]) {
    const run = Bun.spawnSync([process.execPath, BRIDGE_MAIN, "import", ...argv, "--provider", "fake", "--yes", "--json"], { env: daemon.env(), timeout: 60_000 });
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
  }

  async function workspaceOfAgent(agentId: string): Promise<string | null> {
    return (await connection.api.agents.ref(agentId).refresh())!.agent.workspaceId ?? null;
  }

  const workspacesAt = async (directory: string) => (await connection.api.workspaces.list()).entries.filter((workspace) => workspace.workspaceDirectory === directory);
  const agentOf = (out: string) => (JSON.parse(out) as { sessionId: string }).sessionId;

  test("--new-workspace puts the agent in a workspace made for the folder, distinct from the one that was there", async () => {
    const existing = await connection.api.workspaces.open({ cwd: project });
    expect(await workspacesAt(project)).toHaveLength(1);
    const run = runImport([sessions[0]!, "--cwd", project, "--new-workspace"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    const workspaceId = await workspaceOfAgent(agentOf(run.out));
    expect(workspaceId).not.toBeNull();
    expect(workspaceId).not.toBe(existing.id);
    const here = await workspacesAt(project);
    expect(here).toHaveLength(2);
    expect(here.map((workspace) => workspace.id)).toContain(workspaceId!);
  }, 90_000);

  test("without a flag the agent goes to a workspace that already exists, and none is made", async () => {
    const before = (await workspacesAt(project)).map((workspace) => workspace.id);
    const run = runImport([sessions[1]!, "--cwd", project]);
    expect(run.code).toBe(0);
    expect(before).toContain((await workspaceOfAgent(agentOf(run.out)))!);
    expect(await workspacesAt(project)).toHaveLength(before.length);
  }, 90_000);

  test("--workspace <name> joins a workspace of the folder by its title; one of another folder is refused", async () => {
    const side = await connection.api.workspaces.create({ source: { kind: "directory", path: project }, title: "Side workspace" });
    const named = runImport([sessions[2]!, "--cwd", project, "--workspace", "Side workspace"]);
    expect(named.err).toBe("");
    expect(named.code).toBe(0);
    expect(await workspaceOfAgent(agentOf(named.out))).toBe(side.id);
    await connection.api.workspaces.open({ cwd: other });
    const refused = runImport([sessions[3]!, "--cwd", project, "--workspace", "elsewhere"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`Workspace elsewhere is at ${other}, but the session's directory is ${project}`);
    expect(await workspacesAt(other)).toHaveLength(1);
  }, 90_000);

  test("an unknown or ambiguous --workspace is refused before anything is imported", async () => {
    const unknown = runImport([sessions[4]!, "--cwd", project, "--workspace", "nonesuch"]);
    expect(unknown.code).toBe(1);
    expect(unknown.out).toBe("");
    expect(unknown.err).toContain("has no workspace named or titled nonesuch, or at that path");
    // Two workspaces are named `project` (the folder's own and the new one from the first test).
    const ambiguous = runImport([sessions[4]!, "--cwd", project, "--workspace", "project"]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.out).toBe("");
    expect(ambiguous.err).toContain("has more than one workspace");
    const page = await connection.api.agents.list({ filter: { includeArchived: true }, page: { limit: 200 } });
    expect(page.entries.filter((entry) => JSON.stringify(entry.agent).includes(sessions[4]!))).toHaveLength(0);
  }, 90_000);
});
