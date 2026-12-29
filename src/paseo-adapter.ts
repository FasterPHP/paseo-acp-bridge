// The Paseo adapter: the only module that imports `@getpaseo/client/internal/*` or
// `@getpaseo/client/node` (a test scans `src/` for this). Everything the bridge needs from Paseo
// beyond the documented public API goes through here, so a client upgrade is checked in one
// place, by the contract test (test/adapter.contract.test.ts and its daemon variant).
//
// Internal or undocumented, in `@getpaseo/client` 0.17.5 and still in 0.23.0 (the setters gained an
// optional `expectedProvider` in 0.20, which the bridge does not pass):
//   - `@getpaseo/client/node`: `createHostClient` (the transports: TCP, Unix socket, Windows pipe,
//     SSH, relay offers) and `parseHostTarget` (the CLI's host grammar).
//   - On `DaemonClient` only: `cancelAgent`, `setAgentMode`, `setAgentModel`,
//     `setAgentThinkingOption`, `subscribeConnectionStatus`, `importAgent`, and the server
//     identity (`getLastServerInfoMessage().serverId`).
// The public API object comes from `createPaseoApi` over the same `DaemonClient`.
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import type { DaemonClient, ImportAgentInput } from "@getpaseo/client/internal/daemon-client";
import { createHostClient, parseHostTarget } from "@getpaseo/client/node";

export type { PaseoApi } from "@getpaseo/client";

/** The connection state the SDK reports (`DaemonClient.getConnectionState`). */
export type PaseoConnectionState =
  | { status: "idle" }
  | { status: "connecting"; attempt: number }
  | { status: "connected" }
  | { status: "disconnected"; reason?: string; nextRetryAt?: string; failureCode?: string }
  | { status: "disposed" };

export type PaseoImportInput = ImportAgentInput;
export type PaseoAgentSnapshot = Awaited<ReturnType<DaemonClient["importAgent"]>>;
export type PaseoProviderNotice = Awaited<ReturnType<DaemonClient["setAgentMode"]>>;

export interface PaseoConnectOptions {
  /** The daemon endpoint or host URI: `--host`, or a home's `listen` or owner endpoint from `paseo.pid`. */
  readonly endpoint: string;
  /** A password (`PASEO_PASSWORD` or the host URI's); never logged. */
  readonly password?: string;
  /** Reads the home's `local-credential` (Paseo up to 0.21.6) when no password is given; never logged. */
  readonly localCredential?: () => string | undefined;
  readonly clientId?: string;
  readonly appVersion?: string;
  /** Milliseconds the first connection may take (default 2000). */
  readonly connectTimeoutMs?: number;
  /** Reconnect after a lost connection (default on, with the SDK's own delays). */
  readonly reconnect?: { readonly enabled?: boolean; readonly baseDelayMs?: number; readonly maxDelayMs?: number };
}

/** An archived workspace, and when it was archived. */
export interface PaseoArchivedWorkspaceInfo {
  readonly id: string;
  readonly archivedAt: string;
}

/** One connection to a Paseo daemon: the public API and the internal calls beside it. */
export interface PaseoConnection {
  /** The public API (`createPaseoApi`), for agents, workspaces, providers and timelines. */
  readonly api: PaseoApi;
  /** The daemon's `serverId` from its `server_info`, once connected. */
  serverId(): string | null;
  /** The daemon's version from its `server_info`, when it reports one. */
  serverVersion(): string | null;
  connectionState(): PaseoConnectionState;
  /** Calls `listener` on every connection state change; returns the unsubscribe function. */
  subscribeConnectionStatus(listener: (state: PaseoConnectionState) => void): () => void;
  cancelAgent(agentId: string): Promise<void>;
  setAgentMode(agentId: string, modeId: string): Promise<PaseoProviderNotice>;
  setAgentModel(agentId: string, modelId: string | null): Promise<void>;
  setAgentThinkingOption(agentId: string, thinkingOptionId: string | null): Promise<PaseoProviderNotice>;
  importAgent(input: PaseoImportInput): Promise<PaseoAgentSnapshot>;
  /** The workspace's archive state; null when it is not archived (or not known). */
  archivedWorkspace(workspaceId: string): Promise<PaseoArchivedWorkspaceInfo | null>;
  /** The agents restoring an archived workspace brings back: those archived with it, not one archived earlier. */
  agentsArchivedWith(workspace: PaseoArchivedWorkspaceInfo): Promise<string[]>;
  /** Whether Paseo can restore an archived workspace (false once its folder is gone, for example). */
  canRestoreWorkspace(workspaceId: string): Promise<boolean>;
  /** Restores an archived workspace with every agent archived with it. */
  restoreWorkspace(workspaceId: string): Promise<void>;
  /** Closes the connection and stops reconnecting. Agents are left as they are. */
  close(): Promise<void>;
}

/** The parsed form of a host target, without the password (`passwordGiven` says whether it had one). */
export interface ParsedHost {
  readonly kind: "ssh" | "socket";
  readonly description: string;
  readonly password?: string;
}

/** Parses a `--host` or `PASEO_HOST` value with the CLI's grammar. Errors never echo the input. */
export function parseHost(input: string): ParsedHost {
  const parsed = parseHostTarget(input);
  return { kind: parsed.kind, description: parsed.description, ...(parsed.password ? { password: parsed.password } : {}) };
}

/** Wraps a `DaemonClient` (exported for the contract test; the bridge uses `connect`). */
export function wrapDaemonClient(client: DaemonClient): PaseoConnection {
  const api = createPaseoApi(client);
  return {
    api,
    serverId: () => client.getLastServerInfoMessage()?.serverId ?? null,
    serverVersion: () => client.getLastServerInfoMessage()?.version ?? null,
    connectionState: () => client.getConnectionState(),
    subscribeConnectionStatus: (listener) => client.subscribeConnectionStatus(listener),
    cancelAgent: (agentId) => client.cancelAgent(agentId),
    setAgentMode: (agentId, modeId) => client.setAgentMode(agentId, modeId),
    setAgentModel: (agentId, modelId) => client.setAgentModel(agentId, modelId),
    setAgentThinkingOption: (agentId, thinkingOptionId) => client.setAgentThinkingOption(agentId, thinkingOptionId),
    importAgent: (input) => client.importAgent(input),
    archivedWorkspace: async (workspaceId) => {
      const { workspaces } = await api.workspaces.listArchived({ workspaceId, limit: 1, includeBackground: true });
      const found = workspaces.find((workspace) => workspace.workspaceId === workspaceId);
      return found ? { id: workspaceId, archivedAt: found.archivedAt } : null;
    },
    agentsArchivedWith: async (workspace) => {
      // `listArchived` names only the workspace's latest agent, so the agents are read here and picked by
      // Paseo's own rule: the workspace's exact archive time, else (archives of old versions) the minute before.
      const archived: { id: string; at: string }[] = [];
      let cursor: string | undefined;
      do {
        const page = await api.agents.list({ filter: { workspaceId: workspace.id, includeArchived: true, archivedOnly: true }, page: { limit: 200, ...(cursor !== undefined ? { cursor } : {}) } });
        for (const { agent } of page.entries) if (agent.archivedAt && agent.workspaceId === workspace.id) archived.push({ id: agent.id, at: agent.archivedAt });
        cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor !== undefined);
      const exact = archived.filter((agent) => agent.at === workspace.archivedAt);
      const age = (at: string) => Date.parse(workspace.archivedAt) - Date.parse(at);
      return (exact.length > 0 ? exact : archived.filter(({ at }) => age(at) >= 0 && age(at) <= 60_000)).map((agent) => agent.id);
    },
    canRestoreWorkspace: async (workspaceId) => (await api.workspaces.ref(workspaceId).inspectRecovery()).kind === "recoverable",
    restoreWorkspace: (workspaceId) => api.workspaces.ref(workspaceId).restore(),
    close: async () => {
      await api.dispose().catch(() => undefined);
      await client.close();
    },
  };
}

/** Builds the `DaemonClient` for a target without connecting (exported for the contract test). */
export function createDaemonClient(options: PaseoConnectOptions): DaemonClient {
  // Read once per client: since 0.22 the SDK takes the value, not a function, so after an older
  // daemon with a password restarts (with a new credential) the bridge has to connect afresh.
  const legacyLocalCredential = options.password ? undefined : options.localCredential?.();
  return createHostClient(options.endpoint, {
    clientId: options.clientId ?? `paseo-acp-bridge-${crypto.randomUUID()}`,
    clientType: "cli",
    ...(options.appVersion === undefined ? {} : { appVersion: options.appVersion }),
    ...(options.password ? { password: options.password } : {}),
    ...(legacyLocalCredential ? { legacyLocalCredential } : {}),
    connectTimeoutMs: options.connectTimeoutMs ?? 2000,
    reconnect: { enabled: true, ...options.reconnect },
  });
}

/** The first connection to a daemon failed: refused, timed out or rejected. */
export class PaseoConnectError extends Error {
  override readonly name = "PaseoConnectError";
  /** The daemon refused the credentials (a missing or wrong password), which retrying does not mend. */
  readonly authFailure: boolean;
  constructor(message: string, options: { readonly authFailure?: boolean } = {}) {
    super(message);
    this.authFailure = options.authFailure === true;
  }
}

/**
 * Connects to a daemon; rejects (after closing the client) when the first attempt fails or takes
 * longer than `connectTimeoutMs`. With reconnect on, the SDK's own `connect()` never rejects on a
 * refused connection (it keeps retrying, 1.5 s, 3 s, 6 s and so on apart in 0.17.5), so the first
 * `disconnected` state ends the attempt here. Reconnects after a connection was made are the SDK's.
 */
export async function connect(options: PaseoConnectOptions): Promise<PaseoConnection> {
  const client = createDaemonClient(options);
  const timeoutMs = options.connectTimeoutMs ?? 2000;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      unsubscribe = client.subscribeConnectionStatus((state) => {
        if (state.status === "disconnected") reject(new PaseoConnectError(state.reason ?? "disconnected"));
        else if (state.status === "connected") resolve();
      });
      timer = setTimeout(() => reject(new PaseoConnectError(`no connection within ${timeoutMs} ms`)), timeoutMs);
      client.connect().then(resolve, (error: unknown) => reject(new PaseoConnectError(error instanceof Error ? error.message : String(error))));
    });
  } catch (error) {
    const authFailure = client.authFailureReason !== null;
    await client.close().catch(() => undefined);
    if (authFailure && error instanceof PaseoConnectError && !error.authFailure) throw new PaseoConnectError(error.message, { authFailure: true });
    throw error;
  } finally {
    unsubscribe?.();
    if (timer !== undefined) clearTimeout(timer);
  }
  return wrapDaemonClient(client);
}
