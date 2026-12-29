// How the bridge gets into a daemon with a password (bridge-connection "Owner endpoint of a home"
// and "Credentials"), against a scratch daemon: a home by its owner endpoint, or by its
// `local-credential` before Paseo 0.22, without `PASEO_PASSWORD`; a host by its password only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, paseoMeta, spawnBridge, tempDir } from "./bridge-process.ts";
import { daemonTestGate, readPidFile, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

// bcrypt (cost 10) of "scratch-one".
const PASSWORD = "scratch-one";
const HASH = "$2b$10$i/20Cq5L2Ko0MEPR3VHWAed30iknyISXReNzzlO4ILzUUS9Q0Dykq";

describe.skipIf(!gate.enabled)(`a daemon with a password${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let cwd: string;
  /** Whether this Paseo publishes an owner endpoint (0.22 and later). */
  let owner: boolean;
  const clients: AcpTestClient[] = [];

  beforeAll(async () => {
    daemon = await startScratchDaemon({ passwordHash: HASH });
    owner = readPidFile(daemon.home)?.ownerEndpoint !== undefined;
    cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
    mkdirSync(cwd, { recursive: true });
  }, 90_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await daemon?.stop();
  }, 60_000);

  function bridge(args: string[], vars: Record<string, string | undefined>): AcpTestClient {
    const client = spawnBridge(["--provider", "fake", "--debug", ...args], { ...daemon.env(), ...vars });
    clients.push(client);
    return client;
  }

  async function prompt(client: AcpTestClient): Promise<string> {
    const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
    return (await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] })).stopReason;
  }

  async function refused(client: AcpTestClient): Promise<void> {
    expect(paseoMeta(await client.initialize()).daemon).toMatchObject({ state: "unreachable" });
    const error = await caught(client.agent.request("session/list", {}));
    expect(error.data).toEqual({ paseo: { error: "daemon_auth_failed", target: expect.stringContaining(String(daemon.port)) } });
    expect(error.message).toContain(String(daemon.port));
    expect(error.message).toContain("PASEO_PASSWORD");
  }

  test("Password-protected home without PASEO_PASSWORD: connected, named by its address, and a prompt runs", async () => {
    const client = bridge([], {});
    expect(paseoMeta(await client.initialize()).daemon).toMatchObject({ state: "connected", target: daemon.listen, kind: "home", remote: false });
    expect(await prompt(client)).toBe("end_turn");
    expect(client.stderr).toContain(`"via":"${owner ? "owner endpoint" : "address"}"`);
  }, 60_000);

  test("a wrong PASEO_PASSWORD does not matter to a home with an owner endpoint", async () => {
    const client = bridge([], { PASEO_PASSWORD: "not-it" });
    if (owner) expect(paseoMeta(await client.initialize()).daemon).toMatchObject({ state: "connected", target: daemon.listen });
    else await refused(client);
  }, 60_000);

  test("Password-protected host: refused without PASEO_PASSWORD and with a wrong one, served with the right one", async () => {
    await refused(bridge(["--host", daemon.listen], { PASEO_HOME: undefined }));
    await refused(bridge(["--host", daemon.listen], { PASEO_HOME: undefined, PASEO_PASSWORD: "not-it" }));
    const client = bridge(["--host", daemon.listen], { PASEO_HOME: undefined, PASEO_PASSWORD: PASSWORD });
    expect(paseoMeta(await client.initialize()).daemon).toMatchObject({ state: "connected", kind: "host" });
    expect(await prompt(client)).toBe("end_turn");
  }, 90_000);

  test("Owner endpoint out of reach: the address is used, with PASEO_PASSWORD where the daemon wants one", async () => {
    // Another home that names the same daemon and a socket that is not there, as from a container.
    const home = tempDir("no-socket");
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ ...readPidFile(daemon.home), ownerEndpoint: join(home, "none.sock") }));
    await refused(bridge([], { PASEO_HOME: home }));
    const client = bridge([], { PASEO_HOME: home, PASEO_PASSWORD: PASSWORD });
    expect(paseoMeta(await client.initialize()).daemon).toMatchObject({ state: "connected", target: daemon.listen });
    expect(client.stderr).toContain("owner endpoint not reachable");
    expect(client.stderr).not.toContain(PASSWORD);
    expect(await prompt(client)).toBe("end_turn");
  }, 90_000);
});
