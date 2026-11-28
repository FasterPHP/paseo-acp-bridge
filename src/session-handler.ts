// The bridge's session methods (design 7.4): `session/list`, `session/new`, `session/load`,
// `session/resume`, `session/prompt` and `session/cancel`, each Paseo agent one ACP session whose
// ID is the agent ID, and detach when the client leaves. The per-session work (subscription,
// mapping, prompt, permissions) is in src/bridged-session.ts.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  RequestError,
  type ContentBlock,
  type ListSessionsResponse,
  type SessionInfo,
} from "@agentclientprotocol/sdk";
import type { PaseoAgent } from "@getpaseo/client";
import { BridgedSession } from "./bridged-session.ts";
import { bridgeError } from "./errors.ts";
import type { PaseoConnection } from "./paseo-adapter.ts";
import type { BridgeContext, SessionHandler } from "./sessions.ts";

/** Agents per `agents.list` page, and the most pages read for one `session/list`. */
export const LIST_PAGE_LIMIT = 200;
export const LIST_MAX_PAGES = 50;

export interface SessionHandlerOptions {
  /** Entries per `timeline.refetch` page in a load (default 200; `PASEO_ACP_BRIDGE_PAGE_LIMIT`, for tests). */
  readonly pageLimit?: number;
  /** A pause between logging a send and writing it (default none; `PASEO_ACP_BRIDGE_TEST_SEND_DELAY_MS`, for tests that cut the link at that moment). */
  readonly sendDelayMs?: number;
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

interface ProviderInfo {
  readonly label?: string;
  readonly models: readonly { id: string; isDefault?: boolean }[];
}

async function providerInfo(connection: PaseoConnection, provider: string): Promise<ProviderInfo | undefined> {
  try {
    const snapshot = await connection.api.providers.snapshot();
    const entry = snapshot.entries.find((candidate) => candidate.provider === provider) as { label?: string; models?: { id: string; isDefault?: boolean }[] } | undefined;
    if (entry === undefined) return undefined;
    return { ...(entry.label ? { label: entry.label } : {}), models: entry.models ?? [] };
  } catch {
    return undefined;
  }
}

/** `_meta.paseo` of a session: the agent, the daemon, the provider and its runtime (no `agentInfo`: Paseo 0.17.5 does not keep it). */
export function sessionMeta(agent: Pick<PaseoAgent, "id" | "provider" | "status"> & { runtimeInfo?: { model?: string | null } | null }, serverId: string | null, label: string | undefined): Record<string, unknown> {
  const model = agent.runtimeInfo?.model;
  return {
    paseo: {
      agentId: agent.id,
      ...(serverId ? { serverId } : {}),
      provider: agent.provider,
      status: agent.status,
      runtime: { provider: agent.provider, ...(label ? { label } : {}), ...(model ? { model } : {}) },
    },
  };
}

function metaProvider(meta: unknown): string | undefined {
  const provider = (meta as { paseo?: { provider?: unknown } } | null | undefined)?.paseo?.provider;
  return typeof provider === "string" && provider !== "" ? provider : undefined;
}

export function createSessionHandler(options: SessionHandlerOptions = {}): SessionHandler & { readonly sessions: ReadonlyMap<string, BridgedSession> } {
  const sessions = new Map<string, BridgedSession>();
  const envLimit = Number(process.env.PASEO_ACP_BRIDGE_PAGE_LIMIT);
  const pageLimit = options.pageLimit ?? (Number.isInteger(envLimit) && envLimit > 0 ? envLimit : 200);
  const envDelay = Number(process.env.PASEO_ACP_BRIDGE_TEST_SEND_DELAY_MS);
  const sendDelayMs = options.sendDelayMs ?? (Number.isInteger(envDelay) && envDelay > 0 ? envDelay : 0);
  const labels = new Map<string, string | undefined>();

  async function labelOf(connection: PaseoConnection, provider: string): Promise<string | undefined> {
    if (!labels.has(provider)) labels.set(provider, (await providerInfo(connection, provider))?.label);
    return labels.get(provider);
  }

  function open(agentId: string, context: BridgeContext): BridgedSession {
    sessions.get(agentId)?.close();
    const connection = context.connection();
    const session = new BridgedSession({
      agentId,
      handle: connection.api.agents.ref(agentId),
      io: { client: context.client, connection: () => context.connection(), notify: context.notify, log: context.log },
      pageLimit,
      sendDelayMs,
    });
    sessions.set(agentId, session);
    return session;
  }

  async function snapshotOf(connection: PaseoConnection, agentId: string): Promise<PaseoAgent> {
    let result;
    try {
      result = await connection.api.agents.ref(agentId).refresh();
    } catch (error) {
      throw RequestError.resourceNotFound(agentId);
    }
    if (!result?.agent) throw RequestError.resourceNotFound(agentId);
    return result.agent;
  }

  async function opened(session: BridgedSession, snapshot: PaseoAgent | null, fallback: PaseoAgent, connection: PaseoConnection) {
    const agent = snapshot ?? fallback;
    return sessionMeta(agent, connection.serverId(), await labelOf(connection, agent.provider));
  }

  return {
    sessions,

    async listSessions(params, context): Promise<ListSessionsResponse> {
      const connection = context.connection();
      const agents: PaseoAgent[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const result = await connection.api.agents.list({
          filter: { includeArchived: false },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: { limit: LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        });
        for (const entry of result.entries) agents.push(entry.agent as PaseoAgent);
        if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
        cursor = result.pageInfo.nextCursor;
      }
      const wanted = params.cwd ? samePath(params.cwd) : undefined;
      const serverId = connection.serverId();
      const sessions: SessionInfo[] = [];
      for (const agent of agents) {
        if (agent.archivedAt) continue;
        if (wanted !== undefined && samePath(agent.cwd) !== wanted) continue;
        sessions.push({
          sessionId: agent.id,
          cwd: agent.cwd,
          title: agent.title ?? null,
          updatedAt: agent.updatedAt,
          _meta: sessionMeta(agent, serverId, await labelOf(connection, agent.provider)),
        });
      }
      sessions.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
      return { sessions };
    },

    async newSession(params, context) {
      const connection = context.connection();
      const provider = metaProvider(params._meta) ?? context.defaultProvider;
      if (provider === undefined) {
        const available = await connection.api.providers.listAvailable().catch(() => ({ providers: [] as { provider: string; available: boolean }[] }));
        const names = available.providers.filter((entry) => entry.available).map((entry) => entry.provider);
        throw bridgeError("no_provider", `no provider for the new session: start the bridge with --provider <id>, or give _meta.paseo.provider; available: ${names.length > 0 ? names.join(", ") : "none"}`);
      }
      let providerModel = provider;
      if (!provider.includes("/")) {
        const info = await providerInfo(connection, provider);
        const model = info?.models.find((candidate) => candidate.isDefault) ?? info?.models[0];
        providerModel = `${provider}/${model?.id ?? "default"}`;
      }
      const workspace = await connection.api.workspaces.open(params.cwd);
      const handle = await workspace.agents.create({ config: { provider: providerModel } });
      context.log.log("session/new", { agentId: handle.id, provider: providerModel });
      const session = open(handle.id, context);
      const snapshot = await session.resume();
      const fallback = handle.current() ?? (await snapshotOf(connection, handle.id));
      const meta = await opened(session, snapshot, fallback, connection);
      session.releasePending();
      return { sessionId: handle.id, _meta: meta };
    },

    async loadSession(params, context) {
      const connection = context.connection();
      const fallback = await snapshotOf(connection, params.sessionId);
      const session = open(params.sessionId, context);
      const started = Date.now();
      const snapshot = await session.load();
      context.log.log("session/load", { sessionId: params.sessionId, ms: Date.now() - started });
      const meta = await opened(session, snapshot, fallback, connection);
      session.releasePending();
      return { _meta: meta };
    },

    async resumeSession(params, context) {
      const connection = context.connection();
      const fallback = await snapshotOf(connection, params.sessionId);
      const session = open(params.sessionId, context);
      const snapshot = await session.resume();
      const meta = await opened(session, snapshot, fallback, connection);
      session.releasePending();
      return { _meta: meta };
    },

    async prompt(params, context) {
      const session = sessions.get(params.sessionId);
      if (session === undefined) throw RequestError.invalidParams({ sessionId: params.sessionId }, "the session is not open on this connection: load, resume or create it first");
      context.connection();
      return session.send(promptText(params.prompt));
    },

    async cancel(params) {
      await sessions.get(params.sessionId)?.cancel();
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
          context.log.log("session not bound again", { sessionId: session.sessionId, error: error instanceof Error ? error.message : String(error) });
        }
      }
    },

    async detach() {
      for (const session of sessions.values()) session.close();
      sessions.clear();
    },
  };
}
