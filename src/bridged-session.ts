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
// - Gap recovery (design 7.7): after a reconnect (`subscription_restored`) every later live event
//   is held, the timeline is fetched after `cursor` page by page and each missed row sent once
//   (an entry overlapping rows already sent gives only what is new), then the held events not
//   already covered, then the agent snapshot is read again: turns that ended during the cut are
//   ended here (Paseo keeps no turn events for a late reader), requests answered meanwhile are
//   withdrawn, requests still open are issued once. A live event that skips positions starts the
//   same fetch. When Paseo says the history was replaced or cannot be read after the cursor, the
//   client gets `_paseo/timeline_reset` instead, and live events go on from the tail.
// - Delivery check: a prompt whose send lost its acknowledgement (the connection dropped after it
//   was written) is never sent again; the recovery looks for its client message ID in the
//   timeline, and waits for that turn when found, or fails the prompt with `delivery_unconfirmed`.
import { RequestError, type AgentContext, type PromptResponse, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { PaseoAgent, PaseoAgentHandle, PaseoAgentTimelineEvent } from "@getpaseo/client";
import type { AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { bridgeError } from "./errors.ts";
import type { DebugLog } from "./log.ts";
import type { PaseoConnection } from "./paseo-adapter.ts";
import { permissionResolvedParams, toPaseoResponse, toRequestPermission } from "./permissions.ts";
import { TimelineMapper, usageUpdate, type MappedOutput, type PaseoTimelineEntry, type PaseoTimelinePage, type PaseoTurnParams } from "./timeline.ts";
import { TimelineBackfill, TimelineCursor, type ResetReason } from "./timeline-sync.ts";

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

/** How long a `turn_started` and the turn's user message may wait for each other before the first is sent anyway. */
export const START_FLUSH_MS = 200;

/** The bound on the snapshot reads the bridge makes on its own (usage, the turn rule). */
export const SNAPSHOT_TIMEOUT_MS = 3000;

/** The bound on each `timeline.refetch` of a recovery. */
export const REFETCH_TIMEOUT_MS = 15_000;

export const DELIVERY_UNCONFIRMED_MESSAGE =
  "The prompt may not have reached Paseo: the connection was lost before the daemon confirmed it, and it is not in the agent's timeline; it was not sent again";

/** How long a `cancelled` end nobody asked for waits to see whether the daemon connection is lost (a daemon shutting down cancels its running turns first). */
export const UNREQUESTED_CANCEL_HOLD_MS = 2500;

export const DAEMON_STOPPED_MESSAGE = "Paseo stopped while this turn was running";

/** A turn whose end was missed while the snapshot after the recovery shows the agent closed: it never finished (Paseo 0.20 closes agents on a stop without ending their turns). */
export const AGENT_CLOSED_MESSAGE = "Paseo closed the agent while this turn was running";

export const TURN_RUNNING_MESSAGE = "A turn is already running; wait for it to end or cancel it";

/** What a session needs from the bridge around it. */
export interface SessionIo {
  readonly client: AgentContext;
  /** The live daemon connection (throws `daemon_unreachable` while there is none). */
  connection(): PaseoConnection;
  notify(method: string, params: Record<string, unknown>): Promise<void>;
  readonly log: DebugLog;
  /** Whether the daemon connection is up now (absent: assumed up). */
  connectionUp?(): boolean;
  /** Calls `listener` when the connection leaves `connected`; returns the way to stop. */
  onConnectionLost?(listener: () => void): () => void;
}

interface OpenPrompt {
  readonly clientMessageId: string;
  /** `unconfirmed`: written to the daemon, but the connection was lost before its acknowledgement. */
  delivery: "sending" | "acknowledged" | "unconfirmed";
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

/**
 * Whether a failed send may still have reached the daemon: the SDK wrote it, then lost the
 * connection (`outcome: "unknown"`) or the answer's deadline passed. A send that was never written
 * (refused while disconnected, or still queued when the queue timed out) did not.
 */
export function deliveryUnknown(error: unknown): boolean {
  const record = error as { name?: unknown; code?: unknown; outcome?: unknown; message?: unknown } | null;
  if (record === null || typeof record !== "object" || record.name !== "DaemonConnectionError") return false;
  if (record.outcome === "unknown") return true;
  return record.code === "DAEMON_REQUEST_TIMEOUT" && typeof record.message === "string" && record.message.startsWith("No response to");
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
  /** A pause between logging a send and writing it (tests only). */
  readonly sendDelayMs?: number;
  /** The provider's label, for messages (`session_unreadable`). */
  readonly providerLabel?: () => string;
  /** Called after each turn's end has been sent (the commands check). */
  readonly onTurnEnd?: () => void;
  /** The daemon's target, for the data of `session_unreadable`. */
  readonly target?: () => string;
  /** Whether the daemon connection is up now (absent: assumed up). */
  readonly connectionUp?: () => boolean;
  /** Calls `listener` when the connection leaves `connected`; returns the way to stop. */
  readonly onConnectionLost?: (listener: () => void) => () => void;
}

/** The message of `session_unreadable` and of the `unreadable` reset. */
export function unreadableMessage(label: string, reason: string): string {
  return `Paseo restarted and cannot reopen this session: ${label} cannot resume sessions (${reason})`;
}

export class BridgedSession {
  readonly sessionId: string;
  /** The agent's handle on the live connection (replaced by `rebind` after a given-up connection). */
  handle: PaseoAgentHandle;
  readonly mapper: TimelineMapper;
  /** The `(epoch, seq)` positions already sent (where a gap recovery starts from). */
  cursor: TimelineCursor = new TimelineCursor();

  private readonly io: SessionIo;
  private readonly pageLimit: number;
  private readonly sendDelayMs: number;
  private unsubscribe: (() => void) | undefined;
  /** Live events held while a load or resume reads the daemon; null when they are sent at once. */
  private buffered: PaseoAgentTimelineEvent[] | null = null;
  private queue: Promise<void> = Promise.resolve();
  private prompt: OpenPrompt | null = null;
  /** A running turn this bridge did not start. */
  private foreignTurnId: string | null = null;
  private readonly endedTurns = new Set<string>();
  /** Turns whose start the client was told of (live or recovered). */
  private readonly seenTurns = new Set<string>();
  /** Turns whose recovered items hold an error (for the inferred state of an end missed in a cut). */
  private readonly failedTurns = new Set<string>();
  /** A `subscription_restored` arrived while a recovery ran: run it again. */
  private recoverAgain = false;
  private readonly permissions = new Map<string, OpenPermission>();
  private readonly resolvedPermissions = new Set<string>();
  private lastUsage: string | null = null;
  /** Why the daemon cannot reopen the agent's provider session, once a recovery found it unreadable. */
  private unreadableReason: string | null = null;
  private readonly providerLabel: () => string;
  private readonly onTurnEnd: (() => void) | undefined;
  private readonly target: (() => string) | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Holds of an unrequested `cancelled` end, each ending its wait (as `cancelled`) when called. */
  private readonly held = new Set<() => void>();
  private closed = false;

  constructor(options: BridgedSessionOptions) {
    this.sessionId = options.agentId;
    this.handle = options.handle;
    this.io = options.io;
    this.pageLimit = options.pageLimit ?? 200;
    this.sendDelayMs = options.sendDelayMs ?? 0;
    this.providerLabel = options.providerLabel ?? (() => "the provider");
    this.onTurnEnd = options.onTurnEnd;
    this.target = options.target;
    this.mapper = new TimelineMapper({ sessionId: options.agentId });
  }

  /** The connection was given up on: this session's handle and subscription are dead until `rebind`. */
  stale = false;

  /**
   * The daemon connection was given up on: the open prompt fails with `error`, the dead
   * subscription is dropped, and the session waits for `rebind` on the next connection.
   */
  connectionGivenUp(error: RequestError): void {
    if (this.closed) return;
    this.stale = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.buffered = null;
    const prompt = this.prompt;
    if (prompt !== null) {
      this.prompt = null;
      this.mapper.abandonOwnMessage(prompt.clientMessageId);
      prompt.reject(error);
    }
  }

  /**
   * The daemon stopped while the connection was lost: the open prompt fails with `turn_failed`
   * (`DAEMON_STOPPED_MESSAGE`). The subscription stays, so a daemon started again is recovered as
   * after any cut. Says whether a prompt was open.
   */
  daemonStopped(): boolean {
    const prompt = this.prompt;
    if (this.closed || prompt === null) return false;
    this.prompt = null;
    this.mapper.abandonOwnMessage(prompt.clientMessageId);
    this.io.log.log("prompt failed: the daemon stopped", { sessionId: this.sessionId, turnId: prompt.turnId });
    prompt.reject(bridgeError("turn_failed", DAEMON_STOPPED_MESSAGE));
    return true;
  }

  /** Binds the session to a handle of the new connection: subscribes, then recovers what was missed like after a reconnect. */
  async rebind(handle: PaseoAgentHandle): Promise<void> {
    if (this.closed) return;
    this.handle = handle;
    this.stale = false;
    await this.enqueue(async () => {
      await this.subscribe();
      await this.recover({ hold: true, settle: true });
    });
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
    // After a reconnect, hold every later event until the recovery has sent what was missed.
    if (event.event.type === "subscription_restored") this.buffered = [];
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
      if (kind === "gap") {
        // Rows before this one were never sent: fetch them first (events behind this one wait in the queue).
        this.io.log.log("timeline gap", { sessionId: this.sessionId, epoch, seq, after: this.cursor.position });
        await this.recover({ hold: false, settle: false });
        if (this.cursor.has(epoch, seq)) return;
      }
      if (kind === "epoch_changed") await this.io.notify(TIMELINE_RESET_NOTIFICATION, { sessionId: this.sessionId, reason: "epoch_changed" });
      this.cursor.apply(epoch, seq);
    }
    if (event.event.type === "timeline" && this.prompt !== null) {
      const item = event.event.item as { type: string; clientMessageId?: string };
      const turnId = (event.event as { turnId?: string }).turnId;
      if (item.type === "user_message" && item.clientMessageId === this.prompt.clientMessageId && turnId !== undefined) this.prompt.turnId = turnId;
    }
    await this.emit(this.mapper.stream(event));
    if (this.mapper.holding) this.later(START_FLUSH_MS, () => this.emit(this.mapper.flush()));
  }

  /** Sends what the mapper made of an event, in order, and acts on turns and permissions. */
  private async emit(outputs: readonly MappedOutput[]): Promise<void> {
    for (const output of outputs) {
      if (this.closed) return;
      switch (output.type) {
        case "update":
          await this.io.client.notify("session/update", output.notification);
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
          this.io.log.log("subscription restored", { sessionId: this.sessionId, cursor: this.cursor.position });
          await this.recover({ hold: true, settle: true });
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
      if (turnId !== null) {
        if (this.seenTurns.has(turnId) || this.endedTurns.has(turnId)) return;
        this.seenTurns.add(turnId);
      }
      if (origin === "other" && turnId !== null) this.foreignTurnId = turnId;
      if (origin === "self" && this.prompt !== null) {
        this.prompt.turnId ??= turnId;
        if (this.prompt.cancelRequested) void this.cancelInPaseo();
      }
      await this.io.notify(TURN_NOTIFICATION, { ...params });
      return;
    }
    if (turnId !== null) {
      // Ended already (from the snapshot after a reconnect, then its own event): once only.
      if (this.endedTurns.has(turnId)) return;
      this.endedTurns.add(turnId);
    }
    if (turnId !== null && this.foreignTurnId === turnId) this.foreignTurnId = null;
    await this.sendUsage();
    await this.io.notify(TURN_NOTIFICATION, { ...params });
    this.onTurnEnd?.();
    const prompt = this.prompt;
    if (prompt === null) return;
    if (origin !== "self" && (prompt.turnId === null || prompt.turnId !== turnId)) return;
    this.prompt = null;
    if (state === "completed") prompt.resolve({ stopReason: "end_turn" });
    else if (state === "cancelled") {
      if (prompt.cancelRequested) prompt.resolve({ stopReason: "cancelled" });
      else this.settleUnrequestedCancel(prompt);
    } else {
      const error = params.error;
      this.io.log.log("turn failed", { sessionId: this.sessionId, turnId, code: error?.code, diagnostic: error?.diagnostic });
      const text = error?.message ?? "unknown error";
      const diagnostic = error?.diagnostic;
      const detail = diagnostic === undefined || diagnostic.includes(text) ? (diagnostic ?? text) : `${text} (${diagnostic})`;
      prompt.reject(bridgeError("turn_failed", `The turn failed: ${detail}`));
    }
  }

  /**
   * This bridge's own turn ended `cancelled` and nobody asked for it here. A daemon that is
   * shutting down cancels its running turns before the connection drops, so the end is held for
   * `UNREQUESTED_CANCEL_HOLD_MS`: if the connection is lost then (or already is), the prompt fails
   * with `turn_failed`; otherwise (another client's stop button) it resolves `cancelled`.
   */
  private settleUnrequestedCancel(prompt: OpenPrompt): void {
    const fail = (): void => {
      this.io.log.log("turn cancelled by the daemon stopping", { sessionId: this.sessionId });
      prompt.reject(bridgeError("turn_failed", DAEMON_STOPPED_MESSAGE));
    };
    if (this.io.connectionUp !== undefined && !this.io.connectionUp()) {
      fail();
      return;
    }
    if (this.io.onConnectionLost === undefined) {
      prompt.resolve({ stopReason: "cancelled" });
      return;
    }
    let done = false;
    let stop: () => void = () => undefined;
    const timer = setTimeout(() => finish(false), UNREQUESTED_CANCEL_HOLD_MS);
    const finish = (lost: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this.timers.delete(timer);
      this.held.delete(release);
      stop();
      if (lost) fail();
      else prompt.resolve({ stopReason: "cancelled" });
    };
    const release = (): void => finish(false);
    this.timers.add(timer);
    this.held.add(release);
    stop = this.io.onConnectionLost(() => finish(true));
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
    await this.io.client.notify("session/update", { sessionId: this.sessionId, update });
  }

  /**
   * A load or resume found the agent running a turn: the client is told it started (`other`,
   * `recovered`, since it was read, not seen), so its end does not arrive without a start.
   */
  private async announceRunning(agent: PaseoAgent | null | undefined): Promise<void> {
    const active = agent?.activeTurn;
    if (!active || this.endedTurns.has(active.turnId) || this.prompt !== null) return;
    this.foreignTurnId = active.turnId;
    if (this.seenTurns.has(active.turnId)) return;
    this.seenTurns.add(active.turnId);
    this.mapper.noteTurn(active.turnId, "other");
    await this.io.notify(TURN_NOTIFICATION, { sessionId: this.sessionId, turnId: active.turnId, state: "started", origin: "other", recovered: true });
  }

  /** The snapshot a load or resume read, whose open requests are issued once the response has been given (`releasePending`). */
  private pendingToIssue: PaseoAgent | null | undefined;

  /**
   * Issues the open requests the last load or resume found. The handler calls it just before it
   * returns the response, so the requests reach the client after the answer, never before it.
   */
  releasePending(): void {
    const snapshot = this.pendingToIssue;
    this.pendingToIssue = undefined;
    this.issuePending(snapshot);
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
      const historyTurns = new Set<string>();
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
        for (const { entry, coverage } of result.entries) {
          if (entry.turnId) historyTurns.add(entry.turnId);
          await this.emit(this.mapper.entry(entry, page.epoch, coverage === "overlap" ? "recovery" : "history"));
        }
        if (result.done) break;
      }
      // The history's turns are over, all but the running one: a recovery must not start them again.
      for (const turnId of historyTurns) if (turnId !== snapshot?.activeTurn?.turnId) this.endedTurns.add(turnId);
      await this.announceRunning(snapshot);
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
      if (!reset) this.pendingToIssue = snapshot;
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
      const snapshot = (tail.agent as PaseoAgent | null | undefined) ?? (await this.readSnapshot());
      await this.announceRunning(snapshot);
      if (snapshot?.lastUsage) this.lastUsage = JSON.stringify(usageUpdate(snapshot.lastUsage));
      for (;;) {
        const events = this.buffered?.splice(0) ?? [];
        if (events.length === 0) break;
        for (const event of events) await this.applyLive(event, true);
      }
      this.buffered = null;
      this.pendingToIssue = snapshot;
      return snapshot;
    });
  }

  /**
   * The first prompt of a session not yet in Paseo: subscribes to the agent's timeline before the
   * agent exists (the daemon accepts that), then `create` makes the agent with this prompt's
   * client message ID, so every event of the first turn arrives live. Resolves once the agent is created, with the answer that comes on that turn's end.
   */
  async sendCreating(create: (clientMessageId: string) => Promise<void>): Promise<{ readonly answered: Promise<PromptResponse> }> {
    if (this.prompt !== null) throw RequestError.invalidRequest({ sessionId: this.sessionId }, "A prompt is already running on this session");
    const clientMessageId = `paseo-acp-bridge-${crypto.randomUUID()}`;
    let resolve!: (response: PromptResponse) => void;
    let reject!: (error: unknown) => void;
    const answered = new Promise<PromptResponse>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    this.mapper.addOwnMessage(clientMessageId);
    const prompt: OpenPrompt = { clientMessageId, delivery: "sending", turnId: null, cancelRequested: false, resolve, reject };
    this.prompt = prompt;
    await this.enqueue(async () => {
      this.cursor = new TimelineCursor();
      await this.subscribe();
      this.buffered = null;
    });
    this.io.log.log("send", { sessionId: this.sessionId, clientMessageId, creating: true });
    try {
      await create(clientMessageId);
      prompt.delivery = "acknowledged";
    } catch (error) {
      this.mapper.abandonOwnMessage(clientMessageId);
      if (this.prompt === prompt) this.prompt = null;
      throw error;
    }
    return { answered };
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
    if (this.unreadableReason !== null) throw bridgeError("session_unreadable", unreadableMessage(this.providerLabel(), this.unreadableReason), this.target?.());
    if (this.prompt !== null) throw RequestError.invalidRequest({ sessionId: this.sessionId }, "A prompt is already running on this session");
    if (await this.foreignTurnRunning()) {
      this.io.log.log("prompt refused: turn_running", { sessionId: this.sessionId, turnId: this.foreignTurnId });
      throw bridgeError("turn_running", TURN_RUNNING_MESSAGE);
    }
    if (this.prompt !== null) throw RequestError.invalidRequest({ sessionId: this.sessionId }, "A prompt is already running on this session");
    const clientMessageId = `paseo-acp-bridge-${crypto.randomUUID()}`;
    let resolve!: (response: PromptResponse) => void;
    let reject!: (error: unknown) => void;
    const answered = new Promise<PromptResponse>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    this.mapper.addOwnMessage(clientMessageId);
    const prompt: OpenPrompt = { clientMessageId, delivery: "sending", turnId: null, cancelRequested: false, resolve, reject };
    this.prompt = prompt;
    this.io.log.log("send", { sessionId: this.sessionId, clientMessageId, activeTurnBehavior: ACTIVE_TURN_BEHAVIOR });
    try {
      if (this.sendDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.sendDelayMs));
      await this.handle.send(text, { messageId: clientMessageId, activeTurnBehavior: ACTIVE_TURN_BEHAVIOR });
      prompt.delivery = "acknowledged";
    } catch (error) {
      if (deliveryUnknown(error) && this.prompt === prompt) {
        // Written, but the acknowledgement was lost: never send it again. The next recovery looks
        // for its client message ID in the timeline (after the reconnect, or now if still connected).
        prompt.delivery = "unconfirmed";
        this.io.log.log("send unconfirmed", { sessionId: this.sessionId, clientMessageId, error: message(error) });
        if (this.connected()) void this.enqueue(() => this.recover({ hold: false, settle: true }));
        return answered;
      }
      this.mapper.abandonOwnMessage(clientMessageId);
      if (this.prompt === prompt) this.prompt = null;
      // The answer may already have come (the turn ended before the send's own failure arrived).
      if (prompt.delivery === "sending" && prompt.turnId !== null) return answered;
      // A closed agent Paseo cannot reopen (a provider without resume after a restart): Paseo 0.20
      // keeps its history readable, so this send is where it shows, with the same error as when
      // the timeline could not be read.
      if ((await this.readSnapshot())?.status === "closed") {
        this.io.log.log("prompt refused: session_unreadable", { sessionId: this.sessionId, error: message(error) });
        throw bridgeError("session_unreadable", unreadableMessage(this.providerLabel(), message(error)), this.target?.());
      }
      throw new RequestError(-32603, `The prompt could not be sent to Paseo: ${message(error)}`);
    }
    return answered;
  }

  private connected(): boolean {
    try {
      this.io.connection();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Gap recovery: fetch the timeline after the cursor and send each missed row once. With `hold`
   * (after a reconnect) every live event since `subscription_restored` is held meanwhile and sent
   * afterwards, those already covered left out. With `settle` the snapshot is read again for what
   * the timeline cannot say: turns that ended, the open prompt's delivery, open requests.
   */
  private async recover(options: { readonly hold: boolean; readonly settle: boolean }): Promise<void> {
    if (options.hold) this.buffered ??= [];
    for (;;) {
      this.recoverAgain = false;
      await this.recoverOnce(options);
      if (!this.recoverAgain || this.closed) break;
      this.io.log.log("restored again during the recovery; fetching again", { sessionId: this.sessionId });
    }
    if (options.hold) this.buffered = null;
  }

  /** The held events, taken out of the buffer; a second `subscription_restored` among them asks for another round. */
  private takeHeld(): PaseoAgentTimelineEvent[] {
    const events = this.buffered?.splice(0) ?? [];
    return events.filter((event) => {
      if (event.event.type !== "subscription_restored") return true;
      this.recoverAgain = true;
      return false;
    });
  }

  private async recoverOnce(options: { readonly hold: boolean; readonly settle: boolean }): Promise<void> {
    const started = Date.now();
    const from = this.cursor.position;
    const backfill = new TimelineBackfill(this.cursor, this.pageLimit);
    let snapshot: PaseoAgent | null = null;
    let reset: ResetReason | null = null;
    let resetPage: PaseoTimelinePage | null = null;
    /** The held events moved into the backfill, kept for a reset (whose drain gives nothing). */
    const held: PaseoAgentTimelineEvent[] = [];
    let sent = 0;
    try {
      for (let pages = 0; pages < 10_000; pages++) {
        const page: PaseoTimelinePage = await timeout(this.handle.timeline.refetch(backfill.request()), REFETCH_TIMEOUT_MS, "the timeline fetch");
        if (options.hold) {
          for (const event of this.takeHeld()) {
            held.push(event);
            backfill.buffer(event);
          }
        }
        snapshot = (page.agent as PaseoAgent | null | undefined) ?? snapshot;
        const result = backfill.accept(page);
        if (result.kind === "error") throw new Error(result.error);
        if (result.kind === "reset") {
          reset = result.reason;
          resetPage = page;
          break;
        }
        for (const { entry } of result.entries) {
          await this.recoveredEntry(entry, page.epoch);
          sent++;
        }
        if (result.done) break;
      }
    } catch (error) {
      if (!this.connected()) {
        // Lost again: the next `subscription_restored` starts over from the same cursor.
        this.io.log.log("recovery interrupted: the connection was lost again", { sessionId: this.sessionId, error: message(error) });
        if (options.hold) this.buffered?.splice(0);
        return;
      }
      this.io.log.log("recovery failed", { sessionId: this.sessionId, error: message(error) });
      reset = "unreadable";
      this.unreadableReason = message(error);
    }
    if (reset !== null) {
      await this.resetTimeline(reset, resetPage, options.hold ? held : null);
      return;
    }
    if (options.hold) {
      for (const event of backfill.drain()) await this.applyLive(event, false);
    }
    this.io.log.log("recovered", { sessionId: this.sessionId, from, to: this.cursor.position, entries: sent, ms: Date.now() - started });
    if (!options.settle) return;
    const fresh = await this.readSnapshot();
    snapshot = fresh ?? snapshot;
    if (options.hold) {
      // Events that came while the snapshot was read: the snapshot is at least as new as they are.
      for (;;) {
        const events = this.takeHeld();
        if (events.length === 0) break;
        for (const event of events) backfill.buffer(event);
        for (const event of backfill.drain()) await this.applyLive(event, false);
      }
    }
    if (fresh !== null) await this.settle(fresh);
  }

  private async readSnapshot(): Promise<PaseoAgent | null> {
    try {
      return (await timeout(this.handle.refresh(), SNAPSHOT_TIMEOUT_MS, "the snapshot"))?.agent ?? null;
    } catch (error) {
      this.io.log.log("snapshot not read after the recovery", { sessionId: this.sessionId, error: message(error) });
      return null;
    }
  }

  /** Turns the client was told had started and not yet that they ended. */
  private openTurns(): string[] {
    return [...this.seenTurns].filter((turnId) => !this.endedTurns.has(turnId));
  }

  /**
   * One recovered entry. Its turn first: a turn not seen before started during the cut, so every
   * turn still open here is over (an agent runs one turn at a time) and the new one starts; then
   * its rows.
   */
  private async recoveredEntry(entry: PaseoTimelineEntry, epoch: string): Promise<void> {
    const turnId = entry.turnId ?? null;
    const item = entry.item as { type: string; clientMessageId?: string; text?: string };
    const prompt = this.prompt;
    const own = item.type === "user_message" && prompt !== null && item.clientMessageId === prompt.clientMessageId;
    if (turnId !== null && !this.seenTurns.has(turnId) && !this.endedTurns.has(turnId)) {
      for (const open of this.openTurns()) await this.endMissedTurn(open);
      await this.startMissedTurn(turnId, own);
    }
    if (own && turnId !== null && prompt.turnId === null) {
      prompt.turnId = turnId;
      this.mapper.abandonOwnMessage(prompt.clientMessageId);
    }
    if (turnId !== null && (item.type === "error" || (item.type === "assistant_message" && item.text?.startsWith("[System Error]")))) this.failedTurns.add(turnId);
    await this.emit(this.mapper.entry(entry, epoch, "recovery"));
  }

  /** Tells the client of a turn whose start was missed (`own`: it carries this bridge's open prompt). */
  private async startMissedTurn(turnId: string, own: boolean): Promise<void> {
    const prompt = this.prompt;
    if (own && prompt !== null && prompt.turnId === null) {
      prompt.turnId = turnId;
      this.mapper.abandonOwnMessage(prompt.clientMessageId);
    }
    const origin = own || (prompt !== null && prompt.turnId === turnId) ? "self" : "other";
    this.mapper.noteTurn(turnId, origin);
    this.io.log.log("turn started during the cut", { sessionId: this.sessionId, turnId, origin });
    await this.onTurn({ sessionId: this.sessionId, turnId, state: "started", origin, recovered: true });
  }

  /**
   * Ends a turn whose end was missed (once: a turn already ended is left alone). `agentClosed`: the
   * snapshot after the recovery shows the agent closed, so the turn was cut off, not completed.
   */
  private async endMissedTurn(turnId: string, agentClosed = false): Promise<void> {
    if (this.endedTurns.has(turnId)) return;
    const own = this.prompt?.turnId === turnId;
    const origin = own ? "self" : (this.mapper.turnOrigin(turnId) ?? "other");
    const cancelled = own && this.prompt?.cancelRequested === true;
    const closed = agentClosed && !cancelled && !this.failedTurns.has(turnId);
    const state = this.failedTurns.has(turnId) || closed ? "failed" : cancelled ? "cancelled" : "completed";
    this.io.log.log("turn ended during the cut", { sessionId: this.sessionId, turnId, state });
    await this.onTurn({
      sessionId: this.sessionId,
      turnId,
      state,
      origin,
      recovered: true,
      ...(state === "failed" ? { error: { message: closed ? AGENT_CLOSED_MESSAGE : "The turn failed while the bridge was disconnected (its error is in the agent's messages)" } } : {}),
    });
  }

  /** What the snapshot says after a recovery: missed turn ends, the open prompt's delivery, open requests, usage. */
  private async settle(agent: PaseoAgent): Promise<void> {
    const active = agent.activeTurn?.turnId ?? null;
    const prompt = this.prompt;
    if (prompt !== null && prompt.delivery === "unconfirmed" && prompt.turnId === null) {
      // Not in the timeline after the cursor (nor seen live before the cut): the daemon never took it.
      this.prompt = null;
      this.mapper.abandonOwnMessage(prompt.clientMessageId);
      this.io.log.log("prompt delivery unconfirmed", { sessionId: this.sessionId, clientMessageId: prompt.clientMessageId });
      prompt.reject(
        bridgeError("delivery_unconfirmed", DELIVERY_UNCONFIRMED_MESSAGE),
      );
    }
    const open = new Set(this.openTurns());
    if (this.prompt?.turnId) open.add(this.prompt.turnId);
    if (this.foreignTurnId !== null) open.add(this.foreignTurnId);
    const agentClosed = agent.status === "closed";
    for (const turnId of open) if (turnId !== active) await this.endMissedTurn(turnId, agentClosed);
    if (active !== null && !this.seenTurns.has(active) && !this.endedTurns.has(active)) {
      // Running, with nothing on its timeline yet.
      for (const turnId of this.openTurns()) if (turnId !== active) await this.endMissedTurn(turnId, agentClosed);
      await this.startMissedTurn(active, false);
    }

    const pending = agent.pendingPermissions ?? [];
    const pendingIds = new Set(pending.map((request) => request.id));
    for (const [requestId, entry] of this.permissions) {
      if (pendingIds.has(requestId)) continue;
      // Answered elsewhere during the cut (Paseo's resolution event was missed, so its outcome is unknown): withdraw it.
      this.permissions.delete(requestId);
      this.resolvedPermissions.add(requestId);
      if (entry.clientAnswer === undefined) {
        entry.withdrawn = true;
        this.io.log.log("permission resolved during the cut; withdrawn", { sessionId: this.sessionId, permissionId: requestId });
        entry.controller.abort();
      }
    }
    for (const request of pending) this.issuePermission(request);
    await this.sendUsage(agent);
  }

  /**
   * `_paseo/timeline_reset` after a recovery that cannot be exact. Live events go on from where the
   * daemon's timeline stood when it said so (the page that reported the reset, else its tail now),
   * so a client that does not reload still sees what follows. `held` (after a reconnect) are the
   * events held so far; those that arrive meanwhile are sent too.
   */
  private async resetTimeline(reason: ResetReason, page: PaseoTimelinePage | null, held: PaseoAgentTimelineEvent[] | null): Promise<void> {
    this.io.log.log("timeline reset", { sessionId: this.sessionId, reason, from: this.cursor.position });
    await this.io.notify(TIMELINE_RESET_NOTIFICATION, {
      sessionId: this.sessionId,
      reason,
      ...(reason === "unreadable" ? { message: unreadableMessage(this.providerLabel(), this.unreadableReason ?? "the timeline could not be read") } : {}),
    });
    this.mapper.resetHistory();
    let at = page;
    if (at === null) {
      try {
        at = await timeout(this.handle.timeline.refetch({ direction: "tail", limit: 1 }), REFETCH_TIMEOUT_MS, "the timeline tail");
      } catch (error) {
        this.io.log.log("timeline tail not read after the reset", { sessionId: this.sessionId, error: message(error) });
      }
    }
    if (at !== null) this.cursor = new TimelineCursor({ epoch: at.epoch, seq: at.window?.maxSeq ?? at.endCursor?.seq ?? 0 });
    for (const event of held ?? []) await this.applyLive(event, true);
    const agent = (await this.readSnapshot()) ?? ((at?.agent as PaseoAgent | null | undefined) ?? null);
    if (held !== null) {
      for (;;) {
        const events = this.takeHeld();
        if (events.length === 0) break;
        for (const event of events) await this.applyLive(event, true);
      }
    }
    if (agent) await this.settle(agent);
  }


  private async cancelInPaseo(): Promise<void> {
    try {
      await this.io.connection().cancelAgent(this.sessionId);
    } catch (error) {
      this.io.log.log("cancel failed", { sessionId: this.sessionId, error: message(error) });
    }
  }

  /**
   * `session/cancel`: cancels the turn running on the agent in Paseo, whichever client started it;
   * an open prompt of this bridge is then answered by the turn's end. With no turn running it
   * sends nothing to the daemon.
   */
  async cancel(): Promise<void> {
    const prompt = this.prompt;
    if (prompt !== null) {
      prompt.cancelRequested = true;
      await this.cancelInPaseo();
      return;
    }
    let running: boolean;
    try {
      running = await this.foreignTurnRunning();
    } catch (error) {
      this.io.log.log("cancel ignored: the agent's state could not be read", { sessionId: this.sessionId, error: message(error) });
      return;
    }
    if (!running) {
      this.io.log.log("cancel ignored: no turn is running", { sessionId: this.sessionId });
      return;
    }
    this.io.log.log("cancelling a turn started elsewhere", { sessionId: this.sessionId, turnId: this.foreignTurnId });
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
    for (const release of [...this.held]) release();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
