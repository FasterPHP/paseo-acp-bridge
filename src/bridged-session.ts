// One Paseo agent bridged as one ACP session: its timeline subscription, the mapping of its events
// to ACP (src/timeline.ts), the cursor of what was sent (src/timeline-sync.ts), the open prompt
// with the turn rule, and the open permission requests (src/permissions.ts).
//
// Everything sent to the client for a session goes through one queue, in the order Paseo gave it,
// so updates, `_paseo/*` notifications, permission requests and the prompt's answer never overtake
// each other.
//
// - Load: subscribe first and buffer live events, replay the whole history from `timeline.refetch`
//   pages (from the start), then the buffered events not already replayed, then answer.
// - Resume and new: subscribe and buffer, read the tail position, then send only what follows it.
// - Prompt: refused with `turn_running` while a turn this bridge did not start runs (from the live
//   subscription and a fresh snapshot); otherwise sent with the bridge's own client message ID and
//   an explicit active-turn behaviour, and answered only on that turn's terminal event.
// - Permissions: one ACP request per Paseo request, answered with the exact action ID; when Paseo
//   resolves a request still open here, `_paseo/permission_resolved` and then `$/cancel_request`;
//   when this client's answer lost, `_paseo/permission_resolved` with the real outcome.
//
// Hooks for reconnect and gap recovery (not built yet): `cursor` holds what was sent; a live `gap`
// calls `onGap`, and `subscription_restored` arrives at `onRestored`, where a recovery would buffer
// live events, refetch after `cursor.position`, and re-read the snapshot (open prompt, pending
// permissions).
import { RequestError, type AgentSideConnection, type PromptResponse, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { PaseoAgent, PaseoAgentHandle, PaseoAgentTimelineEvent } from "@getpaseo/client";
import type { AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { bridgeError } from "./errors.ts";
import type { DebugLog } from "./log.ts";
import type { PaseoConnection } from "./paseo-adapter.ts";
import { permissionResolvedParams, toPaseoResponse, toRequestPermission } from "./permissions.ts";
import { TimelineMapper, usageUpdate, type MappedOutput, type PaseoTimelinePage, type PaseoTurnParams } from "./timeline.ts";
import { TimelineBackfill, TimelineCursor } from "./timeline-sync.ts";

export const TURN_NOTIFICATION = "_paseo/turn";
export const PERMISSION_RESOLVED_NOTIFICATION = "_paseo/permission_resolved";
export const TIMELINE_RESET_NOTIFICATION = "_paseo/timeline_reset";

/**
 * The active-turn behaviour every prompt states. Paseo's default for a human sender interrupts a
 * running turn; the bridge refuses a prompt while another client's turn runs, and `steer` covers
 * the moment between that check and the daemon receiving the message (the text joins a turn that
 * has just started instead of ending it). On an idle agent `steer` starts an ordinary turn.
 */
export const ACTIVE_TURN_BEHAVIOR = "steer" as const;

/** How long a `turn_started` may wait for the turn's user message before it is sent anyway. */
export const START_FLUSH_MS = 200;

/** The bound on the snapshot reads the bridge makes on its own (usage, the turn rule). */
export const SNAPSHOT_TIMEOUT_MS = 3000;

export const TURN_RUNNING_MESSAGE = "a turn started on another Paseo client is running; wait for it to end or cancel it";

/** What a session needs from the bridge around it. */
export interface SessionIo {
  readonly client: AgentSideConnection;
  /** The live daemon connection (throws `daemon_unreachable` while there is none). */
  connection(): PaseoConnection;
  notify(method: string, params: Record<string, unknown>): Promise<void>;
  readonly log: DebugLog;
}

interface OpenPrompt {
  readonly clientMessageId: string;
  /** The Paseo turn the prompt's message landed in, once known. */
  turnId: string | null;
  cancelRequested: boolean;
  readonly resolve: (response: PromptResponse) => void;
  readonly reject: (error: unknown) => void;
}

interface OpenPermission {
  readonly request: AgentPermissionRequest;
  readonly controller: AbortController;
  /** What this client answered (as sent to Paseo), `cancelled`, or undefined while open at the client. */
  clientAnswer: AgentPermissionResponse | "cancelled" | undefined;
  /** Withdrawn from the client because Paseo resolved it first. */
  withdrawn: boolean;
}

function timeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
    }),
  ]);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface BridgedSessionOptions {
  readonly agentId: string;
  readonly handle: PaseoAgentHandle;
  readonly io: SessionIo;
  /** Entries per `timeline.refetch` page in a load. */
  readonly pageLimit?: number;
}

export class BridgedSession {
  readonly sessionId: string;
  readonly handle: PaseoAgentHandle;
  readonly mapper: TimelineMapper;
  /** The `(epoch, seq)` positions already sent (where a gap recovery would start from). */
  cursor: TimelineCursor = new TimelineCursor();
  /** Called for a live event that leaves positions unsent before it (no recovery is built yet). */
  onGap: (epoch: string, seq: number) => void;
  /** Called on `subscription_restored`, after a reconnect (no recovery is built yet). */
  onRestored: () => void;

  private readonly io: SessionIo;
  private readonly pageLimit: number;
  private unsubscribe: (() => void) | undefined;
  /** Live events held while a load or resume reads the daemon; null when they are sent at once. */
  private buffered: PaseoAgentTimelineEvent[] | null = null;
  private queue: Promise<void> = Promise.resolve();
  private prompt: OpenPrompt | null = null;
  /** A running turn this bridge did not start. */
  private foreignTurnId: string | null = null;
  private readonly endedTurns = new Set<string>();
  private readonly permissions = new Map<string, OpenPermission>();
  private readonly resolvedPermissions = new Set<string>();
  private lastUsage: string | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(options: BridgedSessionOptions) {
    this.sessionId = options.agentId;
    this.handle = options.handle;
    this.io = options.io;
    this.pageLimit = options.pageLimit ?? 200;
    this.mapper = new TimelineMapper({ sessionId: options.agentId });
    this.onGap = (epoch, seq) => this.io.log.log("timeline gap (not recovered in this version)", { sessionId: this.sessionId, epoch, seq, after: this.cursor.position });
    this.onRestored = () => this.io.log.log("subscription restored (missed events are not recovered in this version)", { sessionId: this.sessionId, cursor: this.cursor.position });
  }

  /** Whether a prompt of this bridge is waiting for its turn to end. */
  get promptOpen(): boolean {
    return this.prompt !== null;
  }

  /** Runs `step` after everything queued so far; resolves with its result. */
  private enqueue<T>(step: () => Promise<T>): Promise<T> {
    const run = this.queue.then(step);
    this.queue = run.then(
      () => undefined,
      (error: unknown) => this.io.log.log("session step failed", { sessionId: this.sessionId, error: message(error) }),
    );
    return run;
  }

  private later(ms: number, step: () => Promise<void>): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed) void this.enqueue(step);
    }, ms);
    this.timers.add(timer);
  }

  private async subscribe(): Promise<void> {
    this.unsubscribe?.();
    this.buffered = [];
    const subscription = this.handle.timeline.subscribe((event) => this.onLive(event));
    this.unsubscribe = () => subscription();
    await (subscription as unknown as { ready?: Promise<void> }).ready;
  }

  private onLive(event: PaseoAgentTimelineEvent): void {
    if (this.closed) return;
    if (this.buffered !== null) {
      this.buffered.push(event);
      return;
    }
    void this.enqueue(() => this.applyLive(event, true));
  }

  /** One live event: dedupe by position, map, send. `classify` is false for events a backfill already checked. */
  private async applyLive(event: PaseoAgentTimelineEvent, classify: boolean): Promise<void> {
    if (this.closed) return;
    const seq = (event as { seq?: number }).seq;
    const epoch = (event as { epoch?: string }).epoch;
    if (classify && event.event.type === "timeline" && seq !== undefined && epoch !== undefined) {
      const kind = this.cursor.classifyLive(epoch, seq);
      if (kind === "duplicate") return;
      if (kind === "gap") this.onGap(epoch, seq);
      if (kind === "epoch_changed") await this.io.notify(TIMELINE_RESET_NOTIFICATION, { sessionId: this.sessionId, reason: "epoch_changed" });
      this.cursor.apply(epoch, seq);
    }
    if (event.event.type === "timeline" && this.prompt !== null) {
      const item = event.event.item as { type: string; clientMessageId?: string };
      const turnId = (event.event as { turnId?: string }).turnId;
      if (item.type === "user_message" && item.clientMessageId === this.prompt.clientMessageId && turnId !== undefined) this.prompt.turnId = turnId;
    }
    await this.emit(this.mapper.stream(event));
    if (event.event.type === "turn_started") this.later(START_FLUSH_MS, () => this.emit(this.mapper.flush()));
  }

  /** Sends what the mapper made of an event, in order, and acts on turns and permissions. */
  private async emit(outputs: readonly MappedOutput[]): Promise<void> {
    for (const output of outputs) {
      if (this.closed) return;
      switch (output.type) {
        case "update":
          await this.io.client.sessionUpdate(output.notification);
          break;
        case "turn":
          await this.onTurn(output.params);
          break;
        case "permission_requested":
          this.issuePermission(output.request);
          break;
        case "permission_resolved":
          await this.onPermissionResolved(output.requestId, output.resolution);
          break;
        case "reset":
          this.io.log.log("timeline replaced", { sessionId: this.sessionId, epoch: output.epoch });
          await this.io.notify(TIMELINE_RESET_NOTIFICATION, { sessionId: this.sessionId, reason: output.reason });
          break;
        case "restored":
          this.onRestored();
          break;
        case "subscription_error":
          this.io.log.log("timeline subscription error", { sessionId: this.sessionId, error: output.error });
          break;
      }
    }
  }

  private async onTurn(params: PaseoTurnParams): Promise<void> {
    const { turnId, state, origin } = params;
    if (state === "started") {
      if (origin === "other" && turnId !== null) this.foreignTurnId = turnId;
      if (origin === "self" && this.prompt !== null) {
        this.prompt.turnId ??= turnId;
        if (this.prompt.cancelRequested) void this.cancelInPaseo();
      }
      await this.io.notify(TURN_NOTIFICATION, { ...params });
      return;
    }
    if (turnId !== null) this.endedTurns.add(turnId);
    if (turnId !== null && this.foreignTurnId === turnId) this.foreignTurnId = null;
    await this.sendUsage();
    await this.io.notify(TURN_NOTIFICATION, { ...params });
    const prompt = this.prompt;
    if (prompt === null) return;
    if (origin !== "self" && (prompt.turnId === null || prompt.turnId !== turnId)) return;
    this.prompt = null;
    if (state === "completed") prompt.resolve({ stopReason: "end_turn" });
    else if (state === "cancelled") prompt.resolve({ stopReason: "cancelled" });
    else {
      const error = params.error;
      prompt.reject(
        new RequestError(-32603, `the turn failed: ${error?.message ?? "unknown error"}`, {
          paseo: { turn: "failed", turnId, ...(error?.code !== undefined ? { code: error.code } : {}), ...(error?.diagnostic !== undefined ? { diagnostic: error.diagnostic } : {}) },
        }),
      );
    }
  }

  /** Sends `usage_update` from the agent snapshot's `lastUsage` when it changed (Paseo puts no usage event on the timeline of an ACP provider). */
  private async sendUsage(snapshot?: PaseoAgent | null): Promise<void> {
    let agent = snapshot;
    if (agent === undefined) {
      try {
        agent = (await timeout(this.handle.refresh(), SNAPSHOT_TIMEOUT_MS, "the snapshot"))?.agent ?? null;
      } catch (error) {
        this.io.log.log("usage not read", { sessionId: this.sessionId, error: message(error) });
        return;
      }
    }
    const update = usageUpdate(agent?.lastUsage);
    if (update === null) return;
    const key = JSON.stringify(update);
    if (key === this.lastUsage) return;
    this.lastUsage = key;
    await this.io.client.sessionUpdate({ sessionId: this.sessionId, update });
  }

  private applySnapshot(agent: PaseoAgent | null | undefined): void {
    const active = agent?.activeTurn;
    if (active && !this.endedTurns.has(active.turnId) && this.prompt === null) this.foreignTurnId = active.turnId;
  }

  /** Issues each of the snapshot's pending permissions not yet issued (after the response that opens the session). */
  private issuePending(agent: PaseoAgent | null | undefined): void {
    const pending = agent?.pendingPermissions ?? [];
    if (pending.length === 0) return;
    this.later(0, async () => {
      for (const request of pending) this.issuePermission(request);
    });
  }

  /**
   * `session/load`: subscribe (buffering), replay every entry from the start in pages, then the
   * buffered events not already replayed, then (after the caller answers) the open permissions.
   * Returns the agent's snapshot from the last page.
   */
  load(): Promise<PaseoAgent | null> {
    return this.enqueue(async () => {
      this.mapper.resetHistory();
      const backfill = new TimelineBackfill(new TimelineCursor(), this.pageLimit);
      this.cursor = backfill.cursor;
      this.lastUsage = null;
      await this.subscribe();
      let snapshot: PaseoAgent | null = null;
      let reset = false;
      for (let pages = 0; pages < 10_000; pages++) {
        const page: PaseoTimelinePage = await this.handle.timeline.refetch(backfill.request());
        snapshot = (page.agent as PaseoAgent | null | undefined) ?? snapshot;
        const result = backfill.accept(page);
        if (result.kind === "error") throw new Error(`the timeline could not be read: ${result.error}`);
        if (result.kind === "reset") {
          reset = true;
          await this.io.notify(TIMELINE_RESET_NOTIFICATION, { sessionId: this.sessionId, reason: result.reason });
          break;
        }
        for (const { entry, coverage } of result.entries) await this.emit(this.mapper.entry(entry, page.epoch, coverage === "overlap" ? "recovery" : "history"));
        if (result.done) break;
      }
      this.applySnapshot(snapshot);
      await this.sendUsage(snapshot);
      // The events that arrived meanwhile: those the replay did not hold, in order. Events can
      // still arrive while these are sent, so drain until nothing is left, then go live.
      for (;;) {
        const events = this.buffered?.splice(0) ?? [];
        if (events.length === 0) break;
        for (const event of events) backfill.buffer(event);
        for (const event of backfill.drain()) await this.applyLive(event, false);
      }
      this.buffered = null;
      if (!reset) this.issuePending(snapshot);
      return snapshot;
    });
  }

  /**
   * `session/resume` (and a new session): subscribe (buffering), read the tail position, send only
   * the buffered events after it, then (after the caller answers) the open permissions.
   */
  resume(): Promise<PaseoAgent | null> {
    return this.enqueue(async () => {
      await this.subscribe();
      const tail: PaseoTimelinePage = await this.handle.timeline.refetch({ direction: "tail", limit: 1 });
      const seq = tail.endCursor?.seq ?? tail.window?.maxSeq ?? 0;
      this.cursor = new TimelineCursor({ epoch: tail.epoch, seq });
      const snapshot = (tail.agent as PaseoAgent | null | undefined) ?? null;
      this.applySnapshot(snapshot);
      if (snapshot?.lastUsage) this.lastUsage = JSON.stringify(usageUpdate(snapshot.lastUsage));
      for (;;) {
        const events = this.buffered?.splice(0) ?? [];
        if (events.length === 0) break;
        for (const event of events) await this.applyLive(event, true);
      }
      this.buffered = null;
      this.issuePending(snapshot);
      return snapshot;
    });
  }

  /** Whether a turn this bridge did not start is running, by the live subscription and a fresh snapshot. */
  private async foreignTurnRunning(): Promise<boolean> {
    if (this.foreignTurnId !== null) return true;
    const agent = (await timeout(this.handle.refresh(), SNAPSHOT_TIMEOUT_MS, "the snapshot"))?.agent;
    const active = agent?.activeTurn;
    if (active && !this.endedTurns.has(active.turnId)) return true;
    if (active === undefined && agent?.status === "running") return true;
    return false;
  }

  /** `session/prompt`: the turn rule, then the send; resolves on the turn's terminal event. */
  async send(text: string): Promise<PromptResponse> {
    if (this.prompt !== null) throw RequestError.invalidRequest({ sessionId: this.sessionId }, "a prompt is already running on this session");
    if (await this.foreignTurnRunning()) {
      this.io.log.log("prompt refused: turn_running", { sessionId: this.sessionId, turnId: this.foreignTurnId });
      throw bridgeError("turn_running", TURN_RUNNING_MESSAGE, { sessionId: this.sessionId });
    }
    if (this.prompt !== null) throw RequestError.invalidRequest({ sessionId: this.sessionId }, "a prompt is already running on this session");
    const clientMessageId = `paseo-acp-bridge-${crypto.randomUUID()}`;
    let resolve!: (response: PromptResponse) => void;
    let reject!: (error: unknown) => void;
    const answered = new Promise<PromptResponse>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    this.mapper.addOwnMessage(clientMessageId);
    this.prompt = { clientMessageId, turnId: null, cancelRequested: false, resolve, reject };
    this.io.log.log("send", { sessionId: this.sessionId, clientMessageId, activeTurnBehavior: ACTIVE_TURN_BEHAVIOR });
    try {
      await this.handle.send(text, { messageId: clientMessageId, activeTurnBehavior: ACTIVE_TURN_BEHAVIOR });
    } catch (error) {
      this.mapper.abandonOwnMessage(clientMessageId);
      if (this.prompt?.clientMessageId === clientMessageId) this.prompt = null;
      throw new RequestError(-32603, `the prompt could not be sent to Paseo: ${message(error)}`, { sessionId: this.sessionId });
    }
    return answered;
  }

  private async cancelInPaseo(): Promise<void> {
    try {
      await this.io.connection().cancelAgent(this.sessionId);
    } catch (error) {
      this.io.log.log("cancel failed", { sessionId: this.sessionId, error: message(error) });
    }
  }

  /**
   * `session/cancel`: cancels the running turn in Paseo when this bridge's prompt is open. A turn
   * another client started is never cancelled by a client that has no prompt in it.
   */
  async cancel(): Promise<void> {
    const prompt = this.prompt;
    if (prompt === null) {
      this.io.log.log("cancel ignored: no prompt of this bridge is open", { sessionId: this.sessionId });
      return;
    }
    prompt.cancelRequested = true;
    await this.cancelInPaseo();
  }

  private issuePermission(request: AgentPermissionRequest): void {
    if (this.closed || this.permissions.has(request.id) || this.resolvedPermissions.has(request.id)) return;
    const entry: OpenPermission = { request, controller: new AbortController(), clientAnswer: undefined, withdrawn: false };
    this.permissions.set(request.id, entry);
    const params = toRequestPermission(this.sessionId, request);
    this.io.log.log("permission requested", { sessionId: this.sessionId, permissionId: request.id, options: params.options.map((option) => option.optionId) });
    const answer = this.io.client.request("session/request_permission", params, { cancellationSignal: entry.controller.signal }) as Promise<RequestPermissionResponse>;
    answer.then(
      (response) => this.onClientAnswer(entry, response),
      (error: unknown) => {
        this.io.log.log("permission request ended without an answer", { sessionId: this.sessionId, permissionId: request.id, error: message(error) });
        if (entry.clientAnswer === undefined) entry.clientAnswer = "cancelled";
      },
    );
  }

  private async onClientAnswer(entry: OpenPermission, response: RequestPermissionResponse): Promise<void> {
    if (entry.withdrawn || entry.clientAnswer !== undefined) return;
    const paseo = toPaseoResponse(entry.request, response.outcome);
    entry.clientAnswer = paseo ?? "cancelled";
    this.io.log.log("permission answered by the client", { sessionId: this.sessionId, permissionId: entry.request.id, selectedActionId: paseo?.selectedActionId ?? null });
    if (paseo === null) return;
    try {
      await this.handle.respondToPermission({ requestId: entry.request.id, response: paseo });
    } catch (error) {
      // Resolved elsewhere first, most likely: Paseo's resolution tells the client the real outcome.
      this.io.log.log("permission answer not taken", { sessionId: this.sessionId, permissionId: entry.request.id, error: message(error) });
    }
  }

  private async onPermissionResolved(requestId: string, resolution: AgentPermissionResponse): Promise<void> {
    this.resolvedPermissions.add(requestId);
    const entry = this.permissions.get(requestId);
    if (entry === undefined) return;
    this.permissions.delete(requestId);
    const notice = permissionResolvedParams(this.sessionId, { requestId, resolution }, entry.request);
    const answer = entry.clientAnswer;
    if (answer === undefined) {
      // Still open at the client: answered on another client. The notification first, so a client
      // that knows it can label the dismissal; then the standard withdrawal.
      entry.withdrawn = true;
      await this.io.notify(PERMISSION_RESOLVED_NOTIFICATION, { ...notice });
      entry.controller.abort();
      return;
    }
    if (answer === "cancelled") return;
    if (answer.behavior !== resolution.behavior || (answer.selectedActionId ?? null) !== (resolution.selectedActionId ?? null)) {
      // This client's answer lost: tell it what was decided.
      await this.io.notify(PERMISSION_RESOLVED_NOTIFICATION, { ...notice });
    }
  }

  /** Detach: release the subscription and timers; the agent, its turn and its requests are left as they are. */
  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
