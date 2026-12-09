// The stop check (src/daemon.ts): a lost connection to a home's daemon is a stop once the home's
// `paseo.pid` is gone or names another process; until then, and always for a host target, it is a
// cut. The connection state is driven by the test; `paseo.pid` is read through a replaceable reader.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import type { PaseoConnection, PaseoConnectionState } from "../src/paseo-adapter.ts";
import { publishedDaemon, type Target } from "../src/target.ts";
import { tempDir } from "./bridge-process.ts";

function fakeConnection() {
  const listeners = new Set<(state: PaseoConnectionState) => void>();
  const connection = {
    serverId: () => "srv_fake",
    serverVersion: () => "0.20.3",
    connectionState: () => ({ status: "connected" }),
    subscribeConnectionStatus: (listener: (state: PaseoConnectionState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  } as unknown as PaseoConnection;
  return {
    connection,
    set(next: PaseoConnectionState) {
      for (const listener of [...listeners]) listener(next);
    },
  };
}

const LOST: PaseoConnectionState = { status: "disconnected", reason: "Transport closed (code 1005)", nextRetryAt: "2026-01-01T00:00:01Z" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(kind: "home" | "host") {
  const home = tempDir("home");
  writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 4242, startedAt: "2026-01-01T00:00:00Z", listen: "127.0.0.1:16790" }));
  const target: Target = kind === "home" ? { kind: "home", home, isDefault: false, source: "option" } : { kind: "host", host: "127.0.0.1:16790", description: "tcp://127.0.0.1:16790", source: "option" };
  const fake = fakeConnection();
  const pidFile = { value: "4242@2026-01-01T00:00:00Z" as string | undefined };
  const daemon = new Daemon({ target, env: { HOME: tempDir("user") }, connect: async () => fake.connection, publishedDaemon: () => pidFile.value, stopWatchMs: 10 });
  await daemon.detect();
  const stops: number[] = [];
  daemon.onDaemonStopped(() => stops.push(Date.now()));
  return { daemon, fake, pidFile, stops };
}

describe("Stop check", () => {
  test("paseo.pid's identity: pid and startedAt from the file, undefined without one", () => {
    const home = tempDir("home");
    expect(publishedDaemon(home)).toBeUndefined();
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 7, startedAt: "t0", listen: "127.0.0.1:1" }));
    expect(publishedDaemon(home)).toBe("7@t0");
    writeFileSync(join(home, "paseo.pid"), "not json");
    expect(publishedDaemon(home)).toBeUndefined();
  });

  test("a lost connection with the same daemon in paseo.pid is a cut; the file going is a stop, told once", async () => {
    const { daemon, fake, pidFile, stops } = await setup("home");
    fake.set(LOST);
    await sleep(50);
    expect(stops).toHaveLength(0);
    pidFile.value = undefined;
    await sleep(50);
    expect(stops).toHaveLength(1);
    fake.set({ status: "connecting", attempt: 1 });
    fake.set(LOST);
    await sleep(50);
    expect(stops).toHaveLength(1);
    await daemon.close();
  });

  test("another process in paseo.pid (a restart) is a stop", async () => {
    const { daemon, fake, pidFile, stops } = await setup("home");
    fake.set(LOST);
    pidFile.value = "5151@2026-01-01T00:01:00Z";
    await sleep(50);
    expect(stops).toHaveLength(1);
    await daemon.close();
  });

  test("back before the file changes: no stop, and nothing is checked while connected; a later loss is checked again", async () => {
    const { daemon, fake, pidFile, stops } = await setup("home");
    fake.set(LOST);
    await sleep(30);
    fake.set({ status: "connected" });
    pidFile.value = undefined;
    await sleep(50);
    expect(stops).toHaveLength(0);
    fake.set(LOST);
    await sleep(50);
    expect(stops).toHaveLength(1);
    await daemon.close();
  });

  test("a host target is always a cut", async () => {
    const { daemon, fake, pidFile, stops } = await setup("host");
    fake.set(LOST);
    pidFile.value = undefined;
    await sleep(50);
    expect(stops).toHaveLength(0);
    await daemon.close();
  });
});
