// The bridge's ACP agent. It answers `initialize` itself (honest capabilities, `agentInfo`,
// `_meta.paseo` with the daemon's state), puts the daemon check in front of the methods that need
// the daemon, turns the connection's state changes into
// `_paseo/connection` notifications, and hands every session method to a `SessionHandler`
// (src/sessions.ts).
import {
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type AgentConnection,
  type AgentContext,
  type ClientCapabilities,
  type InitializeResponse,
  type Stream,
} from "@agentclientprotocol/sdk";
import { Daemon, type ConnectionNotice } from "./daemon.ts";
import { importSession } from "./import/import.ts";
import { RESTORE_PLACEMENTS, type RestorePlacement } from "./archive.ts";
import { DebugLog } from "./log.ts";
import { describeTarget } from "./target.ts";
import type { BridgeContext, SessionHandler } from "./sessions.ts";
import { BRIDGE_VERSION } from "./version.ts";
import type { WorkspaceScope } from "./workspaces.ts";

/** The extensions this version supports, as listed in `_meta.paseo.extensions`. */
export const PASEO_EXTENSIONS = ["turn", "permission_resolved", "connection", "timeline_reset", "runtime", "providers", "workspaces", "import", "restore"] as const;

export const AGENT_INFO = { name: "paseo-acp-bridge", title: "Paseo", version: BRIDGE_VERSION } as const;

/** The extension methods the bridge serves. */
export const IMPORT_METHOD = "_paseo/import";
export const RESTORE_METHOD = "_paseo/restore";
export const CONNECTION_NOTIFICATION = "_paseo/connection";
export const PROVIDERS_LIST_METHOD = "_paseo/providers/list";
export const WORKSPACES_LIST_METHOD = "_paseo/workspaces/list";

export interface BridgeOptions {
  readonly stream: Stream;
  readonly daemon: Daemon;
  readonly handler: SessionHandler;
  readonly defaultProvider?: string;
  /** `--workspace`: a folder for new sessions (by a workspace's name, title or host path). */
  readonly workspace?: string;
  /** `--workspaces`: which existing workspaces the Workspace option offers to join (default `folder`). */
  readonly workspaceScope?: WorkspaceScope;
  readonly log?: DebugLog;
  /** Resolves when detection, started at start-up, is done; `initialize` waits for it. */
  readonly detection?: Promise<void>;
}

export interface Bridge {
  readonly connection: AgentConnection;
  readonly context: BridgeContext;
  /** Resolves when the client has gone and the bridge has detached. */
  readonly finished: Promise<void>;
}

/** Builds the `initialize` answer (exported for tests). */
export function initializeResponse(daemon: Daemon, defaultProvider: string | undefined): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { ...AGENT_INFO },
    authMethods: [],
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { list: {}, resume: {} },
      _meta: {
        paseo: {
          version: BRIDGE_VERSION,
          extensions: [...PASEO_EXTENSIONS],
          ...(defaultProvider ? { provider: defaultProvider } : {}),
          ...(daemon.info().serverId ? { serverId: daemon.info().serverId } : {}),
          daemon: daemon.info(),
        },
      },
    },
  };
}

/** Starts the bridge's ACP agent on `stream`. */
export function startBridge(options: BridgeOptions): Bridge {
  const { daemon, handler } = options;
  const log = options.log ?? new DebugLog(false);
  let clientCapabilities: ClientCapabilities | undefined;
  let initialised = false;
  let connection!: AgentConnection;

  const context: BridgeContext = {
    get client(): AgentContext {
      return connection.client;
    },
    daemon,
    connection: () => {
      const live = daemon.connection;
      if (live === null || daemon.status !== "connected") throw daemon.connectionError();
      return live;
    },
    defaultProvider: options.defaultProvider,
    workspace: options.workspace,
    workspaceScope: options.workspaceScope ?? "folder",
    clientCapabilities: () => clientCapabilities,
    notify: async (method, params) => {
      try {
        await connection.client.notify(method, params);
      } catch (error) {
        log.log("notification failed", { method, error: error instanceof Error ? error.message : String(error) });
      }
    },
    log,
  };

  const needsDaemon = async <T>(method: string, run: () => Promise<T>): Promise<T> => {
    await daemon.require().catch((error: unknown) => {
      log.log(`${method} refused: daemon unreachable`);
      throw error;
    });
    // A connection given up on was replaced: the open sessions are bound to the new one first.
    await handler.rebindSessions?.(context);
    return run();
  };

  /** Custom methods take their params as sent; each handler checks what it reads. */
  const rawParams = (params: unknown): Record<string, unknown> => (params !== null && typeof params === "object" ? (params as Record<string, unknown>) : {});

  const importSessionMethod = async (params: Record<string, unknown>) => {
    const { provider, sessionId, cwd, workspaceId, newWorkspace } = params as { provider?: unknown; sessionId?: unknown; cwd?: unknown; workspaceId?: unknown; newWorkspace?: unknown };
    if (typeof provider !== "string" || typeof sessionId !== "string" || typeof cwd !== "string" || provider === "" || sessionId === "" || cwd === "") {
      throw RequestError.invalidParams(undefined, "`_paseo/import` needs provider, sessionId and cwd, all strings");
    }
    if ((workspaceId !== undefined && (typeof workspaceId !== "string" || workspaceId === "")) || (newWorkspace !== undefined && typeof newWorkspace !== "boolean")) {
      throw RequestError.invalidParams(undefined, "`_paseo/import`: workspaceId is a non-empty string and newWorkspace a boolean");
    }
    if (workspaceId !== undefined && newWorkspace === true) throw RequestError.invalidParams(undefined, "`_paseo/import` takes workspaceId or newWorkspace, not both");
    const workspace = workspaceId !== undefined ? ({ kind: "join", id: workspaceId as string } as const) : ({ kind: "new" } as const);
    // Confirming the import is the caller's duty: the method never asks.
    return needsDaemon(IMPORT_METHOD, async () => ({ ...(await importSession(context.connection(), { provider, sessionId, cwd, workspace }, { target: describeTarget(daemon.target), context: { env: process.env, ...(daemon.target.kind === "home" ? { paseoHome: daemon.target.home } : {}) } })) }));
  };

  // Any other method gets "method not found" from the SDK; any other notification reaches the fallback.
  const app = agent({ name: "paseo-acp-bridge" })
    .onRequest("initialize", async ({ params }) => {
      const started = Date.now();
      await options.detection;
      clientCapabilities = params.clientCapabilities;
      initialised = true;
      const response = initializeResponse(daemon, options.defaultProvider);
      log.log("initialize", { ms: Date.now() - started, daemon: daemon.info() });
      return response;
    })
    // No authentication methods are advertised; Paseo's own credentials are the bridge's business.
    .onRequest("authenticate", async () => ({}))
    .onRequest("session/list", ({ params }) => needsDaemon("session/list", () => handler.listSessions(params, context)))
    .onRequest("session/new", ({ params }) => needsDaemon("session/new", () => handler.newSession(params, context)))
    .onRequest("session/load", ({ params }) => needsDaemon("session/load", () => handler.loadSession(params, context)))
    .onRequest("session/resume", ({ params }) => needsDaemon("session/resume", () => handler.resumeSession(params, context)))
    .onRequest("session/prompt", ({ params }) => needsDaemon("session/prompt", () => handler.prompt(params, context)))
    .onNotification("session/cancel", ({ params }) => handler.cancel(params, context))
    .onRequest("session/set_config_option", ({ params }) => needsDaemon("session/set_config_option", () => (handler.setConfigOption ? handler.setConfigOption(params, context) : Promise.reject(RequestError.methodNotFound("session/set_config_option")))))
    .onRequest("session/set_mode", ({ params }) => needsDaemon("session/set_mode", () => (handler.setMode ? handler.setMode(params, context) : Promise.reject(RequestError.methodNotFound("session/set_mode")))))
    .onRequest(PROVIDERS_LIST_METHOD, rawParams, () => {
      if (!handler.listProviders) throw RequestError.methodNotFound(PROVIDERS_LIST_METHOD);
      return needsDaemon(PROVIDERS_LIST_METHOD, () => handler.listProviders!(context));
    })
    .onRequest(WORKSPACES_LIST_METHOD, rawParams, () => {
      if (!handler.listWorkspaces) throw RequestError.methodNotFound(WORKSPACES_LIST_METHOD);
      return needsDaemon(WORKSPACES_LIST_METHOD, () => handler.listWorkspaces!(context));
    })
    .onRequest(IMPORT_METHOD, rawParams, ({ params }) => importSessionMethod(params))
    .onRequest(RESTORE_METHOD, rawParams, ({ params }) => {
      if (!handler.restoreSession) throw RequestError.methodNotFound(RESTORE_METHOD);
      const { sessionId, placement } = params;
      if (typeof sessionId !== "string" || sessionId === "") throw RequestError.invalidParams(undefined, "`_paseo/restore` needs sessionId, a string");
      if (placement !== undefined && !RESTORE_PLACEMENTS.includes(placement as RestorePlacement)) throw RequestError.invalidParams(undefined, "`_paseo/restore`: placement is `workspace` or `new`");
      return needsDaemon(RESTORE_METHOD, () => handler.restoreSession!({ sessionId, ...(placement !== undefined ? { placement: placement as RestorePlacement } : {}) }, context));
    })
    .onNotification("*", ({ method }) => {
      log.log("extension notification ignored", { method });
    });

  connection = app.connect(options.stream);

  daemon.onConnectionChange((notice: ConnectionNotice) => {
    // Before `initialize` the client cannot know what the notification is about; the state is in
    // `_meta.paseo.daemon` once it asks.
    if (!initialised) return;
    // Given up: the open prompts fail with the credentials error before the client is told.
    if (notice.state === "disconnected") handler.givenUp?.(daemon.authFailedError(), context);
    void context.notify(CONNECTION_NOTIFICATION, { ...notice });
  });

  // A lost connection that is the daemon stopping: the open prompts fail as they did when Paseo
  // ended its running turns before closing (0.18), with `turn_failed`.
  daemon.onDaemonStopped(() => {
    if (initialised) handler.daemonStopped?.(context);
  });

  const finished = connection.closed
    .catch(() => undefined)
    .then(async () => {
      log.log("client left; detaching");
      try {
        await handler.detach?.(context);
      } catch (error) {
        log.log("detach failed", { error: error instanceof Error ? error.message : String(error) });
      }
      await daemon.close();
    });

  return { connection, context, finished };
}
