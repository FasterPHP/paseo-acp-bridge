// Workspaces against a scratch daemon: local and remote targets, `_paseo/workspaces/list` and its
// live updates, the Workspace config option, `--workspace`, the remote session list, and the
// directories the daemon cannot open. The scratch daemon is on this machine; the remote rules are
// tested with the bridge's test hook PASEO_ACP_BRIDGE_TEST_REMOTE=1, which classifies the target as
// remote (there is no second machine in the sandbox, and no honest non-loopback name for 127.0.0.1;
// the classification of real addresses is unit-tested in test/workspaces.test.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();
const REMOTE = { PASEO_ACP_BRIDGE_TEST_REMOTE: "1" };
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
      const { sessionId, configOptions } = await client.connection.newSession({ cwd, mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe("");
      await client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
      expect((await mobile.api.agents.ref(sessionId).refresh())!.agent.cwd).toBe(cwd);
    }, 60_000);

    test("Loopback host: --host 127.0.0.1:<port> is local and uses the client's cwd", async () => {
      const cwd = dir("loopback");
      const client = await ready(["--provider", "fake", "--host", daemon.listen], { PASEO_HOME: undefined, PASEO_PASSWORD: undefined });
      const init = await client.initialize();
      expect((init.agentCapabilities?._meta as any).paseo.daemon.remote).toBe(false);
      const { sessionId } = await client.connection.newSession({ cwd, mcpServers: [] });
      await client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
      expect((await mobile.api.agents.ref(sessionId).refresh())!.agent.cwd).toBe(cwd);
    }, 60_000);
  });

  test("Remote without a workspace: the first prompt fails with workspace_required naming the target and both ways, and creates nothing", async () => {
    const client = await ready(["--provider", "fake"], REMOTE);
    const init = await client.initialize();
    expect((init.agentCapabilities?._meta as any).paseo.daemon.remote).toBe(true);
    const before = await agentIds();
    const { sessionId, configOptions } = await client.connection.newSession({ cwd: "/home/m/elsewhere", mcpServers: [] });
    expect(workspaceOption(configOptions)?.options[0]).toEqual({ value: "", name: "No workspace chosen" });
    const error = await caught(client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }));
    expect(error.code).toBe(-32603);
    expect(error.data).toEqual({ paseo: { error: "workspace_required", target: target() } });
    expect(error.message).toBe(`Paseo at ${target()} is on another machine; choose a workspace for this session (the Workspace option, or \`--workspace <name>\` in the bridge's arguments)`);
    expect(await agentIds()).toEqual(before);
  }, 60_000);

  describe("Workspaces list method", () => {
    test("Two workspaces: app and lib with their IDs, names and host paths", async () => {
      const client = await ready();
      const answer = (await client.connection.extMethod("_paseo/workspaces/list", {})) as { workspaces: { id: string; name: string; title?: string; path: string }[] };
      expect(answer.workspaces).toEqual(expect.arrayContaining([{ id: app.id, name: "app", path: appDir }, { id: lib.id, name: "lib", path: libDir }]));
    }, 60_000);

    test("Live update: after a list, another Paseo client adding a workspace reaches the client as _paseo/workspaces_changed", async () => {
      const client = await ready();
      await client.connection.extMethod("_paseo/workspaces/list", {});
      const added = await mobile.api.workspaces.open({ cwd: dir("added") });
      const notice = await client.waitFor(
        () => client.notifications("_paseo/workspaces_changed").map((n) => n.params as any).find((p) => p.workspace?.id === added.id),
        15_000,
        "_paseo/workspaces_changed",
      );
      expect(notice).toEqual({ kind: "upsert", workspace: { id: added.id, name: "added", path: join(base, "added") } });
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
      const { sessionId, configOptions } = await client.connection.newSession({ cwd: "/home/m/client-only", mcpServers: [] });
      const option = workspaceOption(configOptions)!;
      expect(option.options).toEqual(expect.arrayContaining([{ value: app.id, name: "app", description: appDir }, { value: lib.id, name: "lib", description: libDir }]));
      const set = await client.connection.setSessionConfigOption({ sessionId, configId: "workspace", value: lib.id });
      expect(workspaceOption(set.configOptions)?.currentValue).toBe(lib.id);
      await client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.workspaceId).toBe(lib.id);
      expect(agent.cwd).toBe(libDir);
    }, 60_000);

    test("the workspace of the client's cwd is selected on a new session", async () => {
      const client = await ready();
      const { configOptions, _meta } = await client.connection.newSession({ cwd: appDir, mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe(app.id);
      expect((_meta as any).paseo.workspace).toEqual({ id: app.id, name: "app" });
    }, 60_000);

    test("Not offered after creation: a loaded session reports its workspace and offers no other value, and refuses a change", async () => {
      const agentId = await mobile.create(libDir, "fake/fake-fast", "in lib");
      const agentWorkspace = (await mobile.api.agents.ref(agentId).refresh())!.agent.workspaceId!;
      const client = await ready();
      const loaded = await client.connection.loadSession({ sessionId: agentId, cwd: libDir, mcpServers: [] });
      const option = workspaceOption(loaded.configOptions)!;
      expect(option.currentValue).toBe(agentWorkspace);
      expect(option.options).toHaveLength(1);
      expect(option.options[0]).toMatchObject({ value: agentWorkspace, description: libDir });
      const error = await caught(client.connection.setSessionConfigOption({ sessionId: agentId, configId: "workspace", value: app.id }));
      expect(error.data).toMatchObject({ paseo: { error: "config_rejected" } });
    }, 60_000);
  });

  describe("Workspace on the command line", () => {
    test("By name: --workspace app against a remote target creates the agent in app", async () => {
      const client = await ready(["--provider", "fake", "--workspace", "app"], REMOTE);
      const { sessionId, configOptions } = await client.connection.newSession({ cwd: "/home/m/client-only", mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe(app.id);
      await client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.workspaceId).toBe(app.id);
      expect(agent.cwd).toBe(appDir);
    }, 60_000);

    test("The client's folder first: --workspace app on a local target, a new session whose cwd is lib's path creates the agent in lib", async () => {
      const client = await ready(["--provider", "fake", "--workspace", "app"]);
      const { sessionId, configOptions } = await client.connection.newSession({ cwd: libDir, mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe(lib.id);
      await client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.workspaceId).toBe(lib.id);
      expect(agent.cwd).toBe(libDir);
    }, 60_000);

    test("A local cwd that is no workspace takes --workspace's: --workspace app, cwd elsewhere, the agent is created in app", async () => {
      const client = await ready(["--provider", "fake", "--workspace", "app"]);
      const { sessionId, configOptions } = await client.connection.newSession({ cwd: dir("srv/elsewhere"), mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe(app.id);
      await client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
      const agent = (await mobile.api.agents.ref(sessionId).refresh())!.agent;
      expect(agent.workspaceId).toBe(app.id);
      expect(agent.cwd).toBe(appDir);
    }, 60_000);

    test("by host path: --workspace <lib's path>", async () => {
      const client = await ready(["--provider", "fake", "--workspace", libDir], REMOTE);
      const { configOptions } = await client.connection.newSession({ cwd: "/home/m/client-only", mcpServers: [] });
      expect(workspaceOption(configOptions)?.currentValue).toBe(lib.id);
    }, 60_000);

    test("Unknown: --workspace nope fails the first prompt with workspace_unavailable naming nope and the workspaces", async () => {
      const client = await ready(["--provider", "fake", "--workspace", "nope"], REMOTE);
      const before = await agentIds();
      const { sessionId } = await client.connection.newSession({ cwd: "/home/m/client-only", mcpServers: [] });
      const error = await caught(client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }));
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
    const listed = await client.connection.listSessions({ cwd: "/home/m/app" });
    const ids = listed.sessions.map((s) => s.sessionId);
    expect(ids).toEqual(expect.arrayContaining([inApp, inLib]));
    const scoped = await ready(["--provider", "fake", "--workspace", "app"], REMOTE);
    const inWorkspace = await scoped.connection.listSessions({ cwd: "/home/m/app" });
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
      const { sessionId } = await client.connection.newSession({ cwd: missing, mcpServers: [] });
      const error = await caught(client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }));
      expect(error.data).toEqual({ paseo: { error: "workspace_unavailable", target: target() } });
      expect(error.message).toBe(`Paseo at ${target()} cannot open ${missing}: Directory not found: ${missing}`);
      expect(await agentIds()).toEqual(before);
      expect((await mobile.api.workspaces.list()).entries.some((w) => w.workspaceDirectory === missing)).toBe(false);
    }, 60_000);

    test.skipIf(isRoot)("not permitted: an unreadable directory fails the first prompt with workspace_unavailable, and no agent or workspace is made", async () => {
      const locked = dir("locked");
      chmodSync(locked, 0o000);
      try {
        const client = await ready();
        const before = await agentIds();
        const { sessionId } = await client.connection.newSession({ cwd: locked, mcpServers: [] });
        const error = await caught(client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }));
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
        const client = await ready(["--provider", "fake", "--workspace", "locked-ws"]);
        const before = await agentIds();
        const { sessionId } = await client.connection.newSession({ cwd: dir("elsewhere"), mcpServers: [] });
        const error = await caught(client.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }));
        expect(error.data).toEqual({ paseo: { error: "workspace_unavailable", target: target() } });
        expect(error.message).toBe(`Paseo at ${target()} could not create the session in ${locked} (the workspace locked-ws): the provider could not be started there (EACCES)`);
        expect(await agentIds()).toEqual(before);
      } finally {
        chmodSync(locked, 0o755);
      }
    }, 60_000);
  });
});
