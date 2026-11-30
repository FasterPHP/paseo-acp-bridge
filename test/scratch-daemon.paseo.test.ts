// A real scratch daemon: started on its port with its paseo.pid naming it, then stopped with
// nothing left behind.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../src/paseo-adapter.ts";
import { canConnect, daemonTestGate, PORT_MAX, PORT_MIN, startScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

describe.skipIf(!gate.enabled)(`scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  test("starts on a scratch port, publishes it in paseo.pid, stops and leaves no directory", async () => {
    const daemon = await startScratchDaemon();
    let stopped = false;
    try {
      expect(daemon.port).toBeGreaterThanOrEqual(PORT_MIN);
      expect(daemon.port).toBeLessThanOrEqual(PORT_MAX);
      const pid = JSON.parse(readFileSync(join(daemon.home, "paseo.pid"), "utf8"));
      expect(pid.listen).toBe(`127.0.0.1:${daemon.port}`);
      expect(pid.serverId).toMatch(/^srv_/);
      expect(existsSync(join(daemon.home, "local-credential"))).toBe(true);
      expect(await canConnect(daemon.listen)).toBe(true);
      await daemon.stop();
      stopped = true;
      expect(existsSync(daemon.home)).toBe(false);
      expect(await canConnect(daemon.listen, 500)).toBe(false);
      let alive = true;
      try {
        process.kill(daemon.pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (!stopped) await daemon.stop();
    }
  }, 120_000);

  test("both fake providers are ready, with their labels, models and thinking options", async () => {
    const daemon = await startScratchDaemon();
    try {
      const connection = await connect({ endpoint: daemon.listen, localCredential: () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim() });
      try {
        const snapshot = await connection.api.providers.waitForReady({ timeoutMs: 60_000 });
        const entry = (id: string) => snapshot.entries.find((candidate) => candidate.provider === id) as any;
        for (const [id, label] of [
          ["fake", "Fake"],
          ["fake2", "Fake two"],
        ] as const) {
          expect(entry(id)?.status).toBe("ready");
          expect(entry(id)?.label).toBe(label);
          const models = (await connection.api.providers.listModels(id)).models!;
          expect(models.map((model) => ({ id: model.id, isDefault: model.isDefault, thinking: model.thinkingOptions?.map((option) => option.id) ?? [] }))).toEqual([
            { id: `${id}-fast`, isDefault: true, thinking: [] },
            { id: `${id}-deep`, isDefault: false, thinking: ["low", "high"] },
          ]);
          expect((await connection.api.providers.listModes(id)).modes!.map((mode) => mode.id)).toEqual(["ask", "code"]);
        }
      } finally {
        await connection.close();
      }
    } finally {
      await daemon.stop();
    }
  }, 120_000);

  test("offers only the configured providers: no built-in provider is enabled", async () => {
    const daemon = await startScratchDaemon();
    try {
      const connection = await connect({ endpoint: daemon.listen, localCredential: () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim() });
      try {
        const snapshot = await connection.api.providers.waitForReady({ timeoutMs: 60_000 });
        // Paseo lists the switched-off built-ins too (disabled, "unavailable"); none may be enabled.
        const entries = snapshot.entries as { provider: string; enabled?: boolean; status: string }[];
        expect(entries.filter((entry) => entry.enabled !== false).map((entry) => entry.provider).sort()).toEqual(["fake", "fake2"]);
        expect(entries.filter((entry) => entry.enabled === false).map((entry) => entry.provider)).toEqual(expect.arrayContaining(["claude", "antigravity", "fx", "muse"]));
      } finally {
        await connection.close();
      }
    } finally {
      await daemon.stop();
    }
  }, 120_000);
});
