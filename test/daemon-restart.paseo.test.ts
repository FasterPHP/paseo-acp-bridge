// A scratch daemon restarted under a connected bridge (bridge-sessions "Gap recovery after a
// reconnect", protocol-paseo-extensions "Connection and reset notifications"): stopped and started
// again on the same home and port, it may keep the agent's timeline or start a new epoch. Either
// the client's updates afterwards equal a fresh load (exact recovery) or the client receives
// `_paseo/timeline_reset` for the session; never a silent gap. The fake provider persists its
// sessions here: without that, Paseo cannot reopen the agent after the restart. In 0.17.5 and
// 0.18.1 every read and send then failed with "acp does not support ACP session resume", and the
// bridge's recovery ended in a reset with the reason `unreadable`; from 0.20 the history stays
// readable and only the send fails, which the bridge answers with `session_unreadable`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AcpTestClient } from "./acp-client.ts";
import { spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { conversation, turnEnds, turns } from "./session-harness.ts";
import { caught, type CaughtError } from "./bridge-process.ts";
import { daemonTestGate, FAKE_PROVIDER_MAIN, startScratchDaemon, type ScratchDaemon, type ProviderEntry } from "./scratch-daemon.ts";

const gate = daemonTestGate();

function resets(client: AcpTestClient, sessionId: string): { sessionId: string; reason: string }[] {
  return client.notifications("_paseo/timeline_reset").map((n) => n.params as { sessionId: string; reason: string }).filter((p) => p.sessionId === sessionId);
}

function states(client: AcpTestClient): string[] {
  return client.notifications("_paseo/connection").map((n) => (n.params as { state: string }).state);
}

describe.skipIf(!gate.enabled)(`daemon restart${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let home: string;
  let port: number;
  let cwd: string;
  const clients: AcpTestClient[] = [];
  const mobiles: MobileClient[] = [];

  // The fake provider keeps its sessions in a file, so the restarted daemon can resume the agents;
  // `fakenoresume` does not, so the restarted daemon cannot reopen its agents.
  let fakeArgs: string[];
  const providers: Record<string, ProviderEntry> = { fakenoresume: { extends: "acp", label: "Fake without resume", command: [process.execPath, FAKE_PROVIDER_MAIN] } };

  beforeAll(async () => {
    fakeArgs = ["--sessions", join(process.env.PASEO_BRIDGE_TEST_BASE!, "fake-sessions.json")];
    daemon = await startScratchDaemon({ fakeArgs, providers });
    home = daemon.home;
    port = daemon.port;
    cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
    mkdirSync(cwd, { recursive: true });
  }, 90_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    for (const mobile of mobiles) await mobile.close().catch(() => undefined);
    await daemon?.stop();
  }, 60_000);

  async function mobile(): Promise<MobileClient> {
    const client = await MobileClient.connect({ endpoint: daemon.listen, home });
    mobiles.push(client);
    return client;
  }

  function bridge(): AcpTestClient {
    const client = spawnBridge(["--provider", "fake", "--debug"], daemon.env());
    clients.push(client);
    return client;
  }

  async function restart(): Promise<number> {
    const started = Date.now();
    await daemon.stop({ keepHome: true });
    daemon = await startScratchDaemon({ home, port, fakeArgs, providers });
    return Date.now() - started;
  }

  /** Exact recovery, or a reset for the session: never a silent gap. */
  async function exactOrReset(client: AcpTestClient, agentId: string, ownPrompts: string[] = []): Promise<string> {
    const reset = resets(client, agentId);
    if (reset.length > 0) {
      expect(reset[0]!.reason.length).toBeGreaterThan(0);
      return `reset (${reset.map((r) => r.reason).join(", ")})`;
    }
    const other = bridge();
    await other.initialize();
    await other.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
    let want = conversation(other.updates(agentId));
    for (const text of ownPrompts) {
      const at = want.findIndex((item) => item.kind === "user_message_chunk" && item.text === text);
      if (at >= 0) want = [...want.slice(0, at), ...want.slice(at + 1)];
    }
    expect(conversation(client.updates(agentId))).toEqual(want);
    return "exact";
  }

  test("idle agent: after the restart a turn by mobile reaches the client, and the result is exact or a reset", async () => {
    const m = await mobile();
    const agentId = await m.create(cwd, "fake/default", "restarted idle");
    await m.watch(agentId);
    await m.prompt(agentId, "hello");
    await turnEnds(m, agentId, 1);
    const client = bridge();
    await client.initialize();
    await client.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
    const restartMs = await restart();
    await client.waitFor(() => (states(client).includes("connected") ? true : undefined), 90_000, "connected after the restart");
    const m2 = await mobile();
    await m2.watch(agentId);
    await m2.prompt(agentId, "after the restart");
    await turnEnds(m2, agentId, 1, 30_000);
    await client.waitFor(() => (client.agentText(agentId).includes("after the restart") || resets(client, agentId).length > 0 ? true : undefined), 30_000, "the turn after the restart, or a reset");
    await Bun.sleep(1000);
    // Exact or reset, live events go on: the turn after the restart reaches the client.
    await client.waitFor(() => (client.agentText(agentId).includes("Fake reply to: after the restart") ? true : undefined), 15_000, "the turn after the restart");
    const outcome = await exactOrReset(client, agentId);
    console.log(`restart of an idle agent (${restartMs} ms): ${outcome}; states ${states(client).join(", ")}; turns ${turns(client, agentId).join(", ")}`);
    console.log(client.stderr.split("\n").filter((line) => /restored|recovered|reset|recovery/.test(line)).join("\n"));
  }, 180_000);

  test("a turn running across the restart: the open prompt is answered, and the result is exact or a reset", async () => {
    const m = await mobile();
    const agentId = await m.create(cwd, "fake/default", "restarted running");
    const client = bridge();
    await client.initialize();
    await client.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
    const prompt = client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "slow" }] }).then(
      (response) => ({ ok: true as const, response }),
      (error: unknown) => ({ ok: false as const, error: error as { message: string; data?: unknown } }),
    );
    await client.waitFor(() => (client.agentText(agentId).includes("chunk 1") ? true : undefined), 20_000, "the first chunk");
    const restartMs = await restart();
    await client.waitFor(() => (states(client).includes("connected") ? true : undefined), 90_000, "connected after the restart");
    const answer = await Promise.race([prompt, Bun.sleep(60_000).then(() => undefined)]);
    expect(answer).toBeDefined();
    await Bun.sleep(1000);
    const outcome = await exactOrReset(client, agentId, ["slow"]);
    const snapshot = (await (await mobile()).api.agents.ref(agentId).refresh())?.agent;
    console.log(
      `restart with a running turn (${restartMs} ms): prompt ${JSON.stringify(answer)}; ${outcome}; agent status ${snapshot?.status}, activeTurn ${JSON.stringify(snapshot?.activeTurn ?? null)}, lastError ${snapshot?.lastError ?? "none"}; states ${states(client).join(", ")}; turns ${turns(client, agentId).join(", ")}`,
    );
    console.log(client.stderr.split("\n").filter((line) => /restored|recovered|reset|recovery|cut/.test(line)).join("\n"));
  }, 180_000);

  test("Provider without resume, Unreadable after a restart: the history stays readable, and a prompt fails with session_unreadable naming the provider", async () => {
    // Paseo 0.20 keeps an agent's history on the host, so the restarted daemon still reads the
    // timeline (no reset, and a load works, the agent closed); only reopening the provider's
    // session fails, at the prompt.
    const m = await mobile();
    const agentId = await m.create(cwd, "fakenoresume/default", "no resume");
    await m.watch(agentId);
    await m.prompt(agentId, "hello");
    await turnEnds(m, agentId, 1);
    const client = bridge();
    await client.initialize();
    await client.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
    await restart();
    await client.waitFor(() => (states(client).includes("connected") ? true : undefined), 90_000, "connected after the restart");
    await client.waitFor(() => (/recovered|recovery failed/.test(client.stderr) ? true : undefined), 30_000, "the recovery after the restart");
    const expectUnreadable = (error: CaughtError) => {
      expect(error.code).toBe(-32603);
      expect(error.data).toEqual({ paseo: { error: "session_unreadable", target: `127.0.0.1:${port}` } });
      expect(error.message).toStartWith("Paseo restarted and cannot reopen this session: Fake without resume cannot resume sessions (");
    };
    const error = await caught(client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "after" }] }));
    console.log(`prompt after the restart: ${error.message} ${JSON.stringify(error.data)}; resets ${JSON.stringify(resets(client, agentId))}`);
    expectUnreadable(error);
    const other = bridge();
    await other.initialize();
    const load = await other.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
    expect((load._meta as { paseo?: { status?: string } } | undefined)?.paseo?.status).toBe("closed");
    expect(conversation(other.updates(agentId)).some((item) => item.kind === "user_message_chunk" && item.text === "hello")).toBe(true);
    expectUnreadable(await caught(other.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "after, again" }] })));
  }, 240_000);
});
