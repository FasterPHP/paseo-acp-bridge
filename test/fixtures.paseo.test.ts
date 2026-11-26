// Records real Paseo data from a scratch daemon with the fake provider, as the JSON fixtures in
// test/fixtures/paseo/ that the mapping tests (timeline.test.ts, permissions.test.ts) read.
//
//   PASEO_BRIDGE_WRITE_FIXTURES=1 PASEO_BIN=<paseo> bun run test:paseo test/fixtures.paseo.test.ts
//     captures again and writes the fixtures;
//   bun run test:paseo (without the variable)
//     captures again and checks that the stored fixtures still describe the daemon: the same
//     sequence of event and item types, statuses and permission actions.
//
// Paths of the run become `<cwd>`, `<home>` and `<tmp>`; per-run IDs and times become stable
// names (test/fixture-scrub.ts), so the repository holds nothing of the machine that made them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scrubber } from "./fixture-scrub.ts";
import { MobileClient, type MobileEvent } from "./mobile-client.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();
const write = process.env.PASEO_BRIDGE_WRITE_FIXTURES === "1";
export const FIXTURE_DIR = join(import.meta.dir, "fixtures", "paseo");

interface Fixture {
  readonly paseo: string;
  readonly scenario: string;
  readonly description: string;
  readonly agentId: string;
  /** The `messageId`s sent with `send` by "this bridge" (the others were sent by another client, or none). */
  readonly ownMessageIds: string[];
  /** Every message of the agent's timeline subscription, in order. */
  readonly live: unknown[];
  /** `timeline.refetch({ direction: "after" })` from the start, in one page, after the turns. */
  readonly refetch: unknown;
  /** The same history in pages of three (`direction: "after"`, following `endCursor`). */
  readonly pages: unknown[];
  /** The agent snapshot's `pendingPermissions` while a permission was open, when the scenario has one. */
  readonly pendingPermissions?: unknown;
}

type Raw = Omit<Fixture, "paseo" | "agentId" | "live" | "refetch" | "pages"> & { agentId: string; events: MobileEvent[] };

/**
 * What a capture must reproduce. `permission_resolved` has no fixed place: Paseo dispatches it when
 * its respond call has finished, which was seen both before the tool call's last update and after
 * `turn_completed`, so it is compared by count only.
 */
function signature(fixture: { live: unknown[]; refetch: unknown }): string[] {
  const out: string[] = [];
  let resolved = 0;
  for (const message of fixture.live as { event: Record<string, unknown> & { type: string } }[]) {
    const event = message.event;
    if (event.type === "permission_resolved") {
      resolved++;
      continue;
    }
    const item = event.item as { type?: string; status?: string } | undefined;
    const request = event.request as { actions?: { id: string }[] } | undefined;
    out.push(["live", event.type, item?.type, item?.status, request?.actions?.map((a) => a.id).join(",")].filter(Boolean).join(":"));
  }
  out.push(`permission_resolved x${resolved}`);
  for (const entry of (fixture.refetch as { entries: { item: { type: string; status?: string } }[] }).entries) {
    out.push(["entry", entry.item.type, entry.item.status].filter(Boolean).join(":"));
  }
  return out;
}

describe.skipIf(!gate.enabled)(`fixtures from a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let mobile: MobileClient;
  let other: MobileClient;
  let cwd: string;

  beforeAll(async () => {
    daemon = await startScratchDaemon();
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    other = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
    mkdirSync(cwd, { recursive: true });
  }, 90_000);

  afterAll(async () => {
    await other?.close();
    await mobile?.close();
    await daemon?.stop();
  }, 60_000);

  async function turn(agentId: string, text: string, options: { messageId?: string; by?: MobileClient } = {}): Promise<void> {
    const ends = mobile.streamEvents(agentId).filter((e) => ["turn_completed", "turn_failed", "turn_canceled"].includes(e.message.event.type)).length;
    await (options.by ?? mobile).prompt(agentId, text, options.messageId ? { messageId: options.messageId } : {});
    await mobile.waitFor(
      () => mobile.streamEvents(agentId).filter((e) => ["turn_completed", "turn_failed", "turn_canceled"].includes(e.message.event.type))[ends],
      20_000,
      "the end of the turn",
    );
  }

  async function finish(raw: Raw): Promise<void> {
    const handle = mobile.api.agents.ref(raw.agentId);
    const refetch = await handle.timeline.refetch({ direction: "after", limit: 500 });
    const pages: unknown[] = [];
    let cursor: { epoch: string; seq: number } | undefined;
    for (let i = 0; i < 50; i++) {
      const page = await handle.timeline.refetch({ direction: "after", limit: 3, ...(cursor ? { cursor } : {}) });
      pages.push(page);
      if (!page.hasNewer || !page.endCursor) break;
      cursor = page.endCursor;
    }
    const scrub = new Scrubber({
      paths: { [cwd]: "<cwd>", [realpathSync(cwd)]: "<cwd>", [daemon.home]: "<home>", [process.env.TMPDIR ?? tmpdir()]: "<tmp>", [process.execPath]: "<bun>" },
    });
    scrub.register("agent", raw.agentId);
    scrub.register("epoch", (refetch as { epoch?: string }).epoch);
    const fixture: Fixture = scrub.value({
      paseo: mobile.connection.serverVersion() ?? "unknown",
      scenario: raw.scenario,
      description: raw.description,
      agentId: raw.agentId,
      ownMessageIds: raw.ownMessageIds,
      live: raw.events.map((event) => event.message),
      refetch,
      pages,
      ...(raw.pendingPermissions === undefined ? {} : { pendingPermissions: raw.pendingPermissions }),
    });
    const path = join(FIXTURE_DIR, `${raw.scenario}.json`);
    if (write) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
      return;
    }
    const stored = JSON.parse(readFileSync(path, "utf8")) as Fixture;
    expect(signature(fixture)).toEqual(signature(stored));
  }

  test("three turns: a reply, tools from another client, a permission answered with the second allow action", async () => {
    const agentId = await mobile.create(cwd, "fake/default", "three turns");
    await mobile.watch(agentId);
    await turn(agentId, "hello there", { messageId: "own-1" });
    await turn(agentId, "please use tools", { messageId: "other-2", by: other });
    const before = mobile.streamEvents(agentId, "permission_requested").length;
    await mobile.prompt(agentId, "permission please", { messageId: "own-3" });
    await mobile.waitForEvent(agentId, "permission_requested", before);
    const permission = mobile.permissions(agentId)[before]!;
    await mobile.answer(agentId, permission.requestId, "yes-always");
    await mobile.waitForEvent(agentId, "turn_completed", 2);
    // Paseo dispatches permission_resolved once its respond call has finished, which can be after the turn ended.
    await mobile.waitForEvent(agentId, "permission_resolved");
    await finish({
      scenario: "three-turns",
      description: "Turn 1 `hello there` (own-1); turn 2 `please use tools` sent by another client (other-2); turn 3 `permission please` (own-3), answered `yes-always`.",
      agentId,
      ownMessageIds: ["own-1", "own-3"],
      events: mobile.streamEvents(agentId),
    });
  }, 60_000);

  // Paseo 0.17.5 puts no `usage_updated` on the timeline subscription for an ACP provider: the
  // context window lands in the snapshot's `lastUsage` (refetch.agent), the token counts on
  // `turn_completed.usage`, and the cost is dropped.
  test("usage: chunked thought and answer, usage_update and turn usage", async () => {
    const agentId = await mobile.create(cwd, "fake/default", "usage");
    await mobile.watch(agentId);
    await turn(agentId, "usage", { messageId: "own-1" });
    await finish({
      scenario: "usage",
      description: "One turn `usage` (own-1): thought and answer in two chunks each, a usage_update (used 1234 of 200000, cost 0.05 USD), usage on the prompt response.",
      agentId,
      ownMessageIds: ["own-1"],
      events: mobile.streamEvents(agentId),
    });
  }, 60_000);

  test("fail: a failed turn, sent with no message ID", async () => {
    const agentId = await mobile.create(cwd, "fake/default", "fail");
    await mobile.watch(agentId);
    await turn(agentId, "fail");
    await finish({ scenario: "fail", description: "One turn `fail`, sent without a messageId; the provider's prompt fails.", agentId, ownMessageIds: [], events: mobile.streamEvents(agentId) });
  }, 60_000);

  test("cancel: a held turn cancelled", async () => {
    const agentId = await mobile.create(cwd, "fake/default", "cancel");
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "held", { messageId: "own-1" });
    await mobile.waitFor(() => (mobile.assistantText(agentId).includes("Holding") ? true : undefined));
    await mobile.cancel(agentId);
    await mobile.waitForEvent(agentId, "turn_canceled");
    await finish({ scenario: "cancel", description: "One turn `held` (own-1), cancelled.", agentId, ownMessageIds: ["own-1"], events: mobile.streamEvents(agentId) });
  }, 60_000);

  test("deny: a permission read from the snapshot while open, then denied by another client", async () => {
    const agentId = await mobile.create(cwd, "fake/default", "deny");
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "permission", { messageId: "own-1" });
    await mobile.waitForEvent(agentId, "permission_requested");
    const handle = mobile.api.agents.ref(agentId);
    await handle.refresh();
    const pendingPermissions = handle.pendingPermissions;
    const permission = mobile.permissions(agentId)[0]!;
    await other.answer(agentId, permission.requestId, "no");
    await mobile.waitForEvent(agentId, "turn_completed");
    await mobile.waitForEvent(agentId, "permission_resolved");
    await finish({
      scenario: "deny",
      description: "One turn `permission` (own-1); the snapshot's pendingPermissions read while it is open; another client answers `no`.",
      agentId,
      ownMessageIds: ["own-1"],
      events: mobile.streamEvents(agentId),
      pendingPermissions,
    });
  }, 60_000);
});
