// Archived sessions against a scratch daemon: opening one leaves it archived, the list says so on
// request, a prompt restores first, and `_paseo/restore` with each placement and its failures.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AcpTestClient } from "./acp-client.ts";
import { caught, spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, type ScratchDaemon, startScratchDaemon } from "./scratch-daemon.ts";
import { agentTextById } from "./session-harness.ts";

const gate = daemonTestGate();

interface Archived {
  agent: string | null;
  workspace: string | null;
  others?: number;
  restorable?: boolean;
  providerSession?: string;
}
const paseoOf = (answer: unknown) => (answer as { _meta: { paseo: { status: string; workspace?: { id: string } | null; archived?: Archived } } })._meta.paseo;

describe.skipIf(!gate.enabled)(`archived sessions against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let mobile: MobileClient;
  let client: AcpTestClient;
  let base: string;
  let folders = 0;

  beforeAll(async () => {
    base = mkdtempSync(join(process.env.PASEO_BRIDGE_TEST_BASE!, "archived-"));
    daemon = await startScratchDaemon({ fakeArgs: ["--sessions", join(base, "sessions.json")] });
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    client = spawnBridge(["--provider", "fake", "--debug"], daemon.env());
    await client.initialize();
  }, 90_000);

  afterAll(async () => {
    await client?.close();
    await mobile?.close();
    await daemon?.stop();
  }, 60_000);

  /** A workspace in a folder of its own with `count` agents, each with one finished turn. */
  async function made(count: number) {
    const cwd = join(base, `w${folders++}`);
    mkdirSync(cwd);
    const workspace = await mobile.api.workspaces.create({ source: { kind: "directory", path: cwd } });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const agent = await workspace.agents.create({ config: { provider: "fake/default" } });
      await mobile.watch(agent.id);
      await mobile.prompt(agent.id, `hello from ${i}`);
      await mobile.waitForEvent(agent.id, "turn_completed");
      ids.push(agent.id);
    }
    return { cwd, id: workspace.id, ids, archive: () => mobile.api.workspaces.archive(workspace.id, { force: true }) };
  }
  const agentOf = async (id: string) => (await mobile.api.agents.ref(id).refresh())!.agent;
  const isArchived = async (id: string) => Boolean((await agentOf(id)).archivedAt);
  const activeIn = async (cwd: string) => (await mobile.api.workspaces.list()).entries.filter((entry) => entry.workspaceDirectory === cwd).map((entry) => entry.id);
  const load = (sessionId: string, cwd: string, by = client) => by.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
  const prompt = (sessionId: string, text = "hello again") => client.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  const restore = (sessionId: string, placement?: string) => client.agent.request("_paseo/restore", { sessionId, ...(placement ? { placement } : {}) } as never) as Promise<{ othersRestored: number }>;

  test("load and resume show an archived session, with its details, and leave it archived", async () => {
    const w = await made(3);
    await w.archive();
    const loaded = paseoOf(await load(w.ids[0]!, w.cwd));
    expect(loaded.archived).toMatchObject({ agent: expect.any(String), workspace: expect.any(String), others: 2, restorable: true, providerSession: expect.any(String) });
    expect([...agentTextById(client.updates(w.ids[0]!)).values()].join("")).toContain("hello from 0");
    const resumed = paseoOf(await client.agent.request("session/resume", { sessionId: w.ids[1]!, cwd: w.cwd, mcpServers: [] }));
    expect(resumed.archived).toMatchObject({ others: 2, restorable: true });
    expect(await Promise.all(w.ids.map(isArchived))).toEqual([true, true, true]);
    expect(await activeIn(w.cwd)).toEqual([]);
  }, 60_000);

  test("the list has archived sessions only on request, with the two times alone", async () => {
    const w = await made(3);
    await mobile.api.agents.ref(w.ids[2]!).archive();
    const list = async (meta?: object) => (await client.agent.request("session/list", { cwd: w.cwd, ...(meta ? { _meta: { paseo: meta } } : {}) } as never) as { sessions: { sessionId: string }[] }).sessions;
    expect((await list()).map((s) => s.sessionId).sort()).toEqual(w.ids.slice(0, 2).sort());
    const all = await list({ includeArchived: true });
    expect(all.map((s) => s.sessionId).sort()).toEqual([...w.ids].sort());
    for (const session of all) {
      const { archived } = paseoOf(session);
      if (session.sessionId === w.ids[2]) expect(archived).toEqual({ agent: expect.any(String), workspace: null });
      else expect(archived).toBeUndefined();
    }
    await w.archive();
    expect(await list()).toEqual([]);
    for (const session of await list({ includeArchived: true })) expect(paseoOf(session).archived).toEqual({ agent: expect.any(String), workspace: expect.any(String) });
  }, 60_000);

  test("a prompt restores a session alone in its workspace into that workspace", async () => {
    const w = await made(1);
    await w.archive();
    await load(w.ids[0]!, w.cwd);
    expect((await prompt(w.ids[0]!)).stopReason).toBe("end_turn");
    expect([...agentTextById(client.updates(w.ids[0]!)).values()].join("")).toContain("hello again");
    expect(await isArchived(w.ids[0]!)).toBe(false);
    expect(await activeIn(w.cwd)).toEqual([w.id]);
  }, 60_000);

  test("a prompt to a session archived with another brings it back alone, also when archived after the load", async () => {
    const w = await made(2);
    await load(w.ids[0]!, w.cwd);
    await w.archive();
    expect((await prompt(w.ids[0]!)).stopReason).toBe("end_turn");
    const agent = await agentOf(w.ids[0]!);
    expect(agent.archivedAt ?? null).toBeNull();
    expect(agent.workspaceId).not.toBe(w.id);
    expect(await activeIn(w.cwd)).toEqual([agent.workspaceId!]);
    expect(await isArchived(w.ids[1]!)).toBe(true);
    // The Workspace option follows the session, and the session is still live for the next prompt.
    const update = client.updates(w.ids[0]!).filter((u) => u.update.sessionUpdate === "config_option_update").at(-1);
    expect(JSON.stringify(update)).toContain(agent.workspaceId!);
    // The same for the one used last.
    const last = await made(2);
    await last.archive();
    await load(last.ids[1]!, last.cwd);
    expect((await prompt(last.ids[1]!)).stopReason).toBe("end_turn");
    expect(await isArchived(last.ids[0]!)).toBe(true);
    expect(await activeIn(last.cwd)).not.toContain(last.id);
    expect((await prompt(w.ids[0]!, "and once more")).stopReason).toBe("end_turn");
    expect([...agentTextById(client.updates(w.ids[0]!)).values()].filter((text) => text.includes("and once more"))).toHaveLength(1);
  }, 60_000);

  test("only the agent archived: a prompt, and a restore whatever its placement, return it to its workspace", async () => {
    const w = await made(1);
    const id = w.ids[0]!;
    await mobile.api.agents.ref(id).archive();
    expect(paseoOf(await load(id, w.cwd)).archived).toEqual({ agent: expect.any(String), workspace: null, providerSession: expect.any(String) });
    expect((await prompt(id)).stopReason).toBe("end_turn");
    expect((await agentOf(id)).workspaceId).toBe(w.id);
    await mobile.api.agents.ref(id).archive();
    const answer = await restore(id, "new");
    expect(answer.othersRestored).toBe(0);
    expect(paseoOf(answer)).toMatchObject({ workspace: { id: w.id } });
    expect(paseoOf(answer).archived).toBeUndefined();
    expect(await isArchived(id)).toBe(false);
    expect(await activeIn(w.cwd)).toEqual([w.id]);
  }, 60_000);

  test("restore `workspace` brings back the workspace with every agent archived with it; `new` this one alone, with its history", async () => {
    const both = await made(2);
    await both.archive();
    const answer = await restore(both.ids[0]!, "workspace");
    expect(answer.othersRestored).toBe(1);
    expect(paseoOf(answer).archived).toBeUndefined();
    expect(await Promise.all(both.ids.map(isArchived))).toEqual([false, false]);
    expect(await activeIn(both.cwd)).toEqual([both.id]);

    const three = await made(3);
    await three.archive();
    expect((await restore(three.ids[1]!, "new")).othersRestored).toBe(0);
    expect(await Promise.all(three.ids.map(isArchived))).toEqual([true, false, true]);
    expect((await activeIn(three.cwd)).includes(three.id)).toBe(false);
    const fresh = spawnBridge(["--provider", "fake"], daemon.env());
    try {
      await fresh.initialize();
      expect(paseoOf(await load(three.ids[1]!, three.cwd, fresh)).archived).toBeUndefined();
      expect([...agentTextById(fresh.updates(three.ids[1]!)).values()].join("")).toContain("hello from 1");
    } finally {
      await fresh.close();
    }
  }, 60_000);

  test("without a placement: its workspace when alone in it, a new one when another was archived with it", async () => {
    const alone = await made(1);
    await alone.archive();
    await restore(alone.ids[0]!);
    expect(await activeIn(alone.cwd)).toEqual([alone.id]);
    const shared = await made(2);
    await shared.archive();
    // Two at once: the second waits and finds nothing to do.
    await Promise.all([restore(shared.ids[0]!), restore(shared.ids[0]!)]);
    expect(await activeIn(shared.cwd)).toEqual([(await agentOf(shared.ids[0]!)).workspaceId!]);
    expect(await activeIn(shared.cwd)).not.toContain(shared.id);
    expect(await isArchived(shared.ids[1]!)).toBe(true);
  }, 60_000);

  test("an agent archived before its workspace comes back with `workspace` too", async () => {
    const w = await made(2);
    await mobile.api.agents.ref(w.ids[0]!).archive();
    await w.archive();
    expect(paseoOf(await load(w.ids[0]!, w.cwd)).archived).toMatchObject({ others: 1 });
    expect(paseoOf(await load(w.ids[1]!, w.cwd)).archived).toMatchObject({ others: 0 });
    expect((await restore(w.ids[0]!, "workspace")).othersRestored).toBe(1);
    expect(await Promise.all(w.ids.map(isArchived))).toEqual([false, false]);
    expect((await agentOf(w.ids[0]!)).workspaceId).toBe(w.id);
  }, 60_000);

  test("an agent left active in an archived workspace is brought into view", async () => {
    const w = await made(2);
    await w.archive();
    await mobile.api.agents.ref(w.ids[0]!).unarchive();
    expect(paseoOf(await load(w.ids[0]!, w.cwd)).archived).toMatchObject({ agent: null, workspace: expect.any(String), others: 1 });
    await restore(w.ids[0]!);
    expect(await activeIn(w.cwd)).toEqual([(await agentOf(w.ids[0]!)).workspaceId!]);
    expect(await isArchived(w.ids[1]!)).toBe(true);
  }, 60_000);

  test("its project removed from Paseo: a prompt brings the session back in a new workspace", async () => {
    const w = await made(1);
    const { projectId } = (await mobile.api.workspaces.ref(w.id).refresh())!;
    await mobile.api.projects.remove(projectId!);
    expect(await isArchived(w.ids[0]!)).toBe(true);
    await load(w.ids[0]!, w.cwd);
    expect((await prompt(w.ids[0]!)).stopReason).toBe("end_turn");
    expect(await activeIn(w.cwd)).toEqual([(await agentOf(w.ids[0]!)).workspaceId!]);
  }, 60_000);

  test("a remote target: the same restores with the daemon's own paths, and no provider session in the details", async () => {
    const remote = spawnBridge(["--provider", "fake"], { ...daemon.env(), PASEO_ACP_BRIDGE_TEST_REMOTE: "1" });
    try {
      await remote.initialize();
      const w = await made(2);
      await w.archive();
      const { archived } = paseoOf(await load(w.ids[0]!, "/not/on/this/host", remote));
      expect(archived).toEqual({ agent: expect.any(String), workspace: expect.any(String), others: 1, restorable: true });
      const alone = (await remote.agent.request("_paseo/restore", { sessionId: w.ids[0]!, placement: "new" } as never)) as { othersRestored: number };
      expect(alone.othersRestored).toBe(0);
      expect(await activeIn(w.cwd)).toEqual([(await agentOf(w.ids[0]!)).workspaceId!]);
      expect(await isArchived(w.ids[1]!)).toBe(true);
      await remote.agent.request("_paseo/restore", { sessionId: w.ids[1]!, placement: "workspace" } as never);
      expect((await activeIn(w.cwd)).includes(w.id)).toBe(true);
      // An import by the daemon's path.
      const handle = (await agentOf(w.ids[1]!)).persistence!;
      await w.archive();
      const imported = (await remote.agent.request("_paseo/import", { provider: "fake", sessionId: handle.nativeHandle ?? handle.sessionId, cwd: w.cwd } as never)) as { sessionId: string };
      expect(imported.sessionId).toBe(w.ids[1]!);
      expect((await agentOf(w.ids[1]!)).workspaceId).not.toBe(w.id);
      expect((await activeIn(w.cwd)).includes(w.id)).toBe(false);
    } finally {
      await remote.close();
    }
  }, 60_000);

  test("not archived: nothing changes; a placement that is neither: invalid params; an unknown session: session_not_found", async () => {
    const w = await made(1);
    expect((await restore(w.ids[0]!, "new")).othersRestored).toBe(0);
    expect((await agentOf(w.ids[0]!)).workspaceId).toBe(w.id);
    expect((await caught(restore(w.ids[0]!, "elsewhere"))).code).toBe(-32602);
    expect((await caught(restore("no-such-session"))).data).toMatchObject({ paseo: { error: "session_not_found" } });
  }, 60_000);

  test("folder gone: each placement and a prompt fail with restore_failed and Paseo's reason, and the session stays archived", async () => {
    const w = await made(1);
    await w.archive();
    rmSync(w.cwd, { recursive: true });
    expect(paseoOf(await load(w.ids[0]!, w.cwd)).archived).toMatchObject({ others: 0, restorable: false });
    for (const run of [() => restore(w.ids[0]!, "workspace"), () => restore(w.ids[0]!, "new"), () => prompt(w.ids[0]!)]) {
      const error = await caught(run());
      console.log(`folder gone: ${error.message}`);
      expect(error.data).toMatchObject({ paseo: { error: "restore_failed" } });
      expect(error.message).toStartWith("Paseo could not restore the session: ");
      expect(await isArchived(w.ids[0]!)).toBe(true);
      expect(await activeIn(w.cwd)).toEqual([]);
    }
  }, 60_000);
});
