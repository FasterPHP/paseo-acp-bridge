// A raw ndjson ACP agent for the test client's own test: on a prompt it sends a permission request
// (JSON-RPC id 99), withdraws it with `$/cancel_request`, waits for the client's answer, and ends the
// turn with a message naming that answer. Written without the SDK so the withdrawal is exact.
const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
let buffer = "";
let promptId: unknown;
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  let index: number;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === "") continue;
    const message = JSON.parse(line) as { id?: unknown; method?: string; params?: { sessionId?: string }; result?: { outcome?: unknown } };
    if (message.method === "initialize") write({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    else if (message.method === "session/new") write({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s1" } });
    else if (message.method === "session/prompt") {
      promptId = message.id;
      write({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          sessionId: "s1",
          toolCall: { toolCallId: "c1", title: "Write", status: "pending" },
          options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
        },
      });
      write({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 99 } });
    } else if (message.id === 99) {
      const outcome = JSON.stringify(message.result?.outcome ?? message);
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer ${outcome}` } } } });
      write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  }
}
