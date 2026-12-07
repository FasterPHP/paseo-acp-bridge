// The open-session check of an import (bridge-import "Open-session check"), without a daemon.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkOpenSession, providersWithRows, withRows } from "../src/import/index.ts";
import { tempDir } from "./bridge-process.ts";

const root = resolve(import.meta.dir, "..");

/** An ACP client's own session index, as acp-tui keeps one, naming `sessionId` as open. */
function writeClientIndex(stateHome: string, sessionId: string): string {
  const dir = join(stateHome, "acp-tui");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "sessions.json");
  writeFileSync(file, JSON.stringify({ sessions: [{ id: sessionId, harness: "claude", cwd: "/tmp/w", open: true, pid: process.pid }] }));
  return file;
}

describe("Open-session check", () => {
  test("Provider without a row: unknown, saying the bridge cannot tell for that provider", async () => {
    const result = await checkOpenSession("fake", "s1", { env: {} });
    expect(result.state).toBe("unknown");
    if (result.state === "unknown") {
      expect(result.reason).toBe("The bridge cannot tell whether fake still has this session open; make sure it is closed before you import it.");
      expect(result.reason).toContain("fake");
    }
    expect(providersWithRows()).not.toContain("fake");
    // A name that is on every object is not a row either.
    expect((await checkOpenSession("toString", "s1", { env: {} })).state).toBe("unknown");
  });

  test("a row answers open with the pid and cwd, not_open, or unknown; a throwing row is unknown", async () => {
    await withRows(
      {
        probe: (id) => (id === "live" ? { state: "open", program: "probe", pid: 4242, cwd: "/tmp/w" } : { state: "not_open" }),
        broken: () => {
          throw new Error("boom");
        },
      },
      async () => {
        expect(await checkOpenSession("probe", "live")).toEqual({ state: "open", program: "probe", pid: 4242, cwd: "/tmp/w" });
        expect(await checkOpenSession("probe", "other")).toEqual({ state: "not_open" });
        const broken = await checkOpenSession("broken", "x");
        expect(broken).toMatchObject({ state: "unknown" });
        expect(JSON.stringify(broken)).toContain("boom");
      },
    );
    expect(providersWithRows()).not.toContain("probe");
  });

  test("Client data not read: a client's session index naming the session open changes nothing, and is never opened", async () => {
    const stateHome = tempDir("state");
    const home = tempDir("home");
    const env = { HOME: home, XDG_STATE_HOME: stateHome };
    const before = await Promise.all(["fake", "claude", "codex", "opencode", "auggie"].map((provider) => checkOpenSession(provider, "s-open", { env })));
    // The index is a FIFO nobody writes to: a read would block for ever, so a check that opened it would never finish.
    const index = join(stateHome, "acp-tui", "sessions.json");
    mkdirSync(join(stateHome, "acp-tui"), { recursive: true });
    expect(Bun.spawnSync(["mkfifo", index]).exitCode).toBe(0);
    const script = `
      import { checkOpenSession } from ${JSON.stringify(join(root, "src/import/index.ts"))};
      const providers = ["fake", "claude", "codex", "opencode", "auggie"];
      const results = await Promise.all(providers.map((p) => checkOpenSession(p, "s-open", { env: { HOME: ${JSON.stringify(home)}, XDG_STATE_HOME: ${JSON.stringify(stateHome)} } })));
      console.log(JSON.stringify(results));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], { env: { PATH: process.env.PATH ?? "", HOME: home, XDG_STATE_HOME: stateHome }, timeout: 15_000 });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual(before);
    // The same with an ordinary index file that names the session open.
    const stateHome2 = tempDir("state2");
    writeClientIndex(stateHome2, "s-open");
    const after = await Promise.all(["fake", "claude", "codex", "opencode", "auggie"].map((provider) => checkOpenSession(provider, "s-open", { env: { HOME: home, XDG_STATE_HOME: stateHome2 } })));
    expect(after).toEqual(before);
    for (const result of after) expect(result.state).not.toBe("open");
  });

  test("no module under src/import names a client's own data", () => {
    const dir = join(root, "src/import");
    for (const file of readdirSync(dir)) {
      const text = readFileSync(join(dir, file), "utf8").split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
      // The handover text may tell a person to run `acp-tui -r`; reading a client's data is what is forbidden.
      expect(text.replace(/acp-tui -r/g, "")).not.toMatch(/acp-tui|XDG_STATE_HOME|sessions\.json/);
    }
  });
});
