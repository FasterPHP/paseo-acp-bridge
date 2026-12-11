// The Provider config option against a scratch daemon offering `fake` and `fake2`, where `fake2`
// differs in every option (the fake provider's `--variant two`: its own models, the modes `plan`
// and `build`, the thought levels `minimal` and `maximal`, `fake2-deep` as its default model):
// chosen before the first prompt, the options rebuilt for the chosen provider and sent as
// `config_option_update`, the default from `--provider` and `_meta.paseo.provider`, and only the
// session's own provider once it exists (after creation, on a load and on a resume).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { SessionConfigOption, SessionNotification } from "@agentclientprotocol/sdk";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, fakeProviderEntry, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

type Select = SessionConfigOption & { currentValue: string; options: { value: string; name: string }[] };
const option = (options: readonly SessionConfigOption[] | null | undefined, id: string) => (options ?? []).find((candidate) => candidate.id === id) as Select | undefined;
const values = (o: Select | undefined) => (o?.options ?? []).map((choice) => choice.value);

describe.skipIf(!gate.enabled)(`the Provider option${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let mobile: MobileClient;
  let base: string;
  const clients: AcpTestClient[] = [];

  const dir = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  async function ready(args: string[]): Promise<AcpTestClient> {
    const client = spawnBridge([...args, "--debug"], daemon.env());
    clients.push(client);
    await client.initialize();
    return client;
  }

  const configUpdates = (client: AcpTestClient, sessionId: string) =>
    client.updates(sessionId).flatMap((n: SessionNotification) => (n.update.sessionUpdate === "config_option_update" ? [n.update.configOptions] : []));

  beforeAll(async () => {
    base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "provider-"));
    daemon = await startScratchDaemon({
      providers: { fake2: fakeProviderEntry("Fake two", join(base, "fake2.log"), ["--discovery", "rich", "--model-prefix", "fake2", "--static-commands", "--variant", "two"]) },
    });
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    await mobile.api.providers.waitForReady({ timeoutMs: 60_000 });
  }, 120_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await mobile?.close();
    await daemon?.stop();
  }, 60_000);

  test("Chosen before the first prompt: without --provider, Provider set to fake2 creates a fake2 agent with fake2's models", async () => {
    const client = await ready([]);
    const cwd = dir("chosen");
    const created = await client.agent.request("session/new", { cwd, mcpServers: [] });
    const unchosen = option(created.configOptions, "provider")!;
    expect(unchosen.currentValue).toBe("");
    expect(unchosen.options).toEqual([
      { value: "", name: "No provider chosen" },
      { value: "fake", name: "Fake", description: "Custom ACP provider" },
      { value: "fake2", name: "Fake two", description: "Custom ACP provider" },
    ]);
    expect(option(created.configOptions, "model")).toBeUndefined();

    const set = await client.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "provider", value: "fake2" });
    expect(option(set.configOptions, "provider")!.currentValue).toBe("fake2");
    expect(values(option(set.configOptions, "model"))).toEqual(["fake2-fast", "fake2-deep"]);

    expect((await client.agent.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hello fake2" }] })).stopReason).toBe("end_turn");
    const agent = (await mobile.api.agents.ref(created.sessionId).refresh())!.agent;
    expect(agent.provider).toBe("fake2");
    expect(agent.cwd).toBe(cwd);
    expect(client.agentText(created.sessionId)).toBe("Fake reply to: hello fake2");

    // After creation the Provider option holds only the session's own provider, and the models stay fake2's.
    const narrowed = await client.waitFor(
      () => configUpdates(client, created.sessionId).find((options) => values(option(options, "provider")).length === 1),
      15_000,
      "the Provider option narrowed to fake2",
    );
    expect(option(narrowed, "provider")!.options).toEqual([{ value: "fake2", name: "Fake two", description: "Custom ACP provider" }]);
    expect(values(option(narrowed, "model"))).toEqual(["fake2-fast", "fake2-deep"]);
    const refused = await caught(client.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "provider", value: "fake" }));
    expect(refused.data).toEqual({ paseo: { error: "config_rejected", target: `127.0.0.1:${daemon.port}` } });
    expect(refused.message).toBe("A session's provider cannot be changed after its first prompt");
  }, 60_000);

  test("Models follow the provider: from fake to fake2, a config_option_update lists fake2's models, modes and thought levels", async () => {
    const client = await ready(["--provider", "fake"]);
    const created = await client.agent.request("session/new", { cwd: dir("follow"), mcpServers: [] });
    expect(values(option(created.configOptions, "model"))).toEqual(["fake-fast", "fake-deep"]);
    expect(values(option(created.configOptions, "mode"))).toEqual(["ask", "code"]);
    expect(option(created.configOptions, "thought_level")).toBeUndefined();

    const set = await client.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "provider", value: "fake2" });
    const sent = await client.waitFor(() => configUpdates(client, created.sessionId)[0], 15_000, "the config_option_update");
    expect(sent).toEqual(set.configOptions);
    expect(option(sent, "provider")!.currentValue).toBe("fake2");
    expect(option(sent, "model")).toMatchObject({ currentValue: "fake2-deep" });
    expect(values(option(sent, "model"))).toEqual(["fake2-fast", "fake2-deep"]);
    // Paseo gives no default mode for a custom ACP provider, so the first is shown (and used at creation).
    expect(option(sent, "mode")).toMatchObject({ currentValue: "plan" });
    expect(values(option(sent, "mode"))).toEqual(["plan", "build"]);
    expect(option(sent, "thought_level")).toMatchObject({ currentValue: "maximal" });
    expect(values(option(sent, "thought_level"))).toEqual(["minimal", "maximal"]);
    const modeUpdate = client.updates(created.sessionId).find((n) => n.update.sessionUpdate === "current_mode_update");
    expect((modeUpdate?.update as { currentModeId?: string } | undefined)?.currentModeId).toBe("plan");

    // The values chosen for fake2 are the ones the agent is created with; fake's options are refused now.
    const level = await client.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "thought_level", value: "minimal" });
    expect(option(level.configOptions, "thought_level")!.currentValue).toBe("minimal");
    const wrong = await caught(client.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "mode", value: "ask" }));
    expect(wrong.data).toMatchObject({ paseo: { error: "config_rejected" } });
    await client.agent.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hello" }] });
    const agent = (await mobile.api.agents.ref(created.sessionId).refresh())!.agent;
    expect(agent).toMatchObject({ provider: "fake2", model: "fake2-deep", currentModeId: "plan", thinkingOptionId: "minimal" });
  }, 60_000);

  test("Default from the command line: --provider fake selects fake; _meta.paseo.provider fake2 selects fake2", async () => {
    const client = await ready(["--provider", "fake"]);
    const created = await client.agent.request("session/new", { cwd: dir("default"), mcpServers: [] });
    const provider = option(created.configOptions, "provider")!;
    expect(created.configOptions![0]!.id).toBe("provider");
    expect(provider).toMatchObject({ name: "Provider", type: "select", currentValue: "fake" });
    expect(provider.options).toEqual([
      { value: "fake", name: "Fake", description: "Custom ACP provider" },
      { value: "fake2", name: "Fake two", description: "Custom ACP provider" },
    ]);
    const named = await client.agent.request("session/new", { cwd: dir("default"), mcpServers: [], _meta: { paseo: { provider: "fake2" } } });
    expect(option(named.configOptions, "provider")!.currentValue).toBe("fake2");
    expect(values(option(named.configOptions, "mode"))).toEqual(["plan", "build"]);
  }, 60_000);

  test("Not offered after creation: a loaded or resumed session reports its provider and offers no other value", async () => {
    const cwd = dir("existing");
    const agentId = await mobile.create(cwd, "fake2/fake2-fast", "existing");
    for (const how of ["load", "resume"] as const) {
      const client = await ready(["--provider", "fake"]);
      const opened = how === "load" ? await client.agent.request("session/load", { sessionId: agentId, cwd, mcpServers: [] }) : await client.agent.request("session/resume", { sessionId: agentId, cwd });
      expect(option(opened.configOptions, "provider")).toMatchObject({ currentValue: "fake2", options: [{ value: "fake2", name: "Fake two", description: "Custom ACP provider" }] });
      expect(values(option(opened.configOptions, "model"))).toEqual(["fake2-fast", "fake2-deep"]);
      const refused = await caught(client.agent.request("session/set_config_option", { sessionId: agentId, configId: "provider", value: "fake" }));
      expect(refused.data).toEqual({ paseo: { error: "config_rejected", target: `127.0.0.1:${daemon.port}` } });
      expect(refused.message).toBe("A session's provider cannot be changed after its first prompt");
    }
  }, 60_000);
});
