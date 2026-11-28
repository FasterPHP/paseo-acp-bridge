// Probes of what the daemon does with agent creation, the setters and commands, recorded as
// assertions so a Paseo update that changes an outcome fails here first:
//   - creation with a caller's agent ID, labels and the first prompt in the same call;
//   - which of setAgentMode, setAgentModel, setAgentThinkingOption (adapter) and the public
//     handle.setOptions set which option, for an ACP provider advertising ACP's `modes` and
//     unstable `models` state ("legacy") and for one advertising `configOptions` ("config"), and
//     what provider discovery offers for each;
//   - handle.commands(), whether it changes between turns, and what a prompt `/name args` reaches
//     the provider as.
// Two fake providers run beside the default `fake`: `fakel` (legacy shape) and `fakec` (config
// shape), both with `--commands`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type PaseoConnection } from "../src/paseo-adapter.ts";
import { daemonTestGate, fakeProviderEntry, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

interface LogEvent {
  pid: number;
  event: string;
  data: any;
}

async function outcome(promise: Promise<unknown>): Promise<{ resolved: unknown } | { rejected: string }> {
  try {
    return { resolved: await promise };
  } catch (error) {
    return { rejected: error instanceof Error ? error.message : String(error) };
  }
}

async function until<T>(check: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(50);
  }
}

describe.skipIf(!gate.enabled)(`probes: creation, setters and commands${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let connection: PaseoConnection;
  let logs: Record<"fakel" | "fakec", string>;

  /** A fresh working directory, so each agent gets its own workspace. */
  const workdir = () => mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "probe-"));

  const events = (provider: "fake" | "fakel" | "fakec"): LogEvent[] => {
    const path = provider === "fake" ? daemon.fakeLog : logs[provider];
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEvent)
      .filter((entry) => entry.event !== "rpc");
  };

  /** The events a provider received for one provider session (`sessionId` in the request). */
  const received = (provider: "fakel" | "fakec", sessionId: string): string[] =>
    events(provider)
      .filter((entry) => entry.data?.sessionId === sessionId || entry.data?.params?.sessionId === sessionId)
      .map((entry) => (entry.event === "ext/method" ? entry.data.method : entry.event));

  const snapshot = async (agentId: string): Promise<any> => (await connection.api.agents.ref(agentId).refresh())?.agent;

  beforeAll(async () => {
    const base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "probe-logs-"));
    logs = { fakel: join(base, "fakel.log"), fakec: join(base, "fakec.log") };
    daemon = await startScratchDaemon({
      providers: {
        fakel: fakeProviderEntry("Fake legacy", logs.fakel, ["--discovery", "legacy", "--commands"]),
        fakec: fakeProviderEntry("Fake config", logs.fakec, ["--discovery", "config", "--commands"]),
        fakeplain: fakeProviderEntry("Fake plain", join(base, "fakeplain.log")),
      },
    });
    connection = await connect({ endpoint: daemon.listen, localCredential: () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim() });
  }, 90_000);

  afterAll(async () => {
    await connection?.close();
    await daemon?.stop();
  }, 60_000);

  describe("P1 creation with a caller's agent ID", () => {
    let agentId: string;
    let clientMessageId: string;

    test("P1 a caller's UUID v4 agent ID is kept, with labels, and the prompt starts the turn in the same call", async () => {
      agentId = crypto.randomUUID();
      clientMessageId = crypto.randomUUID();
      const handle = await connection.api.agents.create({
        agentId,
        cwd: workdir(),
        config: { provider: "fakel/fake-fast" },
        labels: { "paseo-acp-bridge.session": agentId },
        prompt: "hello p1",
        clientMessageId,
      });
      expect(handle.id).toBe(agentId);
      const finished = await handle.waitForFinish(20_000);
      expect(finished.lastMessage).toBe("Fake reply to: hello p1");
      const agent = await snapshot(agentId);
      expect(agent.id).toBe(agentId);
      expect(agent.labels).toEqual({ "paseo-acp-bridge.session": agentId });
      expect(agent.title).toBe("hello p1");
      const page = await handle.timeline.refetch({ direction: "after", limit: 50 });
      expect(page.entries.map((entry) => entry.item)).toEqual([
        { type: "user_message", text: "hello p1", clientMessageId, messageId: clientMessageId },
        { type: "assistant_message", text: "Fake reply to: hello p1", messageId: "t1-answer" },
      ] as any);
      const providerSession = agent.persistence.sessionId as string;
      expect(received("fakel", providerSession).filter((name) => name === "session/prompt")).toHaveLength(1);
    }, 30_000);

    test("P1 a duplicate agent ID is refused with agent_id_conflict and starts nothing", async () => {
      const before = await snapshot(agentId);
      const result = await outcome(
        connection.api.agents.create({ agentId, cwd: workdir(), config: { provider: "fakel/fake-fast" }, prompt: "duplicate", clientMessageId: crypto.randomUUID() }),
      );
      expect(result).toEqual({ rejected: "agent_id_conflict" });
      const after = await snapshot(agentId);
      expect(after.title).toBe(before.title);
      expect(after.cwd).toBe(before.cwd);
      expect(received("fakel", after.persistence.sessionId).filter((name) => name === "session/prompt")).toHaveLength(1);
      expect(events("fakel").some((entry) => entry.event === "session/prompt" && JSON.stringify(entry.data.prompt).includes("duplicate"))).toBe(false);
      const listed = await connection.api.agents.list();
      expect(listed.entries.filter((entry) => entry.agent.id === agentId)).toHaveLength(1);
    }, 30_000);

    test("P1 an agent ID that is not a UUID is refused", async () => {
      const result = await outcome(connection.api.agents.create({ agentId: "not-a-uuid", cwd: workdir(), config: { provider: "fakel/fake-fast" } }));
      expect("rejected" in result && result.rejected).toContain("Invalid UUID");
    }, 30_000);

    test("P1 an upper-case UUID is kept as given", async () => {
      const upper = crypto.randomUUID().toUpperCase();
      const handle = await connection.api.agents.create({ agentId: upper, cwd: workdir(), config: { provider: "fakel/fake-fast" } });
      expect(handle.id).toBe(upper);
      expect((await snapshot(upper)).id).toBe(upper);
    }, 30_000);

    test("P1 the label filter finds the agent", async () => {
      const listed = await connection.api.agents.list({ filter: { labels: { "paseo-acp-bridge.session": agentId } } });
      expect(listed.entries.map((entry) => entry.agent.id)).toEqual([agentId]);
    }, 30_000);

    test("P1 a workspace's agents.create keeps the caller's agent ID and the prompt", async () => {
      const workspace = await connection.api.workspaces.open({ cwd: workdir() });
      const id = crypto.randomUUID();
      const handle = await workspace.agents.create({ agentId: id, config: { provider: "fakel/fake-fast" }, prompt: "via workspace", clientMessageId: crypto.randomUUID() });
      expect(handle.id).toBe(id);
      expect((await handle.waitForFinish(20_000)).lastMessage).toBe("Fake reply to: via workspace");
      expect((await snapshot(id)).workspaceId).toBe(workspace.id);
    }, 30_000);
  });

  describe("P2 discovery", () => {
    test("P2 legacy shape: models with per-model thinking options from the model's _meta, modes, and only the Auto Accept control", async () => {
      const cwd = workdir();
      const models = await connection.api.providers.listModels("fakel", { cwd });
      expect(models.error).toBeNull();
      expect(models.models!.map((model) => ({ id: model.id, isDefault: model.isDefault, thinking: model.thinkingOptions?.map((option) => option.id) ?? null, defaultThinking: model.defaultThinkingOptionId ?? null }))).toEqual([
        { id: "fake-fast", isDefault: true, thinking: null, defaultThinking: null },
        { id: "fake-deep", isDefault: false, thinking: ["low", "medium", "high"], defaultThinking: "medium" },
      ]);
      const modes = await connection.api.providers.listModes("fakel", { cwd });
      expect(modes.modes!.map((mode) => mode.id)).toEqual(["ask", "code"]);
      const controls = await connection.api.providers.listControls({ provider: "fakel/fake-fast", cwd });
      expect(controls.controls!.map((control) => `${control.type}:${control.key}`)).toEqual(["toggle:auto_accept"]);
    }, 60_000);

    test("P2 config shape: every model gets the session's thought levels, the startup model's, and modes from the mode option", async () => {
      const cwd = workdir();
      const models = await connection.api.providers.listModels("fakec", { cwd });
      expect(models.models!.map((model) => ({ id: model.id, isDefault: model.isDefault, thinking: model.thinkingOptions?.map((option) => option.id) ?? null }))).toEqual([
        // `fake-deep` offers low, medium and high once chosen, but discovery reads one probe
        // session, opened with `fake-fast`, so both models show that model's levels.
        { id: "fake-fast", isDefault: true, thinking: ["low"] },
        { id: "fake-deep", isDefault: false, thinking: ["low"] },
      ]);
      const modes = await connection.api.providers.listModes("fakec", { cwd });
      expect(modes.modes!.map((mode) => mode.id)).toEqual(["ask", "code"]);
      const controls = await connection.api.providers.listControls({ provider: "fakec/fake-fast", cwd });
      expect(controls.controls!.map((control) => `${control.type}:${control.key}`)).toEqual(["toggle:auto_accept"]);
    }, 60_000);

    test("P2 a provider advertising none of it: no models, no modes", async () => {
      const cwd = workdir();
      expect((await connection.api.providers.listModels("fakeplain", { cwd })).models).toEqual([]);
      expect((await connection.api.providers.listModes("fakeplain", { cwd })).modes).toEqual([]);
    }, 60_000);
  });

  describe("P2 setters on a running agent", () => {
    async function created(provider: "fakel" | "fakec"): Promise<{ agentId: string; providerSession: string }> {
      const agentId = crypto.randomUUID();
      const handle = await connection.api.agents.create({ agentId, cwd: workdir(), config: { provider: `${provider}/fake-fast` }, prompt: "first", clientMessageId: crypto.randomUUID() });
      await handle.waitForFinish(20_000);
      return { agentId, providerSession: (await snapshot(agentId)).persistence.sessionId };
    }

    /** Runs a set and returns its outcome, the requests the provider received for it, and the snapshot after. */
    async function set(provider: "fakel" | "fakec", agent: { agentId: string; providerSession: string }, run: () => Promise<unknown>) {
      const before = received(provider, agent.providerSession).length;
      const result = await outcome(run());
      const requests = received(provider, agent.providerSession).slice(before);
      return { result, requests, agent: await snapshot(agent.agentId) };
    }

    test("P2 legacy shape: setAgentMode and setAgentModel work, setAgentThinkingOption is refused, setOptions sets only auto_accept", async () => {
      const agent = await created("fakel");
      const initial = await snapshot(agent.agentId);
      expect({ mode: initial.currentModeId, model: initial.model, thinking: initial.thinkingOptionId }).toEqual({ mode: "code", model: "fake-fast", thinking: null });

      let step = await set("fakel", agent, () => connection.setAgentMode(agent.agentId, "ask"));
      expect(step.result).toEqual({ resolved: null });
      expect(step.requests).toEqual(["session/set_mode"]);
      expect(step.agent.currentModeId).toBe("ask");

      // An unknown value resolves without reaching the provider (the daemon only logs a warning).
      step = await set("fakel", agent, () => connection.setAgentMode(agent.agentId, "bogus"));
      expect(step.result).toEqual({ resolved: null });
      expect(step.requests).toEqual([]);
      expect(step.agent.currentModeId).toBe("ask");

      step = await set("fakel", agent, () => connection.setAgentModel(agent.agentId, "fake-deep"));
      expect(step.result).toEqual({ resolved: undefined });
      expect(step.requests).toEqual(["session/set_model"]);
      expect(step.agent.model).toBe("fake-deep");
      // Observed in 0.18.1: after a live model change the runtime info names the provider kind,
      // not the provider ID, so the provider must not be read from it.
      expect(step.agent.runtimeInfo.provider).toBe("acp");
      expect(step.agent.provider).toBe("fakel");

      step = await set("fakel", agent, () => connection.setAgentModel(agent.agentId, "bogus"));
      expect(step.result).toEqual({ resolved: undefined });
      expect(step.requests).toEqual([]);
      expect(step.agent.model).toBe("fake-deep");

      step = await set("fakel", agent, () => connection.setAgentThinkingOption(agent.agentId, "high"));
      expect(step.result).toEqual({ rejected: "acp does not expose ACP thought-level selection" });
      expect(step.requests).toEqual([]);
      expect(step.agent.thinkingOptionId).toBeNull();

      step = await set("fakel", agent, () => connection.api.agents.ref(agent.agentId).setOptions({ auto_accept: true }));
      expect(step.result).toEqual({ resolved: undefined });
      expect(step.requests).toEqual([]);
      expect(step.agent.options).toEqual({ auto_accept: true });

      for (const key of ["model", "mode", "effort"]) {
        step = await set("fakel", agent, () => connection.api.agents.ref(agent.agentId).setOptions({ [key]: "x" }));
        expect(step.result).toEqual({ rejected: `Invalid providerOptions for 'acp': providerOptions.${key}: cannot change on a running session; it applies when the agent is opened` });
        expect(step.requests).toEqual([]);
      }
    }, 60_000);

    test("P2 config shape: setAgentMode, setAgentModel and setAgentThinkingOption all work through session/set_config_option", async () => {
      const agent = await created("fakec");
      const initial = await snapshot(agent.agentId);
      expect({ mode: initial.currentModeId, model: initial.model, thinking: initial.thinkingOptionId, effective: initial.effectiveThinkingOptionId }).toEqual({
        mode: "code",
        model: "fake-fast",
        thinking: null,
        effective: "low",
      });

      let step = await set("fakec", agent, () => connection.setAgentMode(agent.agentId, "ask"));
      expect(step.result).toEqual({ resolved: null });
      expect(step.requests).toEqual(["session/set_config_option"]);
      expect(step.agent.currentModeId).toBe("ask");

      step = await set("fakec", agent, () => connection.setAgentModel(agent.agentId, "fake-deep"));
      expect(step.result).toEqual({ resolved: undefined });
      expect(step.requests).toEqual(["session/set_config_option"]);
      expect(step.agent.model).toBe("fake-deep");

      step = await set("fakec", agent, () => connection.setAgentThinkingOption(agent.agentId, "high"));
      expect(step.result).toEqual({ resolved: null });
      expect(step.requests).toEqual(["session/set_config_option"]);
      expect(step.agent.thinkingOptionId).toBe("high");

      // An unknown thought level reaches the provider, whose refusal comes back.
      step = await set("fakec", agent, () => connection.setAgentThinkingOption(agent.agentId, "bogus"));
      expect(step.result).toEqual({ rejected: "Invalid params" });
      expect(step.requests).toEqual(["session/set_config_option"]);
      expect(step.agent.thinkingOptionId).toBe("high");

      // An unknown mode or model is filtered by the daemon and never sent.
      step = await set("fakec", agent, () => connection.setAgentMode(agent.agentId, "bogus"));
      expect(step.result).toEqual({ resolved: null });
      expect(step.requests).toEqual([]);

      step = await set("fakec", agent, () => connection.api.agents.ref(agent.agentId).setOptions({ auto_accept: true }));
      expect(step.result).toEqual({ resolved: undefined });
      expect(step.agent.options).toEqual({ auto_accept: true });
      step = await set("fakec", agent, () => connection.api.agents.ref(agent.agentId).setOptions({ effort: "low" }));
      expect("rejected" in step.result && step.result.rejected).toContain("cannot change on a running session");
    }, 60_000);

    test("P2 a mode change reaches other clients as an agent_update snapshot", async () => {
      const agent = await created("fakel");
      const other = await connect({ endpoint: daemon.listen, localCredential: () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim() });
      try {
        const updates: any[] = [];
        other.api.agents.subscribe((update) => updates.push(update));
        await other.api.agents.list({ subscribe: {} });
        await connection.setAgentMode(agent.agentId, "ask");
        const seen = await until(async () => updates.find((update) => update.agent?.id === agent.agentId && update.agent?.currentModeId === "ask"));
        expect(seen.kind).toBe("upsert");
      } finally {
        await other.close();
      }
    }, 60_000);

    test("P2 values given at creation: legacy sends mode and model, records the thought level without sending it", async () => {
      const agentId = crypto.randomUUID();
      await connection.api.agents.create({ agentId, cwd: workdir(), config: { provider: "fakel/fake-deep", modeId: "ask", thinkingOptionId: "high" } });
      const agent = await snapshot(agentId);
      expect({ mode: agent.currentModeId, model: agent.model, thinking: agent.thinkingOptionId }).toEqual({ mode: "ask", model: "fake-deep", thinking: "high" });
      expect(received("fakel", agent.persistence.sessionId)).toEqual(["session/set_mode", "session/set_model"]);
    }, 60_000);

    test("P2 values given at creation: config sends all three as config options", async () => {
      const agentId = crypto.randomUUID();
      await connection.api.agents.create({ agentId, cwd: workdir(), config: { provider: "fakec/fake-deep", modeId: "ask", thinkingOptionId: "high" } });
      const agent = await snapshot(agentId);
      expect({ mode: agent.currentModeId, model: agent.model, thinking: agent.thinkingOptionId }).toEqual({ mode: "ask", model: "fake-deep", thinking: "high" });
      const sets = events("fakec").filter((entry) => entry.event === "session/set_config_option" && entry.data.sessionId === agent.persistence.sessionId);
      expect(sets.map((entry) => `${entry.data.configId}=${entry.data.value}`)).toEqual(["mode=ask", "model=fake-deep", "effort=high"]);
    }, 60_000);
  });

  describe("P3 commands", () => {
    test("P3 commands() answers the provider's available_commands_update, with the input hint as argumentHint", async () => {
      const agentId = crypto.randomUUID();
      const handle = await connection.api.agents.create({ agentId, cwd: workdir(), config: { provider: "fakel/fake-fast" } });
      const result = await handle.commands();
      expect(result.error).toBeNull();
      expect(result.commands).toEqual([
        { name: "review", description: "Review the code", argumentHint: "<path>", kind: "command" },
        { name: "plan", description: "Make a plan", argumentHint: "", kind: "command" },
      ]);
    }, 30_000);

    test("P3 the list changes between turns, seen only by asking again", async () => {
      const agentId = crypto.randomUUID();
      const handle = await connection.api.agents.create({ agentId, cwd: workdir(), config: { provider: "fakec/fake-fast" } });
      expect((await handle.commands()).commands.map((command) => command.name)).toEqual(["review", "plan"]);
      await handle.send("a turn");
      await handle.waitForFinish(20_000);
      const names = await until(async () => {
        const list = (await handle.commands()).commands.map((command) => command.name);
        return list.includes("after-turn-1") ? list : undefined;
      });
      expect(names).toEqual(["review", "plan", "after-turn-1"]);
      // Nothing pushes the change: the agent's snapshot carries no command list.
      expect(Object.keys(await snapshot(agentId))).not.toContain("commands");
    }, 30_000);

    test("P3 a prompt '/name args' reaches the provider as the same text, uninterpreted", async () => {
      const agentId = crypto.randomUUID();
      const handle = await connection.api.agents.create({ agentId, cwd: workdir(), config: { provider: "fakel/fake-fast" } });
      await handle.send("/review src/a.ts");
      expect((await handle.waitForFinish(20_000)).lastMessage).toBe("Fake reply to: /review src/a.ts");
      const session = (await snapshot(agentId)).persistence.sessionId;
      const prompts = events("fakel").filter((entry) => entry.event === "session/prompt" && entry.data.sessionId === session);
      expect(prompts.map((entry) => entry.data.prompt)).toEqual([[{ type: "text", text: "/review src/a.ts" }]]);
    }, 30_000);

    test("P3 a provider that advertises no commands answers an empty list", async () => {
      const handle = await connection.api.agents.create({ cwd: workdir(), config: { provider: "fake/default" } });
      const result = await handle.commands();
      expect(result).toMatchObject({ commands: [], error: null });
    }, 30_000);
  });
});

