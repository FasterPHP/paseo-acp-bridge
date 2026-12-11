// A daemon stopped while this bridge's turn runs (bridge-sessions "Cancelled turns end their
// requests"): the daemon cancels its running turns as it shuts down, and the bridge's prompt then
// fails with `turn_failed` ("Paseo stopped while this turn was running"), never `cancelled`. A stop
// from another client with the connection up still ends the prompt `cancelled`. Paseo 0.20 closes
// its connections on a stop without ending the turns, so the bridge tells the stop from a cut by
// the home's `paseo.pid`; a host target has no such signal, and its prompt is answered after the
// daemon is back: the agent is closed and the turn never finished, so `turn_failed` again.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { AGENT_CLOSED_MESSAGE, DAEMON_STOPPED_MESSAGE } from "../src/bridged-session.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

describe.skipIf(!gate.enabled)(`daemon stopped under a running turn${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let cwd: string;
  let mobile: MobileClient;
  const clients: AcpTestClient[] = [];

  beforeAll(async () => {
    daemon = await startScratchDaemon();
    cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
    mkdirSync(cwd, { recursive: true });
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
  }, 90_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await mobile?.close().catch(() => undefined);
    await daemon?.stop();
  }, 60_000);

  async function started(args: string[] = []): Promise<{ client: AcpTestClient; sessionId: string }> {
    const client = spawnBridge(["--provider", "fake", "--debug", ...args], daemon.env());
    clients.push(client);
    await client.initialize();
    const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
    return { client, sessionId };
  }

  test("Another client stops this bridge's turn, the connection staying up: cancelled", async () => {
    const { client, sessionId } = await started();
    const prompt = client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "held" }] });
    await client.waitFor(() => (client.notifications("_paseo/turn").some((n) => (n.params as { state: string }).state === "started") ? true : undefined), 15_000, "the turn");
    await mobile.watch(sessionId);
    await mobile.cancel(sessionId);
    expect((await prompt).stopReason).toBe("cancelled");
  }, 60_000);

  test("The daemon stops under the turn: the prompt fails with turn_failed and says Paseo stopped", async () => {
    const { client, sessionId } = await started();
    const prompt = caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "held" }] }));
    await client.waitFor(() => (client.notifications("_paseo/turn").some((n) => (n.params as { state: string }).state === "started") ? true : undefined), 15_000, "the turn");
    await daemon.stop();
    const error = await prompt;
    expect(error.message).toBe(DAEMON_STOPPED_MESSAGE);
    expect(error.data).toMatchObject({ paseo: { error: "turn_failed" } });
  }, 60_000);

  test("A host target, the daemon stopped under the turn and started again: the prompt fails with turn_failed, the agent closed", async () => {
    // The previous test stopped the shared daemon; this one needs its own to restart.
    await daemon.stop().catch(() => undefined);
    daemon = await startScratchDaemon();
    const { home, port } = daemon;
    const { client, sessionId } = await started(["--host", `127.0.0.1:${port}`]);
    const prompt = caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "held" }] }));
    await client.waitFor(() => (client.notifications("_paseo/turn").some((n) => (n.params as { state: string }).state === "started") ? true : undefined), 15_000, "the turn");
    await daemon.stop({ keepHome: true });
    daemon = await startScratchDaemon({ home, port });
    const error = await prompt;
    expect(error.message).toBe(`The turn failed: ${AGENT_CLOSED_MESSAGE}`);
    expect(error.data).toMatchObject({ paseo: { error: "turn_failed" } });
    const ends = client.notifications("_paseo/turn").map((n) => n.params as { state: string; recovered?: boolean }).filter((p) => p.state !== "started");
    expect(ends).toEqual([expect.objectContaining({ state: "failed", recovered: true })]);
  }, 120_000);
});
