// An import, shared by the `import` command and `_paseo/import`: run the open-session check, refuse
// an open session, and have Paseo import the session through the adapter. Confirmation is the
// caller's: the command asks on its terminal (through `confirm`), the method never asks.
//
// The import calls no `providers.*` method: Paseo's provider discovery opens an empty provider
// session of its own, and the import needs no discovery.
import { bridgeError } from "../errors.ts";
import type { PaseoConnection } from "../paseo-adapter.ts";
import { importableOf, notImportableMessage } from "./handover.ts";
import { ambiguousWorkspaceMessage, listAllWorkspaces, matchWorkspaces, unknownWorkspaceMessage, workspaceLabel } from "../workspaces.ts";
import { checkOpenSession, type CheckContext, type OpenCheck } from "./check.ts";

export interface ImportRequest {
  readonly provider: string;
  readonly sessionId: string;
  readonly cwd: string;
  /** Where the agent goes: absent for the folder's existing workspace, else a new one in `cwd` or the workspace with this ID. */
  readonly workspace?: ImportWorkspace;
}

export type ImportWorkspace = { readonly kind: "new" } | { readonly kind: "join"; readonly id: string };

/**
 * The workspace a `--workspace` value names (a name, title or host path, matched as the bridge's
 * own `--workspace` option does). Throws `workspace_unavailable` when it names none or several, or
 * one that is not at `cwd`.
 */
export async function resolveWorkspace(connection: PaseoConnection, value: string, target: string, cwd: string): Promise<ImportWorkspace> {
  let workspaces;
  try {
    workspaces = await listAllWorkspaces(connection.api);
  } catch (error) {
    throw bridgeError("workspace_unavailable", `Paseo at ${target} could not list its workspaces: ${reasonOf(error)}`, target);
  }
  const matches = matchWorkspaces(workspaces, value);
  if (matches.length === 0) throw bridgeError("workspace_unavailable", unknownWorkspaceMessage(target, value, workspaces), target);
  if (matches.length > 1) throw bridgeError("workspace_unavailable", ambiguousWorkspaceMessage(target, value, matches), target);
  const workspace = matches[0]!;
  // Paseo refuses a workspace of another folder ("Import cwd does not match workspace"), so say so before it comes to that.
  if (workspace.path.replace(/[\\/]+$/, "") !== cwd.replace(/[\\/]+$/, "")) {
    throw bridgeError(
      "workspace_unavailable",
      `Workspace ${workspaceLabel(workspace)} is at ${workspace.path}, but the session's directory is ${cwd}; Paseo joins an import only to a workspace of the session's own directory. Use --new-workspace, or a workspace at ${cwd}`,
      target,
    );
  }
  return { kind: "join", id: workspace.id };
}

/** What an import answers: the new Paseo session's ID and what the check said (never `open`). */
export interface ImportResult {
  readonly sessionId: string;
  readonly check: Exclude<OpenCheck, { state: "open" }>;
}

/** The import was not carried out because the caller's confirmation was declined. */
export class ImportDeclined extends Error {
  override readonly name = "ImportDeclined";
}

export interface ImportOptions {
  /** The daemon's target as messages write it. */
  readonly target: string;
  readonly context?: CheckContext;
  /** Asked after the check, before anything is sent to Paseo; false declines. Absent: no question. */
  readonly confirm?: (check: Exclude<OpenCheck, { state: "open" }>) => Promise<boolean>;
}

/** The refusal for an open session. */
export function sessionOpenMessage(sessionId: string, check: Extract<OpenCheck, { state: "open" }>): string {
  return `Session ${sessionId} is open in ${check.program} (pid ${check.pid}, cwd ${check.cwd}); stop it there first`;
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^Failed to import agent:\s*/i, "");
}

export async function importSession(connection: PaseoConnection, request: ImportRequest, options: ImportOptions): Promise<ImportResult> {
  const importable = importableOf(request.provider);
  if (!importable.importable) throw bridgeError("import_failed", notImportableMessage(request.provider, importable.alternative), options.target);
  const check = await checkOpenSession(request.provider, request.sessionId, options.context);
  if (check.state === "open") throw bridgeError("session_open", sessionOpenMessage(request.sessionId, check), options.target);
  if (options.confirm && !(await options.confirm(check))) throw new ImportDeclined("The import was declined");
  let workspaceId: string | undefined;
  if (request.workspace?.kind === "join") workspaceId = request.workspace.id;
  if (request.workspace?.kind === "new") {
    // `workspaces.create` with a directory source always makes a fresh workspace, where the import's `cwd` alone joins the folder's existing one.
    try {
      workspaceId = (await connection.api.workspaces.create({ source: { kind: "directory", path: request.cwd } })).id;
    } catch (error) {
      throw bridgeError("workspace_unavailable", `Paseo at ${options.target} could not create a workspace in ${request.cwd}: ${reasonOf(error)}`, options.target);
    }
  }
  try {
    const agent = await connection.importAgent({ provider: request.provider, sessionId: request.sessionId, cwd: request.cwd, ...(workspaceId !== undefined ? { workspaceId } : {}) });
    return { sessionId: agent.id, check };
  } catch (error) {
    const reason = reasonOf(error);
    if (/already imported/i.test(reason)) {
      throw bridgeError("already_imported", `Session ${request.sessionId} is already imported into Paseo at ${options.target} (${reason})`, options.target);
    }
    throw bridgeError("import_failed", `Paseo could not import session ${request.sessionId} as ${request.provider}: ${reason}`, options.target);
  }
}
