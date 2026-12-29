// Two clients on one agent against a scratch daemon (bridge-permissions, protocol-paseo-extensions,
// bridge-sessions "Turn rule"): the bridge's ACP client and "mobile", a second Paseo client. A
// foreign turn, permissions forwarded with Paseo's actions and answered on either side, the
// withdrawal order, both answering within 50 ms (20 times), a cancel with a request open, the
// refusal while a foreign turn runs, and what `steer` does in a running turn.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AcpTestClient } from "./acp-client.ts";
import { caught } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { kinds, startHarness, turnEnds, turns, type Harness } from "./session-harness.ts";
import { daemonTestGate } from "./scratch-daemon.ts";

const gate = daemonTestGate();

interface Resolved {
  sessionId: string;
  permissionId: string;
  toolCallId?: string;
  behavior: string;
  optionId?: string;
}

function resolvedNotices(client: AcpTestClient, permissionId?: string): Resolved[] {
  return client
    .notifications("_paseo/permission_resolved")
    .map((n) => n.params as Resolved)
    .filter((params) => permissionId === undefined || params.permissionId === permissionId);
}

function mobileResolution(mobile: MobileClient, agentId: string, requestId: string): Record<string, unknown> | undefined {
  const event = mobile.streamEvents(agentId, "permission_resolved").find((e) => e.message.event.requestId === requestId);
  return event?.message.event.resolution as Record<string, unknown> | undefined;
}

describe.skipIf(!gate.enabled)(`two clients against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let h: Harness;
  let other: MobileClient;

  beforeAll(async () => {
    h = await startHarness();
    other = await MobileClient.connect({ endpoint: h.daemon.listen, home: h.daemon.home });
  }, 90_000);

  afterAll(async () => {
    await other?.close();
    await h?.stop();
  }, 60_000);

  /** A bridge client with `agentId` loaded, and mobile watching it. */
  async function loaded(agentId: string, client = h.bridge()): Promise<AcpTestClient> {
    await h.mobile.watch(agentId);
    await client.initialize();
    await client.agent.request("session/load", { sessionId: agentId, cwd: h.cwd, mcpServers: [] });
    return client;
  }

  test("foreign turn: _paseo/turn origin other, the user message and the streamed answer", async () => {
    const agentId = await h.mobile.create(h.cwd);
    const client = await loaded(agentId);
    await h.mobile.prompt(agentId, "please use tools");
    await client.waitFor(() => (turns(client, agentId).includes("completed:other") ? true : undefined), 15_000, "the foreign turn");
    const updates = client.updates(agentId);
    expect(kinds(updates)).toEqual(["user_message_chunk", "agent_thought_chunk", "tool_call", "tool_call", "tool_call", "plan", "agent_message_chunk"]);
    const user = updates[0]!.update;
    expect(user.sessionUpdate === "user_message_chunk" && user.content.type === "text" ? user.content.text : "").toBe("please use tools");
    expect(client.agentText(agentId)).toBe("Done with the tools.");
    expect(turns(client, agentId)).toEqual(["started:other", "completed:other"]);
  }, 60_000);

  test("three actions from a foreign turn, answered on mobile with No: permission_resolved, then $/cancel_request", async () => {
    const agentId = await h.mobile.create(h.cwd);
    const client = await loaded(agentId);
    client.permission = { kind: "manual" };
    await h.mobile.prompt(agentId, "permission");
    const pending = await client.nextPermission(15_000);
    await h.mobile.waitForEvent(agentId, "permission_requested");
    const paseo = h.mobile.permissions(agentId)[0]!;
    const request = pending.request;
    expect(request.options.map((o) => [o.optionId, o.name, o.kind])).toEqual([
      ["yes", "Yes", "allow_once"],
      ["yes-always", "Yes, always", "allow_always"],
      ["no", "No", "reject_once"],
    ]);
    expect((request._meta as { paseo: { permissionId: string } }).paseo.permissionId).toBe(paseo.requestId);
    const toolCallId = request.toolCall.toolCallId;
    expect(client.updates(agentId).some((u) => u.update.sessionUpdate === "tool_call" && u.update.toolCallId === toolCallId)).toBe(true);

    await h.mobile.answer(agentId, paseo.requestId, "no");
    const settled = await pending.settled;
    expect(settled.outcome.outcome).toBe("cancelled");
    const noticeAt = client.received.findIndex((r) => r.kind === "notification" && r.method === "_paseo/permission_resolved");
    const cancelAt = client.received.findIndex((r) => r.kind === "cancel_request" && r.requestId === pending.jsonRpcId);
    console.log(`answered on mobile: notification at ${noticeAt}, $/cancel_request at ${cancelAt}`);
    expect(noticeAt).toBeGreaterThanOrEqual(0);
    expect(cancelAt).toBeGreaterThan(noticeAt);
    expect(resolvedNotices(client)).toEqual([{ sessionId: agentId, permissionId: paseo.requestId, toolCallId, behavior: "deny", optionId: "no" }]);
    await client.waitFor(() => (turns(client, agentId).includes("completed:other") ? true : undefined), 15_000, "the end of the turn");
    expect(client.agentText(agentId)).toBe("Permission answer: no");
    const resolution = mobileResolution(h.mobile, agentId, paseo.requestId);
    console.log(`Paseo's resolution of a request answered on mobile: ${JSON.stringify(resolution)}`);
  }, 60_000);

  test("chooser answered by the client with the second allow option: Paseo and mobile see that action ID", async () => {
    const client = h.bridge();
    client.permission = { kind: "option", optionId: "yes-always" };
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await h.mobile.watch(sessionId);
    expect((await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] })).stopReason).toBe("end_turn");
    expect(client.agentText(sessionId)).toBe("Permission answer: yes-always");
    const requestId = h.mobile.permissions(sessionId)[0]!.requestId;
    await h.mobile.waitFor(() => mobileResolution(h.mobile, sessionId, requestId), 10_000, "the resolution");
    expect(mobileResolution(h.mobile, sessionId, requestId)).toEqual({ behavior: "allow", selectedActionId: "yes-always" });
    expect(resolvedNotices(client)).toEqual([]);
  }, 60_000);

  test("both answer within 50 ms, 20 times: one wins, and the loser learns the real outcome", async () => {
    const client = h.bridge();
    client.permission = { kind: "manual" };
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await h.mobile.watch(sessionId);
    const outcomes: string[] = [];
    let mobileRejected = 0;
    for (let rep = 0; rep < 20; rep++) {
      const prompt = client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] });
      const pending = await client.nextPermission(15_000);
      const before = h.mobile.permissions(sessionId).length;
      await h.mobile.waitFor(() => h.mobile.permissions(sessionId)[rep], 10_000, "mobile's request");
      const requestId = h.mobile.permissions(sessionId)[rep]!.requestId;
      expect(before).toBeGreaterThanOrEqual(rep);
      const clientDelay = Math.floor(Math.random() * 50);
      const mobileDelay = Math.floor(Math.random() * 50);
      await Promise.all([
        Bun.sleep(clientDelay).then(() => pending.answer("yes")),
        Bun.sleep(mobileDelay).then(() =>
          h.mobile.answer(sessionId, requestId, "no").catch(() => {
            mobileRejected++;
          }),
        ),
      ]);
      expect((await prompt).stopReason).toBe("end_turn");
      const resolution = await h.mobile.waitFor(() => mobileResolution(h.mobile, sessionId, requestId), 10_000, "the resolution");
      const winner = resolution.selectedActionId as string;
      expect(["yes", "no"]).toContain(winner);
      const answers = client.agentText(sessionId).match(/Permission answer: [a-z-]+/g) ?? [];
      expect(answers[rep]).toBe(`Permission answer: ${winner}`);
      const withdrawn = client.received.some((r) => r.kind === "cancel_request" && r.requestId === pending.jsonRpcId);
      if (winner === "no") {
        const notice = await client.waitFor(() => resolvedNotices(client, requestId)[0], 10_000, "the real outcome");
        expect(notice).toMatchObject({ permissionId: requestId, behavior: "deny", optionId: "no" });
      } else {
        await Bun.sleep(100);
        expect(resolvedNotices(client, requestId)).toEqual([]);
      }
      outcomes.push(`${rep}: client ${clientDelay} ms, mobile ${mobileDelay} ms, winner ${winner === "yes" ? "client" : "mobile"}${withdrawn ? " (withdrawn)" : ""}`);
    }
    console.log(`race outcomes:\n${outcomes.join("\n")}\nmobile's answer rejected ${mobileRejected} times`);
    expect(outcomes).toHaveLength(20);
  }, 180_000);

  test("cancel with a request open: Paseo cancels the turn and no action is chosen", async () => {
    const client = h.bridge();
    client.permission = { kind: "manual" };
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await h.mobile.watch(sessionId);
    const prompt = client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] });
    const pending = await client.nextPermission(15_000);
    await client.agent.notify("session/cancel", { sessionId });
    pending.cancel();
    expect((await prompt).stopReason).toBe("cancelled");
    await h.mobile.waitForEvent(sessionId, "turn_canceled");
    const requestId = h.mobile.permissions(sessionId)[0]!.requestId;
    const resolution = await h.mobile.waitFor(() => mobileResolution(h.mobile, sessionId, requestId), 10_000, "the resolution");
    console.log(`resolution after a cancel: ${JSON.stringify(resolution)}`);
    expect(resolution.selectedActionId).toBeUndefined();
    expect(resolution.behavior).toBe("deny");
    expect(resolvedNotices(client)).toEqual([]);
  }, 60_000);

  test("turn rule: a prompt while a foreign turn runs is refused with turn_running, nothing is sent, the turn goes on", async () => {
    const agentId = await h.mobile.create(h.cwd);
    const client = await loaded(agentId);
    await h.mobile.prompt(agentId, "held");
    // At once, before the bridge's client has seen the turn start: the snapshot refuses it.
    const early = await caught(client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "hello early" }] }));
    await client.waitFor(() => (turns(client, agentId).includes("started:other") ? true : undefined), 15_000, "the foreign turn");
    const late = await caught(client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "hello late" }] }));
    for (const error of [early, late]) {
      expect(error.code).toBe(-32603);
      expect(error.data).toMatchObject({ paseo: { error: "turn_running" } });
      expect(error.message).toBe("A turn is already running; wait for it to end or cancel it");
    }
    await Bun.sleep(500);
    const users = h.mobile.streamEvents(agentId, "timeline").filter((e) => (e.message.event.item as { type: string }).type === "user_message");
    expect(users.map((e) => (e.message.event.item as { text: string }).text)).toEqual(["held"]);
    expect(h.mobile.streamEvents(agentId, "turn_canceled")).toHaveLength(0);
    expect(h.mobile.assistantText(agentId)).toBe("Holding until cancelled.");
    await h.mobile.cancel(agentId);
    await turnEnds(h.mobile, agentId, 1);
    // Idle again: the client's prompt goes through.
    expect((await client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "hello" }] })).stopReason).toBe("end_turn");
  }, 60_000);

  test("Cancel another client's turn: mobile's held turn is cancelled by the bridge client's session/cancel, with origin other", async () => {
    const agentId = await h.mobile.create(h.cwd);
    const client = await loaded(agentId);
    await h.mobile.prompt(agentId, "held");
    await client.waitFor(() => (turns(client, agentId).includes("started:other") ? true : undefined), 15_000, "the foreign turn");
    expect(client.stderr).not.toContain("cancelling a turn started elsewhere");
    await client.agent.notify("session/cancel", { sessionId: agentId });
    await h.mobile.waitForEvent(agentId, "turn_canceled");
    await client.waitFor(() => (turns(client, agentId).includes("cancelled:other") ? true : undefined), 15_000, "the cancelled end");
    expect(turns(client, agentId)).toEqual(["started:other", "cancelled:other"]);
    expect(client.stderr).toContain("cancelling a turn started elsewhere");
    // The agent is idle again: the client's own prompt goes through.
    expect((await client.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "hello" }] })).stopReason).toBe("end_turn");
  }, 60_000);

  test("Nothing running: session/cancel on an idle agent sends nothing to the daemon", async () => {
    const agentId = await h.mobile.create(h.cwd);
    const client = await loaded(agentId);
    const before = h.mobile.streamEvents(agentId).length;
    await client.agent.notify("session/cancel", { sessionId: agentId });
    await client.waitFor(() => (client.stderr.includes("cancel ignored: no turn is running") ? true : undefined), 15_000, "the ignored cancel");
    await Bun.sleep(500);
    expect(h.mobile.streamEvents(agentId, "turn_canceled")).toHaveLength(0);
    expect(h.mobile.streamEvents(agentId)).toHaveLength(before);
    expect(client.stderr).not.toContain("cancelling a turn started elsewhere");
    expect(turns(client, agentId)).toEqual([]);
  }, 60_000);

  test("steer, recorded: on an idle agent an ordinary turn; in a running turn it interrupts, as interrupt does", async () => {
    const agentId = await h.mobile.create(h.cwd);
    await h.mobile.watch(agentId);
    await other.prompt(agentId, "hello idle", { activeTurnBehavior: "steer" });
    await turnEnds(h.mobile, agentId, 1);
    const idle = h.mobile.streamEvents(agentId).map((e) => e.message.event.type);
    console.log(`steer on an idle agent: ${idle.join(", ")}; text ${JSON.stringify(h.mobile.assistantText(agentId))}`);
    expect(idle.slice(0, 2)).toEqual(["timeline", "turn_started"]); // the user message, then its turn (0.23)
    const from = h.mobile.streamEvents(agentId).length;
    await h.mobile.prompt(agentId, "held");
    await h.mobile.waitFor(() => (h.mobile.assistantText(agentId).includes("Holding") ? true : undefined), 15_000, "the held turn");
    await other.prompt(agentId, "steer note", { activeTurnBehavior: "steer" });
    await Bun.sleep(2000);
    const during = h.mobile.streamEvents(agentId).slice(from).map((e) => {
      const event = e.message.event as { type: string; turnId?: string; item?: { type: string; text?: string } };
      return [event.type, event.turnId?.slice(0, 8), event.item?.type, event.item?.text].filter(Boolean).join(":");
    });
    console.log(`steer in a running held turn:\n  ${during.join("\n  ")}`);
    // Recorded with Paseo 0.17.5 and an ACP provider: a human sender's steer interrupts the running
    // turn (Paseo cancels it at the provider, then starts a new turn with the steered text), as
    // interrupt does; still so in 0.23.0. This assertion flags a change in a later Paseo.
    const types = during.map((line) => line.split(":")[0]);
    expect(types).toEqual(["timeline", "turn_started", "timeline", "turn_canceled", "timeline", "turn_started", "timeline", "turn_completed"]);
    expect(during[4]).toContain("user_message:steer note");
  }, 60_000);
});
