// Paseo timeline items and agent stream events as ACP `session/update`s and `_paseo/turn`
// notifications. Pure: no connection, no I/O; one mapper per bridged session, fed in order.
//
// The mapping (design 7.5):
//   user_message       user_message_chunk, unless its clientMessageId is one this bridge sent
//                      (live and gap recovery only: a load replays every user message)
//   assistant_message  agent_message_chunk, the item's messageId (or one made from its position)
//   reasoning          agent_thought_chunk; Paseo gives reasoning no message ID, so a run of
//                      reasoning items gets one, made from the position of its first item, which
//                      is also the projected item's `seqStart`, so live and loaded IDs agree
//   tool_call          tool_call on first sighting, tool_call_update afterwards; kind, title,
//                      status, text or diff content, locations; never `terminal` content
//   todo               plan (a full replacement)
//   error, notification agent_message_chunk with `_meta.paseo.kind`
//   compaction, plugin dropped
//   turn_*             `_paseo/turn` with origin `self` or `other`
//   usage_updated      usage_update when the context window is known
//
// Paseo items carry no ACP IDs of their own, so everything here is derived from Paseo's data
// and positions, and mapping the same item twice gives the same update.
import type { SessionNotification, SessionUpdate, ToolCallContent, ToolCallLocation, ToolCallStatus, ToolKind, PlanEntry } from "@agentclientprotocol/sdk";
import type { PaseoAgentTimelineEvent, PaseoAgentTimelineHandle } from "@getpaseo/client";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentStreamEvent,
  AgentTaskItem,
  AgentTimelineItem,
  AgentUsage,
  ToolCallDetail,
  ToolCallTimelineItem,
} from "@getpaseo/protocol/agent-types";

/** A page of `timeline.refetch`. */
export type PaseoTimelinePage = Awaited<ReturnType<PaseoAgentTimelineHandle["refetch"]>>;
/** One projected entry of a page: an item with the range of sequence numbers it stands for. */
export type PaseoTimelineEntry = PaseoTimelinePage["entries"][number];

/** A position on an agent's timeline. */
export interface TimelinePosition {
  readonly epoch: string;
  readonly seq: number;
}

export type TurnState = "started" | "completed" | "cancelled" | "failed";
export type TurnOrigin = "self" | "other";

/** The params of `_paseo/turn` (protocol-paseo-extensions "Turn notifications"). */
export interface PaseoTurnParams {
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly state: TurnState;
  readonly origin: TurnOrigin;
  /** For `failed`: Paseo's error, with its code and diagnostic when given. */
  readonly error?: { readonly message: string; readonly code?: string; readonly diagnostic?: string };
  /** For `cancelled`: Paseo's reason (`Interrupted` for a cancel). */
  readonly reason?: string;
  /**
   * Set when the bridge learnt of this start or end only after a reconnect, from the recovered
   * timeline and the agent snapshot (Paseo keeps no turn events for a late reader), so an end's
   * state is inferred: `failed` when the turn's items hold an error, else `completed`.
   */
  readonly recovered?: true;
}

/** What one Paseo event becomes. The wiring sends updates and notifications and acts on the rest. */
export type MappedOutput =
  | { readonly type: "update"; readonly notification: SessionNotification }
  | { readonly type: "turn"; readonly params: PaseoTurnParams; readonly usage?: AgentUsage }
  | { readonly type: "permission_requested"; readonly request: AgentPermissionRequest; readonly turnId?: string }
  | { readonly type: "permission_resolved"; readonly requestId: string; readonly resolution: AgentPermissionResponse }
  /** `replacement`: the epoch changed; earlier updates are out of date (`_paseo/timeline_reset`). */
  | { readonly type: "reset"; readonly reason: string; readonly epoch?: string }
  /** `subscription_restored`: live events follow, but some may have been missed (gap recovery). */
  | { readonly type: "restored" }
  | { readonly type: "subscription_error"; readonly error: string };

/** The output tail of a shell call: at most this many lines and characters. */
export const OUTPUT_TAIL_LINES = 100;
export const OUTPUT_TAIL_CHARS = 16_384;

const TOOL_KINDS: readonly ToolKind[] = ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"];

function isToolKind(value: unknown): value is ToolKind {
  return typeof value === "string" && (TOOL_KINDS as readonly string[]).includes(value);
}

/** The end of `text`: its last OUTPUT_TAIL_LINES lines and OUTPUT_TAIL_CHARS characters, marked when cut. */
export function outputTail(text: string): string {
  let out = text;
  let cut = false;
  const lines = out.split("\n");
  const trailing = lines.length > 0 && lines[lines.length - 1] === "" ? 1 : 0;
  if (lines.length - trailing > OUTPUT_TAIL_LINES) {
    out = lines.slice(lines.length - trailing - OUTPUT_TAIL_LINES).join("\n");
    cut = true;
  }
  if (out.length > OUTPUT_TAIL_CHARS) {
    out = out.slice(out.length - OUTPUT_TAIL_CHARS);
    const newline = out.indexOf("\n");
    if (newline >= 0 && newline < out.length - 1) out = out.slice(newline + 1);
    cut = true;
  }
  return cut ? `[earlier output not shown]\n${out}` : out;
}

/** The ACP kind of a Paseo tool call: the ACP provider's own kind when Paseo kept it, else from the detail. */
export function toolKind(item: Pick<ToolCallTimelineItem, "detail" | "metadata" | "name">): ToolKind {
  const kept = item.metadata?.kind;
  if (isToolKind(kept)) return kept;
  switch (item.detail.type) {
    case "shell":
      return "execute";
    case "read":
      return "read";
    case "edit":
    case "write":
      return "edit";
    case "search":
      return "search";
    case "fetch":
      return "fetch";
    case "plain_text":
      return item.detail.icon === "brain" ? "think" : "other";
    case "plan":
      return "think";
    default:
      return "other";
  }
}

/** The title of a Paseo tool call: the provider's title when Paseo kept it, else one from the detail. */
export function toolTitle(item: Pick<ToolCallTimelineItem, "detail" | "metadata" | "name">): string {
  const kept = item.metadata?.title;
  if (typeof kept === "string" && kept.trim() !== "") return kept;
  const detail = item.detail;
  switch (detail.type) {
    case "shell":
      return detail.command;
    case "read":
      return `Read ${detail.filePath}`;
    case "edit":
      return `Edit ${detail.filePath}`;
    case "write":
      return `Write ${detail.filePath}`;
    case "search":
      return `Search ${detail.query}`;
    case "fetch":
      return `Fetch ${detail.url}`;
    case "plain_text":
      return detail.label ?? item.name;
    case "sub_agent":
      return detail.description ?? detail.subAgentType ?? item.name;
    case "worktree_setup":
      return `Set up worktree ${detail.branchName}`;
    default:
      return item.name;
  }
}

function textContent(text: string): ToolCallContent {
  return { type: "content", content: { type: "text", text } };
}

/** The text of a shell call: the command, the exit code when known, and the output's tail. */
export function shellText(detail: Extract<ToolCallDetail, { type: "shell" }>): string {
  const parts = [`$ ${detail.command}`];
  if (detail.output !== undefined && detail.output !== "") parts.push(outputTail(detail.output).replace(/\n$/, ""));
  if (detail.exitCode !== undefined && detail.exitCode !== null) parts.push(`exit code ${detail.exitCode}`);
  return parts.join("\n");
}

/** The ACP content of a tool call detail. Never `terminal` content, whatever the provider ran. */
export function toolContent(detail: ToolCallDetail): ToolCallContent[] {
  switch (detail.type) {
    case "shell":
      return [textContent(shellText(detail))];
    case "edit":
      if (detail.newString !== undefined) return [{ type: "diff", path: detail.filePath, oldText: detail.oldString ?? null, newText: detail.newString }];
      return detail.unifiedDiff ? [textContent(detail.unifiedDiff)] : [];
    case "write":
      return detail.content === undefined ? [] : [{ type: "diff", path: detail.filePath, oldText: null, newText: detail.content }];
    case "read":
      return detail.content ? [textContent(outputTail(detail.content))] : [];
    case "search": {
      const text = detail.content ?? detail.webResults?.map((r) => `${r.title} ${r.url}`).join("\n") ?? detail.filePaths?.join("\n");
      return text ? [textContent(outputTail(text))] : [];
    }
    case "fetch":
      return detail.result ? [textContent(outputTail(detail.result))] : [];
    case "plain_text":
    case "plan":
      return detail.text ? [textContent(detail.text)] : [];
    case "sub_agent":
      return detail.log ? [textContent(outputTail(detail.log))] : detail.description ? [textContent(detail.description)] : [];
    case "worktree_setup":
      return detail.log ? [textContent(outputTail(detail.log))] : [];
    default:
      return [];
  }
}

/** The file locations of a tool call detail. */
export function toolLocations(detail: ToolCallDetail): ToolCallLocation[] {
  switch (detail.type) {
    case "read":
      return [{ path: detail.filePath, ...(detail.offset !== undefined ? { line: detail.offset } : {}) }];
    case "edit":
    case "write":
      return [{ path: detail.filePath }];
    case "search":
      return (detail.filePaths ?? []).map((path) => ({ path }));
    default:
      return [];
  }
}

function toolRawInput(detail: ToolCallDetail): unknown {
  switch (detail.type) {
    case "shell":
      return { command: detail.command, ...(detail.cwd !== undefined ? { cwd: detail.cwd } : {}) };
    case "read":
    case "edit":
    case "write":
      return { path: detail.filePath };
    case "search":
      return { query: detail.query };
    case "fetch":
      return { url: detail.url };
    case "unknown":
      return detail.input;
    default:
      return undefined;
  }
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (error !== null && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return (error as { message: string }).message;
  return undefined;
}

function toolRawOutput(item: ToolCallTimelineItem): unknown {
  const out: Record<string, unknown> = {};
  if (item.detail.type === "shell" && item.detail.exitCode !== undefined) out.exitCode = item.detail.exitCode;
  if (item.detail.type === "unknown" && item.detail.output !== undefined && item.detail.output !== null) out.output = item.detail.output;
  if (item.status === "failed") out.error = errorMessage(item.error) ?? "failed";
  if (item.status === "canceled") out.reason = "canceled";
  return Object.keys(out).length === 0 ? undefined : out;
}

/** Paseo's tool call status as ACP's: running in progress, canceled failed (the reason in rawOutput). */
export function toolStatus(status: ToolCallTimelineItem["status"]): ToolCallStatus {
  switch (status) {
    case "running":
      return "in_progress";
    case "completed":
      return "completed";
    case "failed":
    case "canceled":
      return "failed";
  }
}

/** Paseo's todo list as an ACP plan. Paseo keeps no priority, so every entry is `medium`. */
export function planEntries(items: readonly AgentTaskItem[]): PlanEntry[] {
  return items.map((item) => ({
    content: item.text,
    priority: "medium",
    status: item.status ?? (item.completed ? "completed" : "pending"),
  }));
}

/**
 * A `usage_update` from Paseo's usage, when it knows the context window (used and size); the cost
 * when Paseo has one. Paseo's usage without a window (turn_completed's token counts) gives null.
 */
export function usageUpdate(usage: AgentUsage | undefined | null): Extract<SessionUpdate, { sessionUpdate: "usage_update" }> | null {
  if (!usage) return null;
  const used = usage.contextWindowUsedTokens;
  const size = usage.contextWindowMaxTokens;
  if (used === undefined || size === undefined || !Number.isFinite(used) || !Number.isFinite(size)) return null;
  return {
    sessionUpdate: "usage_update",
    used,
    size,
    ...(usage.totalCostUsd !== undefined && Number.isFinite(usage.totalCostUsd) ? { cost: { amount: usage.totalCostUsd, currency: "USD" } } : {}),
  };
}

export interface TimelineMapperOptions {
  /** The ACP session ID of every update (the Paseo agent ID in the bridge). */
  readonly sessionId: string;
  /** Client message IDs this bridge sent before the mapper was made (the wiring adds later ones with `addOwnMessage`). */
  readonly ownMessageIds?: Iterable<string>;
}

/** Where an item comes from: the live subscription, a gap recovery refetch, or a load's replay. */
export type ItemSource = "live" | "recovery" | "history";

/**
 * Maps one Paseo agent's timeline to ACP, keeping what the mapping needs across events: the
 * tool calls already announced, the reasoning run in progress, the client message IDs this bridge
 * sent, and the turns and their origins.
 */
export class TimelineMapper {
  readonly sessionId: string;
  private readonly own = new Set<string>();
  /** Own messages sent whose turn has not started yet, oldest first. */
  private readonly expected: string[] = [];
  private readonly toolCalls = new Set<string>();
  private reasoningId: string | null = null;
  /** The text sent so far per agent message or thought ID, so an overlapping recovered entry sends only what is new. */
  private readonly sentText = new Map<string, string>();
  private readonly turnOrigins = new Map<string, TurnOrigin>();
  /** A turn_started held until the next event says whose turn it is. */
  private heldStart: { turnId: string | null } | null = null;
  /**
   * A user message that came before its turn's `turn_started` (Paseo 0.23), held for it so that a
   * client still sees the turn start first; once sent anyway its updates are gone and it only says
   * whose turn starts.
   */
  private early: { readonly turnId: string; readonly clientMessageId?: string; outputs: MappedOutput[] } | null = null;

  constructor(options: TimelineMapperOptions) {
    this.sessionId = options.sessionId;
    for (const id of options.ownMessageIds ?? []) this.own.add(id);
  }

  /** Records a client message ID this bridge is about to send (call before `send`). */
  addOwnMessage(clientMessageId: string): void {
    this.own.add(clientMessageId);
    this.expected.push(clientMessageId);
  }

  /** Forgets an expected turn when the send failed. */
  abandonOwnMessage(clientMessageId: string): void {
    const at = this.expected.indexOf(clientMessageId);
    if (at >= 0) this.expected.splice(at, 1);
  }

  isOwnMessage(clientMessageId: string | undefined): boolean {
    return clientMessageId !== undefined && this.own.has(clientMessageId);
  }

  /** Records the origin of a turn whose start was missed (seen first in a gap recovery), for its end. */
  noteTurn(turnId: string, origin: TurnOrigin): void {
    this.turnOrigins.set(turnId, origin);
  }

  /** The origin recorded for a turn, if it was seen. */
  turnOrigin(turnId: string): TurnOrigin | undefined {
    return this.turnOrigins.get(turnId);
  }

  /** Forgets announced tool calls and the reasoning run, before a load replays the history again. */
  resetHistory(): void {
    this.toolCalls.clear();
    this.reasoningId = null;
    this.sentText.clear();
    // A held user message is in the history about to be sent; it still says whose turn starts.
    if (this.early !== null) this.early.outputs = [];
  }

  /**
   * The part of a message chunk still to send. Live chunks are appended. A recovered entry is
   * Paseo's merge of every chunk of its message, so only what follows the text already sent is new.
   */
  private unsent(messageId: string, text: string, source: ItemSource): string {
    const sent = this.sentText.get(messageId);
    if (source === "recovery" && sent !== undefined) {
      if (text.startsWith(sent)) {
        this.sentText.set(messageId, text);
        return text.slice(sent.length);
      }
      if (sent.startsWith(text)) return "";
    }
    this.sentText.set(messageId, (sent ?? "") + text);
    return text;
  }

  private update(update: SessionUpdate): MappedOutput {
    return { type: "update", notification: { sessionId: this.sessionId, update } };
  }

  /**
   * One timeline item at a position (for a projected entry, its `seqStart`). `history` (a load)
   * replays the user's own messages too; `live` and `recovery` leave out the ones this bridge sent.
   */
  item(item: AgentTimelineItem, at: TimelinePosition, source: ItemSource): MappedOutput[] {
    if (item.type !== "reasoning") this.reasoningId = null;
    switch (item.type) {
      case "user_message": {
        if (source !== "history" && this.isOwnMessage(item.clientMessageId)) return [];
        if (item.text === "") return [];
        const messageId = item.messageId ?? item.clientMessageId ?? `user-${at.epoch}-${at.seq}`;
        return [this.update({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: item.text } })];
      }
      case "assistant_message": {
        const messageId = item.messageId ?? `assistant-${at.epoch}-${at.seq}`;
        const text = this.unsent(messageId, item.text, source);
        if (text === "") return [];
        return [this.update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } })];
      }
      case "reasoning": {
        // A projected entry is a whole run (its seqStart the run's first chunk); live chunks continue the run.
        if (source !== "live" || this.reasoningId === null) this.reasoningId = `reasoning-${at.epoch}-${at.seq}`;
        const text = this.unsent(this.reasoningId, item.text, source);
        if (text === "") return [];
        return [this.update({ sessionUpdate: "agent_thought_chunk", messageId: this.reasoningId, content: { type: "text", text } })];
      }
      case "tool_call":
        return [this.update(this.toolCall(item))];
      case "todo":
        return [this.update({ sessionUpdate: "plan", entries: planEntries(item.items) })];
      case "error":
        return [
          this.update({
            sessionUpdate: "agent_message_chunk",
            messageId: `error-${at.epoch}-${at.seq}`,
            content: { type: "text", text: item.message },
            _meta: { paseo: { kind: "error" } },
          }),
        ];
      case "notification":
        return [
          this.update({
            sessionUpdate: "agent_message_chunk",
            messageId: `notification-${at.epoch}-${at.seq}`,
            content: { type: "text", text: item.message },
            _meta: { paseo: { kind: "notification", level: item.level } },
          }),
        ];
      default:
        // compaction, plugin: nothing a plain client can show.
        return [];
    }
  }

  private toolCall(item: ToolCallTimelineItem): SessionUpdate {
    const first = !this.toolCalls.has(item.callId);
    this.toolCalls.add(item.callId);
    const content = toolContent(item.detail);
    const locations = toolLocations(item.detail);
    const rawInput = toolRawInput(item.detail);
    const rawOutput = toolRawOutput(item);
    const common = {
      toolCallId: item.callId,
      title: toolTitle(item),
      kind: toolKind(item),
      status: toolStatus(item.status),
      ...(content.length > 0 ? { content } : {}),
      ...(locations.length > 0 ? { locations } : {}),
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(rawOutput !== undefined ? { rawOutput } : {}),
    };
    return first ? { sessionUpdate: "tool_call", ...common } : { sessionUpdate: "tool_call_update", ...common };
  }

  /** One projected entry of a refetch page (a load replays with `history`, a gap recovery with `recovery`). */
  entry(entry: PaseoTimelineEntry, epoch: string, source: Exclude<ItemSource, "live">): MappedOutput[] {
    return this.item(entry.item as AgentTimelineItem, { epoch, seq: entry.seqStart }, source);
  }

  /** Every entry of a page, in order. */
  page(page: PaseoTimelinePage, source: Exclude<ItemSource, "live">): MappedOutput[] {
    return page.entries.flatMap((entry) => this.entry(entry, page.epoch, source));
  }

  private turn(turnId: string | null, state: TurnState, origin: TurnOrigin, extra: Partial<PaseoTurnParams> = {}, usage?: AgentUsage): MappedOutput {
    return { type: "turn", params: { sessionId: this.sessionId, turnId, state, origin, ...extra }, ...(usage ? { usage } : {}) };
  }

  /** Releases a held `turn_started`, deciding its origin by `clientMessageId` when its user message is known. */
  private releaseStart(clientMessageId?: string): MappedOutput[] {
    const held = this.heldStart;
    if (held === null) return [];
    this.heldStart = null;
    let origin: TurnOrigin;
    if (clientMessageId !== undefined) {
      origin = this.isOwnMessage(clientMessageId) ? "self" : "other";
      if (origin === "self") this.abandonOwnMessage(clientMessageId);
    } else {
      // No user message to go by: the oldest own message still waiting for its turn, if any.
      origin = this.expected.length > 0 ? "self" : "other";
      if (origin === "self") this.expected.shift();
    }
    if (held.turnId !== null) this.turnOrigins.set(held.turnId, origin);
    return [this.turn(held.turnId, "started", origin)];
  }

  /**
   * Releases a `turn_started` or a user message still held because nothing followed it (call from a
   * short timer). Normally the other of the two follows at once.
   */
  flush(): MappedOutput[] {
    const message = this.early?.outputs ?? [];
    if (this.early !== null) this.early.outputs = [];
    return [...message, ...this.releaseStart()];
  }

  /** Whether something waits for the next event, or for `flush`. */
  get holding(): boolean {
    return this.heldStart !== null || (this.early?.outputs.length ?? 0) > 0;
  }

  private endOrigin(turnId: string | undefined): TurnOrigin {
    if (turnId === undefined) return "other";
    return this.turnOrigins.get(turnId) ?? "other";
  }

  /**
   * One message of the agent's timeline subscription. The turn's user message has the clientMessageId
   * that says whose turn it is, and Paseo sends it after `turn_started` (up to 0.20 at least) or
   * before it (0.23): whichever comes first is held until the next event, and the start goes out first.
   */
  stream(message: PaseoAgentTimelineEvent): MappedOutput[] {
    const event = message.event as AgentStreamEvent | { type: "replacement"; epoch: string } | { type: "subscription_restored" } | { type: "error"; error: string };
    switch (event.type) {
      case "replacement":
        this.heldStart = null;
        this.early = null;
        return [{ type: "reset", reason: "replacement", epoch: event.epoch }];
      case "subscription_restored":
        return [...this.flush(), { type: "restored" }];
      case "error":
        return [{ type: "subscription_error", error: event.error }];
      default:
        break;
    }
    const seq = (message as { seq?: number }).seq;
    const epoch = (message as { epoch?: string }).epoch;
    switch (event.type) {
      case "turn_started": {
        const early = this.early;
        this.early = null;
        if (early !== null && early.turnId === event.turnId) {
          this.heldStart = { turnId: early.turnId };
          return [...this.releaseStart(early.clientMessageId), ...early.outputs];
        }
        const out = [...(early?.outputs ?? []), ...this.releaseStart()];
        this.heldStart = { turnId: event.turnId ?? null };
        return out;
      }
      case "timeline": {
        const item = event.item;
        if (item.type === "user_message" && event.turnId !== undefined && this.heldStart === null && !this.turnOrigins.has(event.turnId)) {
          const before = this.flush();
          const outputs = this.item(item, { epoch: epoch ?? "unknown", seq: seq ?? 0 }, "live");
          this.early = { turnId: event.turnId, ...(item.clientMessageId === undefined ? {} : { clientMessageId: item.clientMessageId }), outputs };
          return before;
        }
        const out =
          item.type === "user_message" && this.heldStart !== null && (event.turnId === undefined || event.turnId === this.heldStart.turnId)
            ? this.releaseStart(item.clientMessageId)
            : this.flush();
        // Live timeline events carry seq and epoch in 0.17.5; the fallback only keeps IDs defined.
        return [...out, ...this.item(item, { epoch: epoch ?? "unknown", seq: seq ?? 0 }, "live")];
      }
      case "turn_completed": {
        const out = this.flush();
        const usage = usageUpdate(event.usage);
        return [...out, ...(usage ? [this.update(usage)] : []), this.endTurn(event.turnId, "completed", {}, event.usage)];
      }
      case "turn_canceled":
        return [...this.flush(), this.endTurn(event.turnId, "cancelled", { reason: event.reason })];
      case "turn_failed":
        return [
          ...this.flush(),
          this.endTurn(event.turnId, "failed", {
            error: { message: event.error, ...(event.code !== undefined ? { code: event.code } : {}), ...(event.diagnostic !== undefined ? { diagnostic: event.diagnostic } : {}) },
          }),
        ];
      case "usage_updated": {
        const usage = usageUpdate(event.usage);
        return [...this.flush(), ...(usage ? [this.update(usage)] : [])];
      }
      case "permission_requested":
        return [...this.flush(), { type: "permission_requested", request: event.request, ...(event.turnId !== undefined ? { turnId: event.turnId } : {}) }];
      case "permission_resolved":
        return [...this.flush(), { type: "permission_resolved", requestId: event.requestId, resolution: event.resolution }];
      default:
        // thread_started, attention_required, mode_changed, model_changed, thinking_option_changed:
        // nothing in this mapping (config options are for a later change).
        return [];
    }
  }

  private endTurn(turnId: string | undefined, state: Exclude<TurnState, "started">, extra: Partial<PaseoTurnParams>, usage?: AgentUsage): MappedOutput {
    const origin = this.endOrigin(turnId);
    if (turnId !== undefined) this.turnOrigins.delete(turnId);
    return this.turn(turnId ?? null, state, origin, extra, usage);
  }
}

/** The ACP `session/update` notifications of a list of outputs, in order (for tests and simple wiring). */
export function updatesOf(outputs: readonly MappedOutput[]): SessionNotification[] {
  return outputs.flatMap((output) => (output.type === "update" ? [output.notification] : []));
}
