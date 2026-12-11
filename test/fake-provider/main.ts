#!/usr/bin/env bun
// The fake ACP provider: a small, deterministic ACP agent that a scratch Paseo daemon runs as a
// custom provider (`extends: "acp"`), so the bridge's daemon tests go through Paseo's real ACP
// client and need no credentials.
//
// Adapted from acp-tui's fake-agent (https://github.com/FasterPHP/acp-tui, packages/fake-agent,
// Apache-2.0): the stdio wiring of `src/main.ts` and the idea of a turn chosen by a word in the
// prompt. Written again here, small, for what the bridge needs.
//
// The turn depends on the first of these words found in the prompt (case-insensitive):
//
//   tools       a thought, then `read`, `edit` (with a diff), `execute` (a command that exits 1,
//               with its output) and a plan, then a closing answer
//   permission  a pending `edit` call and a permission request with three options, two of them
//               allow options (a chooser): `yes` (allow_once), `yes-always` (allow_always) and
//               `no` (reject_once); the answer is reported in the closing message
//               (with `--permission-options basic`: two options, `allow` (allow_once) and
//               `deny` (reject_once))
//   held        one chunk, then waits for `session/cancel`
//   slow        a chunk a second for 20 s (`--slow-seconds`), ends early on `session/cancel`
//   fail        the prompt fails with a JSON-RPC error (`fake provider failure`)
//   usage       a thought and an answer, each in two chunks of one message, then a
//               `usage_update` (used 1234 of 200000, cost 0.05 USD), and the prompt response
//               carries token usage
//   otherwise   one answer: `Fake reply to: <prompt>`
//
// It never sends `terminal` content, whatever the client advertises.
//
// Options:
//   --log <file>        JSON lines: every request and notification received (the `initialize`
//                       request in full, so a test can read what the client advertised), every
//                       permission answer, every `$/cancel_request`
//   --sessions <file>   persist sessions in this JSON file and advertise `loadSession` and
//                       `sessionCapabilities.list`; `session/load` replays a session's updates
//   --slow-seconds <n>  the length of a `slow` turn (default 20)
//   --discovery <shape> advertise models, modes and a thought level on `session/new` and
//                       `session/load`, in one of two shapes:
//                         legacy  ACP's `modes` state and the unstable `models` state (models
//                                 `fake-fast` and `fake-deep`, the second with reasoning efforts in
//                                 its `_meta`), set with `session/set_mode` and `session/set_model`
//                         config  `configOptions` only: `mode`, `model` and `effort` (category
//                                 `thought_level`, whose choices depend on the model), set with
//                                 `session/set_config_option`
//                         rich    as a full agent does it: the `modes` and `models` states, the
//                                 models `<prefix>-fast` (no thinking) and `<prefix>-deep`
//                                 (thinking `low` and `high`, in its `_meta`), and an `effort`
//                                 config option (`thought_level`) while the model has levels; mode
//                                 and model set as in `legacy`, the effort as in `config`
//   --model-prefix <p>  the prefix of the `rich` shape's model IDs and labels (default `fake`)
//   --variant two       the `rich` shape with other choices, for a second provider that differs
//                       in every option: modes `plan` and `build` (current `build`), the deep
//                       model's levels `minimal` and `maximal` (default `maximal`), and
//                       `<prefix>-deep` as the current model
//   --commands          send `available_commands_update` after `session/new` (`review` with an
//                       input hint, `plan`), and after each turn a list with one more command
//                       (`after-turn-<n>`)
//   --static-commands   the same commands after `session/new`, `session/load` and each turn, unchanged
//   --close             advertise `sessionCapabilities.close` and accept `session/close`
//   --log-methods       also log the method of every request and notification received
//                       (`rpc` events), including those the SDK answers itself
//
// Only ACP protocol bytes go to stdout; diagnostics go to stderr or the log.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AgentContext,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type SessionUpdate,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";

export const FAKE_PROVIDER_INFO = { name: "fake-provider", title: "Fake provider", version: "0.0.1" } as const;

export type DiscoveryShape = "legacy" | "config" | "rich";

interface Options {
  logPath?: string;
  sessionsPath?: string;
  slowSeconds: number;
  discovery?: DiscoveryShape;
  modelPrefix: string;
  /** The `rich` shape's choices: the usual ones, or `two` (other modes, levels and default model). */
  variant: Variant;
  commands: boolean;
  staticCommands: boolean;
  close: boolean;
  logMethods: boolean;
  /** The options of a `permission` turn: the three-option chooser, or only allow and deny. */
  permissionOptions: "chooser" | "basic";
}

function parseOptions(argv: string[]): Options {
  const options: Options = { slowSeconds: 20, commands: false, staticCommands: false, close: false, logMethods: false, modelPrefix: "fake", variant: "one", permissionOptions: "chooser" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`fake-provider: ${arg} needs a value`);
      return next;
    };
    if (arg === "--log") options.logPath = value();
    else if (arg === "--sessions") options.sessionsPath = value();
    else if (arg === "--slow-seconds") options.slowSeconds = Number(value());
    else if (arg === "--discovery") {
      const shape = value();
      if (shape !== "legacy" && shape !== "config" && shape !== "rich") throw new Error(`fake-provider: --discovery is legacy, config or rich, not ${shape}`);
      options.discovery = shape;
    } else if (arg === "--model-prefix") options.modelPrefix = value();
    else if (arg === "--variant") {
      const variant = value();
      if (variant !== "one" && variant !== "two") throw new Error(`fake-provider: --variant is one or two, not ${variant}`);
      options.variant = variant;
    } else if (arg === "--commands") options.commands = true;
    else if (arg === "--static-commands") options.staticCommands = true;
    else if (arg === "--close") options.close = true;
    else if (arg === "--log-methods") options.logMethods = true;
    else if (arg === "--permission-options") {
      const shape = value();
      if (shape !== "chooser" && shape !== "basic") throw new Error(`fake-provider: --permission-options is chooser or basic, not ${shape}`);
      options.permissionOptions = shape;
    }
    else throw new Error(`fake-provider: unknown option ${arg}`);
  }
  return options;
}

interface StoredSession {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: string;
  updates: SessionUpdate[];
}

class SessionFile {
  private readonly sessions = new Map<string, StoredSession>();

  constructor(private readonly path: string | undefined) {
    if (path !== undefined && existsSync(path)) {
      const data = JSON.parse(readFileSync(path, "utf8")) as { sessions?: StoredSession[] };
      for (const session of data.sessions ?? []) this.sessions.set(session.sessionId, session);
    }
  }

  get persistent(): boolean {
    return this.path !== undefined;
  }

  get(sessionId: string): StoredSession | undefined {
    return this.sessions.get(sessionId);
  }

  all(): StoredSession[] {
    return [...this.sessions.values()];
  }

  put(session: StoredSession): void {
    this.sessions.set(session.sessionId, session);
    this.save();
  }

  save(): void {
    if (this.path === undefined) return;
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ sessions: this.all() }, null, 2));
    renameSync(temporary, this.path);
  }
}

class Log {
  constructor(private readonly path: string | undefined) {}

  record(event: string, data: unknown): void {
    if (this.path === undefined) return;
    appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, data })}\n`);
  }
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

export function chooseWord(text: string): "tools" | "permission" | "held" | "slow" | "fail" | "usage" | "reply" {
  const lower = text.toLowerCase();
  for (const word of ["tools", "permission", "held", "slow", "fail", "usage"] as const) {
    if (new RegExp(`\\b${word}\\b`).test(lower)) return word;
  }
  return "reply";
}

/** The models the discovery shapes advertise; `fake-deep` has reasoning efforts. */
export const FAKE_MODELS = [
  { modelId: "fake-fast", name: "Fake fast", description: "Quick answers" },
  {
    modelId: "fake-deep",
    name: "Fake deep",
    description: "Slow answers",
    _meta: {
      reasoningEfforts: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", default: true },
        { id: "high", label: "High" },
      ],
    },
  },
] as const;

export const FAKE_MODES = [
  { id: "ask", name: "Ask", description: "Answers only" },
  { id: "code", name: "Code", description: "Edits files" },
] as const;

/** The `rich` shape's choices: `one` as `fake` has them, `two` for a provider that differs in every option. */
export type Variant = "one" | "two";

/** The `rich` shape's modes and their current one. */
export function richModes(variant: Variant): { readonly modes: readonly { id: string; name: string; description: string }[]; readonly current: string } {
  return variant === "two"
    ? { modes: [{ id: "plan", name: "Plan", description: "Plans only" }, { id: "build", name: "Build", description: "Builds things" }], current: "build" }
    : { modes: FAKE_MODES, current: "code" };
}

/** The `rich` shape's levels of the deep model; the last is the default. */
function richLevels(variant: Variant): { id: string; label: string }[] {
  return variant === "two"
    ? [
        { id: "minimal", label: "Minimal" },
        { id: "maximal", label: "Maximal" },
      ]
    : [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ];
}

/** The thought levels the `config` shape offers for a model. */
export function fakeThoughtLevels(modelId: string): { value: string; name: string }[] {
  return modelId === "fake-deep"
    ? [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ]
    : [{ value: "low", name: "Low" }];
}

interface SessionSettings {
  mode: string;
  model: string;
  effort: string;
}

function defaultSettings(options: { discovery?: DiscoveryShape; modelPrefix: string; variant: Variant }): SessionSettings {
  if (options.discovery === "rich") {
    const levels = richLevels(options.variant);
    return { mode: richModes(options.variant).current, model: `${options.modelPrefix}-${options.variant === "two" ? "deep" : "fast"}`, effort: levels[levels.length - 1]!.id };
  }
  return { mode: "code", model: "fake-fast", effort: "low" };
}

/** The `rich` shape's models: `<prefix>-fast` without thinking, `<prefix>-deep` with `low` and `high` (`minimal` and `maximal` in variant `two`). */
export function richModels(prefix: string, variant: Variant = "one"): { modelId: string; name: string; description: string; _meta: Record<string, unknown> }[] {
  const label = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const levels = richLevels(variant);
  return [
    { modelId: `${prefix}-fast`, name: `${label} fast`, description: "Quick answers", _meta: { supportsReasoningEffort: false } },
    {
      modelId: `${prefix}-deep`,
      name: `${label} deep`,
      description: "Slow answers",
      _meta: { reasoningEfforts: levels.map((level, index) => ({ ...level, ...(index === levels.length - 1 ? { default: true } : {}) })) },
    },
  ];
}

/** The thought levels of a `rich` model. */
export function richThoughtLevels(modelId: string, variant: Variant = "one"): { value: string; name: string }[] {
  return modelId.endsWith("-deep") ? richLevels(variant).map((level) => ({ value: level.id, name: level.label })) : [];
}

function richState(prefix: string, settings: SessionSettings, variant: Variant = "one"): Record<string, unknown> {
  const levels = richThoughtLevels(settings.model, variant);
  return {
    modes: { availableModes: richModes(variant).modes.map((mode) => ({ ...mode })), currentModeId: settings.mode },
    models: { availableModels: richModels(prefix, variant), currentModelId: settings.model },
    configOptions:
      levels.length === 0 ? [] : [{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: settings.effort, options: levels }],
  };
}

/** The session state a discovery shape adds to `session/new` and `session/load` answers. */
export function discoveryState(shape: DiscoveryShape | undefined, settings: SessionSettings, modelPrefix = "fake", variant: Variant = "one"): Record<string, unknown> {
  if (shape === "rich") return richState(modelPrefix, settings, variant);
  if (shape === "legacy") {
    return {
      modes: { availableModes: FAKE_MODES.map((mode) => ({ ...mode })), currentModeId: settings.mode },
      models: { availableModels: FAKE_MODELS.map((model) => ({ ...model })), currentModelId: settings.model },
    };
  }
  if (shape === "config") {
    return {
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: settings.mode,
          options: FAKE_MODES.map((mode) => ({ value: mode.id, name: mode.name, description: mode.description })),
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: settings.model,
          options: FAKE_MODELS.map((model) => ({ value: model.modelId, name: model.name, description: model.description })),
        },
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: settings.effort,
          options: fakeThoughtLevels(settings.model),
        },
      ],
    };
  }
  return {};
}

/** The commands `--commands` advertises after `turns` finished turns. */
export function fakeCommands(turns: number): { name: string; description: string; input?: { hint: string } }[] {
  const commands: { name: string; description: string; input?: { hint: string } }[] = [
    { name: "review", description: "Review the code", input: { hint: "<path>" } },
    { name: "plan", description: "Make a plan" },
  ];
  for (let turn = 1; turn <= turns; turn++) commands.push({ name: `after-turn-${turn}`, description: `Added after turn ${turn}` });
  return commands;
}

let sessionCounter = 0;

/** Custom methods take their params as sent. */
const rawParams = (params: unknown): Record<string, unknown> => (params !== null && typeof params === "object" ? (params as Record<string, unknown>) : {});

function createAgent(options: Options, log: Log, store: SessionFile): AgentApp {
  // The client's side of the connection, for the updates and requests sent outside a handler.
  let conn!: AgentContext;
  const turns = new Map<string, AbortController>();
  const settings = new Map<string, SessionSettings>();
  const finishedTurns = new Map<string, number>();
  const settingsOf = (sessionId: string): SessionSettings => {
    let current = settings.get(sessionId);
    if (current === undefined) {
      current = defaultSettings(options);
      settings.set(sessionId, current);
    }
    return current;
  };
  const advertiseCommands = (sessionId: string): void => {
    if (!options.commands && !options.staticCommands) return;
    const availableCommands = fakeCommands(options.staticCommands ? 0 : (finishedTurns.get(sessionId) ?? 0));
    // After the answer that names the session, as a real agent does.
    setTimeout(() => {
      void conn
        .notify("session/update", { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands } })
        .catch(() => undefined);
    }, 10);
  };

  async function send(session: StoredSession, update: SessionUpdate): Promise<void> {
    session.updates.push(update);
    await conn.notify("session/update", { sessionId: session.sessionId, update });
  }

  function text(messageId: string, value: string): SessionUpdate {
    return { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: value } };
  }

  async function toolsTurn(session: StoredSession, turn: number): Promise<void> {
    const id = (name: string) => `t${turn}-${name}`;
    await send(session, { sessionUpdate: "agent_thought_chunk", messageId: id("thought"), content: { type: "text", text: "Thinking about the files." } });
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId: id("read"),
      title: "Read README.md",
      kind: "read",
      status: "in_progress",
      locations: [{ path: `${session.cwd}/README.md` }],
      rawInput: { path: `${session.cwd}/README.md` },
    });
    await send(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: id("read"),
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "# Example\n" } }],
    });
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId: id("edit"),
      title: "Edit README.md",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: `${session.cwd}/README.md` }],
      rawInput: { path: `${session.cwd}/README.md` },
    });
    await send(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: id("edit"),
      status: "completed",
      content: [{ type: "diff", path: `${session.cwd}/README.md`, oldText: "# Example\n", newText: "# Example\n\nMore.\n" }],
    });
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId: id("execute"),
      title: "Run false",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "false", cwd: session.cwd },
    });
    await send(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: id("execute"),
      status: "failed",
      rawOutput: { output: "command failed\n", exitCode: 1 },
      content: [{ type: "content", content: { type: "text", text: "command failed\n" } }],
    });
    await send(session, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read the file", priority: "high", status: "completed" },
        { content: "Edit the file", priority: "medium", status: "completed" },
        { content: "Run the check", priority: "low", status: "in_progress" },
      ],
    });
    await send(session, text(id("answer"), "Done with the tools."));
  }

  async function permissionTurn(session: StoredSession, turn: number, signal: AbortSignal): Promise<void> {
    const toolCallId = `t${turn}-permission`;
    await send(session, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Write notes.txt",
      kind: "edit",
      status: "pending",
      locations: [{ path: `${session.cwd}/notes.txt` }],
      rawInput: { path: `${session.cwd}/notes.txt`, newText: "notes\n" },
    });
    const response = await conn.request("session/request_permission", {
      sessionId: session.sessionId,
      toolCall: { toolCallId, title: "Write notes.txt", kind: "edit", status: "pending" },
      options:
        options.permissionOptions === "basic"
          ? [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ]
          : [
              { optionId: "yes", name: "Yes", kind: "allow_once" },
              { optionId: "yes-always", name: "Yes, always", kind: "allow_always" },
              { optionId: "no", name: "No", kind: "reject_once" },
            ],
    });
    log.record("permission/response", response);
    if (signal.aborted) return;
    const outcome = response.outcome.outcome === "selected" ? response.outcome.optionId : "cancelled";
    const allowed = outcome === "yes" || outcome === "yes-always" || outcome === "allow";
    await send(session, { sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "completed" : "failed" });
    await send(session, text(`t${turn}-answer`, `Permission answer: ${outcome}`));
  }

  async function extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, never>> {
    log.record("ext/method", { method, params });
    // The unstable `session/set_model`, which this SDK has no handler for.
    if (method === "session/set_model" && options.discovery === "legacy") {
      const { sessionId, modelId } = params as { sessionId: string; modelId: string };
      if (!FAKE_MODELS.some((model) => model.modelId === modelId)) throw RequestError.invalidParams({ modelId });
      settingsOf(sessionId).model = modelId;
      return {};
    }
    if (method === "session/set_model" && options.discovery === "rich") {
      const { sessionId, modelId } = params as { sessionId: string; modelId: string };
      if (!richModels(options.modelPrefix, options.variant).some((model) => model.modelId === modelId)) throw RequestError.invalidParams({ modelId });
      const current = settingsOf(sessionId);
      current.model = modelId;
      // The thought level follows the model: the client hears the new config options before the answer.
      const levels = richLevels(options.variant);
      if (!richThoughtLevels(modelId, options.variant).some((level) => level.value === current.effort)) current.effort = levels[levels.length - 1]!.id;
      await conn.notify("session/update", { sessionId, update: { sessionUpdate: "config_option_update", configOptions: richState(options.modelPrefix, current, options.variant).configOptions } as never });
      return {};
    }
    throw RequestError.methodNotFound(method);
  }

  async function extNotification(method: string, params: unknown): Promise<void> {
    log.record("ext/notification", { method, params });
  }

  return agent({ name: "fake-provider" })
    .onConnect((connection) => {
      conn = connection.client;
    })
    .onRequest("initialize", async ({ params }) => {
      log.record("initialize", params);
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { ...FAKE_PROVIDER_INFO },
        agentCapabilities: {
          loadSession: store.persistent,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          ...(store.persistent || options.close
            ? { sessionCapabilities: { ...(store.persistent ? { list: {} } : {}), ...(options.close ? { close: {} } : {}) } }
            : {}),
        },
        authMethods: [],
      };
    })
    .onRequest("authenticate", async ({ params }) => {
      log.record("authenticate", params);
      return {};
    })
    .onRequest("session/new", async ({ params }) => {
      log.record("session/new", params);
      const sessionId = `fake-${process.pid}-${Date.now().toString(36)}-${++sessionCounter}`;
      store.put({ sessionId, cwd: params.cwd, title: null, updatedAt: new Date().toISOString(), updates: [] });
      advertiseCommands(sessionId);
      return { sessionId, ...discoveryState(options.discovery, settingsOf(sessionId), options.modelPrefix, options.variant) } as NewSessionResponse;
    })
    .onRequest("session/load", async ({ params }) => {
      log.record("session/load", params);
      const session = store.get(params.sessionId);
      if (session === undefined) throw RequestError.resourceNotFound(params.sessionId);
      for (const update of session.updates) {
        await conn.notify("session/update", { sessionId: session.sessionId, update });
      }
      advertiseCommands(session.sessionId);
      return { ...discoveryState(options.discovery, settingsOf(session.sessionId), options.modelPrefix, options.variant) } as LoadSessionResponse;
    })
    .onRequest("session/list", async ({ params }) => {
      log.record("session/list", params);
      const sessions = store
        .all()
        .filter((session) => params.cwd == null || session.cwd === params.cwd)
        .map((session) => ({ sessionId: session.sessionId, cwd: session.cwd, title: session.title, updatedAt: session.updatedAt }));
      return { sessions };
    })
    .onRequest("session/prompt", async ({ params }) => {
      log.record("session/prompt", { sessionId: params.sessionId, prompt: params.prompt, _meta: params._meta ?? null });
      const session = store.get(params.sessionId);
      if (session === undefined) throw RequestError.resourceNotFound(params.sessionId);
      const promptText = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
      session.updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } });
      session.title ??= promptText.slice(0, 50);
      const controller = new AbortController();
      turns.get(params.sessionId)?.abort();
      turns.set(params.sessionId, controller);
      const { signal } = controller;
      const turn = session.updates.filter((update) => update.sessionUpdate === "user_message_chunk").length;
      try {
        switch (chooseWord(promptText)) {
          case "tools":
            await toolsTurn(session, turn);
            break;
          case "permission":
            await permissionTurn(session, turn, signal);
            break;
          case "held":
            await send(session, text(`t${turn}-answer`, "Holding until cancelled."));
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
            break;
          case "slow":
            for (let second = 1; second <= options.slowSeconds && !signal.aborted; second++) {
              await send(session, text(`t${turn}-answer`, `chunk ${second} `));
              await sleep(1000, signal);
            }
            break;
          case "fail":
            throw new RequestError(-32603, "fake provider failure", { detail: "the fail word" });
          case "usage":
            await send(session, { sessionUpdate: "agent_thought_chunk", messageId: `t${turn}-thought`, content: { type: "text", text: "Counting " } });
            await send(session, { sessionUpdate: "agent_thought_chunk", messageId: `t${turn}-thought`, content: { type: "text", text: "the tokens." } });
            await send(session, text(`t${turn}-answer`, "Usage: "));
            await send(session, text(`t${turn}-answer`, "reported."));
            await send(session, { sessionUpdate: "usage_update", used: 1234, size: 200000, cost: { amount: 0.05, currency: "USD" } });
            return { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 34, totalTokens: 1234 } };
          case "reply":
            await send(session, text(`t${turn}-answer`, `Fake reply to: ${promptText}`));
            break;
        }
        return { stopReason: signal.aborted ? "cancelled" : "end_turn" };
      } finally {
        if (turns.get(params.sessionId) === controller) turns.delete(params.sessionId);
        session.updatedAt = new Date().toISOString();
        store.save();
        finishedTurns.set(params.sessionId, (finishedTurns.get(params.sessionId) ?? 0) + 1);
        advertiseCommands(params.sessionId);
      }
    })
    .onNotification("session/cancel", async ({ params }) => {
      log.record("session/cancel", params);
      turns.get(params.sessionId)?.abort();
    })
    .onRequest("session/set_mode", async ({ params }) => {
      log.record("session/set_mode", params);
      if (options.discovery === "legacy" || options.discovery === "rich") {
        const modes = options.discovery === "rich" ? richModes(options.variant).modes : FAKE_MODES;
        if (!modes.some((mode) => mode.id === params.modeId)) throw RequestError.invalidParams({ modeId: params.modeId });
        settingsOf(params.sessionId).mode = params.modeId;
      }
      return {};
    })
    .onRequest("session/set_config_option", async ({ params }) => {
      log.record("session/set_config_option", params);
      const current = settingsOf(params.sessionId);
      const value = String(params.value);
      if (options.discovery === "rich") {
        if (params.configId !== "effort" || !richThoughtLevels(current.model, options.variant).some((level) => level.value === value)) {
          throw RequestError.invalidParams({ configId: params.configId, value: params.value });
        }
        current.effort = value;
        return { configOptions: richState(options.modelPrefix, current, options.variant).configOptions } as unknown as SetSessionConfigOptionResponse;
      }
      if (options.discovery !== "config") throw RequestError.methodNotFound("session/set_config_option");
      if (params.configId === "mode" && FAKE_MODES.some((mode) => mode.id === value)) current.mode = value;
      else if (params.configId === "model" && FAKE_MODELS.some((model) => model.modelId === value)) {
        current.model = value;
        // A model change reshapes the thought levels.
        if (!fakeThoughtLevels(value).some((level) => level.value === current.effort)) current.effort = "low";
      } else if (params.configId === "effort" && fakeThoughtLevels(current.model).some((level) => level.value === value)) current.effort = value;
      else throw RequestError.invalidParams({ configId: params.configId, value: params.value });
      return discoveryState("config", current) as unknown as SetSessionConfigOptionResponse;
    })
    .onRequest("session/close", async ({ params }) => {
      log.record("session/close", params);
      turns.get(params.sessionId)?.abort();
      return {};
    })
    // `session/set_model` (unstable ACP, which this SDK has no handler for), and any other method or
    // notification, reach the extension handlers.
    .onRequest("session/set_model", rawParams, ({ params }) => extMethod("session/set_model", params))
    .onRequest("*", ({ method, params }) => extMethod(method, rawParams(params)))
    .onNotification("*", ({ method, params }) => extNotification(method, params));
}

function main(): void {
  const options = parseOptions(process.argv.slice(2));
  const log = new Log(options.logPath);
  const store = new SessionFile(options.sessionsPath);
  log.record("start", { argv: process.argv.slice(2), cwd: process.cwd() });

  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const wire = ndJsonStream(output, Bun.stdin.stream());
  // Records `$/cancel_request` and every method name as it arrives (the SDK handles the cancel
  // itself, so no agent method sees it).
  const stream = {
    writable: wire.writable,
    readable: wire.readable.pipeThrough(
      new TransformStream({
        transform(message, controller) {
          const method = (message as { method?: unknown }).method;
          if (method === "$/cancel_request") log.record("$/cancel_request", (message as { params?: unknown }).params);
          if (options.logMethods && typeof method === "string") log.record("rpc", { method, id: (message as { id?: unknown }).id ?? null });
          controller.enqueue(message);
        },
      }),
    ),
  };
  const connection = createAgent(options, log, store).connect(stream);
  connection.closed
    .then(() => log.record("closed", {}))
    .catch((error: unknown) => console.error("fake-provider: connection closed with error", error));
}

if (import.meta.main) main();
