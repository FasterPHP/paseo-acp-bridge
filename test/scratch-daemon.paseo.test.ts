// A real scratch daemon: started on its port with its paseo.pid naming it, then stopped with
// nothing left behind.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
});
