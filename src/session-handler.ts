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
// - The `Provider` option lists the daemon's available providers by Paseo's labels, with
//   `--provider` or `_meta.paseo.provider` selected, else none (the first prompt then fails with
//   `no_provider`). It is settable until the first prompt: a choice rebuilds the model, mode and
//   thought level options from that provider's discovery and sends them as
//   `config_option_update`. An open session (created, loaded or resumed) lists only its provider.
// - Config options come from the daemon's discovery (`providers.listModels`, `listModes`,
//   `listControls`), offered only where settable (`Settability`), and follow Paseo's changes
//   (an `agent_update` for an open session becomes `config_option_update`).
// - Commands: after a creation, a load or resume and each turn the bridge asks `commands()` and
//   sends `available_commands_update` when the list differs from the one it last sent.
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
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
  creationConfig,
  CONFIG_OPTION_IDS,
  defaultValues,
  NO_VALUES,
  offered,
  OPTION_NAMES,
  providerOptionOf,
  Settability,
  valueOf,
  valuesOf,
  type ConfigOptionId,
  type ConfigValues,
  type ProviderCatalog,
  type ProviderChoice,
  type ProviderOptionState,
} from "./config-options.ts";
import { archivedDetails, archivedTimes, restoreAgent, type ArchivedTimes, type RestorePlacement } from "./archive.ts";
import { bridgeError } from "./errors.ts";
import type { PaseoArchivedWorkspaceInfo, PaseoConnection } from "./paseo-adapter.ts";
import type { BridgeContext, SessionHandler } from "./sessions.ts";
import { listAllWorkspaces, matchWorkspace, planWorkspaces, workspaceEntry, workspaceLabel, workspaceOptionOf, workspaceRequiredMessage, type NewFolder, type WorkspaceChoice, type WorkspaceEntry } from "./workspaces.ts";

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
  /** Null for a new session whose provider is not chosen yet: `provider` and `runtime` are then left out. */
  readonly provider: string | null;
  readonly status: string;
  readonly model?: string | null;
  readonly workspace?: { readonly id: string; readonly name?: string } | null;
  /** Set when the agent or its workspace is archived. */
  readonly archived?: ArchivedTimes;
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
      ...(input.provider !== null ? { provider: input.provider } : {}),
      status: input.status,
      host: daemon.host,
      ...(input.workspace ? { workspace: { id: input.workspace.id, ...(input.workspace.name ? { name: input.workspace.name } : {}) } } : {}),
      ...(input.archived ? { archived: input.archived } : {}),
      ...(input.provider !== null ? { runtime: { provider: input.provider, ...(label ? { label } : {}), ...(model ? { model } : {}) } } : {}),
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
  throw RequestError.invalidParams({ cursor }, "The cursor is not one this bridge gave");
}

/** Where a pending session's agent is made: a new workspace in a folder, or an existing workspace as a tab. */
type Placement = { readonly kind: "new"; readonly path: string } | { readonly kind: "workspace"; readonly workspace: WorkspaceEntry };

export const WORKSPACES_CHANGED_NOTIFICATION = "_paseo/workspaces_changed";

interface PendingSession {
  readonly sessionId: string;
  /** The provider chosen (the `Provider` option), null while none is. */
  provider: string | null;
  /** The daemon's available providers when the session was made, by label. */
  readonly providers: readonly ProviderChoice[];
  /** Counts provider changes, so that of two changes in flight the later one wins. */
  providerChanges: number;
  /** The client's `cwd` (the host's path on a local target). */
  readonly cwd: string;
  /** Whether the target is on this machine. */
  readonly local: boolean;
  /** The folders a new workspace can be made in, and the existing workspaces that can be joined, when the session was made. */
  readonly newFolders: readonly NewFolder[];
  readonly workspaces: readonly WorkspaceEntry[];
  /** The chosen value: a new folder's, a workspace's ID, or "" for none (remote). */
  workspace: string;
  /** Why the first prompt must fail while nothing else is chosen (a `--workspace` that names nothing). */
  cliProblem: string | null;
  /** The chosen provider's discovery, null while no provider is chosen. */
  catalog: ProviderCatalog | null;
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
  /** The session's workspace (reported, not settable). */
  workspace: WorkspaceEntry | null;
  /** The new-workspace entry the session was created with, shown until the created workspace's ID is known. */
  newFolder?: NewFolder;
}

/** Per daemon connection: discovery, workspace names, the agent watch. */
interface ConnectionState {
  readonly catalogs: Map<string, Promise<ProviderCatalog>>;
  readonly workspaceInfo: Map<string, Promise<WorkspaceEntry | undefined>>;
  watching: boolean;
  /** Whether the daemon streams workspace changes to this connection, and whether the client has listed them. */
  workspacesWatched: boolean;
  workspacesListed: boolean;
  /** The last change sent per workspace (JSON), so a repeated upsert is sent once. */
  readonly workspaceChanges: Map<string, string>;
}

/** A failure of workspace open or agent creation, as the bridge's error. */
export function creationError(error: unknown, where: string, target: string): RequestError {
  let reason = message(error);
  // The provider's binary failed to start there: its path on the host is not the user's business.
  const spawn = /^(?:Error: )?spawn \S+ (E[A-Z]+)$/.exec(reason);
  if (spawn) reason = `the provider could not be started there (${spawn[1]})`;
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
      state = { catalogs: new Map(), workspaceInfo: new Map(), watching: false, workspacesWatched: false, workspacesListed: false, workspaceChanges: new Map() };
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
    const entry = snapshot?.entries.find((candidate) => candidate.provider === provider) as { label?: string; description?: string; defaultModeId?: string | null } | undefined;
    const defaultModel = models?.models?.find((model) => model.isDefault) ?? models?.models?.[0];
    const controls = await attempt(() => connection.api.providers.listControls({ provider: `${provider}/${defaultModel?.id ?? "default"}`, cwd }));
    const autoAccept = (controls?.controls ?? []).some((control) => control.type === "toggle" && control.key === "auto_accept");
    return {
      provider,
      ...(entry?.label ? { label: entry.label } : {}),
      ...(entry?.description ? { description: entry.description } : {}),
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

  function workspaceOf(connection: PaseoConnection, workspaceId: string | null | undefined): Promise<WorkspaceEntry | undefined> {
    if (!workspaceId) return Promise.resolve(undefined);
    const state = stateOf(connection);
    let info = state.workspaceInfo.get(workspaceId);
    if (info === undefined) {
      info = attempt(() => connection.api.workspaces.ref(workspaceId).refresh()).then((workspace) => (workspace ? workspaceEntry(workspace) : undefined));
      state.workspaceInfo.set(workspaceId, info);
    }
    return info;
  }

  /** Every workspace the daemon has, page by page. */
  function allWorkspaces(connection: PaseoConnection): Promise<WorkspaceEntry[]> {
    return listAllWorkspaces(connection.api, (entry) => void stateOf(connection).workspaceInfo.set(entry.id, Promise.resolve(entry)));
  }

  function pendingWorkspace(entry: PendingSession): WorkspaceChoice {
    return { newFolders: entry.newFolders, choices: entry.workspaces, selected: entry.workspace, ...(entry.local ? {} : { none: "No workspace chosen" }) };
  }

  function openWorkspace(config: OpenConfig): WorkspaceChoice | null {
    if (config.workspace) return { newFolders: [], choices: [config.workspace], selected: config.workspace.id };
    // Until the created workspace is known the option keeps the entry it was created with, so no update drops it.
    return config.newFolder ? { newFolders: [config.newFolder], choices: [], selected: config.newFolder.value } : null;
  }

  async function metaOf(connection: PaseoConnection, context: BridgeContext, agent: PaseoAgent, archived?: ArchivedTimes): Promise<Record<string, unknown>> {
    const catalog = await catalogOf(connection, agent.provider, agent.cwd);
    const known = await workspaceOf(connection, agent.workspaceId);
    const workspace = agent.workspaceId ? { id: agent.workspaceId, ...(known?.name ? { name: known.name } : {}) } : null;
    return sessionMeta(
      { agentId: agent.id, provider: agent.provider, status: agent.status, model: agent.model ?? agent.runtimeInfo?.model ?? null, workspace, ...(archived ? { archived } : {}) },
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
    const chosen = entry.workspaces.find((workspace) => workspace.id === entry.workspace);
    return sessionMeta(
      { agentId: entry.sessionId, provider: entry.provider, status: "new", model: entry.values.model, workspace: chosen ? { id: chosen.id, name: chosen.name } : null },
      { serverId, host: host(context) },
      entry.catalog?.label,
    );
  }

  /** The `Provider` option of a pending session: every available provider. */
  function pendingProvider(entry: PendingSession): ProviderOptionState {
    return { providers: entry.providers, selected: entry.provider };
  }

  /** The `Provider` option of an open session: its own provider only. */
  function openProvider(config: OpenConfig): ProviderOptionState {
    const { label, description } = config.catalog;
    return { providers: [{ id: config.provider, label: label ?? config.provider, ...(description ? { description } : {}) }], selected: config.provider };
  }

  /** A session's options: `Provider`, then those of its provider's discovery (none while no provider is chosen), then `Workspace`. */
  function optionsOf(
    context: BridgeContext,
    catalog: ProviderCatalog | null,
    values: ConfigValues,
    workspace: WorkspaceChoice | null,
    provider: ProviderOptionState,
  ): { configOptions: SessionConfigOption[]; modes?: SessionModeState } {
    const configOptions = [providerOptionOf(provider), ...(catalog !== null ? buildConfigOptions(catalog, values, settability, build(context)) : [])];
    if (workspace !== null) configOptions.push(workspaceOptionOf(workspace));
    const modes = catalog !== null ? buildModes(catalog, values, settability, build(context)) : null;
    return { configOptions, ...(modes ? { modes } : {}) };
  }

  function pendingOptions(context: BridgeContext, entry: PendingSession) {
    return optionsOf(context, entry.catalog, entry.values, pendingWorkspace(entry), pendingProvider(entry));
  }

  function openOptions(context: BridgeContext, config: OpenConfig, values: ConfigValues = config.values) {
    return optionsOf(context, config.catalog, values, openWorkspace(config), openProvider(config));
  }

  /** Sends `config_option_update` (and `current_mode_update`) when an open session's list changed. */
  async function sendConfig(context: BridgeContext, sessionId: string, config: OpenConfig): Promise<void> {
    const { configOptions, modes } = openOptions(context, config);
    const key = JSON.stringify(configOptions);
    if (key !== config.lastSent) {
      config.lastSent = key;
      await context.client.notify("session/update", { sessionId, update: { sessionUpdate: "config_option_update", configOptions } });
    }
    const mode = modes?.currentModeId ?? null;
    if (mode !== null && mode !== config.lastMode) {
      config.lastMode = mode;
      await context.client.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: mode } });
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
    await context.client.notify("session/update", { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: commands } });
  }

  function laterCommands(context: BridgeContext, sessionId: string): void {
    setTimeout(() => void checkCommands(context, sessionId), 0);
  }

  function open(agentId: string, context: BridgeContext, provider: string, catalog: ProviderCatalog, values: ConfigValues, workspace: WorkspaceEntry | null): BridgedSession {
    sessions.get(agentId)?.close();
    const connection = context.connection();
    const session = new BridgedSession({
      agentId,
      handle: connection.api.agents.ref(agentId),
      io: { client: context.client, connection: () => context.connection(), notify: context.notify, log: context.log, connectionUp: () => context.daemon.status === "connected", onConnectionLost: (listener: () => void) => context.daemon.onConnectionChange((notice) => notice.state !== "connected" && listener()) },
      pageLimit,
      sendDelayMs,
      providerLabel: () => catalog.label ?? provider,
      onTurnEnd: () => laterCommands(context, agentId),
      target: () => host(context),
    });
    sessions.set(agentId, session);
    const config: OpenConfig = { provider, catalog, values, lastSent: "", lastMode: null, lastCommands: "[]", workspace };
    const { configOptions, modes } = openOptions(context, config);
    config.lastSent = JSON.stringify(configOptions);
    config.lastMode = modes?.currentModeId ?? null;
    configs.set(agentId, config);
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
    const session = open(sessionId, context, fallback.provider, catalog, valuesOf(fallback), (await workspaceOf(connection, fallback.workspaceId)) ?? null);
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
    const { configOptions, modes } = openOptions(context, config);
    config.lastSent = JSON.stringify(configOptions);
    config.lastMode = modes?.currentModeId ?? null;
    const meta = await metaOf(connection, context, agent, await archivedDetails(connection, agent, context.daemon.info().remote));
    // The open permission requests reach the client after this answer.
    session.releasePending();
    laterCommands(context, sessionId);
    return { configOptions, ...(modes ? { modes } : {}), _meta: meta };
  }

  /** Restores in progress, by session: a second one waits and then finds nothing to do. */
  const restoring = new Map<string, Promise<unknown>>();

  /** Brings an archived agent back; null when it was not archived. An open session's Workspace option follows. */
  async function restoreIfArchived(sessionId: string, context: BridgeContext, placement?: RestorePlacement): Promise<{ readonly othersRestored: number } | null> {
    const before = restoring.get(sessionId) ?? Promise.resolve();
    const run = before
      .catch(() => undefined)
      .then(async () => {
        const connection = context.connection();
        const agent = await snapshotOf(connection, context, sessionId);
        // A running turn is the turn rule's business, wherever its workspace is.
        if (placement === undefined && agent.status === "running") return null;
        const restored = await restoreAgent(connection, agent, { ...(placement !== undefined ? { placement } : {}), target: host(context), log: context.log });
        if (restored === null) return null;
        const after = await snapshotOf(connection, context, sessionId);
        context.log.log("session restored", { sessionId, workspaceId: after.workspaceId ?? null, ...restored });
        const config = configs.get(sessionId);
        if (config !== undefined && after.workspaceId) {
          stateOf(connection).workspaceInfo.delete(after.workspaceId);
          config.workspace = (await workspaceOf(connection, after.workspaceId)) ?? config.workspace;
          await sendConfig(context, sessionId, config).catch((error: unknown) => context.log.log("config update not sent", { sessionId, error: message(error) }));
        }
        return restored;
      });
    restoring.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (restoring.get(sessionId) === run) restoring.delete(sessionId);
    }
  }

  /**
   * The archive times of a page of agents, looking each workspace up at most once. Archived
   * workspaces are not in Paseo's list, so only those missing from it are asked about.
   */
  async function archivedOf(connection: PaseoConnection, agents: readonly PaseoAgent[]): Promise<Map<string, ArchivedTimes>> {
    const out = new Map<string, ArchivedTimes>();
    if (agents.length === 0) return out;
    const active = new Set((await allWorkspaces(connection)).map((workspace) => workspace.id));
    const missing = [...new Set(agents.flatMap((agent) => (agent.workspaceId && !active.has(agent.workspaceId) ? [agent.workspaceId] : [])))];
    const found = new Map<string, PaseoArchivedWorkspaceInfo | null>(await Promise.all(missing.map(async (id) => [id, (await attempt(() => connection.archivedWorkspace(id))) ?? null] as const)));
    for (const agent of agents) {
      const times = archivedTimes(agent, (agent.workspaceId && found.get(agent.workspaceId)) || null);
      if (times !== undefined) out.set(agent.id, times);
    }
    return out;
  }

  /**
   * Where a pending session's agent goes: the chosen workspace to join, else a new workspace in the
   * chosen folder. On a local target the bridge checks it may read the folder first, since Paseo
   * makes a workspace for an unreadable directory and only fails at the provider's start (probe
   * P5). Throws the reason when there is nowhere.
   */
  function placementOf(entry: PendingSession, target: string): Placement {
    const chosen = entry.workspaces.find((workspace) => workspace.id === entry.workspace);
    if (chosen !== undefined) return { kind: "workspace", workspace: chosen };
    const folder = entry.newFolders.find((candidate) => candidate.value === entry.workspace);
    if (folder === undefined) {
      if (entry.cliProblem !== null) throw bridgeError("workspace_unavailable", entry.cliProblem, target);
      throw bridgeError("workspace_required", workspaceRequiredMessage(target), target);
    }
    if (entry.local) {
      try {
        accessSync(folder.path, fsConstants.R_OK | fsConstants.X_OK);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "EACCES" || code === "EPERM") throw bridgeError("workspace_unavailable", `Paseo at ${target} cannot open ${folder.path}: permission denied`, target);
      }
    }
    return { kind: "new", path: folder.path };
  }

  /** The first prompt of a pending session: create the agent with it. */
  async function createWithPrompt(entry: PendingSession, text: string, context: BridgeContext) {
    const connection = context.connection();
    const target = host(context);
    const provider = entry.provider;
    const catalog = entry.catalog;
    if (provider === null || catalog === null) {
      const names = entry.providers.map((choice) => choice.id);
      throw bridgeError(
        "no_provider",
        `There is no provider for this session: choose one in the Provider option, start the bridge with \`--provider <id>\`, or give \`_meta.paseo.provider\`; available: ${names.length > 0 ? names.join(", ") : "none"}`,
        target,
      );
    }
    const placement = placementOf(entry, target);
    entry.creating = true;
    // The client last saw the pending list (every provider); the update after creation narrows it to this one.
    const shown = JSON.stringify(pendingOptions(context, entry).configOptions);
    const session = open(entry.sessionId, context, provider, catalog, entry.values, placement.kind === "workspace" ? placement.workspace : null);
    const created = configs.get(entry.sessionId)!;
    created.lastSent = shown;
    if (placement.kind === "new") created.newFolder = entry.newFolders.find((folder) => folder.value === entry.workspace);
    const values = entry.values;
    const config = creationConfig(catalog, values, entry.chosen, settability);
    let answered: Promise<PromptResponse>;
    try {
      ({ answered } = await session.sendCreating(async (clientMessageId) => {
        const where = placement.kind === "new" ? placement.path : `${placement.workspace.path} (the workspace ${workspaceLabel(placement.workspace)})`;
        try {
          // A new workspace is Paseo's own doing: `agents.create` with a `cwd` and no workspace makes one for the folder, titled from
          // the prompt (never a worktree or branch). Joining one makes the agent a tab of it.
          if (placement.kind === "new") await connection.api.agents.create({ agentId: entry.sessionId, cwd: placement.path, config, prompt: text, clientMessageId });
          else await connection.api.workspaces.ref(placement.workspace.id).agents.create({ agentId: entry.sessionId, config, prompt: text, clientMessageId });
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
        settability.observe(config.provider, config.catalog, agent);
        config.workspace = (await workspaceOf(connection, agent.workspaceId)) ?? config.workspace;
        if (!entry.chosen.has("mode") && agent.currentModeId) learntModes.set(config.provider, agent.currentModeId);
        const model = agent.model ?? entry.values.model;
        if (entry.chosen.has("thought_level") && entry.values.thinking !== null && settability.get(config.provider, "thought_level", model) === undefined) {
          // Paseo records a thought level given at creation even when it has no route to the
          // provider for it; a set tells the two apart.
          try {
            await connection.setAgentThinkingOption(sessionId, entry.values.thinking);
            settability.set(config.provider, "thought_level", model, true);
          } catch (error) {
            settability.refused(config.provider, "thought_level", model, message(error));
          }
        }
        config.values = valuesOf((await connection.api.agents.ref(sessionId).refresh())?.agent ?? agent);
        await sendConfig(context, sessionId, config);
      }
    } catch (error) {
      context.log.log("after creation", { sessionId, error: message(error) });
      // The client still learns that the Provider option now holds only the session's provider.
      const config = configs.get(sessionId);
      if (config !== undefined) await sendConfig(context, sessionId, config).catch(() => undefined);
    }
    await checkCommands(context, sessionId);
  }

  async function setOption(sessionId: string, optionId: string, value: string | boolean, context: BridgeContext): Promise<SessionConfigOption[]> {
    if (optionId === "workspace") return setWorkspace(sessionId, String(value), context);
    if (optionId === "provider") return setProvider(sessionId, String(value), context);
    if (!(CONFIG_OPTION_IDS as readonly string[]).includes(optionId)) throw RequestError.invalidParams({ configId: optionId }, `There is no config option ${optionId}`);
    const option = optionId as ConfigOptionId;
    const entry = pending.get(sessionId);
    if (entry !== undefined && !entry.creating) {
      const catalog = entry.catalog;
      if (catalog === null) throw bridgeError("config_rejected", `${OPTION_NAMES[option]} depends on the provider: choose one in the Provider option first`, host(context));
      if (!offered(option, catalog, entry.values, settability, build(context))) throw bridgeError("config_rejected", `${OPTION_NAMES[option]} is not supported by ${catalog.label ?? catalog.provider}`, host(context));
      try {
        entry.values = chooseValue(catalog, entry.values, option, value);
      } catch (error) {
        throw bridgeError("config_rejected", message(error), host(context));
      }
      entry.chosen.add(option);
      return pendingOptions(context, entry).configOptions;
    }
    const config = configs.get(sessionId);
    if (config === undefined || !sessions.has(sessionId)) {
      throw RequestError.invalidParams({ sessionId }, "The session is not open on this connection: load, resume or create it first");
    }
    const target = host(context);
    const label = config.catalog.label ?? config.provider;
    if (!offered(option, config.catalog, config.values, settability, build(context))) throw bridgeError("config_rejected", `${OPTION_NAMES[option]} is not supported by ${label}`, target);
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
    const { configOptions, modes } = openOptions(context, config, values);
    config.lastSent = JSON.stringify(configOptions);
    if (option === "mode" && modes) config.lastMode = modes.currentModeId;
    else await sendConfig(context, sessionId, config).catch(() => undefined);
    return configOptions;
  }

  /** The Workspace option: settable until the first prompt, then only reported. */
  function setWorkspace(sessionId: string, value: string, context: BridgeContext): SessionConfigOption[] {
    const target = host(context);
    const entry = pending.get(sessionId);
    if (entry !== undefined && !entry.creating) {
      const known = (value === "" && !entry.local) || entry.newFolders.some((folder) => folder.value === value) || entry.workspaces.some((workspace) => workspace.id === value);
      if (!known) {
        throw bridgeError("config_rejected", `The workspace ${value} is not one of the workspaces of Paseo at ${target}`, target);
      }
      entry.workspace = value;
      entry.cliProblem = null;
      return pendingOptions(context, entry).configOptions;
    }
    if (configs.has(sessionId) && sessions.has(sessionId)) {
      throw bridgeError("config_rejected", "A session's workspace cannot be changed after its first prompt", target);
    }
    throw RequestError.invalidParams({ sessionId }, "The session is not open on this connection: load, resume or create it first");
  }

  /**
   * The Provider option: settable until the first prompt, then only reported. A new provider's
   * discovery replaces the model, mode and thought level options (its defaults, nothing chosen),
   * and the new list is also sent as `config_option_update`.
   */
  async function setProvider(sessionId: string, value: string, context: BridgeContext): Promise<SessionConfigOption[]> {
    const target = host(context);
    const entry = pending.get(sessionId);
    if (entry !== undefined && !entry.creating) {
      if (!entry.providers.some((choice) => choice.id === value)) {
        const names = entry.providers.map((choice) => choice.id);
        throw bridgeError("config_rejected", `Paseo at ${target} does not offer the provider ${value}; available: ${names.length > 0 ? names.join(", ") : "none"}`, target);
      }
      if (value === entry.provider) return pendingOptions(context, entry).configOptions;
      const change = ++entry.providerChanges;
      const catalog = withLearntMode(await catalogOf(context.connection(), value, entry.cwd));
      if (pending.get(sessionId) !== entry || entry.creating) {
        throw bridgeError("config_rejected", "The session's first prompt was sent before the provider could be changed", target);
      }
      // A later change made meanwhile wins: answer with the list as it is.
      if (change !== entry.providerChanges) return pendingOptions(context, entry).configOptions;
      entry.provider = value;
      entry.catalog = catalog;
      entry.values = defaultValues(catalog);
      entry.chosen.clear();
      context.log.log("provider chosen", { sessionId, provider: value });
      const { configOptions, modes } = pendingOptions(context, entry);
      await context.client.notify("session/update", { sessionId, update: { sessionUpdate: "config_option_update", configOptions } });
      if (modes) await context.client.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: modes.currentModeId } });
      return configOptions;
    }
    if (configs.has(sessionId) && sessions.has(sessionId)) {
      throw bridgeError("config_rejected", "A session's provider cannot be changed after its first prompt", target);
    }
    throw RequestError.invalidParams({ sessionId }, "The session is not open on this connection: load, resume or create it first");
  }

  /** Sends `_paseo/workspaces_changed` for a daemon change, once per distinct change, to a client that has listed. */
  function onWorkspaceUpdate(connection: PaseoConnection, update: { kind?: string; workspace?: Parameters<typeof workspaceEntry>[0]; id?: string }): void {
    const context = lastContext;
    const state = stateOf(connection);
    if (context === undefined || !state.workspacesListed) return;
    let params: Record<string, unknown>;
    let id: string;
    if (update.kind === "upsert" && update.workspace) {
      const entry = workspaceEntry(update.workspace);
      state.workspaceInfo.set(entry.id, Promise.resolve(entry));
      params = { kind: "upsert", workspace: entry };
      id = entry.id;
    } else if (update.kind === "remove" && typeof update.id === "string") {
      state.workspaceInfo.delete(update.id);
      params = { kind: "remove", id: update.id };
      id = update.id;
    } else {
      return;
    }
    const key = JSON.stringify(params);
    if (state.workspaceChanges.get(id) === key) return;
    state.workspaceChanges.set(id, key);
    void context.notify(WORKSPACES_CHANGED_NOTIFICATION, params);
  }

  return {
    sessions,

    async listWorkspaces(context) {
      lastContext = context;
      const connection = context.connection();
      const state = stateOf(connection);
      if (!state.workspacesWatched) {
        // The daemon streams workspace changes only to a subscribed list.
        connection.api.workspaces.subscribe((update) => onWorkspaceUpdate(connection, update as never));
        await connection.api.workspaces.list({ subscribe: {}, page: { limit: 1 } });
        state.workspacesWatched = true;
      }
      const workspaces = await allWorkspaces(connection);
      for (const workspace of workspaces) state.workspaceChanges.set(workspace.id, JSON.stringify({ kind: "upsert", workspace }));
      state.workspacesListed = true;
      return { workspaces };
    },

    async listSessions(params, context): Promise<ListSessionsResponse> {
      lastContext = context;
      const connection = context.connection();
      const remote = context.daemon.info().remote;
      // On a remote target a client path means nothing: the chosen workspace (`--workspace`) filters instead.
      let inWorkspace: WorkspaceEntry | undefined;
      if (remote && context.workspace !== undefined) inWorkspace = matchWorkspace(await allWorkspaces(connection), context.workspace);
      // `--workspace` names a folder: every workspace at its path is in scope.
      const folderWorkspaces = inWorkspace !== undefined ? (await allWorkspaces(connection)).filter((workspace) => workspace.path === inWorkspace!.path).map((workspace) => workspace.id) : [];
      const wanted = params.cwd && !remote ? samePath(params.cwd) : undefined;
      const provider = metaProvider(params._meta);
      const includeArchived = (params._meta as { paseo?: { includeArchived?: unknown } } | null | undefined)?.paseo?.includeArchived === true;
      let cursor = decodeCursor(params.cursor);
      const agents: PaseoAgent[] = [];
      let next: string | undefined;
      for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const result = await connection.api.agents.list({
          filter: { includeArchived },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: { limit: listLimit, ...(cursor ? { cursor } : {}) },
        });
        for (const entry of result.entries) {
          const agent = entry.agent as PaseoAgent;
          if (agent.archivedAt && !includeArchived) continue;
          if (provider !== undefined && agent.provider !== provider) continue;
          if (wanted !== undefined && samePath(agent.cwd) !== wanted) continue;
          if (inWorkspace !== undefined && !(agent.workspaceId !== undefined && agent.workspaceId !== null && folderWorkspaces.includes(agent.workspaceId)) && agent.cwd !== inWorkspace.path) continue;
          agents.push(agent);
        }
        next = result.pageInfo.hasMore && result.pageInfo.nextCursor ? result.pageInfo.nextCursor : undefined;
        if (next === undefined || agents.length >= listLimit) break;
        cursor = next;
      }
      const archived = await archivedOf(connection, agents);
      const sessions: SessionInfo[] = [];
      for (const agent of agents) {
        sessions.push({ sessionId: agent.id, cwd: agent.cwd, title: agent.title ?? null, updatedAt: agent.updatedAt, _meta: await metaOf(connection, context, agent, archived.get(agent.id)) });
      }
      return { sessions, ...(next ? { nextCursor: encodeCursor(next) } : {}) };
    },

    async newSession(params, context) {
      lastContext = context;
      const connection = context.connection();
      const requested = metaProvider(params._meta) ?? context.defaultProvider;
      let available;
      try {
        available = await connection.api.providers.listAvailable();
      } catch (error) {
        // A failed call is not an empty list: say what failed. `no_provider`, since no provider can be chosen without the list
        // (`daemon_unreachable` would tell the user to start a daemon that is running).
        throw bridgeError("no_provider", `Paseo could not list its providers: ${message(error)}`, host(context));
      }
      const names = available.providers.filter((entry) => entry.available).map((entry) => entry.provider);
      const [provider, model] = requested === undefined ? [undefined, undefined] : (requested.split("/", 2) as [string, string | undefined]);
      if (provider !== undefined && !names.includes(provider)) {
        throw bridgeError("no_provider", `Paseo does not offer the provider ${provider}; available: ${names.length > 0 ? names.join(", ") : "none"}`, host(context));
      }
      // Paseo's labels are in its provider snapshot; without one the ID stands in.
      const snapshot = await attempt(() => connection.api.providers.snapshot());
      const providers: ProviderChoice[] = names.map((id) => {
        const known = snapshot?.entries.find((candidate) => candidate.provider === id) as { label?: string; description?: string } | undefined;
        return { id, label: known?.label ?? id, ...(known?.description ? { description: known.description } : {}) };
      });
      const catalog = provider !== undefined ? withLearntMode(await catalogOf(connection, provider, params.cwd)) : null;
      let values = catalog !== null ? defaultValues(catalog) : NO_VALUES;
      const chosen = new Set<ConfigOptionId>();
      if (catalog !== null && model !== undefined && model !== "") {
        values = catalog.models.some((candidate) => candidate.id === model) ? chooseValue(catalog, values, "model", model) : { ...values, model };
        chosen.add("model");
      }
      const sessionId = crypto.randomUUID().toLowerCase();
      const local = !context.daemon.info().remote;
      const workspaces = (await attempt(() => allWorkspaces(connection))) ?? [];
      let cwdUsable = true;
      try {
        accessSync(params.cwd, fsConstants.R_OK | fsConstants.X_OK);
      } catch {
        cwdUsable = false;
      }
      const plan = planWorkspaces({ cwd: params.cwd, remote: !local, cwdUsable, workspaces, named: context.workspace, scope: context.workspaceScope, target: host(context) });
      const entry: PendingSession = {
        sessionId,
        provider: provider ?? null,
        providers,
        providerChanges: 0,
        cwd: params.cwd,
        local,
        newFolders: plan.newFolders,
        workspaces: plan.joinable,
        workspace: plan.selected,
        cliProblem: plan.cliProblem,
        catalog,
        values,
        chosen,
        creating: false,
      };
      pending.set(sessionId, entry);
      context.log.log("session/new", { sessionId, provider: provider ?? null, pending: true, workspace: plan.selected });
      return { sessionId, ...pendingOptions(context, entry), _meta: pendingMeta(context, entry) };
    },

    async loadSession(params, context) {
      lastContext = context;
      const entry = pending.get(params.sessionId);
      if (entry !== undefined) return { ...pendingOptions(context, entry), _meta: pendingMeta(context, entry) };
      return openExisting(params.sessionId, context, "load");
    },

    async resumeSession(params, context) {
      lastContext = context;
      const entry = pending.get(params.sessionId);
      if (entry !== undefined) return { ...pendingOptions(context, entry), _meta: pendingMeta(context, entry) };
      return openExisting(params.sessionId, context, "resume");
    },

    async prompt(params, context) {
      lastContext = context;
      const entry = pending.get(params.sessionId);
      if (entry !== undefined) {
        if (entry.creating) throw RequestError.invalidRequest({ sessionId: params.sessionId }, "A prompt is already running on this session");
        return createWithPrompt(entry, promptText(params.prompt), context);
      }
      const session = sessions.get(params.sessionId);
      if (session === undefined) throw RequestError.invalidParams({ sessionId: params.sessionId }, "The session is not open on this connection: load, resume or create it first");
      // A prompt would unarchive the agent alone and leave it running in an archived workspace.
      await restoreIfArchived(params.sessionId, context);
      return session.send(promptText(params.prompt));
    },

    async restoreSession(params, context) {
      lastContext = context;
      const entry = pending.get(params.sessionId);
      if (entry !== undefined) return { _meta: pendingMeta(context, entry), othersRestored: 0 };
      const connection = context.connection();
      const restored = await restoreIfArchived(params.sessionId, context, params.placement);
      const agent = await snapshotOf(connection, context, params.sessionId);
      return { _meta: await metaOf(connection, context, agent, await archivedDetails(connection, agent, context.daemon.info().remote)), othersRestored: restored?.othersRestored ?? 0 };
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

    daemonStopped(context) {
      let failed = 0;
      for (const session of sessions.values()) if (session.daemonStopped()) failed++;
      context.log.log("daemon stopped under open prompts", { sessions: sessions.size, failed });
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
