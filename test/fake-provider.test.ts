// The fake provider driven directly by the ACP test client, one test per word.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpTestClient } from "./acp-client.ts";
import { FAKE_PROVIDER_MAIN } from "./scratch-daemon.ts";
import { chooseWord, FAKE_PROVIDER_INFO } from "./fake-provider/main.ts";

const clients: AcpTestClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

function fake(args: string[] = []): { client: AcpTestClient; log: string; dir: string } {
  const dir = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "fake-"));
  const log = join(dir, "fake.log");
  const client = AcpTestClient.spawn({ command: [process.execPath, FAKE_PROVIDER_MAIN, "--log", log, ...args] });
  clients.push(client);
  return { client, log, dir };
}

function logEvents(path: string): { event: string; data: any }[] {
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

async function session(client: AcpTestClient, cwd = "/tmp/w"): Promise<string> {
  await client.initialize();
  return (await client.connection.newSession({ cwd, mcpServers: [] })).sessionId;
}

const prompt = (client: AcpTestClient, sessionId: string, text: string) => client.connection.prompt({ sessionId, prompt: [{ type: "text", text }] });

describe("fake provider", () => {
  test("words are chosen whole and case-insensitively", () => {
    expect(chooseWord("please use TOOLS now")).toBe("tools");
    expect(chooseWord("toolset")).toBe("reply");
    expect(chooseWord("ask permission")).toBe("permission");
    expect(chooseWord("held")).toBe("held");
    expect(chooseWord("slow please")).toBe("slow");
    expect(chooseWord("fail")).toBe("fail");
    expect(chooseWord("usage")).toBe("usage");
  });

  test("initialize reports its agentInfo and logs what the client advertised", async () => {
    const { client, log } = fake();
    const response = await client.initialize();
    expect(response.agentInfo).toEqual({ ...FAKE_PROVIDER_INFO });
    expect(response.agentCapabilities?.loadSession).toBe(false);
    const initialize = logEvents(log).find((entry) => entry.event === "initialize");
    expect(initialize?.data.clientInfo).toEqual({ name: "acp-test-client", version: "0.0.0" });
    expect(initialize?.data.clientCapabilities.terminal).toBe(false);
  });

  test("default reply", async () => {
    const { client } = fake();
    const id = await session(client);
    expect((await prompt(client, id, "hello")).stopReason).toBe("end_turn");
    expect(client.agentText(id)).toBe("Fake reply to: hello");
  });

  test("tools: thought, read, edit with a diff, execute exiting 1, plan, and no terminal content", async () => {
    const { client } = fake();
    const id = await session(client, "/tmp/w");
    expect((await prompt(client, id, "use tools")).stopReason).toBe("end_turn");
    const kinds = client.updates(id).map((n) => n.update.sessionUpdate);
    expect(kinds).toEqual([
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "plan",
      "agent_message_chunk",
    ]);
    const calls = client.updates(id).flatMap((n) => (n.update.sessionUpdate === "tool_call" ? [n.update] : []));
    expect(calls.map((call) => call.kind)).toEqual(["read", "edit", "execute"]);
    const updates = client.updates(id).flatMap((n) => (n.update.sessionUpdate === "tool_call_update" ? [n.update] : []));
    expect(updates[1]?.content?.[0]).toMatchObject({ type: "diff", oldText: "# Example\n", newText: "# Example\n\nMore.\n" });
    expect(updates[2]?.rawOutput).toEqual({ output: "command failed\n", exitCode: 1 });
    expect(JSON.stringify(client.updates(id))).not.toContain('"terminal"');
  });

  test("permission: three options, two of them allow options, answered with the second allow option", async () => {
    const { client, log } = fake();
    client.permission = { kind: "option", optionId: "yes-always" };
    const id = await session(client);
    expect((await prompt(client, id, "permission please")).stopReason).toBe("end_turn");
    const request = client.pending[0]!.request;
    expect(request.options.map((o) => [o.optionId, o.name, o.kind])).toEqual([
      ["yes", "Yes", "allow_once"],
      ["yes-always", "Yes, always", "allow_always"],
      ["no", "No", "reject_once"],
    ]);
    expect(client.agentText(id)).toBe("Permission answer: yes-always");
    expect(logEvents(log).find((entry) => entry.event === "permission/response")?.data).toEqual({ outcome: { outcome: "selected", optionId: "yes-always" } });
  });

  test("permission answered cancelled", async () => {
    const { client } = fake();
    client.permission = { kind: "cancelled" };
    const id = await session(client);
    await prompt(client, id, "permission");
    expect(client.agentText(id)).toBe("Permission answer: cancelled");
  });

  test("held waits for session/cancel", async () => {
    const { client } = fake();
    const id = await session(client);
    const turn = prompt(client, id, "held");
    await client.waitFor(() => (client.agentText(id).includes("Holding") ? true : undefined));
    await client.connection.cancel({ sessionId: id });
    expect((await turn).stopReason).toBe("cancelled");
  });

  test("slow sends a chunk a second and ends early on cancel", async () => {
    const { client } = fake(["--slow-seconds", "30"]);
    const id = await session(client);
    const turn = prompt(client, id, "slow");
    await client.waitFor(() => (client.agentText(id).includes("chunk 2") ? true : undefined), 5000);
    await client.connection.cancel({ sessionId: id });
    expect((await turn).stopReason).toBe("cancelled");
    expect(client.agentText(id)).not.toContain("chunk 5");
  });

  test("usage: chunked thought and answer, a usage_update and token usage on the response", async () => {
    const { client } = fake();
    const id = await session(client);
    const response = await prompt(client, id, "usage");
    expect(response).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 34, totalTokens: 1234 } });
    expect(client.agentText(id)).toBe("Usage: reported.");
  });

  test("fail fails the prompt with a JSON-RPC error", async () => {
    const { client } = fake();
    const id = await session(client);
    await expect(prompt(client, id, "fail")).rejects.toMatchObject({ message: expect.stringContaining("fake provider failure") });
  });

  test("--sessions persists sessions, lists them and replays them on load", async () => {
    const first = fake([]);
    const sessions = join(first.dir, "sessions.json");
    await first.client.close();
    clients.length = 0;
    const writer = fake(["--sessions", sessions]);
    const init = await writer.client.initialize();
    expect(init.agentCapabilities?.loadSession).toBe(true);
    expect(init.agentCapabilities?.sessionCapabilities?.list).toEqual({});
    const id = (await writer.client.connection.newSession({ cwd: "/tmp/w", mcpServers: [] })).sessionId;
    await prompt(writer.client, id, "hello");
    const sent = writer.client.updates(id).map((n) => n.update);
    await writer.client.close();

    const reader = fake(["--sessions", sessions]);
    await reader.client.initialize();
    const listed = await reader.client.connection.listSessions({});
    expect(listed.sessions.map((s) => [s.sessionId, s.cwd, s.title])).toEqual([[id, "/tmp/w", "hello"]]);
    await reader.client.connection.loadSession({ sessionId: id, cwd: "/tmp/w", mcpServers: [] });
    expect(reader.client.updates(id).map((n) => n.update)).toEqual([{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } }, ...sent]);
  });
});

describe("ACP test client", () => {
  test("records a withdrawn permission request and answers it cancelled", async () => {
    const client = AcpTestClient.spawn({ command: [process.execPath, join(import.meta.dir, "fixtures", "withdrawing-agent.ts")], permission: { kind: "manual" } });
    clients.push(client);
    await client.initialize();
    const { sessionId } = await client.connection.newSession({ cwd: "/tmp/w", mcpServers: [] });
    expect((await prompt(client, sessionId, "go")).stopReason).toBe("end_turn");
    const kinds = client.received.map((entry) => entry.kind);
    expect(kinds).toEqual(["request", "cancel_request", "update"]);
    expect(client.received[1]).toMatchObject({ kind: "cancel_request", requestId: 99 });
    expect(client.pending[0]!.jsonRpcId).toBe(99);
    expect(client.agentText(sessionId)).toBe('answer {"outcome":"cancelled"}');
  });
});
