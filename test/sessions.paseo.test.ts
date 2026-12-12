// The bridge's sessions against a scratch daemon (bridge-sessions, protocol-paseo-extensions):
// list, new, load with complete backfill (the golden three-turn load), resume, prompt with the
// turn's terminal event, cancel, the timeline mapping, `_paseo/turn`, detach, a plain client, and
// an open prompt through a cut of the daemon link.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { TimelineMapper, updatesOf, type PaseoTimelinePage } from "../src/timeline.ts";
import { caught, envWith, spawnBridge } from "./bridge-process.ts";
import { CutProxy } from "./cut-proxy.ts";
import { agentTextById, kinds, startHarness, turnEnds, turns, type Harness } from "./session-harness.ts";
import { daemonTestGate } from "./scratch-daemon.ts";

const gate = daemonTestGate();

describe.skipIf(!gate.enabled)(`sessions against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness();
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  }, 60_000);

  test("session list: the agents another client made in a directory, the archived one left out, with _meta.paseo", async () => {
    const dir = join(h.cwd, "listed");
    mkdirSync(dir, { recursive: true });
    const a = await h.mobile.create(dir, "fake/default", "first");
    const b = await h.mobile.create(dir, "fake/default", "second");
    const archived = await h.mobile.create(dir, "fake/default", "archived");
    await h.mobile.api.agents.ref(archived).archive();
    const client = h.bridge();
    await client.initialize();
    const { sessions } = await client.agent.request("session/list", { cwd: dir });
    expect(sessions.map((s) => s.sessionId).sort()).toEqual([a, b].sort());
    for (const session of sessions) {
      expect(session.cwd).toBe(dir);
      const meta = (session._meta as { paseo: Record<string, any> }).paseo;
      expect(meta).toMatchObject({ agentId: session.sessionId, serverId: h.daemon.serverId, provider: "fake", runtime: { provider: "fake", label: "Fake" } });
      expect(typeof meta.status).toBe("string");
      expect(meta.runtime.agentInfo).toBeUndefined();
      expect(typeof session.updatedAt).toBe("string");
    }
    expect(sessions.map((s) => s.title).sort()).toEqual(["first", "second"]);
    const all = await client.agent.request("session/list", {});
    expect(all.sessions.some((s) => s.sessionId === archived)).toBe(false);
    const times = all.sessions.map((s) => s.updatedAt ?? "");
    expect([...times].sort().reverse()).toEqual(times);
  }, 60_000);

  test("new session with the default provider, created by its first prompt, and none without one", async () => {
    const dir = join(h.cwd, "new");
    mkdirSync(dir, { recursive: true });
    const client = h.bridge();
    await client.initialize();
    const created = await client.agent.request("session/new", { cwd: dir, mcpServers: [] });
    const meta = (created._meta as { paseo: Record<string, any> }).paseo;
    expect(meta).toMatchObject({ agentId: created.sessionId, provider: "fake", status: "new", runtime: { provider: "fake", label: "Fake" } });
    await client.agent.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hello" }] });
    const agent = (await h.mobile.api.agents.ref(created.sessionId).refresh())!.agent;
    expect(agent.provider).toBe("fake");
    expect(agent.cwd).toBe(dir);

    const bare = h.bridge([]);
    await bare.initialize();
    // Without a provider the session is made with none chosen; its first prompt fails.
    const unchosen = await bare.agent.request("session/new", { cwd: dir, mcpServers: [] });
    const error = await caught(bare.agent.request("session/prompt", { sessionId: unchosen.sessionId, prompt: [{ type: "text", text: "hello" }] }));
    console.log(`no provider: ${error.message}`);
    expect(error.code).toBe(-32603);
    expect(error.data).toMatchObject({ paseo: { error: "no_provider" } });
    expect(error.message).toContain("fake");
    // _meta.paseo.provider names it without --provider.
    const named = await bare.agent.request("session/new", { cwd: dir, mcpServers: [], _meta: { paseo: { provider: "fake-slow4" } } });
    await bare.agent.request("session/prompt", { sessionId: named.sessionId, prompt: [{ type: "text", text: "hello" }] });
    expect((await h.mobile.api.agents.ref(named.sessionId).refresh())!.agent.provider).toBe("fake-slow4");
  }, 60_000);

  test("prompt with tools: streamed, own message not echoed, kinds, no terminal content, _paseo/turn self, end_turn, steer stated", async () => {
    const client = h.bridge();
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const response = await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "please use tools" }] });
    expect(response.stopReason).toBe("end_turn");
    // The config and command updates that follow a creation are left out here (they have their own tests).
    const updates = client.updates(sessionId).filter((u) => !["config_option_update", "current_mode_update", "available_commands_update"].includes(u.update.sessionUpdate));
    console.log(`tools prompt updates: ${kinds(updates).join(", ")}`);
    expect(kinds(updates)).not.toContain("user_message_chunk");
    expect(kinds(updates)).toEqual(["agent_thought_chunk", "tool_call", "tool_call", "tool_call", "plan", "agent_message_chunk"]);
    const calls = updates.flatMap((u) => (u.update.sessionUpdate === "tool_call" ? [u.update] : []));
    expect(calls.map((c) => c.kind)).toEqual(["read", "edit", "execute"]);
    const shell = calls[2]!;
    const text = shell.content?.map((c) => (c.type === "content" && c.content.type === "text" ? c.content.text : "")).join("") ?? "";
    expect(text).toContain("$ false");
    expect(text).toContain("exit code 1");
    expect(shell.status).toBe("failed");
    expect(calls[1]!.content?.[0]?.type).toBe("diff");
    expect(JSON.stringify(updates)).not.toContain('"terminal"');
    expect(turns(client, sessionId)).toEqual(["started:self", "completed:self"]);
    // The first prompt created the agent with it; a later one states its active-turn behaviour.
    expect(client.stderr).toContain('"creating":true');
    expect((await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] })).stopReason).toBe("end_turn");
    expect(client.stderr).toContain('"activeTurnBehavior":"steer"');
  }, 60_000);

  test("usage from the snapshot: usage_update with used and size, no cost", async () => {
    const client = h.bridge();
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    expect((await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "usage" }] })).stopReason).toBe("end_turn");
    const usage = client.updates(sessionId).flatMap((u) => (u.update.sessionUpdate === "usage_update" ? [u.update] : []));
    expect(usage).toEqual([{ sessionUpdate: "usage_update", used: 1234, size: 200000 }]);
  }, 60_000);

  test("failed turn: an error with Paseo's diagnostic", async () => {
    const client = h.bridge();
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const error = await caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "fail" }] }));
    console.log(`failed turn: ${error.message} ${JSON.stringify(error.data)}`);
    expect(error.code).not.toBe(-32000);
    expect(error.data).toEqual({ paseo: { error: "turn_failed" } });
    expect(error.message).toStartWith("The turn failed: ");
    expect(error.message).toContain("fake provider failure");
    expect(turns(client, sessionId)).toEqual(["started:self", "failed:self"]);
  }, 60_000);

  test("Cancel a held turn: Paseo reports it cancelled and the stop reason is cancelled", async () => {
    const client = h.bridge();
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await h.mobile.watch(sessionId);
    const prompt = client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "held" }] });
    await client.waitFor(() => (client.agentText(sessionId).includes("Holding") ? true : undefined), 15_000, "the held turn");
    await client.agent.notify("session/cancel", { sessionId });
    expect((await prompt).stopReason).toBe("cancelled");
    await h.mobile.waitForEvent(sessionId, "turn_canceled");
    expect(turns(client, sessionId)).toEqual(["started:self", "cancelled:self"]);
  }, 60_000);

  test("golden load (S2): a three-turn agent loads as exactly the items of timeline.refetch, in order, each once", async () => {
    const agentId = await h.mobile.create(h.cwd, "fake/default", "three turns");
    await h.mobile.watch(agentId);
    await h.mobile.prompt(agentId, "hello there");
    await turnEnds(h.mobile, agentId, 1);
    await h.mobile.prompt(agentId, "please use tools");
    await turnEnds(h.mobile, agentId, 2);
    await h.mobile.prompt(agentId, "permission please");
    await h.mobile.waitForEvent(agentId, "permission_requested");
    await h.mobile.answer(agentId, h.mobile.permissions(agentId)[0]!.requestId, "yes-always");
    await turnEnds(h.mobile, agentId, 3);
    await h.mobile.waitForEvent(agentId, "permission_resolved");

    const page = (await h.mobile.api.agents.ref(agentId).timeline.refetch({ direction: "after", limit: 500 })) as PaseoTimelinePage;
    const golden = updatesOf(new TimelineMapper({ sessionId: agentId }).page(page, "history"));
    console.log(`golden: ${page.entries.length} entries, ${golden.length} updates: ${kinds(golden).join(", ")}`);
    expect(kinds(golden)).toEqual([
      "user_message_chunk",
      "agent_message_chunk",
      "user_message_chunk",
      "agent_thought_chunk",
      "tool_call",
      "tool_call",
      "tool_call",
      "plan",
      "agent_message_chunk",
      "user_message_chunk",
      "tool_call",
      "agent_message_chunk",
    ]);

    for (const limit of ["3", "200"]) {
      const client = spawnBridge(["--provider", "fake"], envWith({ PASEO_ACP_BRIDGE_PAGE_LIMIT: limit }, h.daemon.env()));
      try {
        await client.initialize();
        const started = Date.now();
        const response = await client.agent.request("session/load", { sessionId: agentId, cwd: h.cwd, mcpServers: [] });
        const ms = Date.now() - started;
        const before = client.updates(agentId).filter((u) => u.update.sessionUpdate !== "usage_update");
        console.log(`load with pages of ${limit}: ${before.length} updates in ${ms} ms`);
        expect(before).toEqual(golden);
        const firstSightings = before.flatMap((u) => (u.update.sessionUpdate === "tool_call" ? [u.update.toolCallId] : []));
        expect(new Set(firstSightings).size).toBe(firstSightings.length);
        expect((response._meta as { paseo: Record<string, any> }).paseo).toMatchObject({ agentId, provider: "fake", runtime: { provider: "fake" } });
        expect((response._meta as { paseo: Record<string, any> }).paseo.runtime.agentInfo).toBeUndefined();
        await Bun.sleep(300);
        expect(client.received.some((r) => r.kind === "request")).toBe(false);
      } finally {
        await client.close();
      }
    }
  }, 120_000);

  test("events during the load: a foreign turn streaming while the history replays appears once, after it", async () => {
    const agentId = await h.mobile.create(h.cwd, "fake-slow4/default", "streaming");
    await h.mobile.watch(agentId);
    await h.mobile.prompt(agentId, "hello");
    await turnEnds(h.mobile, agentId, 1);
    await h.mobile.prompt(agentId, "slow");
    await h.mobile.waitFor(() => (h.mobile.assistantText(agentId).includes("chunk 1") ? true : undefined), 15_000, "the first chunk");
    const client = spawnBridge(["--provider", "fake"], envWith({ PASEO_ACP_BRIDGE_PAGE_LIMIT: "1" }, h.daemon.env()));
    try {
      await client.initialize();
      await client.agent.request("session/load", { sessionId: agentId, cwd: h.cwd, mcpServers: [] });
      const atResponse = client.updates(agentId).length;
      await turnEnds(h.mobile, agentId, 2);
      await client.waitFor(() => (turns(client, agentId).includes("completed:other") ? true : undefined), 15_000, "the end of the foreign turn");
      const texts = agentTextById(client.updates(agentId));
      console.log(`events during the load: ${atResponse} updates at the response, ${client.updates(agentId).length} in all; texts ${JSON.stringify([...texts.values()])}`);
      expect([...texts.values()]).toEqual(["Fake reply to: hello", "chunk 1 chunk 2 chunk 3 chunk 4 "]);
      expect(kinds(client.updates(agentId)).filter((k) => k === "user_message_chunk")).toHaveLength(2);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("resume without replay: no history, later events are sent (a foreign turn as _paseo/turn other)", async () => {
    const agentId = await h.mobile.create(h.cwd, "fake/default", "resumed");
    await h.mobile.watch(agentId);
    await h.mobile.prompt(agentId, "hello");
    await turnEnds(h.mobile, agentId, 1);
    const client = h.bridge();
    await client.initialize();
    const response = await client.agent.request("session/resume", { sessionId: agentId, cwd: h.cwd });
    expect((response._meta as { paseo: Record<string, any> }).paseo.agentId).toBe(agentId);
    await Bun.sleep(300);
    expect(client.updates(agentId)).toHaveLength(0);
    await h.mobile.prompt(agentId, "again");
    await client.waitFor(() => (turns(client, agentId).includes("completed:other") ? true : undefined), 15_000, "the foreign turn");
    expect(kinds(client.updates(agentId))).toEqual(["user_message_chunk", "agent_message_chunk"]);
    expect(client.agentText(agentId)).toBe("Fake reply to: again");
    expect(turns(client, agentId)).toEqual(["started:other", "completed:other"]);
  }, 60_000);

  test("detach: the client leaves during a turn, the bridge exits and the turn completes in Paseo", async () => {
    const client = h.bridge();
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [], _meta: { paseo: { provider: "fake-slow4" } } });
    await h.mobile.watch(sessionId);
    void client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "slow" }] }).catch(() => undefined);
    await client.waitFor(() => (client.agentText(sessionId).includes("chunk 1") ? true : undefined), 15_000, "the first chunk");
    const status = await client.close();
    expect(status).toBe(0);
    const ends = await turnEnds(h.mobile, sessionId, 1, 20_000);
    expect(ends[0]!.message.event.type).toBe("turn_completed");
    expect(h.mobile.assistantText(sessionId)).toBe("chunk 1 chunk 2 chunk 3 chunk 4 ");
  }, 60_000);

  test("plain client: load, prompt and a permission without any _paseo/* handling; the updates hold the whole conversation", async () => {
    const client = h.bridge();
    client.permission = { kind: "option", optionId: "yes" };
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    expect((await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] })).stopReason).toBe("end_turn");
    expect((await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] })).stopReason).toBe("end_turn");
    expect(client.agentText(sessionId)).toBe("Fake reply to: helloPermission answer: yes");
    // A second plain client loads the same session: the whole conversation, from the updates alone.
    const other = h.bridge();
    await other.initialize();
    await other.agent.request("session/load", { sessionId, cwd: h.cwd, mcpServers: [] });
    const conversation = other.updates(sessionId).flatMap((u: SessionNotification) =>
      (u.update.sessionUpdate === "user_message_chunk" || u.update.sessionUpdate === "agent_message_chunk") && u.update.content.type === "text" ? [`${u.update.sessionUpdate}:${u.update.content.text}`] : [],
    );
    expect(conversation).toEqual(["user_message_chunk:hello", "agent_message_chunk:Fake reply to: hello", "user_message_chunk:permission", "agent_message_chunk:Permission answer: yes"]);
  }, 60_000);

  test("a cut and its end with a prompt open: reconnecting, connected, and the prompt answered only when its turn ends", async () => {
    const proxy = await CutProxy.start({ target: h.daemon.listen });
    try {
      const agentId = await h.mobile.create(h.cwd, "fake-slow15/default", "cut");
      const client = h.bridge(["--host", proxy.listen], { PASEO_HOME: undefined });
      await client.initialize();
      await client.agent.request("session/resume", { sessionId: agentId, cwd: h.cwd });
      let answeredAt = 0;
      const prompt = client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "slow" }] }).then((r) => {
        answeredAt = Date.now();
        return r;
      });
      await client.waitFor(() => (client.agentText(agentId).includes("chunk 1") ? true : undefined), 15_000, "the first chunk");
      const cutAt = Date.now();
      void proxy.cut(5000);
      const states = () => client.notifications("_paseo/connection").map((n) => (n.params as { state: string }).state);
      await client.waitFor(() => (states().includes("reconnecting") ? true : undefined), 10_000, "reconnecting");
      await client.waitFor(() => (states().includes("connected") ? true : undefined), 30_000, "connected");
      const connectedMs = Date.now() - cutAt;
      expect(answeredAt).toBe(0);
      const response = await prompt;
      console.log(`cut of 5 s with a prompt open: connected after ${connectedMs} ms, prompt answered ${answeredAt - cutAt} ms after the cut (${response.stopReason})`);
      expect(states()).toEqual(["reconnecting", "connected"]);
      expect(response.stopReason).toBe("end_turn");
      expect(answeredAt - cutAt).toBeGreaterThan(connectedMs);
    } finally {
      await proxy.close();
    }
  }, 90_000);
});
