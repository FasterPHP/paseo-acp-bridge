// A daemon stopped while this bridge's turn runs (bridge-sessions "Cancelled turns end their
// requests"): the daemon cancels its running turns as it shuts down, and the bridge's prompt then
// fails with `turn_failed` ("Paseo stopped while this turn was running"), never `cancelled`. A stop
// from another client with the connection up still ends the prompt `cancelled`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { DAEMON_STOPPED_MESSAGE } from "../src/bridged-session.ts";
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

  async function started(): Promise<{ client: AcpTestClient; sessionId: string }> {
    const client = spawnBridge(["--provider", "fake", "--debug"], daemon.env());
    clients.push(client);
    await client.initialize();
    const { sessionId } = await client.connection.newSession({ cwd, mcpServers: [] });
    return { client, sessionId };
  }

  test("Another client stops this bridge's turn, the connection staying up: cancelled", async () => {
    const { client, sessionId } = await started();
    const prompt = client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "held" }] });
    await client.waitFor(() => (client.notifications("_paseo/turn").some((n) => (n.params as { state: string }).state === "started") ? true : undefined), 15_000, "the turn");
    await mobile.watch(sessionId);
    await mobile.cancel(sessionId);
    expect((await prompt).stopReason).toBe("cancelled");
  }, 60_000);

  test("The daemon stops under the turn: the prompt fails with turn_failed and says Paseo stopped", async () => {
    const { client, sessionId } = await started();
    const prompt = caught(client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "held" }] }));
    await client.waitFor(() => (client.notifications("_paseo/turn").some((n) => (n.params as { state: string }).state === "started") ? true : undefined), 15_000, "the turn");
    await daemon.stop();
    const error = await prompt;
    expect(error.message).toBe(DAEMON_STOPPED_MESSAGE);
    expect(error.data).toMatchObject({ paseo: { error: "turn_failed" } });
  }, 60_000);
});
