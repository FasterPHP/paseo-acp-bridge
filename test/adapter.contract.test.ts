// The adapter's contract with the pinned @getpaseo/client, without a daemon: the exports exist with
// the expected shape, the internal methods the bridge relies on are still on DaemonClient, and no
// other module in src/ imports the client's internal or node entry points. The same contract
// against a scratch daemon is adapter.contract.paseo.test.ts. Run both first on a client upgrade.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Glob } from "bun";
import * as adapter from "../src/paseo-adapter.ts";
import { bound } from "./timing.ts";

const root = join(import.meta.dir, "..");

describe("adapter contract", () => {
  test("@getpaseo/client is the pinned 0.23.0", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(manifest.dependencies["@getpaseo/client"]).toBe("0.23.0");
    const installed = JSON.parse(readFileSync(join(root, "node_modules", "@getpaseo", "client", "package.json"), "utf8"));
    expect(installed.version).toBe("0.23.0");
  });

  test("the adapter's exports", () => {
    expect(typeof adapter.connect).toBe("function");
    expect(typeof adapter.createDaemonClient).toBe("function");
    expect(typeof adapter.wrapDaemonClient).toBe("function");
    expect(typeof adapter.parseHost).toBe("function");
  });

  test("DaemonClient still has the internal methods the bridge uses", () => {
    const client = adapter.createDaemonClient({ endpoint: "127.0.0.1:16799" });
    for (const name of [
      "connect",
      "close",
      "cancelAgent",
      "setAgentMode",
      "setAgentModel",
      "setAgentThinkingOption",
      "subscribeConnectionStatus",
      "getConnectionState",
      "getLastServerInfoMessage",
      "importAgent",
    ]) {
      expect(typeof (client as unknown as Record<string, unknown>)[name]).toBe("function");
    }
    expect(client.getConnectionState()).toEqual({ status: "idle" });
    // The adapter reads why a first connection failed (a refused password) from this getter.
    expect(client.authFailureReason).toBeNull();
  });

  test("a wrapped connection has the public API and the internal calls", () => {
    const connection = adapter.wrapDaemonClient(adapter.createDaemonClient({ endpoint: "127.0.0.1:16799" }));
    for (const name of ["agents", "workspaces", "providers", "projects", "config"] as const) expect(connection.api[name]).toBeDefined();
    for (const name of ["list", "ref", "create", "subscribe"] as const) expect(typeof connection.api.agents[name]).toBe("function");
    expect(typeof connection.api.agents.ref("x").timeline.refetch).toBe("function");
    expect(typeof connection.api.agents.ref("x").timeline.subscribe).toBe("function");
    for (const name of ["serverId", "serverVersion", "connectionState", "subscribeConnectionStatus", "cancelAgent", "setAgentMode", "setAgentModel", "setAgentThinkingOption", "importAgent", "archivedWorkspace", "agentsArchivedWith", "canRestoreWorkspace", "restoreWorkspace", "close"] as const) {
      expect(typeof connection[name]).toBe("function");
    }
    expect(typeof connection.api.workspaces.listArchived).toBe("function");
    for (const name of ["inspectRecovery", "restore"] as const) expect(typeof connection.api.workspaces.ref("x")[name]).toBe("function");
    for (const name of ["archive", "unarchive"] as const) expect(typeof connection.api.agents.ref("x")[name]).toBe("function");
    expect(connection.serverId()).toBeNull();
  });

  test("parseHost reads the CLI's host grammar and keeps a URI's password out of the description", () => {
    expect(adapter.parseHost("127.0.0.1:16701")).toMatchObject({ kind: "socket" });
    const withPassword = adapter.parseHost("tcp://127.0.0.1:16701?password=s3cret");
    expect(withPassword.password).toBe("s3cret");
    expect(withPassword.description).not.toContain("s3cret");
  });

  test("connect to a port nobody listens on rejects within the timeout", async () => {
    const started = Date.now();
    await expect(adapter.connect({ endpoint: "127.0.0.1:16798", connectTimeoutMs: 1000 })).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(bound(3000));
  });

  test("only src/paseo-adapter.ts imports @getpaseo/client/internal or @getpaseo/client/node", () => {
    const offenders: string[] = [];
    for (const file of new Glob("src/**/*.ts").scanSync({ cwd: root })) {
      const text = readFileSync(join(root, file), "utf8");
      if (/["']@getpaseo\/client\/(internal\/[^"']*|node)["']/.test(text) && file !== "src/paseo-adapter.ts") offenders.push(relative(root, join(root, file)));
    }
    expect(offenders).toEqual([]);
    expect(readFileSync(join(root, "src", "paseo-adapter.ts"), "utf8")).toMatch(/@getpaseo\/client\/node/);
  });
});
