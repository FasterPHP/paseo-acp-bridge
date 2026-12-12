// Probes of the provider processes the daemon starts around an import, recorded as assertions so
// a Paseo update that changes an outcome fails here first: which process the import starts, which
// calls start Paseo's provider catalogue probe, and what each leaves in a persisting provider's
// session store (the fake provider with `--sessions`), with and without `sessionCapabilities.close`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type PaseoConnection } from "../src/paseo-adapter.ts";
import { AcpTestClient } from "./acp-client.ts";
import { daemonTestGate, FAKE_PROVIDER_MAIN, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

interface LogEvent {
  pid: number;
  event: string;
  data: any;
}

async function until<T>(check: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(50);
  }
}

for (const close of [false, true]) {
  const variant = close ? "a provider advertising session/close" : "a provider without session/close";

  describe.skipIf(!gate.enabled)(`probes: import and the catalogue probe, ${variant}${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
    let daemon: ScratchDaemon;
    let connection: PaseoConnection;
    let store: string;
    let project: string;
    let directSession: string;
    let secondSession: string;
    let secondDir: string;

    const log = (): LogEvent[] =>
      existsSync(daemon.fakeLog)
        ? readFileSync(daemon.fakeLog, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as LogEvent)
        : [];
    /** Each process started since `from` log lines, with the methods it received. */
    const processes = (from: number): { pid: number; methods: string[] }[] => {
      const byPid = new Map<number, string[]>();
      for (const entry of log().slice(from)) {
        if (entry.event === "rpc" || entry.event === "closed") continue;
        if (!byPid.has(entry.pid)) byPid.set(entry.pid, []);
        if (entry.event !== "start") byPid.get(entry.pid)!.push(entry.event);
      }
      return [...byPid].map(([pid, methods]) => ({ pid, methods }));
    };
    const stored = (): { id: string; updates: number }[] =>
      (JSON.parse(readFileSync(store, "utf8")).sessions as { sessionId: string; updates: unknown[] }[]).map((session) => ({ id: session.sessionId, updates: session.updates.length }));

    beforeAll(async () => {
      const base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "probe-import-"));
      store = join(base, "sessions.json");
      project = join(base, "project");
      mkdirSync(project);
      const args = ["--sessions", store, ...(close ? ["--close"] : [])];
      // A session made by running the provider directly, as a harness would.
      const direct = AcpTestClient.spawn({ command: [process.execPath, FAKE_PROVIDER_MAIN, "--log", join(base, "direct.log"), ...args] });
      try {
        await direct.initialize();
        directSession = (await direct.agent.request("session/new", { cwd: project, mcpServers: [] })).sessionId;
        await direct.agent.request("session/prompt", { sessionId: directSession, prompt: [{ type: "text", text: "hello direct" }] });
        secondDir = join(base, "second");
        mkdirSync(secondDir);
        secondSession = (await direct.agent.request("session/new", { cwd: secondDir, mcpServers: [] })).sessionId;
        await direct.agent.request("session/prompt", { sessionId: secondSession, prompt: [{ type: "text", text: "second direct" }] });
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

    test(`P6 the import starts one provider process, which loads the session and creates none (${variant})`, async () => {
      expect(stored()).toEqual([
        { id: directSession, updates: 2 },
        { id: secondSession, updates: 2 },
      ]);
      // Connecting starts no provider process.
      expect(log()).toEqual([]);
      const agent = await connection.importAgent({ provider: "fake", sessionId: directSession, cwd: project });
      expect(agent.title).toBe("hello direct");
      const started = await until(() => {
        const seen = processes(0);
        return seen.some((entry) => entry.methods.includes("session/load")) ? seen : undefined;
      });
      expect(started).toHaveLength(1);
      expect(started[0]!.methods).toEqual(["initialize", "session/load"]);
      expect(stored()).toHaveLength(2);
    }, 60_000);

    test(`P6 the first providers.snapshot() starts the catalogue probe, a session/new in the daemon's home directory (${variant})`, async () => {
      const from = log().length;
      await connection.api.providers.snapshot();
      const probe = await until(() => {
        const seen = processes(from);
        const done = seen.find((entry) => entry.methods.includes("session/new") && (!close || entry.methods.includes("session/close")));
        return done ? seen : undefined;
      });
      expect(probe).toHaveLength(1);
      expect(probe[0]!.methods).toEqual(close ? ["initialize", "session/new", "session/close"] : ["initialize", "session/new"]);
      const probeNew = log().find((entry) => entry.pid === probe[0]!.pid && entry.event === "session/new")!;
      expect(probeNew.data.cwd).toBe(process.env.HOME!);
      // The probe's session stays in a persisting provider's store: Paseo only closes it, and only
      // when the provider advertises close.
      const sessions = stored();
      expect(sessions).toHaveLength(3);
      expect(sessions.filter((session) => session.id !== directSession && session.id !== secondSession)).toEqual([{ id: expect.any(String), updates: 0 }]);
      // Later discovery calls are answered from the catalogue.
      const after = log().length;
      await connection.api.providers.snapshot();
      await connection.api.providers.listModels("fake", { cwd: project });
      await connection.api.providers.listModes("fake", { cwd: project });
      expect(processes(after)).toEqual([]);
    }, 60_000);

    test(`P6 creating an agent starts a probe session/new in its directory beside the agent's own process, every time (${variant})`, async () => {
      const dir = join(project, "new-dir");
      mkdirSync(dir);
      const from = log().length;
      await connection.api.agents.create({ cwd: dir, config: { provider: "fake/default" } });
      const seen = await until(() => {
        const list = processes(from);
        return list.length >= 2 && list.every((entry) => entry.methods.includes("session/new")) ? list : undefined;
      });
      expect(seen).toHaveLength(2);
      for (const entry of seen) {
        const created = log().find((line) => line.pid === entry.pid && line.event === "session/new")!;
        expect(created.data.cwd).toBe(dir);
      }
      if (close) await until(() => (processes(from).some((entry) => entry.methods.includes("session/close")) ? true : undefined));
      expect(processes(from).filter((entry) => entry.methods.includes("session/close"))).toHaveLength(close ? 1 : 0);

      // A second agent in the same directory starts a probe again: every creation does.
      const again = log().length;
      await connection.api.agents.create({ cwd: dir, config: { provider: "fake/default" } });
      const second = await until(() => {
        const list = processes(again);
        return list.length >= 2 && list.every((entry) => entry.methods.includes("session/new")) && (!close || list.some((entry) => entry.methods.includes("session/close"))) ? list : undefined;
      });
      expect(second).toHaveLength(2);
      expect(second.map((entry) => entry.methods.includes("session/close")).filter(Boolean)).toHaveLength(close ? 1 : 0);
    }, 60_000);

    test(`P6 an import into a new directory once the catalogue exists (${variant})`, async () => {
      const from = log().length;
      const before = stored().length;
      const agent = await connection.importAgent({ provider: "fake", sessionId: secondSession, cwd: secondDir });
      expect(agent.title).toBe("second direct");
      await until(() => (processes(from).some((entry) => entry.methods.includes("session/load")) ? true : undefined));
      // A marker: a later agent elsewhere, so anything the import started has been logged by then.
      const marker = join(project, "marker");
      mkdirSync(marker);
      await connection.api.agents.create({ cwd: marker, config: { provider: "fake/default" } });
      await until(() => (log().slice(from).some((line) => line.event === "session/new" && line.data.cwd === marker) ? true : undefined));
      const forImport = processes(from).filter((entry) => !log().some((line) => line.pid === entry.pid && line.event === "session/new" && line.data.cwd === marker));
      expect(forImport).toHaveLength(1);
      expect(forImport[0]!.methods).toEqual(["initialize", "session/load"]);
      // The store grew by the marker's two sessions (its probe and its agent) only.
      expect(stored().length).toBe(before + 2);
    }, 60_000);
  });
}
