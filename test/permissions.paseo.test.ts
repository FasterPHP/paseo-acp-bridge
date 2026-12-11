// Permission requests against a scratch daemon (bridge-permissions "Open request on resume",
// "Persistent allow actions offered"). A second fake provider, `fakeb`, offers only allow and deny.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { AcpTestClient } from "./acp-client.ts";
import { spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, fakeProviderEntry, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

function permissionRequests(client: AcpTestClient) {
  return client.received.flatMap((entry) => (entry.kind === "request" && entry.method === "session/request_permission" ? [entry.params as { options: unknown[]; _meta?: { paseo?: { permissionId?: string } }; toolCall: { toolCallId: string } }] : []));
}

describe.skipIf(!gate.enabled)(`permissions against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let mobile: MobileClient;
  let cwd: string;
  const clients: AcpTestClient[] = [];

  beforeAll(async () => {
    const base = process.env.PASEO_BRIDGE_TEST_BASE!;
    cwd = join(base, "work");
    mkdirSync(cwd, { recursive: true });
    daemon = await startScratchDaemon({ providers: { fakeb: fakeProviderEntry("Fake basic", join(base, "fakeb.log"), ["--permission-options", "basic"]) } });
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
  }, 90_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await mobile?.close().catch(() => undefined);
    await daemon?.stop();
  }, 60_000);

  function bridge(provider = "fake"): AcpTestClient {
    const client = spawnBridge(["--provider", provider, "--debug"], daemon.env());
    client.permission = { kind: "manual" };
    clients.push(client);
    return client;
  }

  test("Open request on resume: the request arrives exactly once, after the resume's answer, with the options and permissionId a load gives", async () => {
    const agentId = await mobile.create(cwd, "fake/default", "open request");
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "permission");
    await mobile.waitForEvent(agentId, "permission_requested");
    const paseoId = mobile.permissions(agentId)[0]!.requestId;

    const resumer = bridge();
    await resumer.initialize();
    let seenBefore = -1;
    await resumer.agent.request("session/resume", { sessionId: agentId, cwd }).then(() => {
      seenBefore = permissionRequests(resumer).length;
    });
    expect(seenBefore).toBe(0);
    await resumer.waitFor(() => (permissionRequests(resumer).length > 0 ? true : undefined), 15_000, "the request after the resume");
    await Bun.sleep(1000);
    expect(permissionRequests(resumer)).toHaveLength(1);

    const loader = bridge();
    await loader.initialize();
    await loader.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
    await loader.waitFor(() => (permissionRequests(loader).length > 0 ? true : undefined), 15_000, "the request after the load");
    await Bun.sleep(500);
    expect(permissionRequests(loader)).toHaveLength(1);

    const [fromResume] = permissionRequests(resumer);
    const [fromLoad] = permissionRequests(loader);
    expect(fromResume!.options).toEqual(fromLoad!.options);
    expect(fromResume!._meta?.paseo?.permissionId).toBe(paseoId);
    expect(fromLoad!._meta?.paseo?.permissionId).toBe(paseoId);
    expect(fromResume!.toolCall.toolCallId).toBe(fromLoad!.toolCall.toolCallId);

    // Nothing was answered on the client's behalf: the request is still open in Paseo.
    expect(mobile.streamEvents(agentId, "permission_resolved")).toHaveLength(0);
    await mobile.answer(agentId, paseoId, "no");
    await mobile.waitForEvent(agentId, "turn_completed");
  }, 90_000);

  test("Only allow and deny: a request with exactly those two actions is offered as allow_once and reject_once", async () => {
    const client = bridge("fakeb");
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
    await mobile.watch(sessionId);
    const prompt = client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] });
    const pending = await client.nextPermission(15_000);
    await mobile.waitForEvent(sessionId, "permission_requested");
    const actions = mobile.permissions(sessionId)[0]!;
    expect(pending.request.options.map((o) => [o.optionId, o.name, o.kind])).toEqual([
      ["allow", "Allow", "allow_once"],
      ["deny", "Deny", "reject_once"],
    ]);
    pending.answer("allow");
    expect((await prompt).stopReason).toBe("end_turn");
    await mobile.waitFor(() => mobile.streamEvents(sessionId, "permission_resolved").find((e) => e.message.event.requestId === actions.requestId), 10_000, "the resolution");
    expect(mobile.streamEvents(sessionId, "permission_resolved")[0]!.message.event.resolution).toEqual({ behavior: "allow", selectedActionId: "allow" });
  }, 90_000);

  test("Persistent action present: allow, a persistent allow action and deny are offered in that order, the second allow_always, and choosing it sends its ID to Paseo", async () => {
    const client = bridge("fake");
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
    await mobile.watch(sessionId);
    const prompt = client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "permission" }] });
    const pending = await client.nextPermission(15_000);
    await mobile.waitForEvent(sessionId, "permission_requested");
    const request = mobile.permissions(sessionId)[0]!;
    // How Paseo 0.18.1 represents the provider's allow_always option: an action with only an ID, a
    // label and behavior allow (no variant, no intent), the ACP kind kept in metadata.options.
    expect(request.actions).toEqual([
      { id: "yes", label: "Yes", behavior: "allow" },
      { id: "yes-always", label: "Yes, always", behavior: "allow" },
      { id: "no", label: "No", behavior: "deny" },
    ]);
    const raw = mobile.streamEvents(sessionId, "permission_requested")[0]!.message.event.request as { metadata?: { options?: { optionId: string; kind: string }[] }; suggestions?: unknown };
    expect(raw.metadata?.options?.map((o) => [o.optionId, o.kind])).toEqual([["yes", "allow_once"], ["yes-always", "allow_always"], ["no", "reject_once"]]);
    expect(raw.suggestions).toBeUndefined();
    expect(pending.request.options.map((o) => [o.optionId, o.name, o.kind])).toEqual([
      ["yes", "Yes", "allow_once"],
      ["yes-always", "Yes, always", "allow_always"],
      ["no", "No", "reject_once"],
    ]);
    pending.answer("yes-always");
    expect((await prompt).stopReason).toBe("end_turn");
    const resolved = await mobile.waitFor(() => mobile.streamEvents(sessionId, "permission_resolved").find((e) => e.message.event.requestId === request.requestId), 10_000, "the resolution");
    expect(resolved.message.event.resolution).toEqual({ behavior: "allow", selectedActionId: "yes-always" });
  }, 90_000);
});
