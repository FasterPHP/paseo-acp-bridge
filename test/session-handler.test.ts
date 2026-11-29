// The session handler against a stubbed daemon connection: failures that need no daemon.
import { describe, expect, test } from "bun:test";
import { createSessionHandler } from "../src/session-handler.ts";
import type { BridgeContext } from "../src/sessions.ts";

function contextWith(listAvailable: () => Promise<unknown>): BridgeContext {
  return {
    connection: () => ({ api: { providers: { listAvailable } } }),
    daemon: { info: () => ({ target: "127.0.0.1:16999" }) },
    defaultProvider: "fake",
    workspace: undefined,
    workspaceScope: "folder",
  } as unknown as BridgeContext;
}

describe("session/new and the provider list", () => {
  test("A failed provider list is reported as such, not as 'available: none'", async () => {
    const handler = createSessionHandler();
    const error = (await handler.newSession({ cwd: "/tmp", mcpServers: [] }, contextWith(() => Promise.reject(new Error("socket hang up")))).then(
      () => undefined,
      (caught: unknown) => caught,
    )) as { message: string; data: unknown };
    expect(error.message).toBe("Paseo could not list its providers: socket hang up");
    expect(error.data).toEqual({ paseo: { error: "no_provider", target: "127.0.0.1:16999" } });
  });

  test("A real empty list still says available: none", async () => {
    const handler = createSessionHandler();
    const error = (await handler.newSession({ cwd: "/tmp", mcpServers: [] }, contextWith(() => Promise.resolve({ providers: [] }))).then(
      () => undefined,
      (caught: unknown) => caught,
    )) as { message: string };
    expect(error.message).toBe("Paseo does not offer the provider fake; available: none");
  });
});
