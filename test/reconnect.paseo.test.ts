// Reconnect and gap recovery against a scratch daemon, through the cuttable proxy (bridge-sessions
// "Gap recovery after a reconnect" and "Prompts never resent", bridge-permissions "No grant on
// reconnect", bridge-connection "Connection state reported"): cuts of 5 s and of 40 s (past the
// SDK's 30 s backoff cap) in the middle of a turn while "mobile" completes it and runs another, a
// prompt whose acknowledgement was lost (received by the daemon, and not), and permission requests
// opened, answered or left open during a cut.
//
// After each cut the client's updates must describe the same conversation as a fresh
// `session/load` of the agent by another client: nothing missing, nothing twice.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { AcpTestClient } from "./acp-client.ts";
import { caught } from "./bridge-process.ts";
import { CutProxy } from "./cut-proxy.ts";
import { conversation, startHarness, turnEnds, turns, type Harness } from "./session-harness.ts";
import { daemonTestGate } from "./scratch-daemon.ts";

const gate = daemonTestGate();

type ConnectionState = { state: string; target: string; at: number };

function connectionStates(client: AcpTestClient): ConnectionState[] {
  return client.received.flatMap((entry) => (entry.kind === "notification" && entry.method === "_paseo/connection" ? [{ ...(entry.params as { state: string; target: string }), at: entry.at }] : []));
}

function permissionRequests(client: AcpTestClient, sessionId: string): unknown[] {
  return client.received.flatMap((entry) =>
    entry.kind === "request" && entry.method === "session/request_permission" && (entry.params as { sessionId?: string }).sessionId === sessionId ? [entry.params] : [],
  );
}

function permissionIdOf(params: unknown): string | undefined {
  return (params as { _meta?: { paseo?: { permissionId?: string } } })._meta?.paseo?.permissionId;
}

describe.skipIf(!gate.enabled)(`reconnect against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let h: Harness;
  let proxy: CutProxy;

  beforeAll(async () => {
    h = await startHarness();
    proxy = await CutProxy.start({ target: h.daemon.listen });
  }, 90_000);

  afterAll(async () => {
    await proxy?.close();
    await h?.stop();
  }, 60_000);

  /** A bridge client through the proxy. */
  function cuttable(env: Record<string, string | undefined> = {}): AcpTestClient {
    return h.bridge(["--host", proxy.listen, "--provider", "fake"], { PASEO_HOME: undefined, ...env });
  }

  /** Waits for the link to come back after a cut: `_paseo/connection` `connected` after `count` of them. */
  async function reconnected(client: AcpTestClient, count = 1, timeoutMs = 90_000): Promise<ConnectionState[]> {
    return client.waitFor(() => {
      const states = connectionStates(client);
      return states.filter((s) => s.state === "connected").length >= count ? states : undefined;
    }, timeoutMs, `connected after the cut (${count})`);
  }

  /** The conversation of a fresh load of `agentId` by another client (directly, not through the proxy). */
  async function freshLoad(agentId: string) {
    const other = h.bridge();
    await other.initialize();
    await other.agent.request("session/load", { sessionId: agentId, cwd: h.cwd, mcpServers: [] });
    const updates = other.updates(agentId);
    await other.close();
    return updates;
  }

  /** The cut scenario of S4: the client's own `slow` turn is cut after its first chunk; mobile sees it end and runs another turn while the link is down. */
  async function cutMidTurn(options: { provider: string; cutMs: number; secondPrompt: string }) {
    const agentId = await h.mobile.create(h.cwd, `${options.provider}/default`, `cut ${options.cutMs}`);
    await h.mobile.watch(agentId);
    const client = cuttable();
    await client.initialize();
    await client.agent.request("session/load", { sessionId: agentId, cwd: h.cwd, mcpServers: [] });
    let answeredAt = 0;
    const prompt = client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "slow" }] }).then((response) => {
      answeredAt = Date.now();
      return response;
    });
    await client.waitFor(() => (client.agentText(agentId).includes("chunk 1") ? true : undefined), 20_000, "the first chunk");
    const cutAt = Date.now();
    await proxy.cut(options.cutMs);
    // While the link is down: the turn ends, and mobile runs another.
    await turnEnds(h.mobile, agentId, 1, 30_000);
    const firstEndMs = Date.now() - cutAt;
    await h.mobile.prompt(agentId, options.secondPrompt);
    await turnEnds(h.mobile, agentId, 2, 30_000);
    const secondEndMs = Date.now() - cutAt;
    const bothDuringCut = proxy.isCut;
    expect(answeredAt).toBe(0);
    const states = await reconnected(client, 1, options.cutMs + 60_000);
    const response = await prompt;
    await client.waitFor(() => (turns(client, agentId).filter((t) => t.startsWith("completed")).length >= 2 ? true : undefined), 15_000, "both turn ends");
    // Anything late would have arrived by now.
    await Bun.sleep(1000);
    const received = client.updates(agentId);
    const fresh = await freshLoad(agentId);
    const timing = {
      reconnectingMs: (states.find((s) => s.state === "reconnecting")?.at ?? 0) - cutAt,
      connectedMs: (states.find((s) => s.state === "connected")?.at ?? 0) - cutAt,
      answeredMs: answeredAt - cutAt,
      firstEndMs,
      secondEndMs,
      bothDuringCut,
    };
    return { agentId, client, states, response, received, fresh, timing };
  }

  /** The conversation of a fresh load without the client's own prompt (which the bridge never echoes to its sender). */
  function withoutOwnPrompt(updates: ReturnType<typeof conversation>, text: string) {
    let dropped = false;
    return updates.filter((item) => {
      if (!dropped && item.kind === "user_message_chunk" && item.text === text) {
        dropped = true;
        return false;
      }
      return true;
    });
  }

  for (const [cutMs, provider, secondPrompt, timeoutMs] of [
    [5000, "fake-slow4", "hello", 120_000],
    [40_000, "fake-slow15", "please use tools", 240_000],
  ] as const) {
    test(`Ended during a cut: a ${cutMs / 1000} s cut mid-turn while mobile completes it and runs another: reconnecting, connected, exactly the conversation of a fresh load, the ends learnt after it recovered`, async () => {
      const run = await cutMidTurn({ provider, cutMs, secondPrompt });
      console.log(`${cutMs / 1000} s cut: ${JSON.stringify(run.timing)}; states ${run.states.map((s) => s.state).join(", ")}; turns ${turns(run.client, run.agentId).join(", ")}`);
      expect(run.timing.bothDuringCut).toBe(true);
      expect(run.states.map((s) => s.state)).toEqual(["reconnecting", "connected"]);
      expect(run.timing.connectedMs).toBeGreaterThanOrEqual(cutMs);
      expect(run.response.stopReason).toBe("end_turn");
      expect(run.timing.answeredMs).toBeGreaterThanOrEqual(run.timing.connectedMs);
      expect(turns(run.client, run.agentId)).toEqual(["started:self", "completed:self", "started:other", "completed:other"]);
      const got = conversation(run.received);
      const want = withoutOwnPrompt(conversation(run.fresh), "slow");
      console.log(`${cutMs / 1000} s cut: received ${run.received.length} updates (${got.length} items), fresh load ${run.fresh.length} updates (${want.length} items)`);
      expect(got).toEqual(want);
      // The turn ends learnt after the reconnect say so.
      const ends = run.client
        .notifications("_paseo/turn")
        .map((n) => n.params as { sessionId: string; state: string; origin: string; recovered?: boolean })
        .filter((n) => n.sessionId === run.agentId)
        .map((n) => `${n.state}:${n.origin}${n.recovered === true ? ":recovered" : ""}`);
      expect(ends).toEqual(["started:self", "completed:self:recovered", "started:other:recovered", "completed:other:recovered"]);
      // Each tool call announced once.
      const firsts = run.received.flatMap((u) => (u.update.sessionUpdate === "tool_call" ? [u.update.toolCallId] : []));
      expect(new Set(firsts).size).toBe(firsts.length);
    }, timeoutMs);
  }

  test("unacknowledged prompt the daemon never received: delivery_unconfirmed after the reconnect, received zero times", async () => {
    const agentId = await h.mobile.create(h.cwd, "fake/default", "lost send");
    await h.mobile.watch(agentId);
    const client = cuttable({ PASEO_ACP_BRIDGE_TEST_SEND_DELAY_MS: "500" });
    await client.initialize();
    await client.agent.request("session/resume", { sessionId: agentId, cwd: h.cwd });
    const text = `hello ${crypto.randomUUID()}`;
    const prompt = caught(client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text }] }));
    // The bridge logs the send, then waits 500 ms before writing it: swallow everything it writes
    // from then on, so the request never reaches the daemon, then cut once it was written.
    await client.waitFor(() => (client.stderr.includes("paseo-acp-bridge: send ") ? true : undefined), 10_000, "the send");
    proxy.stall("up");
    await client.waitFor(() => (client.stderr.includes("send unconfirmed") || proxy.swallowed > 0 ? true : undefined), 5000, "the request written");
    await Bun.sleep(1000);
    const swallowed = proxy.swallowed;
    const cutAt = Date.now();
    await proxy.cut(2000);
    const error = await prompt;
    console.log(`lost request (${swallowed} bytes swallowed): ${error.message} ${JSON.stringify(error.data)} after ${Date.now() - cutAt} ms`);
    expect(error.data).toEqual({ paseo: { error: "delivery_unconfirmed" } });
    expect(client.stderr).toContain("send unconfirmed");
    expect(connectionStates(client).map((s) => s.state)).toEqual(["reconnecting", "connected"]);
    await Bun.sleep(2000);
    const page = await h.mobile.api.agents.ref(agentId).timeline.refetch({ direction: "after", limit: 100 });
    const userTexts = page.entries.flatMap((entry) => ((entry.item as { type: string; text?: string }).type === "user_message" ? [(entry.item as { text: string }).text] : []));
    expect(userTexts).not.toContain(text);
    const prompts = readFileSync(h.daemon.fakeLog, "utf8").split("\n").filter((line) => line.includes('"session/prompt"') && line.includes(text));
    expect(prompts).toHaveLength(0);
    expect(client.updates(agentId)).toHaveLength(0);
  }, 90_000);

  test("unacknowledged prompt the daemon did receive: found in the timeline, awaited to its end, received once", async () => {
    const agentId = await h.mobile.create(h.cwd, "fake/default", "lost ack");
    await h.mobile.watch(agentId);
    const client = cuttable({ PASEO_ACP_BRIDGE_TEST_SEND_DELAY_MS: "500" });
    await client.initialize();
    await client.agent.request("session/resume", { sessionId: agentId, cwd: h.cwd });
    const text = `hello ${crypto.randomUUID()}`;
    let answeredAt = 0;
    const prompt = client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text }] }).then((response) => {
      answeredAt = Date.now();
      return response;
    });
    // Swallow only what the daemon sends back: it receives the prompt and runs the turn, the bridge hears nothing.
    await client.waitFor(() => (client.stderr.includes("paseo-acp-bridge: send ") ? true : undefined), 10_000, "the send");
    proxy.stall("down");
    await turnEnds(h.mobile, agentId, 1, 15_000);
    expect(answeredAt).toBe(0);
    const cutAt = Date.now();
    await proxy.cut(2000);
    const response = await prompt;
    console.log(`lost acknowledgement: answered ${answeredAt - cutAt} ms after the cut (${response.stopReason}); turns ${turns(client, agentId).join(", ")}`);
    expect(response.stopReason).toBe("end_turn");
    expect(client.stderr).toContain("send unconfirmed");
    expect(client.agentText(agentId)).toBe(`Fake reply to: ${text}`);
    expect(turns(client, agentId)).toEqual(["started:self", "completed:self"]);
    await Bun.sleep(2000);
    const prompts = readFileSync(h.daemon.fakeLog, "utf8").split("\n").filter((line) => line.includes('"session/prompt"') && line.includes(text));
    expect(prompts).toHaveLength(1);
    expect(h.mobile.streamEvents(agentId, "turn_started")).toHaveLength(1);
  }, 90_000);

  test("a request opened and answered by mobile during a cut is not issued; one still open when the link returns is issued once", async () => {
    const agentId = await h.mobile.create(h.cwd, "fake/default", "permissions in a cut");
    await h.mobile.watch(agentId);
    const client = cuttable();
    client.permission = { kind: "manual" };
    await client.initialize();
    await client.agent.request("session/load", { sessionId: agentId, cwd: h.cwd, mcpServers: [] });

    // Resolved during the cut.
    await proxy.cut(5000);
    await h.mobile.prompt(agentId, "permission");
    const first = await h.mobile.waitForEvent(agentId, "permission_requested", 0);
    const firstId = (first.message.event.request as { id: string }).id;
    await h.mobile.answer(agentId, firstId, "no");
    await turnEnds(h.mobile, agentId, 1, 15_000);
    expect(proxy.isCut).toBe(true);
    await reconnected(client, 1, 30_000);
    await client.waitFor(() => (turns(client, agentId).includes("completed:other") ? true : undefined), 15_000, "the first turn's end");
    await Bun.sleep(1000);
    expect(permissionRequests(client, agentId)).toHaveLength(0);
    expect(client.agentText(agentId)).toBe("Permission answer: no");

    // Still open after the cut.
    await proxy.cut(5000);
    await h.mobile.prompt(agentId, "permission");
    const second = await h.mobile.waitForEvent(agentId, "permission_requested", 1);
    const secondId = (second.message.event.request as { id: string }).id;
    expect(proxy.isCut).toBe(true);
    await reconnected(client, 2, 30_000);
    const pending = await client.nextPermission(15_000);
    expect(permissionIdOf(pending.request)).toBe(secondId);
    await Bun.sleep(1500);
    expect(permissionRequests(client, agentId).map(permissionIdOf)).toEqual([secondId]);
    pending.answer("yes");
    await turnEnds(h.mobile, agentId, 2, 15_000);
    await client.waitFor(() => (client.agentText(agentId).includes("Permission answer: yes") ? true : undefined), 15_000, "the second answer");
    expect(permissionRequests(client, agentId).map(permissionIdOf)).toEqual([secondId]);
    console.log(`permissions across cuts: turns ${turns(client, agentId).join(", ")}`);
  }, 120_000);

  test("a request issued before a cut and answered by mobile during it is withdrawn after the reconnect", async () => {
    const agentId = await h.mobile.create(h.cwd, "fake/default", "withdrawn in a cut");
    await h.mobile.watch(agentId);
    const client = cuttable();
    client.permission = { kind: "manual" };
    await client.initialize();
    await client.agent.request("session/load", { sessionId: agentId, cwd: h.cwd, mcpServers: [] });
    await h.mobile.prompt(agentId, "permission");
    const pending = await client.nextPermission(15_000);
    const requestId = permissionIdOf(pending.request)!;
    await proxy.cut(5000);
    await h.mobile.answer(agentId, requestId, "yes");
    await turnEnds(h.mobile, agentId, 1, 15_000);
    await reconnected(client, 1, 30_000);
    const settled = await pending.settled;
    expect(settled.outcome.outcome).toBe("cancelled");
    expect(client.received.some((r) => r.kind === "cancel_request" && r.requestId === pending.jsonRpcId)).toBe(true);
    await client.waitFor(() => (turns(client, agentId).includes("completed:other") ? true : undefined), 15_000, "the turn's end");
    expect(permissionRequests(client, agentId)).toHaveLength(1);
    expect(client.agentText(agentId)).toBe("Permission answer: yes");
  }, 90_000);
});
