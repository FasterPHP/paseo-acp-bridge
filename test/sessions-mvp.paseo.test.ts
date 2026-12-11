// Sessions as the MVP bridge serves them, against a scratch daemon: lazy creation by the first
// prompt, providers, config options from discovery, setting them before and after creation, the
// paged and filtered list, available commands, session not found, and `_meta.paseo` on sessions.
// The daemon has the default `fake` and `fake2` providers (models, modes, thinking options;
// `fake2` with commands that never change), `fakel` (ACP's legacy models state, whose thinking
// options no route can set), `fakeplain` (no discovery at all) and `fakegrow` (commands that grow
// after each turn).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION, type SessionConfigOption, type SessionNotification } from "@agentclientprotocol/sdk";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, fakeProviderEntry, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";
import { turnEnds } from "./session-harness.ts";

const gate = daemonTestGate();

type Option = SessionConfigOption & { options?: { value: string; name: string }[]; currentValue: string | boolean };

const option = (options: readonly SessionConfigOption[] | null | undefined, id: string): Option | undefined => (options ?? []).find((candidate) => candidate.id === id) as Option | undefined;
const values = (o: Option | undefined) => (o?.options ?? []).map((choice) => choice.value);

describe.skipIf(!gate.enabled)(`sessions (MVP)${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let mobile: MobileClient;
  let base: string;
  const clients: AcpTestClient[] = [];

  const dir = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  function bridge(args: string[] = ["--provider", "fake"], env: Record<string, string | undefined> = {}): AcpTestClient {
    const client = spawnBridge([...args, "--debug"], { ...daemon.env(), ...env });
    clients.push(client);
    return client;
  }

  async function ready(args?: string[], env?: Record<string, string | undefined>): Promise<AcpTestClient> {
    const client = bridge(args, env);
    await client.initialize();
    return client;
  }

  const agentIds = async () => (await mobile.api.agents.list({ filter: { includeArchived: true } })).entries.map((entry) => entry.agent.id).sort();
  const configUpdates = (client: AcpTestClient, sessionId: string) =>
    client.updates(sessionId).flatMap((n: SessionNotification) => (n.update.sessionUpdate === "config_option_update" ? [n.update.configOptions] : []));
  const commandUpdates = (client: AcpTestClient, sessionId: string) =>
    client.updates(sessionId).flatMap((n: SessionNotification) => (n.update.sessionUpdate === "available_commands_update" ? [n.update.availableCommands.map((c) => c.name)] : []));

  beforeAll(async () => {
    base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "mvp-"));
    daemon = await startScratchDaemon({
      providers: {
        fakel: fakeProviderEntry("Fake legacy", join(base, "fakel.log"), ["--discovery", "legacy"]),
        fakeplain: fakeProviderEntry("Fake plain", join(base, "fakeplain.log")),
        fakegrow: fakeProviderEntry("Fake grow", join(base, "fakegrow.log"), ["--discovery", "rich", "--commands"]),
      },
    });
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    await mobile.api.providers.waitForReady({ timeoutMs: 60_000 });
  }, 120_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await mobile?.close();
    await daemon?.stop();
  }, 60_000);

  describe("New session with the default provider", () => {
    test("Default provider: the first prompt creates the agent in the directory with the prompt, and a second bridge loads it", async () => {
      const cwd = dir("default-provider");
      const client = await ready();
      const before = await agentIds();
      const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
      expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(await agentIds()).toEqual(before);
      expect((await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello lazy" }] })).stopReason).toBe("end_turn");
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.provider).toBe("fake");
      expect(agent.cwd).toBe(cwd);
      const page = await mobile.api.agents.ref(sessionId).timeline.refetch({ direction: "after", limit: 50 });
      expect(page.entries[0]!.item).toMatchObject({ type: "user_message", text: "hello lazy" });
      // The first turn streamed live, its start and end with origin self.
      expect(client.agentText(sessionId)).toBe("Fake reply to: hello lazy");
      expect(client.notifications("_paseo/turn").map((n) => n.params as any).filter((p) => p.sessionId === sessionId).map((p) => `${p.state}:${p.origin}`)).toEqual(["started:self", "completed:self"]);
      const other = await ready();
      await other.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
      expect(other.agentText(sessionId)).toBe("Fake reply to: hello lazy");
      // A new workspace for each new session, as in Paseo Desktop: two sessions in a directory, two workspaces.
      const second = await client.agent.request("session/new", { cwd, mcpServers: [] });
      await client.agent.request("session/prompt", { sessionId: second.sessionId, prompt: [{ type: "text", text: "again" }] });
      const workspaces = (await mobile.api.workspaces.list()).entries.filter((workspace) => workspace.workspaceDirectory === cwd);
      expect(workspaces).toHaveLength(2);
    }, 60_000);

    test("No provider: the first prompt fails with no_provider and lists the available providers; an unknown provider fails session/new", async () => {
      const client = await ready([]);
      const before = await agentIds();
      const { sessionId } = await client.agent.request("session/new", { cwd: dir("no-provider"), mcpServers: [] });
      const error = await caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] }));
      expect(await agentIds()).toEqual(before);
      expect(error.code).toBe(-32603);
      expect(error.data).toEqual({ paseo: { error: "no_provider", target: `127.0.0.1:${daemon.port}` } });
      expect(error.message).toContain("fake");
      expect(error.message).toContain("fake2");
      const unknown = await caught(client.agent.request("session/new", { cwd: dir("no-provider"), mcpServers: [], _meta: { paseo: { provider: "nosuch" } } }));
      expect(unknown.data).toMatchObject({ paseo: { error: "no_provider" } });
      expect(unknown.message).toContain("nosuch");
    }, 60_000);

    test("Abandoned thread: session/new and the client leaving leave the agent list as it was", async () => {
      const before = await agentIds();
      const client = await ready();
      await client.agent.request("session/new", { cwd: dir("abandoned"), mcpServers: [] });
      expect(await client.close()).toBe(0);
      expect(await agentIds()).toEqual(before);
    }, 60_000);

    test("Not listed before the first prompt: a second client neither lists nor loads it (session_not_found)", async () => {
      const cwd = dir("not-listed");
      const client = await ready();
      const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
      const other = await ready();
      const listed = await other.agent.request("session/list", {});
      expect(listed.sessions.some((session) => session.sessionId === sessionId)).toBe(false);
      const error = await caught(other.agent.request("session/load", { sessionId, cwd, mcpServers: [] }));
      expect(error.data).toEqual({ paseo: { error: "session_not_found", target: `127.0.0.1:${daemon.port}` } });
      // Its own connection can load it (nothing to replay) before the first prompt.
      const own = await client.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
      expect((own._meta as any).paseo.status).toBe("new");
    }, 60_000);

    test("Provider chosen by the client: _meta.paseo.provider fake2 makes a fake2 agent", async () => {
      const client = await ready();
      const created = await client.agent.request("session/new", { cwd: dir("chosen"), mcpServers: [], _meta: { paseo: { provider: "fake2" } } });
      expect((created._meta as any).paseo).toMatchObject({ provider: "fake2", status: "new", runtime: { provider: "fake2", label: "Fake two" } });
      await client.agent.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] });
      expect((await mobile.api.agents.ref(created.sessionId).refresh())!.agent.provider).toBe("fake2");
    }, 60_000);
  });

  test("Two providers: _paseo/providers/list names fake and fake2 with labels and models, fake as the default", async () => {
    const client = await ready();
    const answer = (await client.agent.request("_paseo/providers/list", {})) as { providers: any[] };
    const fake = answer.providers.find((entry) => entry.id === "fake");
    const fake2 = answer.providers.find((entry) => entry.id === "fake2");
    expect(fake).toEqual({
      id: "fake",
      label: "Fake",
      status: "ready",
      models: [
        { id: "fake-fast", label: "Fake fast", isDefault: true },
        { id: "fake-deep", label: "Fake deep", isDefault: false },
      ],
      default: true,
    });
    expect(fake2).toEqual({
      id: "fake2",
      label: "Fake two",
      status: "ready",
      models: [
        { id: "fake2-fast", label: "Fake2 fast", isDefault: true },
        { id: "fake2-deep", label: "Fake2 deep", isDefault: false },
      ],
    });
    const init = await client.initialize();
    expect((init.agentCapabilities?._meta as any).paseo.extensions).toEqual(expect.arrayContaining(["runtime", "providers"]));
  }, 60_000);

  describe("Config options", () => {
    test("Options of a new session: model with both models and the default selected, thought_level with the two options when that model is current", async () => {
      const client = await ready();
      const created = await client.agent.request("session/new", { cwd: dir("options"), mcpServers: [] });
      const model = option(created.configOptions, "model");
      expect(model).toMatchObject({ category: "model", type: "select", currentValue: "fake-fast" });
      expect(values(model)).toEqual(["fake-fast", "fake-deep"]);
      // The default model has no thinking options, so none are offered yet.
      expect(option(created.configOptions, "thought_level")).toBeUndefined();
      expect(values(option(created.configOptions, "mode"))).toEqual(["ask", "code"]);
      expect(created.modes?.availableModes.map((mode) => mode.id)).toEqual(["ask", "code"]);
      // No boolean config options advertised: no auto_accept.
      expect(option(created.configOptions, "auto_accept")).toBeUndefined();
      const deep = await client.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "fake-deep" });
      const thought = option(deep.configOptions, "thought_level");
      expect(thought).toMatchObject({ category: "thought_level", currentValue: "high" });
      expect(values(thought)).toEqual(["low", "high"]);
    }, 60_000);

    test("Not settable, not offered: no mode or modes for a provider without modes; a thought level no route sets is dropped after the refusal", async () => {
      const client = await ready();
      const plain = await client.agent.request("session/new", { cwd: dir("plain"), mcpServers: [], _meta: { paseo: { provider: "fakeplain" } } });
      expect(option(plain.configOptions, "mode")).toBeUndefined();
      expect(plain.modes ?? null).toBeNull();
      // Nothing but the bridge's own options, the provider and the session's workspace.
      expect((plain.configOptions ?? []).map((o) => o.id)).toEqual(["provider", "workspace"]);

      // fakel lists fake-deep's reasoning efforts, but Paseo has no route to set them. Before anything
      // is known the option is offered; a level chosen before the first prompt is checked after the
      // creation, the refusal drops the option, and later sessions of the provider do not offer it.
      const legacy = await client.agent.request("session/new", { cwd: dir("legacy"), mcpServers: [], _meta: { paseo: { provider: "fakel" } } });
      const deep = await client.agent.request("session/set_config_option", { sessionId: legacy.sessionId, configId: "model", value: "fake-deep" });
      expect(values(option(deep.configOptions, "thought_level"))).toEqual(["low", "medium", "high"]);
      await client.agent.request("session/set_config_option", { sessionId: legacy.sessionId, configId: "thought_level", value: "high" });
      await client.agent.request("session/prompt", { sessionId: legacy.sessionId, prompt: [{ type: "text", text: "hi" }] });
      const dropped = await client.waitFor(() => configUpdates(client, legacy.sessionId).find((options) => option(options, "thought_level") === undefined), 15_000, "the list without thought_level");
      expect(option(dropped, "model")?.currentValue).toBe("fake-deep");
      const error = await caught(client.agent.request("session/set_config_option", { sessionId: legacy.sessionId, configId: "thought_level", value: "low" }));
      expect(error.data).toMatchObject({ paseo: { error: "config_rejected" } });
      const again = await client.agent.request("session/new", { cwd: dir("legacy"), mcpServers: [], _meta: { paseo: { provider: "fakel" } } });
      const later = await client.agent.request("session/set_config_option", { sessionId: again.sessionId, configId: "model", value: "fake-deep" });
      expect(option(later.configOptions, "thought_level")).toBeUndefined();

      // A fresh bridge learns the same from a snapshot alone: an agent created with no level asked
      // for reports no effective level, so the option is not offered after the creation.
      const fresh = await ready(["--provider", "fakel"]);
      const plainDeep = await fresh.agent.request("session/new", { cwd: dir("legacy"), mcpServers: [] });
      await fresh.agent.request("session/set_config_option", { sessionId: plainDeep.sessionId, configId: "model", value: "fake-deep" });
      await fresh.agent.request("session/prompt", { sessionId: plainDeep.sessionId, prompt: [{ type: "text", text: "hi" }] });
      await fresh.waitFor(() => configUpdates(fresh, plainDeep.sessionId).find((options) => option(options, "thought_level") === undefined), 15_000, "the list without thought_level");
      const refused = await caught(fresh.agent.request("session/set_config_option", { sessionId: plainDeep.sessionId, configId: "thought_level", value: "high" }));
      expect(refused.data).toMatchObject({ paseo: { error: "config_rejected" } });
      expect(refused.message).toBe("Thinking is not supported by Fake legacy");
    }, 60_000);

    test("Changed on another client: a model change on mobile reaches the client as config_option_update", async () => {
      const client = await ready();
      const { sessionId } = await client.agent.request("session/new", { cwd: dir("changed"), mcpServers: [] });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      const from = configUpdates(client, sessionId).length;
      await mobile.connection.setAgentModel(sessionId, "fake-deep");
      const update = await client.waitFor(() => configUpdates(client, sessionId).slice(from).find((options) => option(options, "model")?.currentValue === "fake-deep"), 15_000, "the model update");
      expect(values(option(update, "thought_level"))).toEqual(["low", "high"]);
      // A mode change also gives current_mode_update (the agent was created in the mode shown, the first, ask).
      await mobile.connection.setAgentMode(sessionId, "code");
      await client.waitFor(
        () => client.updates(sessionId).find((n) => n.update.sessionUpdate === "current_mode_update" && n.update.currentModeId === "code"),
        15_000,
        "current_mode_update",
      );
    }, 60_000);

    test("auto_accept is offered as a boolean only to a client that advertises boolean config options", async () => {
      const client = bridge();
      await client.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { session: { configOptions: { boolean: {} } } } as never });
      const created = await client.agent.request("session/new", { cwd: dir("booleans"), mcpServers: [] });
      expect(option(created.configOptions, "auto_accept")).toMatchObject({ type: "boolean", currentValue: false });
      await client.agent.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] });
      const set = await client.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "auto_accept", type: "boolean", value: true } as never);
      expect(option(set.configOptions, "auto_accept")?.currentValue).toBe(true);
      expect((await mobile.api.agents.ref(created.sessionId).refresh())!.agent.options).toMatchObject({ auto_accept: true });
    }, 60_000);
  });

  describe("Setting a config option", () => {
    test("Model before the first prompt: the agent is created with that model, mode and thought level", async () => {
      const client = await ready();
      const { sessionId } = await client.agent.request("session/new", { cwd: dir("before"), mcpServers: [] });
      await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "fake-deep" });
      await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "low" });
      await client.agent.request("session/set_mode", { sessionId, modeId: "ask" });
      expect(await agentIds()).not.toContain(sessionId);
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect({ model: agent.model, mode: agent.currentModeId, thinking: agent.thinkingOptionId }).toEqual({ model: "fake-deep", mode: "ask", thinking: "low" });
    }, 60_000);

    test("Thinking options follow the model: after creation, a model change answers with the new model's thinking options", async () => {
      const client = await ready();
      const { sessionId } = await client.agent.request("session/new", { cwd: dir("follow"), mcpServers: [] });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      const deep = await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "fake-deep" });
      expect(values(option(deep.configOptions, "thought_level"))).toEqual(["low", "high"]);
      const low = await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "low" });
      expect(option(low.configOptions, "thought_level")?.currentValue).toBe("low");
      expect((await mobile.api.agents.ref(sessionId).refresh())!.agent.thinkingOptionId).toBe("low");
      const fast = await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "fake-fast" });
      expect(option(fast.configOptions, "thought_level")).toBeUndefined();
    }, 60_000);

    test("Refused: an unknown model fails with config_rejected and a following load reports the previous value", async () => {
      const client = await ready();
      const { sessionId } = await client.agent.request("session/new", { cwd: dir("refused"), mcpServers: [] });
      // Before the first prompt, a value the option does not offer.
      const early = await caught(client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "bogus" }));
      expect(early.data).toMatchObject({ paseo: { error: "config_rejected" } });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      // After it: the daemon resolves an unknown model without applying it; the bridge reads the snapshot.
      const error = await caught(client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "bogus" }));
      expect(error.code).toBe(-32603);
      expect(error.data).toEqual({ paseo: { error: "config_rejected", target: `127.0.0.1:${daemon.port}` } });
      expect(error.message).toContain("bogus");
      const other = await ready();
      const loaded = await other.agent.request("session/load", { sessionId, cwd: dir("refused"), mcpServers: [] });
      expect(option(loaded.configOptions, "model")?.currentValue).toBe("fake-fast");
    }, 60_000);
  });

  describe("Session list", () => {
    let listDir: string;
    const made: string[] = [];

    beforeAll(async () => {
      listDir = dir("list");
      for (const [provider, title] of [
        ["fake/fake-fast", "one"],
        ["fake2/fake2-fast", "two"],
        ["fake/fake-fast", "three"],
        ["fake2/fake2-fast", "four"],
        ["fake/fake-fast", "five"],
      ] as const) {
        made.push(await mobile.create(listDir, provider, title));
        await Bun.sleep(20);
      }
      const archived = await mobile.create(listDir, "fake/fake-fast", "archived");
      await mobile.api.agents.ref(archived).archive();
    }, 60_000);

    test("Agents made elsewhere: exactly the agents of the directory that are not archived, each with its cwd and ID", async () => {
      const client = await ready();
      const listed = await client.agent.request("session/list", { cwd: listDir });
      expect(listed.sessions.map((session) => session.sessionId).sort()).toEqual([...made].sort());
      for (const session of listed.sessions) expect(session.cwd).toBe(listDir);
      expect(listed.sessions.map((session) => session.title)).not.toContain("archived");
    }, 60_000);

    test("Paging: with a daemon page of 2, every agent is listed exactly once, newest first", async () => {
      const client = await ready(["--provider", "fake"], { PASEO_ACP_BRIDGE_PAGE_LIMIT: "2" });
      const seen: string[] = [];
      const times: string[] = [];
      let cursor: string | undefined;
      let calls = 0;
      do {
        const page = await client.agent.request("session/list", { ...(cursor ? { cursor } : {}) });
        calls++;
        for (const session of page.sessions) {
          seen.push(session.sessionId);
          times.push(session.updatedAt ?? "");
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined && calls < 100);
      const all = (await mobile.api.agents.list({ filter: { includeArchived: false } })).entries.map((entry) => entry.agent.id);
      expect(new Set(seen).size).toBe(seen.length);
      expect([...seen].sort()).toEqual([...all].sort());
      expect([...times].sort().reverse()).toEqual(times);
      expect(calls).toBeGreaterThan(1);
    }, 60_000);

    test("Provider filter: _meta.paseo.provider fake2 lists only the fake2 agents (filled from further daemon pages)", async () => {
      const client = await ready(["--provider", "fake"], { PASEO_ACP_BRIDGE_PAGE_LIMIT: "2" });
      const listed = await client.agent.request("session/list", { cwd: listDir, _meta: { paseo: { provider: "fake2" } } });
      expect(listed.sessions.map((session) => session.title).sort()).toEqual(["four", "two"]);
    }, 60_000);

    test("No provider filter by default: with --provider fake, both providers' agents are listed", async () => {
      const client = await ready();
      const listed = await client.agent.request("session/list", { cwd: listDir });
      const providers = new Set(listed.sessions.map((session) => (session._meta as any).paseo.provider));
      expect([...providers].sort()).toEqual(["fake", "fake2"]);
    }, 60_000);
  });

  describe("Available commands", () => {
    test("Commands on load: the client receives available_commands_update with the provider's commands", async () => {
      const agentId = await mobile.create(dir("commands"), "fake2/fake2-fast", "commands");
      const client = await ready();
      await client.agent.request("session/load", { sessionId: agentId, cwd: dir("commands"), mcpServers: [] });
      const names = await client.waitFor(() => commandUpdates(client, agentId)[0], 15_000, "available_commands_update");
      expect(names).toEqual(["review", "plan"]);
      const update = client.updates(agentId).find((n) => n.update.sessionUpdate === "available_commands_update")!.update as any;
      expect(update.availableCommands).toEqual([
        { name: "review", description: "Review the code", input: { hint: "<path>" } },
        { name: "plan", description: "Make a plan" },
      ]);
    }, 60_000);

    test("Unchanged after a turn: no available_commands_update is sent", async () => {
      const client = await ready(["--provider", "fake2"]);
      const { sessionId } = await client.agent.request("session/new", { cwd: dir("unchanged"), mcpServers: [] });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "first" }] });
      await client.waitFor(() => commandUpdates(client, sessionId)[0], 15_000, "the first list");
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "second" }] });
      // The bridge asks after the turn's end; give it the time a check takes, then nothing more has come.
      await Bun.sleep(2500);
      expect(commandUpdates(client, sessionId)).toEqual([["review", "plan"]]);
      expect(client.stderr).not.toContain("commands not read");
    }, 60_000);

    test("a list that changes after a turn is sent again", async () => {
      const client = await ready(["--provider", "fakegrow"]);
      const { sessionId } = await client.agent.request("session/new", { cwd: dir("grow"), mcpServers: [] });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "first" }] });
      const grown = await client.waitFor(() => commandUpdates(client, sessionId).find((names) => names.includes("after-turn-1")), 15_000, "the grown list");
      expect(grown).toEqual(["review", "plan", "after-turn-1"]);
    }, 60_000);
  });

  test("Unknown ID: session/load and session/resume fail with session_not_found naming the target", async () => {
    const client = await ready();
    const target = `127.0.0.1:${daemon.port}`;
    for (const call of [
      client.agent.request("session/load", { sessionId: "0f6b2c1e-0000-4000-8000-000000000000", cwd: base, mcpServers: [] }),
      client.agent.request("session/resume", { sessionId: "0f6b2c1e-0000-4000-8000-000000000000", cwd: base }),
    ]) {
      const error = await caught(call);
      expect(error.code).toBe(-32603);
      expect(error.message).toBe(`This Paseo session does not exist on ${target}`);
      expect(error.data).toEqual({ paseo: { error: "session_not_found", target } });
    }
  }, 60_000);

  describe("Paseo metadata on sessions", () => {
    test("Runtime of a load: runtime.provider fake, the configured label, no agentInfo; host and workspace", async () => {
      const cwd = dir("runtime");
      const agentId = await mobile.create(cwd, "fake/fake-fast", "runtime");
      const client = await ready();
      const loaded = await client.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
      const meta = (loaded._meta as any).paseo;
      expect(meta).toMatchObject({ agentId, serverId: daemon.serverId, provider: "fake", host: `127.0.0.1:${daemon.port}`, runtime: { provider: "fake", label: "Fake" } });
      expect(meta.runtime.agentInfo).toBeUndefined();
      const agent = (await mobile.api.agents.ref(agentId).refresh())!.agent;
      expect(meta.workspace).toEqual({ id: agent.workspaceId, name: "runtime" });
    }, 60_000);

    test("Model in the runtime: runtime.model names the model the daemon reports", async () => {
      const cwd = dir("model-runtime");
      const agentId = await mobile.create(cwd, "fake/fake-deep", "model");
      const client = await ready();
      const loaded = await client.agent.request("session/resume", { sessionId: agentId, cwd });
      expect((loaded._meta as any).paseo.runtime.model).toBe("fake-deep");
      const listed = await client.agent.request("session/list", { cwd });
      expect((listed.sessions[0]!._meta as any).paseo.runtime.model).toBe("fake-deep");
    }, 60_000);

    test("New session: status new, runtime.provider fake and the provider's label", async () => {
      const client = await ready();
      const created = await client.agent.request("session/new", { cwd: dir("meta-new"), mcpServers: [] });
      expect((created._meta as any).paseo).toMatchObject({
        agentId: created.sessionId,
        serverId: daemon.serverId,
        provider: "fake",
        status: "new",
        host: `127.0.0.1:${daemon.port}`,
        runtime: { provider: "fake", label: "Fake", model: "fake-fast" },
      });
    }, 60_000);
  });

  describe("Turn notifications", () => {
    test("Foreign turn: started and completed, both other", async () => {
      const cwd = dir("foreign");
      const agentId = await mobile.create(cwd, "fake/fake-fast", "foreign");
      const client = await ready();
      await client.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] });
      await mobile.watch(agentId);
      await mobile.prompt(agentId, "from mobile");
      await turnEnds(mobile, agentId, 1);
      const turns = await client.waitFor(() => {
        const list = client.notifications("_paseo/turn").map((n) => n.params as any).filter((p) => p.sessionId === agentId);
        return list.length >= 2 ? list : undefined;
      }, 15_000, "both turn notifications");
      expect(turns.map((p) => `${p.state}:${p.origin}`)).toEqual(["started:other", "completed:other"]);
      expect(turns.some((p) => p.recovered)).toBe(false);
    }, 60_000);

    test("Load during a running turn: started other recovered before the load's answer, then completed without recovered", async () => {
      const cwd = dir("running");
      const agentId = await mobile.create(cwd, "fake/fake-fast", "running");
      await mobile.watch(agentId);
      await mobile.prompt(agentId, "slow");
      await mobile.waitFor(() => (mobile.assistantText(agentId).includes("chunk 1") ? true : undefined), 15_000, "the first chunk");
      const client = await ready();
      let atAnswer = -1;
      await client.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] }).then(() => {
        atAnswer = client.notifications("_paseo/turn").length;
      });
      const turnsOf = () => client.notifications("_paseo/turn").map((n) => n.params as any).filter((p) => p.sessionId === agentId);
      expect(atAnswer).toBe(1);
      expect(turnsOf()[0]).toMatchObject({ state: "started", origin: "other", recovered: true });
      await mobile.connection.cancelAgent(agentId);
      const end = await client.waitFor(() => turnsOf()[1], 30_000, "the turn's end");
      expect(end.origin).toBe("other");
      expect(end.recovered).toBeUndefined();
    }, 60_000);
  });
});
