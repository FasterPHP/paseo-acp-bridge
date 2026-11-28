// The bridge's session methods (design 7.4, phase 2b D1, D3, D4, D8, D9): `session/list`,
// `session/new`, `session/load`, `session/resume`, `session/prompt`, `session/cancel`,
// `session/set_config_option` and `session/set_mode`, each Paseo agent one ACP session whose ID is
// the agent ID, `_paseo/providers/list`, and detach when the client leaves. The per-session work
// (subscription, mapping, prompt, permissions) is in src/bridged-session.ts; the config options in
// src/config-options.ts.
//
// - A new session is pending: `session/new` creates nothing in Paseo. It checks the provider,
//   mints a lower-case UUID v4 as the session ID, and keeps the provider, the directory and the
//   values chosen so far on this connection. The first `session/prompt` opens the directory's
//   workspace and creates the agent in it with the session ID as its agent ID, the chosen values
//   and the prompt, so the agent and its first turn appear together. A pending session is not
//   listed and cannot be loaded from another connection; it is forgotten when the client leaves.
// - Config options come from the daemon's discovery (`providers.listModels`, `listModes`,
//   `listControls`), offered only where settable (`Settability`), and follow Paseo's changes
//   (an `agent_update` for an open session becomes `config_option_update`).
// - Commands: after a creation, a load or resume and each turn the bridge asks `commands()` and
//   sends `available_commands_update` when the list differs from the one it last sent.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  RequestError,
  type AvailableCommand,
  type ContentBlock,
  type ListSessionsResponse,
  type PromptResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionModeState,
} from "@agentclientprotocol/sdk";
import type { PaseoAgent, PaseoAgentUpdate } from "@getpaseo/client";
import { BridgedSession, unreadableMessage } from "./bridged-session.ts";
import {
  buildConfigOptions,
  buildModes,
  chooseValue,
  CONFIG_OPTION_IDS,
  defaultValues,
  offered,
  Settability,
  valueOf,
  valuesOf,
  type ConfigOptionId,
  type ConfigValues,
  type ProviderCatalog,
} from "./config-options.ts";
import { bridgeError } from "./errors.ts";
import type { PaseoConnection } from "./paseo-adapter.ts";
import type { BridgeContext, SessionHandler } from "./sessions.ts";

/** Agents per `agents.list` page when `PASEO_ACP_BRIDGE_PAGE_LIMIT` is not set, and the most daemon pages one `session/list` reads. */
export const LIST_PAGE_LIMIT = 200;
export const LIST_MAX_PAGES = 5;

/** The label the bridge's sessions would carry if the daemon refused a caller's agent ID (probe P1: it does not, so none is set). */
export const SESSION_LABEL = "paseo-acp-bridge.session";

export interface SessionHandlerOptions {
  /** Entries per `timeline.refetch` page in a load and agents per `agents.list` page (default 200; `PASEO_ACP_BRIDGE_PAGE_LIMIT`, for tests). */
  readonly pageLimit?: number;
  /** A pause between logging a send and writing it (default none; `PASEO_ACP_BRIDGE_TEST_SEND_DELAY_MS`, for tests that cut the link at that moment). */
  readonly sendDelayMs?: number;
  /** What is known in advance about which options each provider can set (tests). */
  readonly settability?: Settability;
}

/** A path compared as the file system sees it (symbolic links resolved when it exists). */
function samePath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** Runs a daemon read whose failure only means "not known". */
async function attempt<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The text of a prompt: text blocks as they are, a resource link as its URI. */
export function promptText(blocks: readonly ContentBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "text":
          return block.text;
        case "resource_link":
          return block.uri;
        case "resource":
          return "text" in block.resource ? block.resource.text : block.resource.uri;
        default:
          return "";
      }
    })
    .join("");
}

export interface SessionMetaInput {
  readonly agentId: string;
  readonly provider: string;
  readonly status: string;
  readonly model?: string | null;
  readonly workspace?: { readonly id: string; readonly name?: string } | null;
}

/**
 * `_meta.paseo` of a session: the agent, the daemon (`serverId`, `host`), the provider, status,
 * workspace and runtime (no `agentInfo`: Paseo 0.18.1 does not report the harness's own).
 */
export function sessionMeta(input: SessionMetaInput, daemon: { serverId: string | null; host: string }, label: string | undefined): Record<string, unknown> {
  const model = input.model ?? undefined;
  return {
    paseo: {
      agentId: input.agentId,
      ...(daemon.serverId ? { serverId: daemon.serverId } : {}),
      provider: input.provider,
      status: input.status,
      host: daemon.host,
      ...(input.workspace ? { workspace: { id: input.workspace.id, ...(input.workspace.name ? { name: input.workspace.name } : {}) } } : {}),
      runtime: { provider: input.provider, ...(label ? { label } : {}), ...(model ? { model } : {}) },
    },
  };
}

function metaProvider(meta: unknown): string | undefined {
  const provider = (meta as { paseo?: { provider?: unknown } } | null | undefined)?.paseo?.provider;
  return typeof provider === "string" && provider !== "" ? provider : undefined;
}

/** The opaque `session/list` cursor: Paseo's own, wrapped. */
export function encodeCursor(daemonCursor: string): string {
  return Buffer.from(JSON.stringify({ c: daemonCursor }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | null | undefined): string | undefined {
  if (cursor === null || cursor === undefined || cursor === "") return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { c?: unknown };
    if (typeof value.c === "string") return value.c;
  } catch {
    // fall through
  }
  throw RequestError.invalidParams({ cursor }, "the cursor is not one this bridge gave");
}

/** Where a pending session's agent is made: the client's directory (or, later, a chosen workspace). */
type Placement = { readonly kind: "cwd"; readonly cwd: string } | { readonly kind: "workspace"; readonly workspaceId: string };

interface PendingSession {
  readonly sessionId: string;
  readonly provider: string;
  readonly placement: Placement;
  readonly catalog: ProviderCatalog;
  values: ConfigValues;
  /** The options the client chose (only these are passed at creation, besides the model). */
  readonly chosen: Set<ConfigOptionId>;
  /** A first prompt is creating the agent. */
  creating: boolean;
}

/** The config state of a session open in Paseo. */
interface OpenConfig {
  readonly provider: string;
  catalog: ProviderCatalog;
  values: ConfigValues;
  /** The list last sent to the client (JSON), and its mode. */
  lastSent: string;
  lastMode: string | null;
  /** The commands last sent (JSON). */
  lastCommands: string;
}

/** Per daemon connection: discovery, workspace names, the agent watch. */
interface ConnectionState {
  readonly catalogs: Map<string, Promise<ProviderCatalog>>;
  readonly workspaceNames: Map<string, Promise<string | undefined>>;
  watching: boolean;
}

/** A failure of workspace open or agent creation, as the bridge's error. */
export function creationError(error: unknown, where: string, target: string): RequestError {
  const reason = message(error);
  if (reason === "agent_id_conflict") {
    return bridgeError("already_imported", `Paseo at ${target} already has an agent with this session's ID; start a new session`, target);
  }
  if (/^Directory not found: |does not exist or is not a directory/.test(reason)) {
    return bridgeError("workspace_unavailable", `Paseo at ${target} cannot open ${where}: ${reason}`, target);
  }
  return bridgeError("workspace_unavailable", `Paseo at ${target} could not create the session in ${where}: ${reason}`, target);
}

/** Whether a daemon error says the agent's provider session cannot be reopened. */
export function isUnreadable(reason: string): boolean {
  return /does not support ACP session resume|cannot (be )?resume|resume requires|could not be resumed/i.test(reason);
}

export function createSessionHandler(options: SessionHandlerOptions = {}): SessionHandler & { readonly sessions: ReadonlyMap<string, BridgedSession> } {
  const sessions = new Map<string, BridgedSession>();
  const pending = new Map<string, PendingSession>();
  const configs = new Map<string, OpenConfig>();
  const settability = options.settability ?? new Settability();
  const envLimit = Number(process.env.PASEO_ACP_BRIDGE_PAGE_LIMIT);
  const pageLimit = options.pageLimit ?? (Number.isInteger(envLimit) && envLimit > 0 ? envLimit : 200);
  const listLimit = options.pageLimit ?? (Number.isInteger(envLimit) && envLimit > 0 ? envLimit : LIST_PAGE_LIMIT);
  const envDelay = Number(process.env.PASEO_ACP_BRIDGE_TEST_SEND_DELAY_MS);
  const sendDelayMs = options.sendDelayMs ?? (Number.isInteger(envDelay) && envDelay > 0 ? envDelay : 0);
  const states = new WeakMap<PaseoConnection, ConnectionState>();
  let lastContext: BridgeContext | undefined;

  const booleans = (context: BridgeContext) => {
    const caps = context.clientCapabilities() as { session?: { configOptions?: { boolean?: unknown } | null } | null } | undefined;
    return caps?.session?.configOptions?.boolean != null;
  };
  const build = (context: BridgeContext) => ({ booleans: booleans(context) });
  const host = (context: BridgeContext) => context.daemon.info().target;

  function stateOf(connection: PaseoConnection): ConnectionState {
    let state = states.get(connection);
    if (state === undefined) {
      state = { catalogs: new Map(), workspaceNames: new Map(), watching: false };
      states.set(connection, state);
    }
    return state;
  }

  async function loadCatalog(connection: PaseoConnection, provider: string, cwd: string): Promise<ProviderCatalog> {
    const [snapshot, models, modes] = await Promise.all([
      attempt(() => connection.api.providers.snapshot()),
      attempt(() => connection.api.providers.listModels(provider)),
      attempt(() => connection.api.providers.listModes(provider)),
    ]);
    const entry = snapshot?.entries.find((candidate) => candidate.provider === provider) as { label?: string; defaultModeId?: string | null } | undefined;
    const defaultModel = models?.models?.find((model) => model.isDefault) ?? models?.models?.[0];
    const controls = await attempt(() => connection.api.providers.listControls({ provider: `${provider}/${defaultModel?.id ?? "default"}`, cwd }));
    const autoAccept = (controls?.controls ?? []).some((control) => control.type === "toggle" && control.key === "auto_accept");
    return {
      provider,
      ...(entry?.label ? { label: entry.label } : {}),
      models: (models?.models ?? []).map((model) => ({
        id: model.id,
        label: model.label,
        ...(model.description ? { description: model.description } : {}),
        ...(model.isDefault !== undefined ? { isDefault: model.isDefault } : {}),
        ...(model.thinkingOptions ? { thinkingOptions: model.thinkingOptions.map((option) => ({ id: option.id, label: option.label, ...(option.description ? { description: option.description } : {}), ...(option.isDefault !== undefined ? { isDefault: option.isDefault } : {}) })) } : {}),
        ...(model.defaultThinkingOptionId ? { defaultThinkingOptionId: model.defaultThinkingOptionId } : {}),
      })),
      modes: (modes?.modes ?? []).map((mode) => ({ id: mode.id, label: mode.label, ...(mode.description ? { description: mode.description } : {}) })),
      autoAccept,
      defaultMode: entry?.defaultModeId ?? null,
    };
  }

  /** The provider's default mode as learnt from new agents (Paseo gives none for a custom ACP provider). */
  const learntModes = new Map<string, string>();
  function withLearntMode(catalog: ProviderCatalog): ProviderCatalog {
    const learnt = learntModes.get(catalog.provider);
    return catalog.defaultMode || learnt === undefined ? catalog : { ...catalog, defaultMode: learnt };
  }

  /** The provider's catalogue, read once per connection (`cwd` is where a control probe may run). */
  function catalogOf(connection: PaseoConnection, provider: string, cwd: string): Promise<ProviderCatalog> {
    const state = stateOf(connection);
    let catalog = state.catalogs.get(provider);
    if (catalog === undefined) {
      catalog = loadCatalog(connection, provider, cwd);
      state.catalogs.set(provider, catalog);
      catalog.catch(() => state.catalogs.delete(provider));
    }
    return catalog;
  }

  function workspaceName(connection: PaseoConnection, workspaceId: string | null | undefined): Promise<string | undefined> {
    if (!workspaceId) return Promise.resolve(undefined);
    const state = stateOf(connection);
    let name = state.workspaceNames.get(workspaceId);
    if (name === undefined) {
      name = attempt(() => connection.api.workspaces.ref(workspaceId).refresh()).then((workspace) => workspace?.name ?? undefined);
      state.workspaceNames.set(workspaceId, name);
    }
    return name;
  }

  async function metaOf(connection: PaseoConnection, context: BridgeContext, agent: PaseoAgent): Promise<Record<string, unknown>> {
    const catalog = await catalogOf(connection, agent.provider, agent.cwd);
    const workspace = agent.workspaceId ? { id: agent.workspaceId, name: await workspaceName(connection, agent.workspaceId) } : null;
    return sessionMeta(
      { agentId: agent.id, provider: agent.provider, status: agent.status, model: agent.model ?? agent.runtimeInfo?.model ?? null, workspace: workspace?.name ? { id: workspace.id, name: workspace.name } : workspace },
      { serverId: connection.serverId(), host: host(context) },
      catalog.label,
    );
  }

  function pendingMeta(context: BridgeContext, entry: PendingSession): Record<string, unknown> {
    let serverId: string | null = null;
    try {
      serverId = context.connection().serverId();
    } catch {
      serverId = null;
    }
    return sessionMeta({ agentId: entry.sessionId, provider: entry.provider, status: "new", model: entry.values.model }, { serverId, host: host(context) }, entry.catalog.label);
  }

  function optionsOf(context: BridgeContext, catalog: ProviderCatalog, values: ConfigValues): { configOptions: SessionConfigOption[]; modes?: SessionModeState } {
    const configOptions = buildConfigOptions(catalog, values, settability, build(context));
    const modes = buildModes(catalog, values, settability, build(context));
    return { configOptions, ...(modes ? { modes } : {}) };
  }

  /** Sends `config_option_update` (and `current_mode_update`) when an open session's list changed. */
  async function sendConfig(context: BridgeContext, sessionId: string, config: OpenConfig): Promise<void> {
    const { configOptions, modes } = optionsOf(context, config.catalog, config.values);
    const key = JSON.stringify(configOptions);
    if (key !== config.lastSent) {
      config.lastSent = key;
      await context.client.sessionUpdate({ sessionId, update: { sessionUpdate: "config_option_update", configOptions } });
    }
    const mode = modes?.currentModeId ?? null;
    if (mode !== null && mode !== config.lastMode) {
      config.lastMode = mode;
      await context.client.sessionUpdate({ sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: mode } });
    }
  }

  function onAgentUpdate(update: PaseoAgentUpdate): void {
    const context = lastContext;
    if (context === undefined) return;
    const agent = (update as { kind?: string; agent?: PaseoAgent }).agent;
    if ((update as { kind?: string }).kind !== "upsert" || agent === undefined) return;
    const config = configs.get(agent.id);
    if (config === undefined || !sessions.has(agent.id)) return;
    settability.observe(config.provider, config.catalog, agent);
    config.values = valuesOf(agent);
    void sendConfig(context, agent.id, config).catch((error: unknown) => context.log.log("config update not sent", { sessionId: agent.id, error: message(error) }));
  }

  /** Paseo streams agent updates only while some agent list is observed: one page-1 list per connection. */
  function watchAgents(connection: PaseoConnection, context: BridgeContext): void {
    const state = stateOf(connection);
    if (state.watching) return;
    state.watching = true;
    void (async () => {
      try {
        connection.api.agents.subscribe(onAgentUpdate);
        await connection.api.agents.list({ subscribe: {}, page: { limit: 1 } });
      } catch (error) {
        state.watching = false;
        context.log.log("agent updates not watched", { error: message(error) });
      }
    })();
  }

  async function checkCommands(context: BridgeContext, sessionId: string): Promise<void> {
    const config = configs.get(sessionId);
    const session = sessions.get(sessionId);
    if (config === undefined || session === undefined) return;
    let result;
    try {
      result = await context.connection().api.agents.ref(sessionId).commands();
    } catch (error) {
      context.log.log("commands not read", { sessionId, error: message(error) });
      return;
    }
    if (sessions.get(sessionId) !== session) return;
    const commands: AvailableCommand[] = (result.commands ?? []).map((command) => ({
      name: command.name,
      description: command.description ?? "",
      ...(command.argumentHint ? { input: { hint: command.argumentHint } } : {}),
    }));
    const key = JSON.stringify(commands);
    if (key === config.lastCommands) return;
    config.lastCommands = key;
    await context.client.sessionUpdate({ sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: commands } });
  }

  function laterCommands(context: BridgeContext, sessionId: string): void {
    setTimeout(() => void checkCommands(context, sessionId), 0);
  }

  function open(agentId: string, context: BridgeContext, provider: string, catalog: ProviderCatalog, values: ConfigValues): BridgedSession {
    sessions.get(agentId)?.close();
    const connection = context.connection();
    const session = new BridgedSession({
      agentId,
      handle: connection.api.agents.ref(agentId),
      io: { client: context.client, connection: () => context.connection(), notify: context.notify, log: context.log },
      pageLimit,
      sendDelayMs,
      providerLabel: () => catalog.label ?? provider,
      onTurnEnd: () => laterCommands(context, agentId),
      target: () => host(context),
    });
    sessions.set(agentId, session);
    const { configOptions, modes } = optionsOf(context, catalog, values);
    configs.set(agentId, { provider, catalog, values, lastSent: JSON.stringify(configOptions), lastMode: modes?.currentModeId ?? null, lastCommands: "[]" });
    watchAgents(connection, context);
    return session;
  }

  function notFound(context: BridgeContext): RequestError {
    const target = host(context);
    return bridgeError("session_not_found", `This Paseo session does not exist on ${target}`, target);
  }

  function unreadable(context: BridgeContext, label: string, reason: string): RequestError {
    return bridgeError("session_unreadable", unreadableMessage(label, reason), host(context));
  }

  async function snapshotOf(connection: PaseoConnection, context: BridgeContext, agentId: string): Promise<PaseoAgent> {
    let result;
    try {
      result = await connection.api.agents.ref(agentId).refresh();
    } catch (error) {
      if (isUnreadable(message(error))) throw unreadable(context, "the provider", message(error));
      throw notFound(context);
    }
    if (!result?.agent) throw notFound(context);
    return result.agent;
  }

  /** Opens an existing agent as a session (load or resume) and answers with its options and metadata. */
  async function openExisting(sessionId: string, context: BridgeContext, how: "load" | "resume") {
    const connection = context.connection();
    const fallback = await snapshotOf(connection, context, sessionId);
    const catalog = await catalogOf(connection, fallback.provider, fallback.cwd);
    settability.observe(fallback.provider, catalog, fallback);
    const session = open(sessionId, context, fallback.provider, catalog, valuesOf(fallback));
    const started = Date.now();
    let snapshot: PaseoAgent | null;
    try {
      snapshot = how === "load" ? await session.load() : await session.resume();
    } catch (error) {
      session.close();
      sessions.delete(sessionId);
      configs.delete(sessionId);
      const reason = message(error);
      if (isUnreadable(reason)) throw unreadable(context, catalog.label ?? fallback.provider, reason);
      throw error;
    }
    context.log.log(`session/${how}`, { sessionId, ms: Date.now() - started });
    const agent = snapshot ?? fallback;
    const config = configs.get(sessionId)!;
    config.values = valuesOf(agent);
    const { configOptions, modes } = optionsOf(context, catalog, config.values);
    config.lastSent = JSON.stringify(configOptions);
    config.lastMode = modes?.currentModeId ?? null;
    const meta = await metaOf(connection, context, agent);
    // The open permission requests reach the client after this answer.
    session.releasePending();
    laterCommands(context, sessionId);
    return { configOptions, ...(modes ? { modes } : {}), _meta: meta };
  }

  /** The first prompt of a pending session: create the agent with it. */
  async function createWithPrompt(entry: PendingSession, text: string, context: BridgeContext) {
    const connection = context.connection();
    const target = host(context);
    entry.creating = true;
    const session = open(entry.sessionId, context, entry.provider, entry.catalog, entry.values);
    const values = entry.values;
    const thinkingKnown = settability.get(entry.provider, "thought_level", values.model);
    const config = {
      provider: `${entry.provider}/${values.model ?? "default"}`,
      ...(entry.chosen.has("mode") && values.mode !== null ? { modeId: values.mode } : {}),
      ...(entry.chosen.has("thought_level") && values.thinking !== null && thinkingKnown !== false ? { thinkingOptionId: values.thinking } : {}),
      ...(entry.chosen.has("auto_accept") && values.autoAccept ? { options: { auto_accept: true } } : {}),
    };
    let answered: Promise<PromptResponse>;
    try {
      ({ answered } = await session.sendCreating(async (clientMessageId) => {
        const where = entry.placement.kind === "cwd" ? entry.placement.cwd : `the workspace ${entry.placement.workspaceId}`;
        let workspace;
        try {
          workspace = entry.placement.kind === "cwd" ? await connection.api.workspaces.open({ cwd: entry.placement.cwd }) : connection.api.workspaces.ref(entry.placement.workspaceId);
        } catch (error) {
          throw creationError(error, where, target);
        }
        try {
          await workspace.agents.create({ agentId: entry.sessionId, config, prompt: text, clientMessageId });
        } catch (error) {
          throw creationError(error, where, target);
        }
        context.log.log("session created", { sessionId: entry.sessionId, provider: config.provider });
      }));
    } catch (error) {
      session.close();
      sessions.delete(entry.sessionId);
      configs.delete(entry.sessionId);
      entry.creating = false;
      throw error;
    }
    pending.delete(entry.sessionId);
    void afterCreation(context, entry);
    return answered;
  }

  /** After creation: learn from the snapshot, check a chosen thought level nobody knew could be set, ask for the commands. */
  async function afterCreation(context: BridgeContext, entry: PendingSession): Promise<void> {
    const sessionId = entry.sessionId;
    try {
      const connection = context.connection();
      const agent = (await connection.api.agents.ref(sessionId).refresh())?.agent;
      const config = configs.get(sessionId);
      if (agent && config) {
        settability.observe(entry.provider, entry.catalog, agent);
        if (!entry.chosen.has("mode") && agent.currentModeId) learntModes.set(entry.provider, agent.currentModeId);
        const model = agent.model ?? entry.values.model;
        if (entry.chosen.has("thought_level") && entry.values.thinking !== null && settability.get(entry.provider, "thought_level", model) === undefined) {
          // Paseo records a thought level given at creation even when it has no route to the
          // provider for it; a set tells the two apart.
          try {
            await connection.setAgentThinkingOption(sessionId, entry.values.thinking);
            settability.set(entry.provider, "thought_level", model, true);
          } catch (error) {
            settability.refused(entry.provider, "thought_level", model, message(error));
          }
        }
        config.values = valuesOf((await connection.api.agents.ref(sessionId).refresh())?.agent ?? agent);
        await sendConfig(context, sessionId, config);
      }
    } catch (error) {
      context.log.log("after creation", { sessionId, error: message(error) });
    }
    await checkCommands(context, sessionId);
  }

  async function setOption(sessionId: string, optionId: string, value: string | boolean, context: BridgeContext): Promise<SessionConfigOption[]> {
    if (!(CONFIG_OPTION_IDS as readonly string[]).includes(optionId)) throw RequestError.invalidParams({ configId: optionId }, `no config option ${optionId}`);
    const option = optionId as ConfigOptionId;
    const entry = pending.get(sessionId);
    if (entry !== undefined && !entry.creating) {
      if (!offered(option, entry.catalog, entry.values, settability, build(context))) throw bridgeError("config_rejected", `${option} cannot be set for ${entry.catalog.label ?? entry.provider}`, host(context));
      try {
        entry.values = chooseValue(entry.catalog, entry.values, option, value);
      } catch (error) {
        throw bridgeError("config_rejected", message(error), host(context));
      }
      entry.chosen.add(option);
      return optionsOf(context, entry.catalog, entry.values).configOptions;
    }
    const config = configs.get(sessionId);
    if (config === undefined || !sessions.has(sessionId)) {
      throw RequestError.invalidParams({ sessionId }, "the session is not open on this connection: load, resume or create it first");
    }
    const target = host(context);
    const label = config.catalog.label ?? config.provider;
    if (!offered(option, config.catalog, config.values, settability, build(context))) throw bridgeError("config_rejected", `${option} cannot be set for ${label}`, target);
    const connection = context.connection();
    const model = config.values.model;
    try {
      switch (option) {
        case "model":
          await connection.setAgentModel(sessionId, String(value));
          break;
        case "mode":
          await connection.setAgentMode(sessionId, String(value));
          break;
        case "thought_level":
          await connection.setAgentThinkingOption(sessionId, String(value));
          break;
        case "auto_accept":
          await connection.api.agents.ref(sessionId).setOptions({ auto_accept: value === true });
          break;
      }
    } catch (error) {
      const reason = message(error);
      if (option !== "auto_accept") settability.refused(config.provider, option, option === "thought_level" ? model : null, reason);
      throw bridgeError("config_rejected", `Paseo refused ${String(value)} for ${option}: ${reason}`, target);
    }
    const agent = (await connection.api.agents.ref(sessionId).refresh())?.agent;
    const values = agent ? valuesOf(agent) : config.values;
    const applied = valueOf(values, option);
    if (applied !== (option === "auto_accept" ? value === true : String(value))) {
      // An unknown value resolves without reaching the provider (probe P2): the snapshot says.
      throw bridgeError("config_rejected", `Paseo did not apply ${String(value)} for ${option} (it reports ${String(applied)})`, target);
    }
    if (option !== "auto_accept") settability.set(config.provider, option, option === "thought_level" ? model : null, true);
    config.values = values;
    const { configOptions, modes } = optionsOf(context, config.catalog, values);
    config.lastSent = JSON.stringify(configOptions);
    if (option === "mode" && modes) config.lastMode = modes.currentModeId;
    else await sendConfig(context, sessionId, config).catch(() => undefined);
    return configOptions;
  }

  return {
    sessions,

    async listSessions(params, context): Promise<ListSessionsResponse> {
      lastContext = context;
      const connection = context.connection();
      const wanted = params.cwd ? samePath(params.cwd) : undefined;
      const provider = metaProvider(params._meta);
      let cursor = decodeCursor(params.cursor);
      const agents: PaseoAgent[] = [];
      let next: string | undefined;
      for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const result = await connection.api.agents.list({
          filter: { includeArchived: false },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: { limit: listLimit, ...(cursor ? { cursor } : {}) },
        });
        for (const entry of result.entries) {
          const agent = entry.agent as PaseoAgent;
          if (agent.archivedAt) continue;
          if (provider !== undefined && agent.provider !== provider) continue;
          if (wanted !== undefined && samePath(agent.cwd) !== wanted) continue;
          agents.push(agent);
        }
        next = result.pageInfo.hasMore && result.pageInfo.nextCursor ? result.pageInfo.nextCursor : undefined;
        if (next === undefined || agents.length >= listLimit) break;
        cursor = next;
      }
      const sessions: SessionInfo[] = [];
      for (const agent of agents) {
        sessions.push({ sessionId: agent.id, cwd: agent.cwd, title: agent.title ?? null, updatedAt: agent.updatedAt, _meta: await metaOf(connection, context, agent) });
      }
      return { sessions, ...(next ? { nextCursor: encodeCursor(next) } : {}) };
    },

    async newSession(params, context) {
      lastContext = context;
      const connection = context.connection();
      const requested = metaProvider(params._meta) ?? context.defaultProvider;
      const available = (await attempt(() => connection.api.providers.listAvailable())) ?? { providers: [] as { provider: string; available: boolean }[] };
      const names = available.providers.filter((entry) => entry.available).map((entry) => entry.provider);
      const [provider, model] = requested === undefined ? [undefined, undefined] : (requested.split("/", 2) as [string, string | undefined]);
      if (provider === undefined || !names.includes(provider)) {
        const why = provider === undefined ? "no provider for the new session: start the bridge with --provider <id>, or give _meta.paseo.provider" : `Paseo does not offer the provider ${provider}`;
        throw bridgeError("no_provider", `${why}; available: ${names.length > 0 ? names.join(", ") : "none"}`, host(context));
      }
      const catalog = withLearntMode(await catalogOf(connection, provider, params.cwd));
      let values = defaultValues(catalog);
      const chosen = new Set<ConfigOptionId>();
      if (model !== undefined && model !== "") {
        values = catalog.models.some((candidate) => candidate.id === model) ? chooseValue(catalog, values, "model", model) : { ...values, model };
        chosen.add("model");
      }
      const sessionId = crypto.randomUUID().toLowerCase();
      const entry: PendingSession = { sessionId, provider, placement: { kind: "cwd", cwd: params.cwd }, catalog, values, chosen, creating: false };
      pending.set(sessionId, entry);
      context.log.log("session/new", { sessionId, provider, pending: true });
      return { sessionId, ...optionsOf(context, catalog, values), _meta: pendingMeta(context, entry) };
    },

    async loadSession(params, context) {
      lastContext = context;
      const entry = pending.get(params.sessionId);
      if (entry !== undefined) return { ...optionsOf(context, entry.catalog, entry.values), _meta: pendingMeta(context, entry) };
      return openExisting(params.sessionId, context, "load");
    },

    async resumeSession(params, context) {
      lastContext = context;
      const entry = pending.get(params.sessionId);
      if (entry !== undefined) return { ...optionsOf(context, entry.catalog, entry.values), _meta: pendingMeta(context, entry) };
      return openExisting(params.sessionId, context, "resume");
    },

    async prompt(params, context) {
      lastContext = context;
      const entry = pending.get(params.sessionId);
      if (entry !== undefined) {
        if (entry.creating) throw RequestError.invalidRequest({ sessionId: params.sessionId }, "a prompt is already running on this session");
        return createWithPrompt(entry, promptText(params.prompt), context);
      }
      const session = sessions.get(params.sessionId);
      if (session === undefined) throw RequestError.invalidParams({ sessionId: params.sessionId }, "the session is not open on this connection: load, resume or create it first");
      context.connection();
      return session.send(promptText(params.prompt));
    },

    async cancel(params) {
      await sessions.get(params.sessionId)?.cancel();
    },

    async setConfigOption(params, context) {
      lastContext = context;
      const value = (params as { type?: string; value: unknown }).type === "boolean" ? (params as { value: boolean }).value : String((params as { value: unknown }).value);
      return { configOptions: await setOption(params.sessionId, params.configId, value, context) };
    },

    async setMode(params, context) {
      lastContext = context;
      await setOption(params.sessionId, "mode", params.modeId, context);
      return {};
    },

    async listProviders(context) {
      lastContext = context;
      const connection = context.connection();
      const snapshot = await connection.api.providers.snapshot();
      const providers = [];
      for (const entry of snapshot.entries as { provider: string; label?: string; status: string; enabled?: boolean }[]) {
        if (entry.enabled === false) continue;
        const catalog = entry.status === "ready" ? await catalogOf(connection, entry.provider, process.cwd()) : undefined;
        providers.push({
          id: entry.provider,
          label: entry.label ?? entry.provider,
          status: entry.status,
          models: (catalog?.models ?? []).map((model) => ({ id: model.id, label: model.label, isDefault: model.isDefault === true })),
          ...(entry.provider === context.defaultProvider ? { default: true } : {}),
        });
      }
      return { providers };
    },

    givenUp(error, context) {
      for (const session of sessions.values()) session.connectionGivenUp(error);
      context.log.log("connection given up", { sessions: sessions.size });
    },

    async rebindSessions(context) {
      const stale = [...sessions.values()].filter((session) => session.stale);
      if (stale.length === 0) return;
      const connection = context.connection();
      for (const session of stale) {
        try {
          await session.rebind(connection.api.agents.ref(session.sessionId));
        } catch (error) {
          context.log.log("session not bound again", { sessionId: session.sessionId, error: message(error) });
        }
      }
      watchAgents(connection, context);
    },

    async detach() {
      for (const session of sessions.values()) session.close();
      sessions.clear();
      configs.clear();
      pending.clear();
    },
  };
}
