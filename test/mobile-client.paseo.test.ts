// "Mobile" against a scratch daemon: a fake turn to completion, a permission answered by action ID,
// and a held turn cancelled.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { MobileClient } from "./mobile-client.ts";
import { daemonTestGate, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

const gate = daemonTestGate();

describe.skipIf(!gate.enabled)(`mobile client against a scratch daemon${gate.enabled ? "" : ` (skipped: ${gate.reason})`}`, () => {
  let daemon: ScratchDaemon;
  let mobile: MobileClient;
  let cwd: string;

  beforeAll(async () => {
    daemon = await startScratchDaemon();
    mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
    cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
    mkdirSync(cwd, { recursive: true });
  }, 90_000);

  afterAll(async () => {
    await mobile?.close();
    await daemon?.stop();
  }, 60_000);

  test("runs a fake turn to completion", async () => {
    const agentId = await mobile.create(cwd);
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "hello there");
    await mobile.waitForEvent(agentId, "turn_completed");
    expect(mobile.assistantText(agentId)).toBe("Fake reply to: hello there");
    const users = mobile.streamEvents(agentId, "timeline").filter((e) => (e.message.event.item as { type: string }).type === "user_message");
    expect(users).toHaveLength(1);
  }, 30_000);

  test("answers a permission with an exact action ID", async () => {
    const agentId = await mobile.create(cwd);
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "permission");
    const requested = await mobile.waitForEvent(agentId, "permission_requested");
    const [permission] = mobile.permissions(agentId);
    expect(permission?.actions.map((a) => [a.id, a.label, a.behavior])).toEqual([
      ["yes", "Yes", "allow"],
      ["yes-always", "Yes, always", "allow"],
      ["no", "No", "deny"],
    ]);
    expect(requested.message.event.request).toBeDefined();
    await mobile.answer(agentId, permission!.requestId, "yes-always");
    const resolved = await mobile.waitForEvent(agentId, "permission_resolved");
    expect(resolved.message.event.resolution).toMatchObject({ behavior: "allow", selectedActionId: "yes-always" });
    await mobile.waitForEvent(agentId, "turn_completed");
    expect(mobile.assistantText(agentId)).toBe("Permission answer: yes-always");
  }, 30_000);

  test("cancels a held turn", async () => {
    const agentId = await mobile.create(cwd);
    await mobile.watch(agentId);
    await mobile.prompt(agentId, "held");
    await mobile.waitFor(() => (mobile.assistantText(agentId).includes("Holding") ? true : undefined));
    await mobile.cancel(agentId);
    await mobile.waitForEvent(agentId, "turn_canceled");
  }, 30_000);
});
