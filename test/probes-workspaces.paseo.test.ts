// Probes of the daemon's workspaces, recorded as assertions so a Paseo update that changes an
// outcome fails here first: the errors for a missing or unreadable directory at workspace open
// and at agent creation (and what each leaves behind), the workspace descriptor's fields (which is
// the host path), and the live updates a listing client receives when another client adds a
// workspace.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type PaseoConnection } from "../src/paseo-adapter.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();
const isRoot = process.getuid?.() === 0;

async function outcome(promise: Promise<unknown>): Promise<{ resolved: true } | { rejected: string }> {
  try {
    await promise;
    return { resolved: true };
  } catch (error) {
    return { rejected: error instanceof Error ? error.message : String(error) };
  }
}

async function until<T>(check: () => T | undefined | Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(50);
  }
}

describe.skipIf(!gate.enabled)(`probes: workspaces${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let lister: PaseoConnection;
  let other: PaseoConnection;
  let root: string;

  const workspacesAt = async (directory: string) => (await lister.api.workspaces.list()).entries.filter((workspace) => workspace.workspaceDirectory === directory);
  const agentsAt = async (directory: string) => (await lister.api.agents.list({ filter: { includeArchived: true } })).entries.filter((entry) => entry.agent.cwd === directory);

  beforeAll(async () => {
    daemon = await startScratchDaemon();
    const localCredential = () => readFileSync(join(daemon.home, "local-credential"), "utf8").trim();
    lister = await connect({ endpoint: daemon.listen, localCredential });
    other = await connect({ endpoint: daemon.listen, localCredential });
    root = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "probe-ws-"));
  }, 90_000);

  afterAll(async () => {
    await lister?.close();
    await other?.close();
    await daemon?.stop();
  }, 60_000);

  test("P5 workspace open of a missing directory or a file: 'Directory not found', nothing left", async () => {
    const missing = join(root, "missing");
    const file = join(root, "a-file");
    writeFileSync(file, "x");
    expect(await outcome(other.api.workspaces.open({ cwd: missing }))).toEqual({ rejected: `Directory not found: ${missing}` });
    expect(await outcome(other.api.workspaces.open({ cwd: file }))).toEqual({ rejected: `Directory not found: ${file}` });
    expect(await workspacesAt(missing)).toEqual([]);
    expect(await workspacesAt(file)).toEqual([]);
  }, 30_000);

  test("P5 agent creation in a missing directory: refused before anything is made", async () => {
    const missing = join(root, "missing-agent");
    expect(await outcome(other.api.agents.create({ cwd: missing, config: { provider: "fake/default" }, prompt: "never" }))).toEqual({
      rejected: `Working directory does not exist or is not a directory: ${missing}`,
    });
    expect(await workspacesAt(missing)).toEqual([]);
    expect(await agentsAt(missing)).toEqual([]);
  }, 30_000);

  test.skipIf(isRoot)("P5 an unreadable directory: workspace open succeeds; agent creation fails at the provider's spawn, leaving a workspace when created by cwd and none through the workspace", async () => {
    const locked = join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(await outcome(other.api.workspaces.open({ cwd: locked }))).toEqual({ resolved: true });
      expect(await workspacesAt(locked)).toHaveLength(1);
      const created = await outcome(other.api.agents.create({ cwd: locked, config: { provider: "fake/default" }, prompt: "locked prompt" }));
      expect("rejected" in created && created.rejected).toMatch(/^Error: spawn \S+ EACCES$/);
      expect(await agentsAt(locked)).toEqual([]);
      // The failed creation still made a second workspace for the directory, titled by the prompt.
      const left = await workspacesAt(locked);
      expect(left).toHaveLength(2);
      expect(left.map((workspace) => workspace.title ?? null).sort()).toEqual(["locked prompt", null].sort() as any);

      // The same through the opened workspace: the same refusal, and no new workspace.
      const opened = left.find((workspace) => (workspace.title ?? null) === null)!;
      const inWorkspace = await outcome(other.api.workspaces.ref(opened.id).agents.create({ config: { provider: "fake/default" }, prompt: "locked again" }));
      const after = await workspacesAt(locked);
      expect(after).toHaveLength(2);
      expect(after.find((workspace) => workspace.id === opened.id)!.title ?? null).toBeNull();
      expect("rejected" in inWorkspace && inWorkspace.rejected).toMatch(/^Error: spawn \S+ EACCES$/);
      expect(await agentsAt(locked)).toEqual([]);
    } finally {
      chmodSync(locked, 0o755);
    }
  }, 30_000);

  test("P5 descriptor: workspaceDirectory and projectRootPath are both the opened directory, also inside a git repository", async () => {
    const repo = join(root, "repo");
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    const workspace = await other.api.workspaces.open({ cwd: sub });
    const descriptor = workspace.current()!;
    expect({
      projectRootPath: descriptor.projectRootPath,
      workspaceDirectory: descriptor.workspaceDirectory,
      name: descriptor.name,
      title: descriptor.title,
      projectDisplayName: descriptor.projectDisplayName,
      projectKind: descriptor.projectKind,
      workspaceKind: descriptor.workspaceKind,
      worktreeRoot: (descriptor as any).project?.checkout?.worktreeRoot,
    }).toEqual({
      projectRootPath: sub,
      workspaceDirectory: sub,
      name: "app",
      title: null,
      projectDisplayName: "app",
      projectKind: "git",
      workspaceKind: "local_checkout",
      worktreeRoot: repo,
    });
    expect(workspace.directory).toBe(sub);
    expect(workspace.id).toMatch(/^wks_/);
    expect(descriptor.projectId).toMatch(/^prj_/);
    for (const key of ["id", "name", "title", "projectDisplayName", "projectRootPath", "workspaceDirectory", "projectKind", "workspaceKind", "status"]) {
      expect(Object.keys(descriptor)).toContain(key);
    }

    const plainDir = join(root, "plain");
    mkdirSync(plainDir);
    const plain = (await other.api.workspaces.open({ cwd: plainDir })).current()!;
    expect({ projectRootPath: plain.projectRootPath, workspaceDirectory: plain.workspaceDirectory, projectKind: plain.projectKind, workspaceKind: plain.workspaceKind }).toEqual({
      projectRootPath: plainDir,
      workspaceDirectory: plainDir,
      projectKind: "non_git",
      workspaceKind: "directory",
    });
  }, 30_000);

  test("P5 opening the same directory again returns the same workspace; agents.create by cwd makes another one", async () => {
    const dir = join(root, "again");
    mkdirSync(dir);
    const first = await other.api.workspaces.open({ cwd: dir });
    const second = await other.api.workspaces.open({ cwd: dir });
    expect(second.id).toBe(first.id);
    const byCwd = await other.api.agents.create({ cwd: dir, config: { provider: "fake/default" } });
    const agent = (await byCwd.refresh())!.agent;
    expect(agent.workspaceId).not.toBe(first.id);
    const inWorkspace = await first.agents.create({ config: { provider: "fake/default" } });
    expect((await inWorkspace.refresh())!.agent.workspaceId).toBe(first.id);
    expect(await workspacesAt(dir)).toHaveLength(2);
  }, 30_000);

  test("P5 a listing client with subscribe sees another client's new workspace as workspace_update upserts, and its archive as a remove", async () => {
    const listed = await lister.api.workspaces.list({ subscribe: {} });
    expect(typeof listed.subscriptionId).toBe("string");
    const owned: { type: string; kind?: string; id?: string }[] = [];
    const local: { kind: string; id?: string; directory?: string }[] = [];
    const stopOwned = listed.subscription.subscribe({
      snapshot: () => undefined,
      update: (message: any) => owned.push({ type: message.type, kind: message.payload?.kind, id: message.payload?.workspace?.id ?? message.payload?.id }),
    });
    const stopLocal = lister.api.workspaces.subscribe((update: any) => local.push({ kind: update.kind, id: update.workspace?.id ?? update.id, directory: update.workspace?.workspaceDirectory }));
    try {
      const dir = join(root, "added-by-other");
      mkdirSync(dir);
      const added = await other.api.workspaces.open({ cwd: dir });
      const ownedSeen = await until(() => owned.find((entry) => entry.id === added.id));
      expect(ownedSeen).toEqual({ type: "workspace_update", kind: "upsert", id: added.id });
      const localSeen = await until(() => local.find((entry) => entry.id === added.id));
      expect(localSeen).toEqual({ kind: "upsert", id: added.id, directory: dir });

      const archived = await other.api.workspaces.archive(added.id);
      expect(archived.error).toBeNull();
      // Archiving it reaches the listing client as a remove.
      const removed = await until(() => local.find((entry) => entry.id === added.id && entry.kind === "remove"));
      expect(removed).toEqual({ kind: "remove", id: added.id, directory: undefined });
      expect(await until(() => owned.find((entry) => entry.id === added.id && entry.kind === "remove"))).toEqual({ type: "workspace_update", kind: "remove", id: added.id });
    } finally {
      stopOwned();
      stopLocal();
      await listed.subscription.release();
    }
  }, 30_000);
});
