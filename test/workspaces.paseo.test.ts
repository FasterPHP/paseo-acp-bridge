// Workspaces against a scratch daemon: local and remote targets, a workspace per new session (never
// a worktree), `_paseo/workspaces/list` and its live updates, the Workspace config option (new
// workspace, joining one, `--workspaces`), `--workspace` as a folder, the remote session list, and
// the directories the daemon cannot open. The scratch daemon is on this machine; the remote rules are
// tested with the bridge's test hook PASEO_ACP_BRIDGE_TEST_REMOTE=1, which classifies the target as
// remote (there is no second machine in the sandbox, and no honest non-loopback name for 127.0.0.1;
// the classification of real addresses is unit-tested in test/workspaces.test.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();
const REMOTE = { PASEO_ACP_BRIDGE_TEST_REMOTE: "1" };
const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};
const isRoot = process.getuid?.() === 0;

type Select = SessionConfigOption & { currentValue: string; options: { value: string; name: string; description?: string }[] };
const workspaceOption = (options: readonly SessionConfigOption[] | null | undefined) => (options ?? []).find((o) => o.id === "workspace") as Select | undefined;

describe.skipIf(!gate.enabled)(`workspaces${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let mobile: MobileClient;
  let base: string;
  let appDir: string;
  let libDir: string;
  let app: { id: string };
  let lib: { id: string };
  const clients: AcpTestClient[] = [];

  const dir = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  async function ready(args: string[] = ["--provider", "fake"], env: Record<string, string | undefined> = {}): Promise<AcpTestClient> {
    const client = spawnBridge([...args, "--debug"], { ...daemon.env(), ...env });
    clients.push(client);
    await client.initialize();
    return client;
  }

  const agentIds = async () => (await mobile.api.agents.list({ filter: { includeArchived: true } })).entries.map((e) => e.agent.id).sort();
  const target = () => `127.0.0.1:${daemon.port}`;

  beforeAll(async () => {
    base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "ws-"));
    daemon = await startScratchDaemon();
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    appDir = dir("srv/app");
    libDir = dir("srv/lib");
    app = await mobile.api.workspaces.open({ cwd: appDir });
    lib = await mobile.api.workspaces.open({ cwd: libDir });
  }, 120_000);

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await mobile?.close();
    await daemon?.stop();
  }, 60_000);

  describe("Local and remote targets", () => {
    test("Local by default: a scratch home, no workspace chosen: the agent's cwd is the client's", async () => {
      const cwd = dir("local");
      const client = await ready();
      const init = await client.initialize();
      expect((init.agentCapabilities?._meta as any).paseo.daemon.remote).toBe(false);
      expect((init.agentCapabilities?._meta as any).paseo.extensions).toEqual(expect.arrayContaining(["workspaces"]));
      const { sessionId, configOptions } = await client.agent.request("session/new", { cwd, mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe("new");
      expect(workspaceOption(configOptions)?.options[0]).toEqual({ value: "new", name: `New workspace in ${cwd}` });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      expect((await mobile.api.agents.ref(sessionId).refresh())!.agent.cwd).toBe(cwd);
    }, 60_000);

    test("Loopback host: --host 127.0.0.1:<port> is local and uses the client's cwd", async () => {
      const cwd = dir("loopback");
      const client = await ready(["--provider", "fake", "--host", daemon.listen], { PASEO_HOME: undefined, PASEO_PASSWORD: undefined });
      const init = await client.initialize();
      expect((init.agentCapabilities?._meta as any).paseo.daemon.remote).toBe(false);
      const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      expect((await mobile.api.agents.ref(sessionId).refresh())!.agent.cwd).toBe(cwd);
    }, 60_000);
  });

  test("Remote without a workspace: the first prompt fails with workspace_required naming the target and both ways, and creates nothing", async () => {
    const client = await ready(["--provider", "fake"], REMOTE);
    const init = await client.initialize();
    expect((init.agentCapabilities?._meta as any).paseo.daemon.remote).toBe(true);
    const before = await agentIds();
    const { sessionId, configOptions } = await client.agent.request("session/new", { cwd: "/home/m/elsewhere", mcpServers: [] });
    expect(workspaceOption(configOptions)?.options[0]).toEqual({ value: "", name: "No workspace chosen" });
    expect(workspaceOption(configOptions)?.currentValue).toBe("");
    const error = await caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }));
    expect(error.code).toBe(-32603);
    expect(error.data).toEqual({ paseo: { error: "workspace_required", target: target() } });
    expect(error.message).toBe(`Paseo at ${target()} is on another machine; choose a workspace for this session (the Workspace option, or \`--workspace <name>\` in the bridge's arguments)`);
    expect(await agentIds()).toEqual(before);
  }, 60_000);

  describe("Workspaces list method", () => {
    test("Two workspaces: app and lib with their IDs, names and host paths", async () => {
      const client = await ready();
      const answer = (await client.agent.request("_paseo/workspaces/list", {})) as { workspaces: { id: string; name: string; title?: string; path: string }[] };
      expect(answer.workspaces).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: app.id, name: "app", path: appDir, project: expect.objectContaining({ root: appDir, name: expect.any(String), id: expect.any(String) }) }),
          expect.objectContaining({ id: lib.id, name: "lib", path: libDir, project: expect.objectContaining({ root: libDir }) }),
        ]),
      );
      const entry = answer.workspaces.find((w) => w.id === app.id) as any;
      expect(Object.keys(entry).sort()).toEqual(["activityAt", "id", "kind", "name", "path", "project", "status"]);
      expect(typeof entry.kind).toBe("string");
      expect(typeof entry.status).toBe("string");
      expect(entry.project.name.length).toBeGreaterThan(0);
    }, 60_000);

    test("Live update: after a list, another Paseo client adding a workspace reaches the client as _paseo/workspaces_changed", async () => {
      const client = await ready();
      await client.agent.request("_paseo/workspaces/list", {});
      const added = await mobile.api.workspaces.open({ cwd: dir("added") });
      const notice = await client.waitFor(
        () => client.notifications("_paseo/workspaces_changed").map((n) => n.params as any).find((p) => p.workspace?.id === added.id),
        15_000,
        "_paseo/workspaces_changed",
      );
      expect(notice).toMatchObject({ kind: "upsert", workspace: { id: added.id, name: "added", path: join(base, "added"), project: { root: join(base, "added") } } });
      // Once per change, though the daemon sends the upsert more than once.
      await Bun.sleep(500);
      expect(client.notifications("_paseo/workspaces_changed").filter((n) => (n.params as any).workspace?.id === added.id)).toHaveLength(1);
      await mobile.api.workspaces.archive(added.id);
      await client.waitFor(() => client.notifications("_paseo/workspaces_changed").find((n) => (n.params as any).kind === "remove" && (n.params as any).id === added.id), 15_000, "the remove");
      // A client that never listed gets none.
      const quiet = await ready();
      await mobile.api.workspaces.open({ cwd: dir("added-quietly") });
      await Bun.sleep(1000);
      expect(quiet.notifications("_paseo/workspaces_changed")).toEqual([]);
    }, 60_000);
  });

  describe("Workspace config option", () => {
    test("Chosen before the first prompt: Workspace lib, then a prompt, creates the agent in lib with lib's path as cwd", async () => {
      const client = await ready(["--provider", "fake"], REMOTE);
      const { sessionId, configOptions } = await client.agent.request("session/new", { cwd: "/home/m/client-only", mcpServers: [] });
      const option = workspaceOption(configOptions)!;
      expect(option.options).toEqual(expect.arrayContaining([{ value: app.id, name: "app", description: appDir }, { value: lib.id, name: "lib", description: libDir }]));
      const set = await client.agent.request("session/set_config_option", { sessionId, configId: "workspace", value: lib.id });
      expect(workspaceOption(set.configOptions)?.currentValue).toBe(lib.id);
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.workspaceId).toBe(lib.id);
      expect(agent.cwd).toBe(libDir);
    }, 60_000);

    test("A new session offers a new workspace in the client's folder first (the default), then that folder's workspaces to join", async () => {
      const client = await ready();
      const { configOptions, _meta } = await client.agent.request("session/new", { cwd: appDir, mcpServers: [] });
      const option = workspaceOption(configOptions)!;
      expect(option.currentValue).toBe("new");
      expect(option.options[0]).toEqual({ value: "new", name: `New workspace in ${appDir}` });
      const joinable = option.options.slice(1);
      expect(joinable).toEqual(expect.arrayContaining([{ value: app.id, name: "app", description: appDir }]));
      for (const entry of joinable) expect((entry as { description?: string }).description).toBe(appDir);
      expect((_meta as any).paseo.workspace).toBeUndefined();
    }, 60_000);

    test("Two new sessions in one folder give two workspaces, each its own, and no worktree", async () => {
      const folder = dir("per-chat");
      const before = (await mobile.api.workspaces.list()).entries.filter((w) => w.workspaceDirectory === folder).length;
      const client = await ready();
      const ids: string[] = [];
      for (const text of ["first chat", "second chat"]) {
        const { sessionId } = await client.agent.request("session/new", { cwd: folder, mcpServers: [] });
        await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        ids.push(sessionId);
      }
      const agents = await Promise.all(ids.map(async (id) => (await mobile.api.agents.ref(id).refresh())!.agent));
      expect(agents[0]!.workspaceId).not.toBe(agents[1]!.workspaceId);
      for (const agent of agents) expect(agent.cwd).toBe(folder);
      const after = (await mobile.api.workspaces.list()).entries.filter((w) => w.workspaceDirectory === folder);
      expect(before).toBe(0);
      expect(after.map((w) => w.id).sort()).toEqual(agents.map((a) => a.workspaceId!).sort());
    }, 60_000);

    test("No worktree in a git repository: sessions there make workspaces, and `git worktree list` and the branches are unchanged", async () => {
      const repo = dir("repo");
      git(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "a.txt"), "a\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      const before = { worktrees: git(repo, "worktree", "list"), branches: git(repo, "branch", "--list") };
      const client = await ready();
      const ids: string[] = [];
      for (const text of ["in the repo", "again in the repo"]) {
        const { sessionId } = await client.agent.request("session/new", { cwd: repo, mcpServers: [] });
        await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        ids.push(sessionId);
      }
      await Bun.sleep(1500);
      expect({ worktrees: git(repo, "worktree", "list"), branches: git(repo, "branch", "--list") }).toEqual(before);
      const agents = await Promise.all(ids.map(async (id) => (await mobile.api.agents.ref(id).refresh())!.agent));
      for (const agent of agents) expect(agent.cwd).toBe(repo);
      expect(agents[0]!.workspaceId).not.toBe(agents[1]!.workspaceId);
    }, 60_000);

    test("Joining an existing workspace makes the agent a tab of it, and no new workspace", async () => {
      const client = await ready();
      const count = async () => (await mobile.api.workspaces.list()).entries.filter((w) => w.workspaceDirectory === appDir).length;
      const before = await count();
      const { sessionId } = await client.agent.request("session/new", { cwd: appDir, mcpServers: [] });
      const set = await client.agent.request("session/set_config_option", { sessionId, configId: "workspace", value: app.id });
      expect(workspaceOption(set.configOptions)?.currentValue).toBe(app.id);
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "a tab" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.workspaceId).toBe(app.id);
      expect(agent.cwd).toBe(appDir);
      expect(await count()).toBe(before);
    }, 60_000);

    test("--workspaces: by default a local session lists only the workspaces of its folder; --workspaces all lists every workspace on the daemon", async () => {
      const folderOnly = await ready();
      const narrow = workspaceOption((await folderOnly.agent.request("session/new", { cwd: appDir, mcpServers: [] })).configOptions)!;
      expect(narrow.options.some((o) => o.value === lib.id)).toBe(false);
      const every = await ready(["--provider", "fake", "--workspaces", "all"]);
      const wide = workspaceOption((await every.agent.request("session/new", { cwd: appDir, mcpServers: [] })).configOptions)!;
      expect(wide.currentValue).toBe("new");
      expect(wide.options).toEqual(expect.arrayContaining([{ value: lib.id, name: "lib", description: libDir }, { value: app.id, name: "app", description: appDir }]));
      expect(wide.options.length).toBeGreaterThan(narrow.options.length);
      const bad = await caught(Promise.resolve().then(() => ready(["--provider", "fake", "--workspaces", "some"])));
      expect(bad).toBeDefined();
    }, 60_000);

    test("Remote: every workspace to join, a new-workspace entry for each distinct path, and nothing selected", async () => {
      const client = await ready(["--provider", "fake"], REMOTE);
      const option = workspaceOption((await client.agent.request("session/new", { cwd: "/home/m/client-only", mcpServers: [] })).configOptions)!;
      expect(option.currentValue).toBe("");
      const values = option.options.map((o) => o.value);
      expect(values).toEqual(expect.arrayContaining([`new:${appDir}`, `new:${libDir}`, app.id, lib.id]));
      expect(values.filter((v) => v === `new:${appDir}`)).toHaveLength(1);
      expect(option.options.find((o) => o.value === `new:${libDir}`)?.name).toBe(`New workspace in ${libDir}`);
    }, 60_000);

    test("Remote: a git worktree's project root is offered as a new workspace, and choosing it creates the agent there", async () => {
      const repo = dir("proj/repo");
      git(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "f.txt"), "x");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      const wtDir = join(base, "proj", "repo-wt");
      git(repo, "worktree", "add", "-q", "-b", "wt", wtDir);
      const wt = await mobile.api.workspaces.open({ cwd: wtDir });
      const client = await ready(["--provider", "fake"], REMOTE);
      const list = (await client.agent.request("_paseo/workspaces/list", {})) as { workspaces: { id: string; path: string; project: { root: string } }[] };
      const listed = list.workspaces.find((w) => w.id === wt.id)!;
      expect(listed.path).toBe(wtDir);
      const root = listed.project.root;
      const { sessionId, configOptions } = await client.agent.request("session/new", { cwd: "/home/m/client-only", mcpServers: [] });
      const option = workspaceOption(configOptions)!;
      expect(option.options.find((o) => o.value === `new:${root}`)?.name).toBe(`New workspace in ${root}`);
      expect(option.options.find((o) => o.value === `new:${wtDir}`)).toBeDefined();
      await client.agent.request("session/set_config_option", { sessionId, configId: "workspace", value: `new:${root}` });
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "project root" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.cwd).toBe(root);
    }, 60_000);

    test("Remote: choosing a new workspace in a folder creates a workspace of its own there", async () => {
      const client = await ready(["--provider", "fake"], REMOTE);
      const { sessionId } = await client.agent.request("session/new", { cwd: "/home/m/client-only", mcpServers: [] });
      const set = await client.agent.request("session/set_config_option", { sessionId, configId: "workspace", value: `new:${libDir}` });
      expect(workspaceOption(set.configOptions)?.currentValue).toBe(`new:${libDir}`);
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "remote new" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.cwd).toBe(libDir);
      expect(agent.workspaceId).not.toBe(lib.id);
    }, 60_000);

    test("Every config_option_update after the first prompt carries the Workspace option, ending with the created workspace's ID", async () => {
      for (const remote of [true, false]) {
        const client = await ready(["--provider", "fake"], remote ? REMOTE : {});
        const cwd = dir(remote ? "keeps-remote" : "keeps-local");
        const { sessionId } = await client.agent.request("session/new", { cwd, mcpServers: [] });
        if (remote) await client.agent.request("session/set_config_option", { sessionId, configId: "workspace", value: `new:${libDir}` });
        await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "keep the workspace" }] });
        const created = (await mobile.api.agents.ref(sessionId).refresh())!.agent.workspaceId!;
        await client.waitFor(
          () => client.updates(sessionId).flatMap((n) => (n.update.sessionUpdate === "config_option_update" ? [n.update.configOptions] : [])).find((list) => workspaceOption(list)?.currentValue === created),
          15_000,
          "the update with the created workspace's ID",
        );
        const lists = client.updates(sessionId).flatMap((n) => (n.update.sessionUpdate === "config_option_update" ? [n.update.configOptions] : []));
        expect(lists.length).toBeGreaterThan(0);
        for (const list of lists) expect(workspaceOption(list)).toBeDefined();
        expect(workspaceOption(lists.at(-1))?.currentValue).toBe(created);
        expect(workspaceOption(lists.at(-1))?.options).toHaveLength(1);
      }
    }, 90_000);

    test("Not offered after creation: a loaded session reports its workspace and offers no other value, and refuses a change", async () => {
      const agentId = await mobile.create(libDir, "fake/fake-fast", "in lib");
      const agentWorkspace = (await mobile.api.agents.ref(agentId).refresh())!.agent.workspaceId!;
      const client = await ready();
      const loaded = await client.agent.request("session/load", { sessionId: agentId, cwd: libDir, mcpServers: [] });
      const option = workspaceOption(loaded.configOptions)!;
      expect(option.currentValue).toBe(agentWorkspace);
      expect(option.options).toHaveLength(1);
      expect(option.options[0]).toMatchObject({ value: agentWorkspace, description: libDir });
      const error = await caught(client.agent.request("session/set_config_option", { sessionId: agentId, configId: "workspace", value: app.id }));
      expect(error.data).toMatchObject({ paseo: { error: "config_rejected" } });
    }, 60_000);
  });

  describe("Workspace on the command line", () => {
    test("A folder by name: --workspace app against a remote target gives each new session a new workspace in app's folder", async () => {
      const client = await ready(["--provider", "fake", "--workspace", "app"], REMOTE);
      const made: string[] = [];
      for (const text of ["one", "two"]) {
        const { sessionId, configOptions } = await client.agent.request("session/new", { cwd: "/home/m/client-only", mcpServers: [] });
        expect(workspaceOption(configOptions)?.currentValue).toBe(`new:${appDir}`);
        await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
        expect(agent.cwd).toBe(appDir);
        expect(agent.workspaceId).not.toBe(app.id);
        made.push(agent.workspaceId!);
      }
      expect(made[0]).not.toBe(made[1]);
    }, 60_000);

    test("The client's folder first: --workspace app on a local target, a session whose cwd is another folder gets a new workspace there", async () => {
      const folder = dir("srv/elsewhere");
      const client = await ready(["--provider", "fake", "--workspace", "app"]);
      const { sessionId, configOptions } = await client.agent.request("session/new", { cwd: folder, mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe("new");
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      expect((await mobile.api.agents.ref(sessionId).refresh())!.agent.cwd).toBe(folder);
    }, 60_000);

    test("A local cwd the bridge cannot read takes --workspace's folder", async () => {
      const client = await ready(["--provider", "fake", "--workspace", "app"]);
      const { sessionId, configOptions } = await client.agent.request("session/new", { cwd: "/home/m/not-on-this-machine", mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe(`new:${appDir}`);
      await client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.cwd).toBe(appDir);
      expect(agent.workspaceId).not.toBe(app.id);
    }, 60_000);

    test("by host path: --workspace <lib's path>", async () => {
      const client = await ready(["--provider", "fake", "--workspace", libDir], REMOTE);
      const { configOptions } = await client.agent.request("session/new", { cwd: "/home/m/client-only", mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe(`new:${libDir}`);
    }, 60_000);

    test("Unknown: --workspace nope fails the first prompt with workspace_unavailable naming nope and the workspaces", async () => {
      const client = await ready(["--provider", "fake", "--workspace", "nope"], REMOTE);
      const before = await agentIds();
      const { sessionId } = await client.agent.request("session/new", { cwd: "/home/m/client-only", mcpServers: [] });
      const error = await caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }));
      expect(error.data).toEqual({ paseo: { error: "workspace_unavailable", target: target() } });
      expect(error.message).toContain("nope");
      expect(error.message).toContain(`app (${appDir})`);
      expect(error.message).toContain(`lib (${libDir})`);
      expect(await agentIds()).toEqual(before);
    }, 60_000);
  });

  test("Remote list: on a remote target session/list is not filtered by the client's cwd; with --workspace it lists that workspace's sessions", async () => {
    const inApp = await mobile.create(appDir, "fake/fake-fast", "remote list app");
    const inLib = await mobile.create(libDir, "fake/fake-fast", "remote list lib");
    const client = await ready(["--provider", "fake"], REMOTE);
    const listed = await client.agent.request("session/list", { cwd: "/home/m/app" });
    const ids = listed.sessions.map((s) => s.sessionId);
    expect(ids).toEqual(expect.arrayContaining([inApp, inLib]));
    const scoped = await ready(["--provider", "fake", "--workspace", "app"], REMOTE);
    const inWorkspace = await scoped.agent.request("session/list", { cwd: "/home/m/app" });
    const scopedIds = inWorkspace.sessions.map((s) => s.sessionId);
    expect(scopedIds).toContain(inApp);
    expect(scopedIds).not.toContain(inLib);
    for (const session of inWorkspace.sessions) expect(session.cwd).toBe(appDir);
  }, 60_000);

  describe("Directories the daemon cannot open", () => {
    test("Missing directory: the first prompt fails with workspace_unavailable naming the path and Paseo's reason, and nothing is created", async () => {
      const missing = join(base, "does-not-exist");
      const client = await ready();
      const before = await agentIds();
      const { sessionId } = await client.agent.request("session/new", { cwd: missing, mcpServers: [] });
      const error = await caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }));
      expect(error.data).toEqual({ paseo: { error: "workspace_unavailable", target: target() } });
      expect(error.message).toBe(`Paseo at ${target()} cannot open ${missing}: Working directory does not exist or is not a directory: ${missing}`);
      expect(await agentIds()).toEqual(before);
      expect((await mobile.api.workspaces.list()).entries.some((w) => w.workspaceDirectory === missing)).toBe(false);
    }, 60_000);

    test.skipIf(isRoot)("not permitted: an unreadable directory fails the first prompt with workspace_unavailable, and no agent or workspace is made", async () => {
      const locked = dir("locked");
      chmodSync(locked, 0o000);
      try {
        const client = await ready();
        const before = await agentIds();
        const { sessionId } = await client.agent.request("session/new", { cwd: locked, mcpServers: [] });
        const error = await caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }));
        expect(error.data).toEqual({ paseo: { error: "workspace_unavailable", target: target() } });
        expect(error.message).toBe(`Paseo at ${target()} cannot open ${locked}: permission denied`);
        expect(await agentIds()).toEqual(before);
        expect((await mobile.api.workspaces.list()).entries.some((w) => w.workspaceDirectory === locked)).toBe(false);
      } finally {
        chmodSync(locked, 0o755);
      }
    }, 60_000);

    test.skipIf(isRoot)("not permitted through a workspace: the provider cannot start there, the message hides the binary's path", async () => {
      const locked = dir("locked-ws");
      await mobile.api.workspaces.open({ cwd: locked });
      chmodSync(locked, 0o000);
      try {
        const client = await ready(["--provider", "fake", "--workspace", "locked-ws"], REMOTE);
        const before = await agentIds();
        const { sessionId } = await client.agent.request("session/new", { cwd: dir("elsewhere"), mcpServers: [] });
        const error = await caught(client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }));
        expect(error.data).toEqual({ paseo: { error: "workspace_unavailable", target: target() } });
        expect(error.message).toBe(`Paseo at ${target()} could not create the session in ${locked}: the provider could not be started there (EACCES)`);
        expect(await agentIds()).toEqual(before);
      } finally {
        chmodSync(locked, 0o755);
      }
    }, 60_000);
  });
});
