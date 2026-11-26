// Shared pieces of the session daemon tests: one scratch daemon per file with the fake provider
// and two slow variants, a "mobile" Paseo client, bridges spawned against it, and helpers to read
// what a bridge's client received.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { AcpTestClient, Received } from "./acp-client.ts";
import { spawnBridge } from "./bridge-process.ts";
import { MobileClient } from "./mobile-client.ts";
import { FAKE_PROVIDER_MAIN, startScratchDaemon, type ScratchDaemon } from "./scratch-daemon.ts";

export interface Harness {
  readonly daemon: ScratchDaemon;
  readonly mobile: MobileClient;
  readonly cwd: string;
  /** A bridge with `--debug` (and `--provider fake` unless `args` says otherwise), closed by `stop()`. */
  bridge(args?: string[], env?: Record<string, string | undefined>): AcpTestClient;
  stop(): Promise<void>;
}

/** Provider IDs of the harness daemon: `fake`, and `fake-slow4` and `fake-slow15` whose `slow` turns last 4 s and 15 s. */
export async function startHarness(): Promise<Harness> {
  const slow = (seconds: number) => ({ extends: "acp", label: `Fake slow ${seconds}`, command: [process.execPath, FAKE_PROVIDER_MAIN, "--slow-seconds", String(seconds)] });
  const daemon = await startScratchDaemon({ providers: { "fake-slow4": slow(4), "fake-slow15": slow(15) } });
  const mobile = await MobileClient.connect({ endpoint: daemon.listen, home: daemon.home });
  const cwd = join(process.env.PASEO_BRIDGE_TEST_BASE!, "work");
  mkdirSync(cwd, { recursive: true });
  const clients: AcpTestClient[] = [];
  return {
    daemon,
    mobile,
    cwd,
    bridge(args = ["--provider", "fake"], env = {}) {
      const client = spawnBridge([...args, "--debug"], { ...daemon.env(), ...env });
      clients.push(client);
      return client;
    },
    async stop() {
      for (const client of clients) await client.close().catch(() => undefined);
      await mobile.close().catch(() => undefined);
      await daemon.stop();
    },
  };
}

/** The `sessionUpdate` kinds of a list of notifications. */
export function kinds(updates: readonly SessionNotification[]): string[] {
  return updates.map((update) => update.update.sessionUpdate);
}

/** The `_paseo/turn` notifications received, as `state:origin`. */
export function turns(client: AcpTestClient, sessionId?: string): string[] {
  return client
    .notifications("_paseo/turn")
    .map((entry) => entry.params as { sessionId: string; state: string; origin: string })
    .filter((params) => sessionId === undefined || params.sessionId === sessionId)
    .map((params) => `${params.state}:${params.origin}`);
}

/** The text of the agent message chunks of one session, by message ID. */
export function agentTextById(updates: readonly SessionNotification[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const { update } of updates) {
    if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") continue;
    const id = update.messageId ?? "";
    out.set(id, (out.get(id) ?? "") + update.content.text);
  }
  return out;
}

/** Waits until the mobile client has seen `count` turn ends on an agent. */
export function turnEnds(mobile: MobileClient, agentId: string, count: number, timeoutMs = 30_000) {
  const ends = () => mobile.streamEvents(agentId).filter((event) => ["turn_completed", "turn_failed", "turn_canceled"].includes(event.message.event.type));
  return mobile.waitFor(() => (ends().length >= count ? ends() : undefined), timeoutMs, `${count} turn ends on ${agentId}`);
}

/** The received messages from index `from` on. */
export function since(client: AcpTestClient, from: number): Received[] {
  return client.received.slice(from);
}

/** One item of a conversation as a client would show it: a message's whole text, a tool call's last state, a plan. */
export interface ConversationItem {
  readonly key: string;
  readonly kind: string;
  text?: string;
  state?: Record<string, unknown>;
}

/**
 * The conversation the updates describe, whatever their chunking: each message's text joined by
 * message ID, each tool call merged into its last state, each plan as sent; usage left out. Two
 * clients that show the same conversation give equal lists, so a gap shows as an item or text
 * missing and a duplicate as text repeated.
 */
export function conversation(updates: readonly SessionNotification[]): ConversationItem[] {
  const items: ConversationItem[] = [];
  const byKey = new Map<string, ConversationItem>();
  let plans = 0;
  for (const { update } of updates) {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const key = `${update.sessionUpdate}:${update.messageId ?? ""}`;
        const text = update.content.type === "text" ? update.content.text : `[${update.content.type}]`;
        const known = byKey.get(key);
        if (known) known.text += text;
        else {
          const item: ConversationItem = { key, kind: update.sessionUpdate, text };
          byKey.set(key, item);
          items.push(item);
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const key = `tool:${update.toolCallId}`;
        const { sessionUpdate: _kind, ...rest } = update as Record<string, unknown>;
        const known = byKey.get(key);
        if (known) known.state = { ...known.state, ...rest };
        else {
          const item: ConversationItem = { key, kind: "tool_call", state: rest };
          byKey.set(key, item);
          items.push(item);
        }
        break;
      }
      case "plan":
        items.push({ key: `plan:${plans++}`, kind: "plan", state: { entries: update.entries } });
        break;
      default:
        break;
    }
  }
  return items;
}
