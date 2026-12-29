// The session side of the bridge: the interface the ACP agent (src/agent.ts) hands its session
// methods to (implemented by src/session-handler.ts), and a stub that refuses each of them, for
// tests of the agent alone.
//
// The agent has already done what is common to every method before it calls a handler: it has
// answered `initialize`, and for `session/list`, `session/new`, `session/load` and `session/resume`
// it has made sure the daemon is connected (else the client got `daemon_unreachable`), so
// `context.connection()` returns the live connection there. `session/prompt` and `session/cancel`
// get no such check: a session already open decides for itself what a lost connection means.
import {
  RequestError,
  type AgentContext,
  type CancelNotification,
  type ClientCapabilities,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
} from "@agentclientprotocol/sdk";
import type { Daemon } from "./daemon.ts";
import type { RestorePlacement } from "./archive.ts";
import type { WorkspaceScope } from "./workspaces.ts";
import type { DebugLog } from "./log.ts";
import type { PaseoConnection } from "./paseo-adapter.ts";

/** What a session handler can reach. */
export interface BridgeContext {
  /** The client's side of the ACP connection: `notify("session/update", ...)`, `request("session/request_permission", ...)`. */
  readonly client: AgentContext;
  /** The daemon: `status`, `info()`, `require()`, `onConnectionChange()`. */
  readonly daemon: Daemon;
  /** The live connection; throws `daemon_unreachable` when there is none. */
  connection(): PaseoConnection;
  /** The provider for `session/new` when the request names none (`--provider`). */
  readonly defaultProvider: string | undefined;
  /** `--workspace`: the folder for new sessions where the client's is not usable (on a remote target, every one), by a workspace's name, title or host path. */
  readonly workspace: string | undefined;
  /** `--workspaces`: which existing workspaces the Workspace option offers to join. */
  readonly workspaceScope: WorkspaceScope;
  /** What the client advertised in `initialize` (undefined before it). */
  clientCapabilities(): ClientCapabilities | undefined;
  /** Sends a `_paseo/*` (or other extension) notification; errors are logged, never thrown. */
  notify(method: string, params: Record<string, unknown>): Promise<void>;
  readonly log: DebugLog;
}

/** The bridge's session methods. Each is called by the agent with the request as ACP gives it. */
export interface SessionHandler {
  listSessions(params: ListSessionsRequest, context: BridgeContext): Promise<ListSessionsResponse>;
  newSession(params: NewSessionRequest, context: BridgeContext): Promise<NewSessionResponse>;
  loadSession(params: LoadSessionRequest, context: BridgeContext): Promise<LoadSessionResponse>;
  resumeSession(params: ResumeSessionRequest, context: BridgeContext): Promise<ResumeSessionResponse>;
  prompt(params: PromptRequest, context: BridgeContext): Promise<PromptResponse>;
  cancel(params: CancelNotification, context: BridgeContext): Promise<void>;
  /** `session/set_config_option`: answers the full rebuilt list. */
  setConfigOption?(params: SetSessionConfigOptionRequest, context: BridgeContext): Promise<SetSessionConfigOptionResponse>;
  /** `session/set_mode`. */
  setMode?(params: SetSessionModeRequest, context: BridgeContext): Promise<SetSessionModeResponse>;
  /** `_paseo/providers/list`. */
  listProviders?(context: BridgeContext): Promise<Record<string, unknown>>;
  /** `_paseo/restore`: brings an archived session back. */
  restoreSession?(params: { readonly sessionId: string; readonly placement?: RestorePlacement }, context: BridgeContext): Promise<Record<string, unknown>>;
  /** `_paseo/workspaces/list`; later changes go to the client as `_paseo/workspaces_changed`. */
  listWorkspaces?(context: BridgeContext): Promise<Record<string, unknown>>;
  /** The daemon connection was given up on (credentials refused): fail every open prompt with `error` and forget the dead handles. */
  givenUp?(error: RequestError, context: BridgeContext): void;
  /** The daemon stopped under a lost connection (a home target's `paseo.pid` is gone or replaced): fail every open prompt with `turn_failed`. */
  daemonStopped?(context: BridgeContext): void;
  /** Called after a daemon-needing method has its live connection: binds the sessions of a given-up connection to it. */
  rebindSessions?(context: BridgeContext): Promise<void>;
  /** The client left (stdin closed): release subscriptions and leave every agent as it is. */
  detach?(context: BridgeContext): Promise<void>;
}

function notYet(method: string): never {
  throw new RequestError(-32601, `${method} is not available in this version of paseo-acp-bridge`, { method });
}

/** Refuses every session method with "method not found" (for tests of the agent without sessions). */
export const stubSessionHandler: SessionHandler = {
  listSessions: async () => notYet("session/list"),
  newSession: async () => notYet("session/new"),
  loadSession: async () => notYet("session/load"),
  resumeSession: async () => notYet("session/resume"),
  prompt: async () => notYet("session/prompt"),
  cancel: async () => undefined,
};
