// The scratch daemon helper's guards and gate, without a daemon.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { BUILTIN_PROVIDERS, builtinProviders, checkGuards, choosePort, daemonTestGate, paseoBin, PORT_MAX, PORT_MIN, ScratchDaemonRefused, scratchConfig, startScratchDaemon } from "./scratch-daemon.ts";

const base = process.env.PASEO_BRIDGE_TEST_BASE!;
const scratch = () => mkdtempSync(join(base, "home-"));

describe("guards", () => {
  test("a temporary home on a scratch port passes", () => {
    expect(() => checkGuards({ home: scratch(), port: 16700 })).not.toThrow();
  });

  test("refuses the default home of HOME", () => {
    expect(() => checkGuards({ home: join(process.env.HOME!, ".paseo"), port: 16700 })).toThrow(ScratchDaemonRefused);
  });

  test("refuses the real account's default home, whatever HOME says", () => {
    expect(() => checkGuards({ home: join(userInfo().homedir, ".paseo"), port: 16700 })).toThrow(/default Paseo home/);
  });

  test("refuses the default home reached through a symbolic link", () => {
    const real = join(process.env.HOME!, ".paseo");
    mkdirSync(real, { recursive: true });
    const link = join(base, "link-to-default");
    symlinkSync(real, link);
    expect(() => checkGuards({ home: link, port: 16700 })).toThrow(ScratchDaemonRefused);
  });

  test("refuses port 6767", () => {
    expect(() => checkGuards({ home: scratch(), port: 6767 })).toThrow(/6767/);
  });

  test("refuses a set PASEO_HOST", () => {
    expect(() => checkGuards({ home: scratch(), port: 16700, env: { ...process.env, PASEO_HOST: "127.0.0.1:16701" } })).toThrow(/PASEO_HOST/);
  });

  test("startScratchDaemon refuses before running anything", async () => {
    const env = { ...process.env, PASEO_BIN: "/nonexistent/paseo-must-not-run" };
    await expect(startScratchDaemon({ port: 6767, env })).rejects.toThrow(ScratchDaemonRefused);
    await expect(startScratchDaemon({ home: join(process.env.HOME!, ".paseo"), port: 16700, env })).rejects.toThrow(ScratchDaemonRefused);
  });
});

describe("CLI and gate", () => {
  test("PASEO_BIN wins, a missing one is a skip with a reason", () => {
    expect(paseoBin({ PASEO_BIN: "/bin/sh" })).toEqual({ bin: "/bin/sh" });
    expect(paseoBin({ PASEO_BIN: "/nonexistent/paseo" })).toEqual({ skip: "PASEO_BIN is /nonexistent/paseo, which does not exist" });
  });

  test("no CLI on an empty PATH is a skip with a reason", () => {
    expect(paseoBin({ PATH: "" })).toMatchObject({ skip: expect.stringContaining("not found") });
  });

  test("the daemon tests need PASEO_BRIDGE_DAEMON_TESTS=1", () => {
    expect(daemonTestGate({ PASEO_BIN: "/bin/sh" })).toMatchObject({ enabled: false, reason: expect.stringContaining("test:paseo") });
    expect(daemonTestGate({ PASEO_BIN: "/bin/sh", PASEO_BRIDGE_DAEMON_TESTS: "1" })).toEqual({ enabled: true, bin: "/bin/sh" });
  });
});

describe("config", () => {
  test("listen on the port, relay off, no resume, and the given providers", () => {
    expect(scratchConfig(16742, { fake: { extends: "acp", label: "Fake", command: ["bun", "x.ts"] } })).toEqual({
      daemon: { listen: "127.0.0.1:16742", relay: { enabled: false } },
      agents: { resumeOnStartup: false, providers: { fake: { extends: "acp", label: "Fake", command: ["bun", "x.ts"] } } },
    });
  });

  test("a chosen port is in the scratch range", async () => {
    const port = await choosePort();
    expect(port).toBeGreaterThanOrEqual(PORT_MIN);
    expect(port).toBeLessThanOrEqual(PORT_MAX);
  });
});

describe("built-in providers", () => {
  test("the explicit list names 0.18.1's antigravity provider", () => {
    expect(BUILTIN_PROVIDERS).toContain("antigravity");
  });

  test("an installed Paseo is asked: its built-in provider plugins are listed, and an unreadable CLI gives the explicit list", () => {
    const bin = paseoBin();
    if ("bin" in bin) expect(builtinProviders(bin.bin)).toEqual(expect.arrayContaining(["claude", "codex", "antigravity"]));
    expect(builtinProviders("/nonexistent/paseo")).toEqual([...BUILTIN_PROVIDERS]);
  });
});
