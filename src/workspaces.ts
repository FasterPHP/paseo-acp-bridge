// Workspaces (phase 2b D6): whether the target is local or remote, the daemon's workspaces as the
// bridge gives them to clients, and the choice of a workspace by name or host path.
//
// - Local: a home target, or a host whose address is loopback (`localhost`, `127.0.0.0/8`, `::1`)
//   or a Unix socket or Windows pipe. A new session then uses the client's `cwd` unchanged unless a
//   workspace is chosen. Anything else (another machine's address, SSH) is remote: a new session
//   needs a workspace. Paths are never translated; they are the daemon host's.
// - A workspace's host path is its `workspaceDirectory` (probe P5: also `projectRootPath` in every
//   case observed, including a subdirectory of a git repository), falling back to
//   `projectRootPath` when the daemon leaves the first out.
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { PaseoWorkspace } from "@getpaseo/client";
import { parseHost } from "./paseo-adapter.ts";
import type { Target } from "./target.ts";

type Env = Record<string, string | undefined>;

/** A test hook: `1` makes any target remote, so the remote rules can be tested against a scratch daemon. */
export const TEST_REMOTE_ENV = "PASEO_ACP_BRIDGE_TEST_REMOTE";

function loopbackHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (bare === "localhost" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") return true;
  return /^127(\.\d{1,3}){3}$/.test(bare);
}

/** Whether an endpoint as written (`host:port`, `tcp://...`, `unix://...`, a path) is on this machine. */
export function localEndpoint(endpoint: string): boolean {
  const text = endpoint.trim();
  if (text.startsWith("unix://") || text.startsWith("pipe://") || text.startsWith("/") || text.startsWith("\\\\.\\pipe\\")) return true;
  if (/^\d+$/.test(text)) return true;
  let hostPort = text;
  if (/^[a-z]+:\/\//i.test(text)) {
    if (!/^(tcp|ws|wss|http|https):\/\//i.test(text)) return false;
    try {
      return loopbackHost(new URL(text.replace(/^tcp:/i, "http:")).hostname);
    } catch {
      return false;
    }
  }
  const index = hostPort.lastIndexOf(":");
  if (index <= 0) return false;
  hostPort = hostPort.slice(0, index);
  return loopbackHost(hostPort);
}

/** Whether the target is on another machine. */
export function isRemoteTarget(target: Target, env: Env = process.env): boolean {
  if (env[TEST_REMOTE_ENV] === "1") return true;
  if (target.kind === "home") return false;
  let parsed;
  try {
    parsed = parseHost(target.host);
  } catch {
    return true;
  }
  if (parsed.kind === "ssh") return true;
  return !localEndpoint(parsed.description);
}

/** A workspace as the bridge gives it to clients. */
export interface WorkspaceEntry {
  readonly id: string;
  readonly name: string;
  readonly title?: string;
  /** The host path. */
  readonly path: string;
  /** Paseo's `workspaceKind` (`directory`, `worktree`, `checkout`, `local_checkout`), null when the daemon gives none. */
  readonly kind: string | null;
  readonly status: string | null;
  /** The last activity, as Paseo gives it. */
  readonly activityAt: string | null;
  /** The workspace's project: its custom name when set, else its display name, and its root path. */
  readonly project: { readonly id: string | null; readonly name: string; readonly root: string };
}

/** The descriptor fields the bridge reads (`workspaceDirectory` is optional in the protocol's schema). */
export type WorkspaceDescriptor = Pick<PaseoWorkspace, "id" | "name" | "projectRootPath"> & {
  readonly title?: string | null;
  readonly workspaceDirectory?: string;
  readonly workspaceKind?: string | null;
  readonly status?: string | null;
  readonly activityAt?: string | null;
  readonly projectId?: string | null;
  readonly projectDisplayName?: string | null;
  readonly projectCustomName?: string | null;
};

export function workspaceEntry(workspace: WorkspaceDescriptor): WorkspaceEntry {
  // `projectRootPath` is null for a workspace without a project (Paseo 0.22), which the daemon hides
  // from a client that does not say it knows them, as this one does not.
  const path = workspace.workspaceDirectory ?? workspace.projectRootPath ?? "";
  const root = workspace.projectRootPath ?? path;
  return {
    id: workspace.id,
    name: workspace.name,
    ...(workspace.title ? { title: workspace.title } : {}),
    path,
    kind: workspace.workspaceKind ?? null,
    status: workspace.status ?? null,
    activityAt: workspace.activityAt ?? null,
    project: {
      id: workspace.projectId ?? null,
      name: workspace.projectCustomName || workspace.projectDisplayName || basename(root),
      root,
    },
  };
}

function basename(path: string): string {
  const parts = stripSlash(path).split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function stripSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/** The workspace `value` names: by name first, then by title, then by host path. */
export function matchWorkspace(workspaces: readonly WorkspaceEntry[], value: string): WorkspaceEntry | undefined {
  return (
    workspaces.find((workspace) => workspace.name === value) ??
    workspaces.find((workspace) => workspace.title === value) ??
    workspaces.find((workspace) => stripSlash(workspace.path) === stripSlash(value))
  );
}

/**
 * The workspaces `value` names at the first kind of match that finds any (name, then title, then
 * host path), so a caller can tell an ambiguous name from an unknown one.
 */
export function matchWorkspaces(workspaces: readonly WorkspaceEntry[], value: string): WorkspaceEntry[] {
  const tiers = [
    (workspace: WorkspaceEntry) => workspace.name === value,
    (workspace: WorkspaceEntry) => workspace.title === value,
    (workspace: WorkspaceEntry) => stripSlash(workspace.path) === stripSlash(value),
  ];
  for (const tier of tiers) {
    const found = workspaces.filter(tier);
    if (found.length > 0) return found;
  }
  return [];
}

/** The page of the daemon's workspace list the bridge reads. */
interface WorkspaceLister {
  list(options: { sort: { key: "name"; direction: "asc" }[]; page: { limit: number; cursor?: string } }): Promise<{ entries: readonly WorkspaceDescriptor[]; pageInfo: unknown }>;
}

/** Every workspace the daemon has, page by page. */
export async function listAllWorkspaces(api: { workspaces: WorkspaceLister }, onEntry?: (entry: WorkspaceEntry) => void): Promise<WorkspaceEntry[]> {
  const out: WorkspaceEntry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await api.workspaces.list({ sort: [{ key: "name", direction: "asc" }], page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const workspace of result.entries) {
      const entry = workspaceEntry(workspace);
      out.push(entry);
      onEntry?.(entry);
    }
    const info = result.pageInfo as { hasMore?: boolean; nextCursor?: string | null };
    if (!info.hasMore || !info.nextCursor) break;
    cursor = info.nextCursor;
  }
  return out;
}

/** What a workspace is called to the user: its title (Paseo names a chat's workspace after the chat), else its name. */
export function workspaceLabel(workspace: WorkspaceEntry): string {
  return workspace.title ?? workspace.name;
}

/** The workspace whose host path is `path`, if one is. */
export function workspaceAt(workspaces: readonly WorkspaceEntry[], path: string): WorkspaceEntry | undefined {
  return workspaces.find((workspace) => stripSlash(workspace.path) === stripSlash(path));
}

/** Which existing workspaces the `Workspace` option offers to join: `--workspaces`. */
export type WorkspaceScope = "all" | "folder";

/** A "new workspace in this folder" entry of the `Workspace` option. */
export interface NewFolder {
  /** `new` (the client's folder, locally) or `new:<path>`. */
  readonly value: string;
  readonly path: string;
}

/** The entries of a new session's `Workspace` option, and what is selected. */
export interface WorkspacePlan {
  readonly newFolders: readonly NewFolder[];
  /** Existing workspaces to join as a tab. */
  readonly joinable: readonly WorkspaceEntry[];
  /** The selected value: a `NewFolder` value, a workspace ID, or "" for none (remote only). */
  readonly selected: string;
  /** Why the first prompt must fail while the plan's own default stands (a `--workspace` that names nothing). */
  readonly cliProblem: string | null;
}

export interface PlanInput {
  /** The client's `cwd`. */
  readonly cwd: string;
  readonly remote: boolean;
  /** Locally: whether the bridge can read the client's `cwd`. */
  readonly cwdUsable: boolean;
  /** Every workspace the daemon has. */
  readonly workspaces: readonly WorkspaceEntry[];
  /** `--workspace`. */
  readonly named: string | undefined;
  /** `--workspaces`. */
  readonly scope: WorkspaceScope;
  readonly target: string;
}

/**
 * Where a new session goes, and the `Workspace` option's entries (Marcus, 29 November 2026).
 *
 * `--workspace` names a folder (by a workspace's name, title or path; its path is used) and every
 * new session gets a new workspace there. Locally the client's `cwd` always wins, and the folder
 * `--workspace` names serves only when the bridge cannot read the client's `cwd` (a client in a
 * container, say). On a remote target `--workspace` serves every new session, and is then the one
 * folder offered; with none, one `new:<path>` entry per distinct workspace path and project root path is offered and
 * nothing is selected, since a client's path means nothing there.
 */
export function planWorkspaces(input: PlanInput): WorkspacePlan {
  const folder = input.named === undefined ? undefined : matchWorkspace(input.workspaces, input.named)?.path;
  const unknown = input.named !== undefined && folder === undefined ? unknownWorkspaceMessage(input.target, input.named, input.workspaces) : null;
  const here = (path: string) => (workspace: WorkspaceEntry) => stripSlash(workspace.path) === stripSlash(path);
  if (!input.remote) {
    const newFolders: NewFolder[] = [{ value: "new", path: input.cwd }];
    const fallback = !input.cwdUsable && folder !== undefined;
    if (fallback) newFolders.push({ value: `new:${folder}`, path: folder });
    const scopePath = fallback ? folder : input.cwd;
    return {
      newFolders,
      joinable: input.scope === "all" ? input.workspaces : input.workspaces.filter(here(scopePath)),
      selected: fallback ? `new:${folder}` : "new",
      cliProblem: !input.cwdUsable ? unknown : null,
    };
  }
  if (folder !== undefined) return { newFolders: [{ value: `new:${folder}`, path: folder }], joinable: input.workspaces, selected: `new:${folder}`, cliProblem: null };
  const paths = [...new Set(input.workspaces.flatMap((workspace) => [workspace.path, workspace.project.root]))];
  return { newFolders: paths.map((path) => ({ value: `new:${path}`, path })), joinable: input.workspaces, selected: "", cliProblem: unknown };
}

/** What the `Workspace` option lists. */
export interface WorkspaceChoice {
  readonly newFolders: readonly NewFolder[];
  readonly choices: readonly WorkspaceEntry[];
  readonly selected: string;
  /** The label of "no workspace" ("" as value), when it is a choice (remote). */
  readonly none?: string;
}

export function workspaceOptionOf(choice: WorkspaceChoice): SessionConfigOption {
  return {
    id: "workspace",
    name: "Workspace",
    type: "select",
    currentValue: choice.selected,
    options: [
      ...(choice.none !== undefined ? [{ value: "", name: choice.none }] : []),
      ...choice.newFolders.map((folder) => ({ value: folder.value, name: `New workspace in ${folder.path}` })),
      ...choice.choices.map((workspace) => ({ value: workspace.id, name: workspaceLabel(workspace), description: workspace.path })),
    ],
  };
}

/** The message of `workspace_required`. */
export function workspaceRequiredMessage(target: string): string {
  return `Paseo at ${target} is on another machine; choose a workspace for this session (the Workspace option, or \`--workspace <name>\` in the bridge's arguments)`;
}

/** The message of `workspace_unavailable` for a `--workspace` value that names no workspace. */
export function unknownWorkspaceMessage(target: string, value: string, workspaces: readonly WorkspaceEntry[]): string {
  const known = workspaces.length === 0 ? "none" : workspaces.map((workspace) => `${workspace.name} (${workspace.path})`).join(", ");
  return `Paseo at ${target} has no workspace named or titled ${value}, or at that path; its workspaces: ${known}`;
}

/** The message of `workspace_unavailable` for a `--workspace` value that names more than one workspace. */
export function ambiguousWorkspaceMessage(target: string, value: string, matches: readonly WorkspaceEntry[]): string {
  return `Paseo at ${target} has more than one workspace named, titled or at ${value}: ${matches.map((workspace) => `${workspace.name} (${workspace.path}, ${workspace.id})`).join(", ")}; use a title or a host path that matches only one`;
}
