// `import --latest` against a scratch daemon (bridge-import "Latest session after exit"): sessions
// made by running the fake provider directly with a shared sessions file, listed through a test
// handover row, imported through the command in this process.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runImportCommand, withHandoverRows, withRows, type ImportCommandIo } from "../src/import/index.ts";
import { connect, type PaseoConnection } from "../src/paseo-adapter.ts";
import { AcpTestClient } from "./acp-client.ts";
import { daemonTestGate, FAKE_PROVIDER_MAIN, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

describe.skipIf(!gate.enabled)(`import --latest against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let connection: PaseoConnection;
  let project: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "latest-"));
    project = join(base, "project");
    mkdirSync(project);
    const args = ["--sessions", join(base, "sessions.json")];
    const direct = AcpTestClient.spawn({ command: [process.execPath, FAKE_PROVIDER_MAIN, "--log", join(base, "direct.log"), ...args] });
    try {
      await direct.initialize();
      for (const name of ["old1", "new1", "old2", "new2"]) {
        ids[name] = (await direct.agent.request("session/new", { cwd: project, mcpServers: [] })).sessionId;
        await direct.agent.request("session/prompt", { sessionId: ids[name]!, prompt: [{ type: "text", text: `turn of ${name}` }] });
      }
    } finally {
      await direct.close();
    }
    daemon = await startScratchDaemon({ fakeArgs: args });
    connection = await connect({ endpoint: daemon.listen, localCredential: () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim() });
  }, 90_000);

  afterAll(async () => {
    await connection?.close();
    await daemon?.stop();
  }, 60_000);

  function commandIo() {
    const out: string[] = [];
    const err: string[] = [];
    const io: ImportCommandIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), isTerminal: false, ask: async () => "", cwd: project };
    return { io, out, err };
  }

  async function agentsOf(sessionId: string): Promise<number> {
    const page = await connection.api.agents.list({ filter: { includeArchived: true }, page: { limit: 200 } });
    return page.entries.filter((entry) => JSON.stringify(entry.agent).includes(sessionId)).length;
  }

  const row = (old: string, fresh: string) => ({
    fake: { harness: "Fake", latest: async () => [{ id: old, modified: 1000, firstPrompt: "first" }, { id: fresh, modified: 2000, firstPrompt: "second" }], importable: { importable: true } as const },
  });

  test("Newest closed session imported: the newer of two sessions, with --yes, prints its Paseo ID, exit 0", async () => {
    await withHandoverRows(row(ids.old1!, ids.new1!), async () => {
      const t = commandIo();
      expect(await runImportCommand(["--latest", "--provider", "fake", "--yes"], t.io, daemon.env())).toBe(0);
      expect(t.err.join("")).toBe("");
      expect(t.out.join("")).toContain(`Imported session ${ids.new1} from fake as Paseo agent `);
      expect(await agentsOf(ids.new1!)).toBe(1);
      expect(await agentsOf(ids.old1!)).toBe(0);
    });
  }, 60_000);

  test("Open session skipped: with the newer session reported open, the older one is imported", async () => {
    await withHandoverRows(row(ids.old2!, ids.new2!), async () => {
      await withRows({ fake: (id) => (id === ids.new2 ? { state: "open", program: "Fake", pid: 1, cwd: project } : { state: "not_open" }) }, async () => {
        const t = commandIo();
        expect(await runImportCommand(["--latest", "--provider", "fake", "--yes"], t.io, daemon.env())).toBe(0);
        expect(t.out.join("")).toContain(`Imported session ${ids.old2} from fake`);
        expect(await agentsOf(ids.old2!)).toBe(1);
        expect(await agentsOf(ids.new2!)).toBe(0);
      });
    });
  }, 60_000);
});
