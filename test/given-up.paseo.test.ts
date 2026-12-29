// A connection given up on after an authentication failure, against a scratch daemon with a
// password (bridge-connection "Back after the credentials are fixed"). The daemon is restarted
// on the same home and port with another password while the bridge holds the first, so the SDK's
// reconnect is refused and it gives up (with `--host`, since a home's owner endpoint asks no password); a restart with the first password again fixes it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { conversation, turnEnds } from "./session-harness.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

// bcrypt (cost 10) of "scratch-one" and "scratch-two".
const PASSWORD_ONE = "scratch-one";
const HASH_ONE = "$2b$10$i/20Cq5L2Ko0MEPR3VHWAed30iknyISXReNzzlO4ILzUUS9Q0Dykq";
const HASH_TWO = "$2b$10$.r9HlG5mDwncbUMyGcVnM.QYIw7y0/9OSS3JhpIlhsTK/4Xip9FsK";

describe.skipIf(!gate.enabled)(`given-up connection against a scratch daemon with a password${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let cwd: string;
  let fakeArgs: string[];
  const clients: AcpTestClient[] = [];
  const mobiles: MobileClient[] = [];

  beforeAll(async () => {
    fakeArgs = ["--sessions", join(process.env.PASEO_BRIDGE_TEST_BASE!, "fake-sessions-given-up.json")];
    daemon = await startScratchDaemon({ fakeArgs, passwordHash: HASH_ONE });
    cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
    mkdirSync(cwd, { recursive: true });
  }, 90_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    for (const mobile of mobiles) await mobile.close().catch(() => undefined);
    await daemon?.stop();
  }, 60_000);

  async function restartWith(passwordHash: string): Promise<void> {
    const { home, port } = daemon;
    await daemon.stop({ keepHome: true });
    daemon = await startScratchDaemon({ home, port, fakeArgs, passwordHash });
  }

  test("Back after the credentials are fixed: given up on the new password, the next prompt connects afresh, binds the session and recovers what was missed", async () => {
    // Mobile connects as the home's owner, which the daemon accepts whatever its password.
    const mobile = async () => {
      const client = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
      mobiles.push(client);
      return client;
    };
    const m = await mobile();
    const agentId = await m.create(cwd, "fake/default", "given up");
    await m.watch(agentId);
    await m.prompt(agentId, "hello");
    await turnEnds(m, agentId, 1);

    const bridge = spawnBridge(["--provider", "fake", "--debug", "--host", daemon.listen], { ...daemon.env(), PASEO_HOME: undefined, PASEO_PASSWORD: PASSWORD_ONE });
    clients.push(bridge);
    const initialize = await bridge.initialize();
    expect((initialize.agentCapabilities?._meta as { paseo: { daemon: { state: string } } }).paseo.daemon.state).toBe("connected");
    await bridge.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
    const connectionStates = () => bridge.notifications("_paseo/connection").map((n) => (n.params as { state: string }).state);

    // The daemon comes back with another password: the bridge's is refused and the SDK gives up.
    await restartWith(HASH_TWO);
    await bridge.waitFor(() => (connectionStates().includes("disconnected") ? true : undefined), 90_000, "disconnected");
    expect(connectionStates().filter((state) => state === "disconnected")).toHaveLength(1);

    // While the bridge is out, another client talks to the agent.
    const m2 = await mobile();
    await m2.watch(agentId);
    await m2.prompt(agentId, "while the bridge was away");
    await turnEnds(m2, agentId, 1, 30_000);

    // The credentials are still wrong: the call says so, and says it is not "not running".
    const refused = await caught(bridge.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "too early" }] }));
    expect(refused.data).toEqual({ paseo: { error: "daemon_auth_failed", target: `tcp://${daemon.listen}` } });
    expect(refused.message).toContain("PASEO_PASSWORD");

    // Fixed: the daemon accepts the bridge's password again.
    await restartWith(HASH_ONE);
    const answer = await bridge.agent.request("session/prompt", { sessionId: agentId, prompt: [{ type: "text", text: "after the fix" }] });
    expect(answer.stopReason).toBe("end_turn");
    expect(connectionStates()).toContain("connected");
    expect(connectionStates().filter((state) => state === "disconnected")).toHaveLength(1);

    // What was missed arrived once each, or the client was told to start over; the new turn is on the new connection.
    const resets = bridge.notifications("_paseo/timeline_reset").filter((n) => (n.params as { sessionId: string }).sessionId === agentId);
    const items = conversation(bridge.updates(agentId));
    const count = (needle: string) => items.filter((item) => (item.text ?? "").includes(needle)).length;
    if (resets.length === 0) {
      expect(count("while the bridge was away")).toBe(2); // the user message and the reply, once each
    }
    expect(count("Fake reply to: after the fix")).toBe(1);
    console.log(`given up and back: states ${connectionStates().join(", ")}; resets ${resets.length}; items ${JSON.stringify(items.map((i) => `${i.kind}:${i.text}`))}`);
  }, 360_000);
});
