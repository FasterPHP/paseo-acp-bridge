// The timeline mapping against real Paseo 0.17.5 data (test/fixtures/paseo/, recorded by
// fixtures.paseo.test.ts): golden ACP output for each scenario, live and loaded, and the
// requirements of bridge-sessions and protocol-paseo-extensions it serves.
//
// The golden files are test/fixtures/acp/<scenario>.json; after a deliberate mapping change,
// write them again with PASEO_BRIDGE_WRITE_GOLDEN=1 bun test test/timeline.test.ts and read the diff.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { TimelineBackfill, TimelineCursor } from "../src/timeline-sync.ts";
import {
  OUTPUT_TAIL_LINES,
  TimelineMapper,
  outputTail,
  planEntries,
  toolContent,
  toolKind,
  updatesOf,
  usageUpdate,
  type MappedOutput,
  type PaseoTimelinePage,
} from "../src/timeline.ts";

const PASEO = join(import.meta.dir, "fixtures", "paseo");
const GOLDEN = join(import.meta.dir, "fixtures", "acp");

interface Fixture {
  scenario: string;
  agentId: string;
  ownMessageIds: string[];
  live: PaseoAgentTimelineEvent[];
  refetch: PaseoTimelinePage;
  pages: PaseoTimelinePage[];
  pendingPermissions?: unknown[];
}

export function loadFixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(PASEO, `${name}.json`), "utf8")) as Fixture;
}

const SCENARIOS = ["three-turns", "usage", "fail", "cancel", "deny"];

/** The bridge's live view: its own message IDs registered (as before each send), every event mapped in order. */
function mapLive(fixture: Fixture): MappedOutput[] {
  const mapper = new TimelineMapper({ sessionId: fixture.agentId });
  for (const id of fixture.ownMessageIds) mapper.addOwnMessage(id);
  const out: MappedOutput[] = [];
  for (const message of fixture.live) out.push(...mapper.stream(message));
  out.push(...mapper.flush());
  return out;
}

/** A load: the history replayed from the refetch. */
function mapLoad(fixture: Fixture): MappedOutput[] {
  const mapper = new TimelineMapper({ sessionId: fixture.agentId, ownMessageIds: fixture.ownMessageIds });
  return mapper.page(fixture.refetch, "history");
}

/** Message text per ACP message ID, joined in order of arrival. */
function textByMessage(outputs: readonly MappedOutput[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of updatesOf(outputs)) {
    const u = n.update;
    if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk" || u.sessionUpdate === "user_message_chunk") {
      if (u.content.type === "text") out[`${u.sessionUpdate}:${u.messageId}`] = (out[`${u.sessionUpdate}:${u.messageId}`] ?? "") + u.content.text;
    }
  }
  return out;
}

describe("golden ACP output from recorded Paseo data", () => {
  for (const scenario of SCENARIOS) {
    test(scenario, () => {
      const fixture = loadFixture(scenario);
      const golden = { live: mapLive(fixture), load: mapLoad(fixture) };
      const path = join(GOLDEN, `${scenario}.json`);
      if (process.env.PASEO_BRIDGE_WRITE_GOLDEN === "1" || !existsSync(path)) {
        mkdirSync(GOLDEN, { recursive: true });
        writeFileSync(path, `${JSON.stringify(golden, null, 2)}\n`);
      }
      expect(golden).toEqual(JSON.parse(readFileSync(path, "utf8")));
    });
  }
});

describe("Timeline items as ACP updates", () => {
  test("own message not echoed; a foreign message shown as user_message_chunk", () => {
    const live = mapLive(loadFixture("three-turns"));
    const users = updatesOf(live).filter((n) => n.update.sessionUpdate === "user_message_chunk");
    expect(users.map((n) => (n.update as { messageId?: string }).messageId)).toEqual(["other-2"]);
    expect((users[0]!.update as { content: { text: string } }).content.text).toBe("please use tools");
  });

  test("a load replays every user message, the bridge's own included", () => {
    const load = mapLoad(loadFixture("three-turns"));
    const users = updatesOf(load).filter((n) => n.update.sessionUpdate === "user_message_chunk");
    expect(users.map((n) => (n.update as { messageId?: string }).messageId)).toEqual(["own-1", "other-2", "own-3"]);
  });

  test("every update names the session", () => {
    for (const scenario of SCENARIOS) {
      const fixture = loadFixture(scenario);
      for (const n of updatesOf([...mapLive(fixture), ...mapLoad(fixture)])) expect(n.sessionId).toBe(fixture.agentId);
    }
  });

  test("live and loaded messages agree, per message ID, apart from the own user messages", () => {
    for (const scenario of SCENARIOS) {
      const fixture = loadFixture(scenario);
      const load = textByMessage(mapLoad(fixture));
      for (const id of fixture.ownMessageIds) delete load[`user_message_chunk:${id}`];
      expect(textByMessage(mapLive(fixture))).toEqual(load);
    }
  });

  test("reasoning chunks of one run share a message ID, live and loaded", () => {
    const fixture = loadFixture("usage");
    const thoughts = updatesOf(mapLive(fixture)).filter((n) => n.update.sessionUpdate === "agent_thought_chunk");
    expect(thoughts).toHaveLength(2);
    const ids = new Set(thoughts.map((n) => (n.update as { messageId?: string }).messageId));
    expect(ids.size).toBe(1);
    const loaded = updatesOf(mapLoad(fixture)).filter((n) => n.update.sessionUpdate === "agent_thought_chunk");
    expect(loaded).toHaveLength(1);
    expect((loaded[0]!.update as { messageId?: string }).messageId).toBe([...ids][0]);
  });

  test("tool calls: tool_call on first sighting, tool_call_update after, with mapped kinds and statuses", () => {
    const live = updatesOf(mapLive(loadFixture("three-turns"))).map((n) => n.update).filter((u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update");
    expect(live.map((u) => [u.sessionUpdate, (u as { toolCallId: string }).toolCallId, (u as { kind?: string }).kind, (u as { status?: string }).status])).toEqual([
      ["tool_call", "t2-read", "read", "completed"],
      ["tool_call", "t2-edit", "edit", "completed"],
      ["tool_call", "t2-execute", "execute", "failed"],
      ["tool_call", "t3-permission", "edit", "in_progress"],
      ["tool_call_update", "t3-permission", "edit", "completed"],
    ]);
  });

  test("an edit carries a diff", () => {
    const edit = updatesOf(mapLoad(loadFixture("three-turns"))).map((n) => n.update).find((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "t2-edit");
    expect(edit).toMatchObject({ content: [{ type: "diff", path: "<cwd>/README.md", oldText: "# Example\n", newText: "# Example\n\nMore.\n" }], locations: [{ path: "<cwd>/README.md" }] });
  });

  test("todos become a plan with the step in progress (Paseo 0.22.2); Paseo keeps no priority", () => {
    const plan = updatesOf(mapLive(loadFixture("three-turns"))).map((n) => n.update).find((u) => u.sessionUpdate === "plan");
    expect(plan).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Read the file", priority: "medium", status: "completed" },
        { content: "Edit the file", priority: "medium", status: "completed" },
        { content: "Run the check", priority: "medium", status: "in_progress" },
      ],
    });
    expect(planEntries([{ text: "x", completed: false, status: "in_progress" }])[0]!.status).toBe("in_progress");
  });

  test("error and notification items as agent text marked in _meta.paseo.kind", () => {
    const mapper = new TimelineMapper({ sessionId: "s" });
    const at = { epoch: "e", seq: 7 };
    expect(updatesOf(mapper.item({ type: "error", message: "boom" }, at, "live"))[0]!.update).toEqual({
      sessionUpdate: "agent_message_chunk",
      messageId: "error-e-7",
      content: { type: "text", text: "boom" },
      _meta: { paseo: { kind: "error" } },
    });
    expect(updatesOf(mapper.item({ type: "notification", level: "warning", message: "careful" }, at, "live"))[0]!.update).toMatchObject({ _meta: { paseo: { kind: "notification", level: "warning" } } });
    expect(mapper.item({ type: "compaction", status: "completed" }, at, "live")).toEqual([]);
  });

  test("usage: a usage_update only when the context window is known", () => {
    expect(usageUpdate({ contextWindowUsedTokens: 1234, contextWindowMaxTokens: 200000, totalCostUsd: 0.05 })).toEqual({ sessionUpdate: "usage_update", used: 1234, size: 200000, cost: { amount: 0.05, currency: "USD" } });
    // What Paseo 0.17.5 puts on turn_completed for an ACP provider: token counts, no window, no cost.
    const fixture = loadFixture("usage");
    const completed = fixture.live.find((m) => m.event.type === "turn_completed")!.event as { usage?: object };
    expect(usageUpdate(completed.usage as never)).toBeNull();
    // The window reaches the snapshot instead (refetch.agent.lastUsage); the cost is dropped.
    const lastUsage = (fixture.refetch.agent as { lastUsage?: object } | null)?.lastUsage;
    expect(usageUpdate(lastUsage as never)).toEqual({ sessionUpdate: "usage_update", used: 1234, size: 200000 });
    const live = mapLive(fixture);
    expect(updatesOf(live).some((n) => n.update.sessionUpdate === "usage_update")).toBe(false);
    expect(updatesOf(new TimelineMapper({ sessionId: "s" }).stream({ agentId: "s", event: { type: "usage_updated", provider: "fake", usage: { contextWindowUsedTokens: 1, contextWindowMaxTokens: 2 } } } as never))[0]!.update).toEqual({ sessionUpdate: "usage_update", used: 1, size: 2 });
  });
});

describe("Tool calls never as client terminals", () => {
  test("a shell call exiting 1: kind execute, text naming the command and exit code 1, no terminal content", () => {
    const execute = updatesOf(mapLive(loadFixture("three-turns"))).map((n) => n.update).find((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "t2-execute");
    expect(execute).toMatchObject({ kind: "execute", status: "failed", title: "Run false", rawInput: { command: "false", cwd: "<cwd>" }, rawOutput: { exitCode: 1, error: "Tool call failed" } });
    const content = (execute as { content: unknown }).content;
    expect(content).toEqual([{ type: "content", content: { type: "text", text: "$ false\ncommand failed\nexit code 1" } }]);
  });

  test("no scenario produces terminal content", () => {
    for (const scenario of SCENARIOS) {
      const fixture = loadFixture(scenario);
      const json = JSON.stringify([...mapLive(fixture), ...mapLoad(fixture)]);
      expect(json).not.toContain('"type":"terminal"');
    }
  });

  test("kinds from the detail when Paseo kept no ACP kind; anything else is other", () => {
    expect(toolKind({ name: "Bash", detail: { type: "shell", command: "ls" } })).toBe("execute");
    expect(toolKind({ name: "Write", detail: { type: "write", filePath: "/a" } })).toBe("edit");
    expect(toolKind({ name: "Grep", detail: { type: "search", query: "x" } })).toBe("search");
    expect(toolKind({ name: "WebFetch", detail: { type: "fetch", url: "https://example.com" } })).toBe("fetch");
    expect(toolKind({ name: "Task", detail: { type: "sub_agent" } })).toBe("other");
    expect(toolKind({ name: "x", detail: { type: "unknown", input: 1, output: 2 } })).toBe("other");
    expect(toolKind({ name: "rm", detail: { type: "edit", filePath: "/a", newString: "" }, metadata: { kind: "delete" } })).toBe("delete");
    expect(toolKind({ name: "x", detail: { type: "shell", command: "ls" }, metadata: { kind: "not-a-kind" } })).toBe("execute");
    expect(toolContent({ type: "write", filePath: "/a", content: "new" })).toEqual([{ type: "diff", path: "/a", oldText: null, newText: "new" }]);
  });

  test("a canceled call is failed with the reason in rawOutput", () => {
    const mapper = new TimelineMapper({ sessionId: "s" });
    const [out] = updatesOf(mapper.item({ type: "tool_call", callId: "c", name: "x", detail: { type: "shell", command: "sleep 9" }, status: "canceled", error: null }, { epoch: "e", seq: 1 }, "live"));
    expect(out!.update).toMatchObject({ sessionUpdate: "tool_call", status: "failed", rawOutput: { reason: "canceled" } });
  });

  test("long output is cut to its tail", () => {
    const lines = Array.from({ length: OUTPUT_TAIL_LINES + 50 }, (_, i) => `line ${i + 1}`).join("\n");
    const tail = outputTail(`${lines}\n`);
    expect(tail.startsWith("[earlier output not shown]\nline 51\n")).toBe(true);
    expect(tail.endsWith(`line ${OUTPUT_TAIL_LINES + 50}\n`)).toBe(true);
    expect(outputTail("short\n")).toBe("short\n");
  });
});

describe("Turn notifications", () => {
  function turns(outputs: readonly MappedOutput[]) {
    return outputs.flatMap((o) => (o.type === "turn" ? [o.params] : []));
  }

  test("origin self for the bridge's own turns, other for a foreign one, started then ended", () => {
    const fixture = loadFixture("three-turns");
    expect(turns(mapLive(fixture)).map((p) => [p.state, p.origin])).toEqual([
      ["started", "self"],
      ["completed", "self"],
      ["started", "other"],
      ["completed", "other"],
      ["started", "self"],
      ["completed", "self"],
    ]);
    const ids = turns(mapLive(fixture)).map((p) => p.turnId);
    expect(ids[0]).toBe(ids[1]!);
    expect(ids[2]).toBe(ids[3]!);
  });

  test("a turn sent by nobody this bridge knows is other; with no message ID Paseo makes one", () => {
    const fixture = loadFixture("fail");
    const user = fixture.live.find((m) => m.event.type === "timeline")!.event as { item: { clientMessageId?: string } };
    expect(user.item.clientMessageId).toBe("uuid-1");
    const params = turns(mapLive(fixture));
    expect(params.map((p) => [p.state, p.origin])).toEqual([
      ["started", "other"],
      ["failed", "other"],
    ]);
    expect(params[1]!.error).toEqual({
      message: "fake provider failure: the fail word",
      code: "-32603",
      diagnostic: 'fake provider failure: the fail word | code=-32603 | data={"detail":"the fail word"}',
    });
  });

  test("a cancelled turn", () => {
    const params = turns(mapLive(loadFixture("cancel")));
    expect(params.map((p) => [p.state, p.origin, p.reason])).toEqual([
      ["started", "self", undefined],
      ["cancelled", "self", "Interrupted"],
    ]);
  });

  test("a held start is released by flush, by the oldest own message still waiting", () => {
    const mapper = new TimelineMapper({ sessionId: "s" });
    mapper.addOwnMessage("m1");
    expect(mapper.stream({ agentId: "s", event: { type: "turn_started", provider: "fake", turnId: "t1" } } as never)).toEqual([]);
    expect(mapper.flush()).toEqual([{ type: "turn", params: { sessionId: "s", turnId: "t1", state: "started", origin: "self" } }]);
    expect(mapper.turnOrigin("t1")).toBe("self");
  });

  describe("a user message before its turn_started (Paseo 0.23), or after it (up to 0.20)", () => {
    const live = (event: object, seq?: number) => ({ agentId: "s", ...(seq === undefined ? {} : { seq, epoch: "e1" }), event: { provider: "fake", ...event } }) as never;
    const message = (turnId: string, clientMessageId: string, seq = 1) => live({ type: "timeline", turnId, item: { type: "user_message", text: "hi", clientMessageId } }, seq);
    const start = (turnId: string) => live({ type: "turn_started", turnId });
    const brief = (outputs: MappedOutput[]) =>
      outputs.map((o) => (o.type === "turn" ? `${o.params.state} ${o.params.origin}` : o.type === "update" ? o.notification.update.sessionUpdate : o.type));

    test("another client's: the turn starts first, then the message", () => {
      const mapper = new TimelineMapper({ sessionId: "s" });
      expect(mapper.stream(message("t1", "theirs"))).toEqual([]);
      expect(mapper.holding).toBe(true);
      expect(brief(mapper.stream(start("t1")))).toEqual(["started other", "user_message_chunk"]);
      expect(mapper.holding).toBe(false);
    });

    test("the message after the start, own and another client's", () => {
      const mapper = new TimelineMapper({ sessionId: "s" });
      mapper.addOwnMessage("mine");
      expect(mapper.stream(start("t1"))).toEqual([]);
      expect(brief(mapper.stream(message("t1", "theirs")))).toEqual(["started other", "user_message_chunk"]);
      expect(mapper.stream(start("t2"))).toEqual([]);
      expect(brief(mapper.stream(message("t2", "mine", 2)))).toEqual(["started self"]);
    });

    test("another client's while an own message still waits: not taken for the own turn", () => {
      const mapper = new TimelineMapper({ sessionId: "s" });
      mapper.addOwnMessage("mine");
      mapper.stream(message("t1", "theirs"));
      expect(brief(mapper.stream(start("t1")))).toEqual(["started other", "user_message_chunk"]);
      expect(mapper.stream(message("t2", "mine", 2))).toEqual([]);
      expect(brief(mapper.stream(start("t2")))).toEqual(["started self"]);
    });

    test("no turn_started in time: flush sends the message once, and a late start still knows whose it is", () => {
      const mapper = new TimelineMapper({ sessionId: "s" });
      mapper.addOwnMessage("mine");
      mapper.stream(message("t1", "theirs"));
      expect(brief(mapper.flush())).toEqual(["user_message_chunk"]);
      expect(mapper.flush()).toEqual([]);
      expect(brief(mapper.stream(start("t1")))).toEqual(["started other"]);
    });

    test("a reload while the message is held: it is not sent again, and the start still knows whose it is", () => {
      const mapper = new TimelineMapper({ sessionId: "s" });
      mapper.addOwnMessage("mine");
      mapper.stream(message("t1", "theirs"));
      mapper.resetHistory();
      expect(mapper.holding).toBe(false);
      expect(brief(mapper.stream(start("t1")))).toEqual(["started other"]);
    });

    test("a message that joins the running turn is sent at once", () => {
      const mapper = new TimelineMapper({ sessionId: "s" });
      mapper.stream(message("t1", "theirs"));
      mapper.stream(start("t1"));
      expect(brief(mapper.stream(message("t1", "more", 2)))).toEqual(["user_message_chunk"]);
    });

    test("the next event releases a held message", () => {
      const mapper = new TimelineMapper({ sessionId: "s" });
      mapper.stream(message("t1", "theirs"));
      expect(brief(mapper.stream(live({ type: "timeline", turnId: "t1", item: { type: "assistant_message", text: "yo", messageId: "a" } }, 2)))).toEqual(["user_message_chunk", "agent_message_chunk"]);
    });
  });

  test("permission events pass through for the permission module", () => {
    const outputs = mapLive(loadFixture("deny"));
    const kinds = outputs.filter((o) => o.type === "permission_requested" || o.type === "permission_resolved").map((o) => o.type);
    expect(kinds).toEqual(["permission_requested", "permission_resolved"]);
  });

  test("replacement and subscription_restored", () => {
    const mapper = new TimelineMapper({ sessionId: "s" });
    expect(mapper.stream({ agentId: "s", event: { type: "replacement", epoch: "e2" } })).toEqual([{ type: "reset", reason: "replacement", epoch: "e2" }]);
    expect(mapper.stream({ agentId: "s", subscriptionId: "x", event: { type: "subscription_restored" } })).toEqual([{ type: "restored" }]);
  });
});

/** Paseo's `direction: "after"` over a recorded full page: every entry with a source row after `seq`. */
function pageAfter(full: PaseoTimelinePage, seq: number, limit = 500): PaseoTimelinePage {
  const entries = full.entries.filter((e) => e.sourceSeqRanges.some((r) => r.endSeq > seq)).slice(0, limit);
  let end = seq;
  for (const r of entries.flatMap((e) => e.sourceSeqRanges).sort((a, b) => a.startSeq - b.startSeq)) {
    if (r.endSeq <= end) continue;
    if (r.startSeq > end + 1) break;
    end = r.endSeq;
  }
  return { ...full, entries, startCursor: { epoch: full.epoch, seq: seq + 1 }, endCursor: entries.length > 0 ? { epoch: full.epoch, seq: end } : null, hasNewer: end < full.window.maxSeq };
}

describe("Load with complete backfill", () => {
  test("three turns, in pages of three: the updates are exactly the refetched items, in order, each once", () => {
    const fixture = loadFixture("three-turns");
    const backfill = new TimelineBackfill(new TimelineCursor(), 3);
    const mapper = new TimelineMapper({ sessionId: fixture.agentId });
    const out: MappedOutput[] = [];
    expect(backfill.request()).toEqual({ direction: "after", limit: 3 });
    for (const page of fixture.pages) {
      const result = backfill.accept(page);
      if (result.kind !== "entries") throw new Error(result.kind);
      for (const { entry } of result.entries) out.push(...mapper.entry(entry, page.epoch, "history"));
      if (result.done) break;
      expect(backfill.request().cursor).toEqual(page.endCursor!);
    }
    expect(backfill.done).toBe(true);
    expect(out).toEqual(mapLoad(fixture));
    expect(backfill.cursor.position).toEqual({ epoch: fixture.refetch.epoch, seq: fixture.refetch.window.maxSeq });
  });

  test("events during the load: each streamed item once, after the history", () => {
    const fixture = loadFixture("three-turns");
    const backfill = new TimelineBackfill(new TimelineCursor());
    // Subscribed first: the last turn's live events arrive while the history is fetched.
    const lastStart = fixture.live.map((m) => m.event.type).lastIndexOf("turn_started");
    for (const message of fixture.live.slice(lastStart)) backfill.buffer(message);
    // The refetch already holds that turn (it was taken after it), so its items are not sent twice.
    const result = backfill.accept(fixture.refetch);
    expect(result.kind).toBe("entries");
    const drained = backfill.drain();
    expect(drained.map((m) => m.event.type).sort()).toEqual(["permission_requested", "permission_resolved", "turn_completed", "turn_started"]);
  });
});

describe("Gap recovery", () => {
  test("cut after a partial thought: the recovered entry sends only the rest, and the result equals a load", () => {
    const fixture = loadFixture("usage");
    const mapper = new TimelineMapper({ sessionId: fixture.agentId });
    mapper.addOwnMessage("own-1");
    const cursor = new TimelineCursor();
    const out: MappedOutput[] = [];
    // Live up to the first reasoning chunk (seq 2), then the link is cut.
    const cutAfter = fixture.live.findIndex((m) => (m as { seq?: number }).seq === 2);
    for (const message of fixture.live.slice(0, cutAfter + 1)) {
      const seq = (message as { seq?: number }).seq;
      if (seq !== undefined) cursor.apply((message as { epoch: string }).epoch, seq);
      out.push(...mapper.stream(message));
    }
    const recovery = new TimelineBackfill(cursor);
    expect(recovery.request()).toEqual({ direction: "after", limit: 200, cursor: { epoch: fixture.refetch.epoch, seq: 2 } });
    const page = pageAfter(fixture.refetch, 2);
    expect(page.entries[0]!.item).toEqual({ type: "reasoning", text: "Counting the tokens." });
    const result = recovery.accept(page);
    if (result.kind !== "entries") throw new Error(result.kind);
    expect(result.entries.map((e) => e.coverage)).toEqual(["overlap", "new"]);
    for (const { entry } of result.entries) out.push(...mapper.entry(entry, page.epoch, "recovery"));
    const load = textByMessage(mapLoad(fixture));
    delete load["user_message_chunk:own-1"];
    expect(textByMessage(out)).toEqual(load);
    const thoughts = updatesOf(out).filter((n) => n.update.sessionUpdate === "agent_thought_chunk").map((n) => (n.update as { content: { text: string } }).content.text);
    expect(thoughts).toEqual(["Counting ", "the tokens."]);
  });

  test("a tool call seen running before the cut is completed by the recovered entry", () => {
    const fixture = loadFixture("three-turns");
    const mapper = new TimelineMapper({ sessionId: fixture.agentId });
    const cursor = new TimelineCursor();
    const out: MappedOutput[] = [];
    const cutAfter = fixture.live.findIndex((m) => (m as { seq?: number }).seq === 11);
    for (const message of fixture.live.slice(0, cutAfter + 1)) {
      const seq = (message as { seq?: number }).seq;
      if (seq !== undefined) cursor.apply((message as { epoch: string }).epoch, seq);
      out.push(...mapper.stream(message));
    }
    const recovery = new TimelineBackfill(cursor);
    const page = pageAfter(fixture.refetch, 11);
    const result = recovery.accept(page);
    if (result.kind !== "entries") throw new Error(result.kind);
    const recovered = result.entries.flatMap(({ entry }) => updatesOf(mapper.entry(entry, page.epoch, "recovery")));
    expect(recovered.map((n) => n.update.sessionUpdate)).toEqual(["tool_call_update", "agent_message_chunk"]);
    expect(recovered[0]!.update).toMatchObject({ toolCallId: "t3-permission", status: "completed" });
  });

  test("live events buffered during recovery: the ones the refetch covered are dropped", () => {
    const fixture = loadFixture("three-turns");
    const cursor = new TimelineCursor({ epoch: fixture.refetch.epoch, seq: 9 });
    const recovery = new TimelineBackfill(cursor);
    const tail = fixture.live.filter((m) => ((m as { seq?: number }).seq ?? 0) >= 12);
    for (const message of tail) recovery.buffer(message);
    recovery.accept(pageAfter(fixture.refetch, 9));
    expect(recovery.drain()).toEqual([]);
    expect(cursor.position!.seq).toBe(13);
  });

  test("stale cursor, gap, reset and another epoch end in a reset; a replacement during it too", () => {
    const fixture = loadFixture("usage");
    const page = fixture.refetch;
    const at = () => new TimelineBackfill(new TimelineCursor({ epoch: page.epoch, seq: 1 }));
    expect(at().accept({ ...page, staleCursor: true, reset: true })).toEqual({ kind: "reset", reason: "stale_cursor" });
    expect(at().accept({ ...page, gap: true, reset: true })).toEqual({ kind: "reset", reason: "gap" });
    expect(at().accept({ ...page, epoch: "other" })).toEqual({ kind: "reset", reason: "epoch_changed" });
    const replaced = at();
    replaced.buffer({ agentId: "a", event: { type: "replacement", epoch: "e2" } });
    expect(replaced.accept(page)).toEqual({ kind: "reset", reason: "replacement" });
    expect(replaced.drain()).toEqual([]);
  });
});

describe("TimelineCursor", () => {
  test("dedupe by (epoch, seq), with rows seen out of order", () => {
    const cursor = new TimelineCursor();
    expect(cursor.position).toBeNull();
    cursor.apply("e", 1);
    cursor.apply("e", 3);
    expect(cursor.position).toEqual({ epoch: "e", seq: 1 });
    expect(cursor.classifyLive("e", 3)).toBe("duplicate");
    expect(cursor.classifyLive("e", 2)).toBe("new");
    expect(cursor.classifyLive("e", 5)).toBe("gap");
    expect(cursor.classifyLive("f", 1)).toBe("epoch_changed");
    cursor.apply("e", 2);
    expect(cursor.position).toEqual({ epoch: "e", seq: 3 });
    expect(cursor.classifyEntry("e", [{ startSeq: 3, endSeq: 4 }])).toBe("overlap");
    expect(cursor.classifyEntry("e", [{ startSeq: 1, endSeq: 3 }])).toBe("duplicate");
    expect(cursor.classifyEntry("e", [{ startSeq: 4, endSeq: 4 }])).toBe("new");
    cursor.apply("f", 1);
    expect(cursor.position).toEqual({ epoch: "f", seq: 1 });
  });
});
