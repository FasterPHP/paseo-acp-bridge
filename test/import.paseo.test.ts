// Import against a scratch daemon with the fake provider's `--sessions` store (bridge-import
// "Import command", "Confirmation before an import", "Import outcomes"; protocol-paseo-extensions
// "Import method"): sessions made by running the provider directly, as a harness would, then
// imported through the command and through `_paseo/import`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { client as clientApp, PROTOCOL_VERSION, type SessionNotification } from "@agentclientprotocol/sdk";
import { startBridge } from "../src/agent.ts";
import { Daemon } from "../src/daemon.ts";
import { runImportCommand, withRows, type ImportCommandIo } from "../src/import/index.ts";
import { connect, type PaseoConnection } from "../src/paseo-adapter.ts";
import { createSessionHandler } from "../src/session-handler.ts";
import { selectTarget } from "../src/target.ts";
import { AcpTestClient } from "./acp-client.ts";
import { BRIDGE_MAIN, caught, spawnBridge } from "./bridge-process.ts";
import { daemonTestGate, FAKE_PROVIDER_MAIN, ownerConnection, type ScratchDaemon, startScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

function text(update: SessionNotification): string {
  const content = (update.update as { content?: { type: string; text?: string } }).content;
  return content?.type === "text" ? (content.text ?? "") : "";
}

describe.skipIf(!gate.enabled)(`import against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let connection: PaseoConnection;
  let base: string;
  let project: string;
  const sessions: Record<string, string> = {};

  const fakeLog = (): { pid: number; event: string }[] =>
    existsSync(daemon.fakeLog) ? readFileSync(daemon.fakeLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

  beforeAll(async () => {
    base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "import-"));
    project = join(base, "project");
    mkdirSync(project);
    const args = ["--sessions", join(base, "sessions.json")];
    const direct = AcpTestClient.spawn({ command: [process.execPath, FAKE_PROVIDER_MAIN, "--log", join(base, "direct.log"), ...args] });
    try {
      await direct.initialize();
      // A has two turns; B, C and D one each.
      sessions.A = (await direct.agent.request("session/new", { cwd: project, mcpServers: [] })).sessionId;
      await direct.agent.request("session/prompt", { sessionId: sessions.A, prompt: [{ type: "text", text: "turn one" }] });
      await direct.agent.request("session/prompt", { sessionId: sessions.A, prompt: [{ type: "text", text: "turn two" }] });
      for (const name of ["B", "C", "D"]) {
        sessions[name] = (await direct.agent.request("session/new", { cwd: project, mcpServers: [] })).sessionId;
        await direct.agent.request("session/prompt", { sessionId: sessions[name]!, prompt: [{ type: "text", text: `only turn ${name}` }] });
      }
    } finally {
      await direct.close();
    }
    daemon = await startScratchDaemon({ fakeArgs: args });
    connection = await connect(ownerConnection(daemon.home));
  }, 90_000);

  afterAll(async () => {
    await connection?.close();
    await daemon?.stop();
  }, 60_000);

  function commandIo(answer: string | null) {
    const out: string[] = [];
    const err: string[] = [];
    const io: ImportCommandIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), isTerminal: answer !== null, ask: async () => answer ?? "", cwd: project };
    return { io, out, err };
  }

  async function agentsOf(sessionId: string): Promise<number> {
    const page = await connection.api.agents.list({ filter: { includeArchived: true }, page: { limit: 200 } });
    return page.entries.filter((entry) => JSON.stringify(entry.agent).includes(sessionId)).length;
  }

  test("Imported history: the command with --yes prints the new ID, session/load replays both turns and a further prompt is answered; the import starts no discovery probe", async () => {
    const run = Bun.spawnSync([process.execPath, BRIDGE_MAIN, "import", sessions.A!, "--provider", "fake", "--cwd", project, "--yes", "--json"], { env: daemon.env(), timeout: 60_000 });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const printed = JSON.parse(run.stdout.toString()) as { sessionId: string; check: { state: string; reason?: string } };
    expect(printed.check.state).toBe("unknown");
    expect(printed.check.reason).toContain("cannot tell");
    // One provider process, which loaded the session; nothing created a discovery session (session/new).
    expect(fakeLog().filter((entry) => entry.event === "session/new")).toEqual([]);
    expect(new Set(fakeLog().filter((entry) => entry.event === "session/load").map((entry) => entry.pid)).size).toBe(1);

    const client = spawnBridge(["--provider", "fake"], daemon.env());
    try {
      await client.initialize();
      await client.agent.request("session/load", { sessionId: printed.sessionId, cwd: project, mcpServers: [] });
      const heard = client.updates(printed.sessionId).map(text).join("|");
      expect(heard).toContain("turn one");
      expect(heard).toContain("turn two");
      expect(client.updates(printed.sessionId).filter((u) => u.update.sessionUpdate === "user_message_chunk")).toHaveLength(2);
      const answer = await client.agent.request("session/prompt", { sessionId: printed.sessionId, prompt: [{ type: "text", text: "and more" }] });
      expect(answer.stopReason).toBe("end_turn");
    } finally {
      await client.close();
    }
  }, 120_000);

  test("Repeat import: the same session again with --yes fails with already_imported, exit 1, and Paseo has one agent for it", async () => {
    const run = Bun.spawnSync([process.execPath, BRIDGE_MAIN, "import", sessions.A!, "--provider", "fake", "--cwd", project, "--yes"], { env: daemon.env(), timeout: 60_000 });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("is already imported into Paseo");
    expect(run.stdout.toString()).toBe("");
    expect(await agentsOf(sessions.A!)).toBe(1);
  }, 60_000);

  test("Confirmed on a terminal: y imports the session the check reports unknown, prints its ID, exit 0", async () => {
    const t = commandIo("y");
    const code = await runImportCommand([sessions.B!, "--provider", "fake", "--cwd", project], t.io, daemon.env());
    expect(code).toBe(0);
    expect(t.err.join("")).toBe("");
    const id = t.out.join("").trim().split(" ").pop()!;
    expect(id.length).toBeGreaterThan(0);
    expect(await agentsOf(sessions.B!)).toBe(1);
  }, 60_000);

  test("Provider the daemon does not have: nothing is imported, the daemon's message names fake and fake2, exit 1", async () => {
    const run = Bun.spawnSync([process.execPath, BRIDGE_MAIN, "import", "abc", "--provider", "nonesuch", "--cwd", project, "--yes"], { env: daemon.env(), timeout: 60_000 });
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString()).toBe("");
    const message = run.stderr.toString();
    expect(message).toContain("Unknown provider 'nonesuch'");
    expect(message).toContain("fake");
    expect(message).toContain("fake2");
    expect(await agentsOf("abc")).toBe(0);
  }, 60_000);

  test("Declined and No terminal import nothing against the daemon", async () => {
    const declined = commandIo("no");
    expect(await runImportCommand([sessions.C!, "--provider", "fake", "--cwd", project], declined.io, daemon.env())).toBe(1);
    const noTerminal = commandIo(null);
    expect(await runImportCommand([sessions.C!, "--provider", "fake", "--cwd", project], noTerminal.io, daemon.env())).toBe(1);
    expect(noTerminal.err.join("")).toContain("--yes");
    expect(await agentsOf(sessions.C!)).toBe(0);
  }, 60_000);

  test("Imported: _paseo/import for a session the check reports not open answers { sessionId, check: not_open }, which session/load opens with the history", async () => {
    // The bridge in this process, so that the check table can be given a not_open row for the fake provider.
    const target = selectTarget({}, daemon.env());
    const bridgeDaemon = new Daemon({ target, env: daemon.env() });
    const toAgent = new TransformStream();
    const toClient = new TransformStream();
    const updates: SessionNotification[] = [];
    startBridge({ stream: { writable: toClient.writable, readable: toAgent.readable }, daemon: bridgeDaemon, handler: createSessionHandler(), defaultProvider: "fake", detection: bridgeDaemon.detect() });
    const acp = clientApp()
      .onRequest("session/request_permission", async () => ({ outcome: { outcome: "cancelled" } }))
      .onNotification("session/update", ({ params }) => void updates.push(params))
      .connect({ writable: toAgent.writable, readable: toClient.readable }).agent;
    try {
      const init = await acp.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      expect(JSON.stringify(init.agentCapabilities?._meta)).toContain('"import"');
      const answer = await withRows({ fake: () => ({ state: "not_open" }) }, () => acp.request<Record<string, unknown>>("_paseo/import", { provider: "fake", sessionId: sessions.C!, cwd: project }));
      expect(answer).toEqual({ sessionId: expect.any(String), check: { state: "not_open" } });
      await acp.request("session/load", { sessionId: answer.sessionId as string, cwd: project, mcpServers: [] });
      expect(updates.map(text).join("|")).toContain("only turn C");
      // The method never asks, and an open session is refused with session_open and nothing imported.
      const refused = await caught(withRows({ fake: () => ({ state: "open", program: "Claude Code", pid: 4242, cwd: "/tmp/w" }) }, () => acp.request("_paseo/import", { provider: "fake", sessionId: sessions.D!, cwd: project })));
      expect(refused.data).toEqual({ paseo: { error: "session_open", target: expect.any(String) } });
      expect(refused.message).toContain("pid 4242, cwd /tmp/w");
      expect(await agentsOf(sessions.D!)).toBe(0);
      const invalid = await caught(acp.request("_paseo/import", { provider: "fake" }));
      expect(invalid.code).toBe(-32602);
    } finally {
      await bridgeDaemon.close();
    }
  }, 120_000);

  test("Import method over the bridge process: a provider without a row is imported with check unknown and its reason", async () => {
    const client = spawnBridge(["--provider", "fake"], daemon.env());
    try {
      await client.initialize();
      const answer = (await client.agent.request("_paseo/import", { provider: "fake", sessionId: sessions.D!, cwd: project })) as { sessionId: string; check: { state: string; reason?: string } };
      expect(answer.check.state).toBe("unknown");
      expect(answer.check.reason).toContain("cannot tell");
      expect(await agentsOf(sessions.D!)).toBe(1);
      // With neither newWorkspace nor workspaceId it gets a workspace of its own.
      const workspaceId = (await connection.api.agents.ref(answer.sessionId).refresh())!.agent.workspaceId;
      const shared = (await connection.api.agents.list({ filter: { includeArchived: true } })).entries.filter((entry) => entry.agent.workspaceId === workspaceId);
      expect(shared).toHaveLength(1);
      const again = await caught(client.agent.request("_paseo/import", { provider: "fake", sessionId: sessions.D!, cwd: project }));
      expect(again.data).toMatchObject({ paseo: { error: "already_imported" } });
    } finally {
      await client.close();
    }
  }, 60_000);
});
