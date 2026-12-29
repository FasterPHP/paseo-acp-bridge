// Archived sessions: what `_meta.paseo.archived` says of an agent, and bringing one back
// (`_paseo/restore`, and before a prompt).
//
// Paseo archives agents and workspaces. Archiving a workspace archives its agents with it, and
// restoring it brings back every one of those. A prompt unarchives only the agent, which would leave
// it running in an archived workspace, out of sight. One session can come back alone: importing the
// provider session of an archived agent restores that agent, under its own ID and with its history,
// into the workspace the import names.
import { bridgeError } from "./errors.ts";
import type { DebugLog } from "./log.ts";
import type { PaseoAgentSnapshot, PaseoArchivedWorkspaceInfo, PaseoConnection } from "./paseo-adapter.ts";

/** Where a restored session goes: its archived workspace (with the others archived with it), or a new one, alone. */
export type RestorePlacement = "workspace" | "new";
export const RESTORE_PLACEMENTS: readonly RestorePlacement[] = ["workspace", "new"];

/** `_meta.paseo.archived`: the archive times, null for the one that is not archived. */
export interface ArchivedTimes {
  readonly agent: string | null;
  readonly workspace: string | null;
}

/** `archived` of an opened session: what restoring its workspace would do, and the harness's own session ID. */
export interface ArchivedDetails extends ArchivedTimes {
  readonly others?: number;
  readonly restorable?: boolean;
  readonly providerSession?: string;
}

/** The parts of an agent that say whether and how it is archived. */
export type ArchivableAgent = Pick<PaseoAgentSnapshot, "id" | "provider" | "cwd" | "status"> & {
  readonly archivedAt?: string | null | undefined;
  readonly workspaceId?: string | null | undefined;
  readonly persistence?: { readonly nativeHandle?: string | undefined; readonly sessionId?: string | undefined } | null | undefined;
};

export function archivedTimes(agent: ArchivableAgent, workspace: PaseoArchivedWorkspaceInfo | null): ArchivedTimes | undefined {
  if (!agent.archivedAt && workspace === null) return undefined;
  return { agent: agent.archivedAt ?? null, workspace: workspace?.archivedAt ?? null };
}

/** The harness's own ID of an agent's session. */
export function providerSessionOf(agent: ArchivableAgent): string | undefined {
  return agent.persistence?.nativeHandle || agent.persistence?.sessionId || undefined;
}

export function archivedWorkspaceOf(connection: PaseoConnection, agent: ArchivableAgent): Promise<PaseoArchivedWorkspaceInfo | null> {
  return agent.workspaceId ? connection.archivedWorkspace(agent.workspaceId) : Promise.resolve(null);
}

/** The other sessions restoring the workspace would bring back. */
async function othersOf(connection: PaseoConnection, agent: ArchivableAgent, workspace: PaseoArchivedWorkspaceInfo): Promise<string[]> {
  return (await connection.agentsArchivedWith(workspace)).filter((id) => id !== agent.id);
}

/** `archived` for a load or resume; undefined when neither the agent nor its workspace is archived. */
export async function archivedDetails(connection: PaseoConnection, agent: ArchivableAgent, remote: boolean): Promise<ArchivedDetails | undefined> {
  const workspace = await archivedWorkspaceOf(connection, agent);
  const times = archivedTimes(agent, workspace);
  if (times === undefined) return undefined;
  const providerSession = remote ? undefined : providerSessionOf(agent);
  const [others, restorable] = workspace === null ? [] : await Promise.all([othersOf(connection, agent, workspace), connection.canRestoreWorkspace(workspace.id)]);
  return {
    ...times,
    ...(others !== undefined ? { others: others.length, restorable: restorable === true } : {}),
    ...(providerSession !== undefined ? { providerSession } : {}),
  };
}

export interface RestoreInput {
  readonly placement?: RestorePlacement;
  readonly target: string;
  readonly log: DebugLog;
}

function reasonOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Failed to import agent:\s*/i, "");
}

/**
 * Leaves an archived agent active in an active workspace. Answers how many other sessions came back
 * with it, or null when nothing was archived. Without a placement the original workspace is used
 * only when no other session would come back with it.
 */
export async function restoreAgent(connection: PaseoConnection, agent: ArchivableAgent, input: RestoreInput): Promise<{ readonly othersRestored: number } | null> {
  const workspace = await archivedWorkspaceOf(connection, agent);
  if (archivedTimes(agent, workspace) === undefined) return null;
  const failed = (reason: string) => bridgeError("restore_failed", `Paseo could not restore the session: ${reason}`, input.target);
  const handle = connection.api.agents.ref(agent.id);
  const session = providerSessionOf(agent);
  const bringBack = async (placement: { workspaceId: string } | { newWorkspace: true }) => {
    if (session === undefined) throw new Error("its harness gave it no session ID to restore from");
    await connection.importAgent({ provider: agent.provider, sessionId: session, cwd: agent.cwd, ...placement });
  };
  /** Back into the workspace it is in, which is active. */
  const inPlace = async (workspaceId: string | null | undefined) => {
    if (!workspaceId || session === undefined) return handle.unarchive();
    try {
      await bringBack({ workspaceId });
    } catch (error) {
      // An agent made in a folder below its workspace's: Paseo joins an import only to a workspace of the same folder.
      if (!/cwd does not match/i.test(reasonOf(error))) throw error;
      await handle.unarchive();
    }
  };
  try {
    if (workspace === null) {
      // Neither active nor among the archived ones: its project was removed, and only a new workspace is left.
      const gone = agent.workspaceId ? (await connection.api.workspaces.ref(agent.workspaceId).refresh()) === null : false;
      if (gone) await bringBack({ newWorkspace: true });
      else await inPlace(agent.workspaceId);
      return { othersRestored: 0 };
    }
    const others = await othersOf(connection, agent, workspace);
    const placement = input.placement ?? (others.length === 0 && (await connection.canRestoreWorkspace(workspace.id)) ? "workspace" : "new");
    if (placement === "new") {
      if (!agent.archivedAt) {
        // Active in an archived workspace (a prompt from another client): Paseo imports only an archived agent.
        if (agent.status === "running") throw new Error("a turn is running in it");
        await handle.archive();
      }
      await bringBack({ newWorkspace: true });
      return { othersRestored: 0 };
    }
    await connection.restoreWorkspace(workspace.id);
    // Archived before its workspace: the workspace came back without it.
    const after = (await handle.refresh())?.agent;
    if (after?.archivedAt) {
      try {
        await inPlace(workspace.id);
      } catch (error) {
        // As it was: the session archived, and its workspace with it.
        await connection.api.workspaces.archive(workspace.id, { force: true }).catch((again: unknown) => input.log.log("workspace not archived again", { workspaceId: workspace.id, error: reasonOf(again) }));
        throw error;
      }
    }
    const states = await Promise.all(others.map((id) => connection.api.agents.ref(id).refresh().catch(() => null)));
    return { othersRestored: states.filter((state) => state?.agent && !state.agent.archivedAt).length };
  } catch (error) {
    throw failed(reasonOf(error));
  }
}
