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

/** A stub daemon offering `fake` and `fake2`, each with its own models and modes, and a client that records updates. */
function twoProviders(defaultProvider: string | undefined) {
  const updates: { sessionId: string; update: Record<string, unknown> }[] = [];
  const discovery: Record<string, { models: unknown[]; modes: unknown[] }> = {
    fake: { models: [{ id: "fake-fast", label: "Fake fast", isDefault: true }], modes: [{ id: "ask", label: "Ask" }, { id: "code", label: "Code" }] },
    fake2: {
      models: [{ id: "fake2-deep", label: "Fake2 deep", isDefault: true, thinkingOptions: [{ id: "minimal", label: "Minimal" }, { id: "maximal", label: "Maximal", isDefault: true }] }],
      modes: [{ id: "plan", label: "Plan" }, { id: "build", label: "Build" }],
    },
  };
  const providers = {
    listAvailable: async () => ({ providers: [{ provider: "fake", available: true }, { provider: "fake2", available: true }, { provider: "off", available: false }] }),
    snapshot: async () => ({ entries: [{ provider: "fake", label: "Fake" }, { provider: "fake2", label: "Fake two" }] }),
    listModels: async (id: string) => ({ models: discovery[id]!.models }),
    listModes: async (id: string) => ({ modes: discovery[id]!.modes }),
    listControls: async () => ({ controls: [] }),
  };
  const context = {
    client: { notify: async (method: string, notification: { sessionId: string; update: Record<string, unknown> }) => void (method === "session/update" && updates.push(notification)) },
    connection: () => ({ api: { providers, workspaces: { list: async () => ({ entries: [], pageInfo: {} }) } }, serverId: () => "srv" }),
    daemon: { info: () => ({ target: "127.0.0.1:16999", remote: false }) },
    defaultProvider,
    workspace: undefined,
    workspaceScope: "folder",
    clientCapabilities: () => undefined,
    notify: async () => undefined,
    log: { log: () => undefined },
  } as unknown as BridgeContext;
  return { context, updates };
}

type Select = { id: string; currentValue: string; options: { value: string; name: string }[] };
const byId = (options: unknown, id: string) => (options as Select[]).find((option) => option.id === id);
const valuesIn = (option: Select | undefined) => (option?.options ?? []).map((choice) => choice.value);

describe("the Provider option", () => {
  test("Default from the command line: --provider fake selects fake among the available providers, by label", async () => {
    const { context } = twoProviders("fake");
    const created = await createSessionHandler().newSession({ cwd: "/tmp", mcpServers: [] }, context);
    const provider = byId(created.configOptions, "provider")!;
    expect(created.configOptions![0]!.id).toBe("provider");
    expect(provider.currentValue).toBe("fake");
    expect(provider.options).toEqual([
      { value: "fake", name: "Fake" },
      { value: "fake2", name: "Fake two" },
    ]);
    expect(valuesIn(byId(created.configOptions, "model"))).toEqual(["fake-fast"]);
  });

  test("No default: nothing selected, no provider options, and the first prompt fails with no_provider", async () => {
    const { context } = twoProviders(undefined);
    const handler = createSessionHandler();
    const created = await handler.newSession({ cwd: "/tmp", mcpServers: [] }, context);
    expect(byId(created.configOptions, "provider")!.currentValue).toBe("");
    expect(created.configOptions!.map((option) => option.id)).toEqual(["provider", "workspace"]);
    expect(created.modes).toBeUndefined();
    expect((created._meta as { paseo: Record<string, unknown> }).paseo.provider).toBeUndefined();
    const refused = (await handler.setConfigOption!({ sessionId: created.sessionId, configId: "model", value: "fake-fast" }, context).catch((error: unknown) => error)) as { message: string; data: unknown };
    expect(refused.data).toEqual({ paseo: { error: "config_rejected", target: "127.0.0.1:16999" } });
    expect(refused.message).toBe("Model depends on the provider: choose one in the Provider option first");
    const error = (await handler.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] }, context).catch((caught: unknown) => caught)) as { message: string; data: unknown };
    expect(error.data).toEqual({ paseo: { error: "no_provider", target: "127.0.0.1:16999" } });
    expect(error.message).toBe(
      "There is no provider for this session: choose one in the Provider option, start the bridge with `--provider <id>`, or give `_meta.paseo.provider`; available: fake, fake2",
    );
  });

  test("Models follow the provider: a switch to fake2 rebuilds model, mode and thought level and sends config_option_update", async () => {
    const { context, updates } = twoProviders("fake");
    const handler = createSessionHandler();
    const created = await handler.newSession({ cwd: "/tmp", mcpServers: [] }, context);
    const set = await handler.setConfigOption!({ sessionId: created.sessionId, configId: "provider", value: "fake2" }, context);
    expect(byId(set.configOptions, "provider")!.currentValue).toBe("fake2");
    expect(valuesIn(byId(set.configOptions, "model"))).toEqual(["fake2-deep"]);
    expect(valuesIn(byId(set.configOptions, "mode"))).toEqual(["plan", "build"]);
    expect(byId(set.configOptions, "thought_level")).toMatchObject({ currentValue: "maximal" });
    expect(valuesIn(byId(set.configOptions, "thought_level"))).toEqual(["minimal", "maximal"]);
    const sent = updates.filter((entry) => entry.update.sessionUpdate === "config_option_update");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sessionId).toBe(created.sessionId);
    expect(sent[0]!.update.configOptions).toEqual(set.configOptions);
    expect(updates.find((entry) => entry.update.sessionUpdate === "current_mode_update")?.update.currentModeId).toBe("plan");
    // The metadata follows: a load of the pending session names fake2.
    const loaded = await handler.loadSession({ sessionId: created.sessionId, cwd: "/tmp", mcpServers: [] }, context);
    expect((loaded._meta as { paseo: { provider: string; runtime: { label: string } } }).paseo).toMatchObject({ provider: "fake2", runtime: { label: "Fake two" } });
  });

  test("A provider Paseo does not offer is config_rejected, listing the available ones", async () => {
    const { context } = twoProviders("fake");
    const handler = createSessionHandler();
    const created = await handler.newSession({ cwd: "/tmp", mcpServers: [] }, context);
    for (const value of ["off", "nosuch", ""]) {
      const error = (await handler.setConfigOption!({ sessionId: created.sessionId, configId: "provider", value }, context).catch((caught: unknown) => caught)) as { message: string; data: unknown };
      expect(error.data).toEqual({ paseo: { error: "config_rejected", target: "127.0.0.1:16999" } });
      expect(error.message).toBe(`Paseo at 127.0.0.1:16999 does not offer the provider ${value}; available: fake, fake2`);
    }
  });
});
