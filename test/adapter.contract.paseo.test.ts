// The adapter's contract against a real scratch daemon: identity, the internal calls, and the
// SDK's reconnect through a cut. Outcomes of the calls the bridge does not use yet are printed, so
// a client upgrade shows what changed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type PaseoConnection, type PaseoConnectionState } from "../src/paseo-adapter.ts";
import { CutProxy } from "./cut-proxy.ts";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

async function settle(promise: Promise<unknown>): Promise<string> {
  try {
    return `resolved ${JSON.stringify(await promise)}`;
  } catch (error) {
    return `rejected ${error instanceof Error ? error.message : String(error)}`;
  }
}

describe.skipIf(!gate.enabled)(`adapter contract against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let connection: PaseoConnection;
  let mobile: MobileClient;
  let cwd: string;
  const credential = () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim();

  beforeAll(async () => {
    daemon = await startScratchDaemon();
    connection = await connect({ endpoint: daemon.listen, localCredential: credential });
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
    mkdirSync(cwd, { recursive: true });
  }, 90_000);

  afterAll(async () => {
    await connection?.close();
    await mobile?.close();
    await daemon?.stop();
  }, 60_000);

  test("identity: serverId and version from server_info, connected", () => {
    expect(connection.serverId()).toBe(daemon.serverId ?? null);
    expect(connection.serverVersion()).toBe("0.18.1");
    expect(connection.connectionState()).toEqual({ status: "connected" });
  });

  test("cancelAgent cancels a running turn", async () => {
    const agentId = await mobile.create(cwd);
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "held");
    await mobile.waitFor(() => (mobile.assistantText(agentId).includes("Holding") ? true : undefined));
    await connection.cancelAgent(agentId);
    await mobile.waitForEvent(agentId, "turn_canceled");
  }, 30_000);

  test("the setters and importAgent are callable and settle", async () => {
    const agentId = await mobile.create(cwd);
    const outcomes = {
      setAgentMode: await settle(connection.setAgentMode(agentId, "no-such-mode")),
      setAgentModel: await settle(connection.setAgentModel(agentId, null)),
      setAgentThinkingOption: await settle(connection.setAgentThinkingOption(agentId, null)),
      importAgent: await settle(connection.importAgent({ provider: "fake", sessionId: "no-such-session", cwd })),
    };
    console.log("adapter contract outcomes:", JSON.stringify(outcomes, null, 2));
    for (const outcome of Object.values(outcomes)) expect(outcome).toMatch(/^(resolved|rejected) /);
  }, 60_000);

  test("subscribeConnectionStatus follows a cut and the SDK reconnects", async () => {
    const proxy = await CutProxy.start({ target: daemon.listen });
    const through = await connect({ endpoint: proxy.listen, localCredential: credential });
    const states: { at: number; state: PaseoConnectionState }[] = [];
    const started = Date.now();
    const unsubscribe = through.subscribeConnectionStatus((state) => states.push({ at: Date.now() - started, state }));
    try {
      await proxy.cut(5000);
      await proxy.restored();
      const deadline = Date.now() + 40_000;
      while (through.connectionState().status !== "connected" && Date.now() < deadline) await Bun.sleep(100);
      console.log("states through a 5 s cut:", JSON.stringify(states.map((s) => ({ at: s.at, status: s.state.status, ...(s.state.status === "disconnected" ? { nextRetryAt: s.state.nextRetryAt } : {}), ...(s.state.status === "connecting" ? { attempt: s.state.attempt } : {}) }))));
      expect(states.some((s) => s.state.status === "disconnected")).toBe(true);
      expect(through.connectionState()).toEqual({ status: "connected" });
      expect(through.serverId()).toBe(daemon.serverId ?? null);
    } finally {
      unsubscribe();
      await through.close();
      await proxy.close();
    }
  }, 60_000);

  test("timeline refetch returns projected entries with cursors", async () => {
    const agentId = await mobile.create(cwd);
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "tools");
    await mobile.waitForEvent(agentId, "turn_completed");
    const page = await connection.api.agents.ref(agentId).timeline.refetch({ direction: "after", cursor: undefined, limit: 100 });
    expect(page.projection).toBe("projected");
    expect(page.entries.map((entry) => entry.item.type)).toEqual(["user_message", "reasoning", "tool_call", "tool_call", "tool_call", "todo", "assistant_message"]);
    expect(page.startCursor?.seq).toBe(1);
    expect(typeof page.epoch).toBe("string");
  }, 30_000);
});
