// Exactly-once delivery of a Paseo agent's timeline across loads and reconnects (design 7.7), as
// pure state: a cursor of the `(epoch, seq)` positions already sent, and the steps of a backfill
// or gap recovery (subscribe and buffer, refetch after the cursor page by page, drain the buffer).
// The wiring does the I/O; this module decides what is new.
//
// What Paseo 0.17.5 gives, and why the cursor is a set and not one number:
//   - Live timeline events carry `seq` and `epoch`, one sequence number each.
//   - `timeline.refetch` returns projected entries only: one entry can stand for several source
//     rows (`sourceSeqRanges`: a tool call's lifecycle, merged reasoning chunks), and those ranges
//     may be discontiguous. `direction: "after"` with a cursor returns every entry with any source
//     row after it, so an entry can overlap rows already sent live, and the same wide entry can come
//     again on the next page. The page's `endCursor` moves only through rows covered without a gap.
//   - `reset`, `staleCursor` (another epoch) and `gap` (the cursor is older than the window) mean
//     the history cannot be recovered exactly: the bridge sends `_paseo/timeline_reset`.
//   - Turn and permission events have no `seq` and are not in the refetch: what happened to them
//     during a cut must be read from the agent snapshot (`page.agent`), not from the timeline.
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import type { PaseoTimelineEntry, PaseoTimelinePage, TimelinePosition } from "./timeline.ts";

export interface SeqRange {
  readonly startSeq: number;
  readonly endSeq: number;
}

/** How an entry or event relates to what was already sent. */
export type Coverage = "new" | "overlap" | "duplicate";

/** The source rows of a projected entry (its `sourceSeqRanges`, else `seqStart` to `seqEnd`). */
export function entryRanges(entry: Pick<PaseoTimelineEntry, "seqStart" | "seqEnd"> & { sourceSeqRanges?: readonly SeqRange[] }): readonly SeqRange[] {
  return entry.sourceSeqRanges && entry.sourceSeqRanges.length > 0 ? entry.sourceSeqRanges : [{ startSeq: entry.seqStart, endSeq: entry.seqEnd }];
}

/**
 * The positions already sent on one epoch: every seq up to `last`, and any seen beyond it out of
 * order. A new epoch starts empty.
 */
export class TimelineCursor {
  private epochValue: string | null;
  private last: number;
  private readonly ahead = new Set<number>();

  constructor(start?: TimelinePosition | null) {
    this.epochValue = start?.epoch ?? null;
    this.last = start?.seq ?? 0;
  }

  get epoch(): string | null {
    return this.epochValue;
  }

  /** The cursor to refetch `after`: the last seq sent without a gap, or null before anything was sent. */
  get position(): TimelinePosition | null {
    return this.epochValue === null ? null : { epoch: this.epochValue, seq: this.last };
  }

  /** Whether `seq` on `epoch` was sent. Another epoch's positions never were. */
  has(epoch: string, seq: number): boolean {
    if (epoch !== this.epochValue) return false;
    return seq <= this.last || this.ahead.has(seq);
  }

  /** Records `seq` on `epoch` as sent. A different epoch replaces the cursor (the caller sent a reset). */
  apply(epoch: string, seq: number): void {
    if (epoch !== this.epochValue) {
      this.epochValue = epoch;
      this.last = 0;
      this.ahead.clear();
    }
    if (seq <= this.last) return;
    this.ahead.add(seq);
    while (this.ahead.has(this.last + 1)) {
      this.ahead.delete(this.last + 1);
      this.last++;
    }
  }

  applyRanges(epoch: string, ranges: readonly SeqRange[]): void {
    for (const range of ranges) for (let seq = range.startSeq; seq <= range.endSeq; seq++) this.apply(epoch, seq);
  }

  /** Whether a live event at `seq` is new, already sent, or leaves seqs unsent before it (a gap). */
  classifyLive(epoch: string, seq: number): "new" | "duplicate" | "gap" | "epoch_changed" {
    if (this.epochValue !== null && epoch !== this.epochValue) return "epoch_changed";
    if (this.has(epoch, seq)) return "duplicate";
    return this.epochValue !== null && seq > this.last + 1 ? "gap" : "new";
  }

  /** Whether a projected entry holds only rows not sent (`new`), some (`overlap`), or none (`duplicate`). */
  classifyEntry(epoch: string, ranges: readonly SeqRange[]): Coverage {
    let seen = 0;
    let total = 0;
    for (const range of ranges) {
      for (let seq = range.startSeq; seq <= range.endSeq; seq++) {
        total++;
        if (this.has(epoch, seq)) seen++;
      }
    }
    if (seen === 0) return "new";
    return seen === total ? "duplicate" : "overlap";
  }
}

/** Why a backfill or recovery cannot be exact: the bridge sends `_paseo/timeline_reset` with it. */
export type ResetReason = "reset" | "stale_cursor" | "gap" | "epoch_changed" | "replacement" | "unreadable";

export type PageResult =
  /** Entries to map, in order, each with whether it overlaps rows already sent; `done` when no page follows. */
  | { readonly kind: "entries"; readonly entries: readonly { readonly entry: PaseoTimelineEntry; readonly coverage: Exclude<Coverage, "duplicate"> }[]; readonly done: boolean }
  | { readonly kind: "reset"; readonly reason: ResetReason }
  /** The daemon answered with an error: retry, or give up with a reset. */
  | { readonly kind: "error"; readonly error: string };

export interface RefetchRequest {
  readonly direction: "after";
  readonly cursor?: TimelinePosition;
  readonly limit: number;
}

/**
 * One backfill (a load, from the start: no cursor) or gap recovery (after `subscription_restored`,
 * from the cursor). The wiring buffers every live event here while it runs, asks for pages with
 * `request()`, passes each to `accept()`, maps the entries it returns, and at the end maps what
 * `drain()` gives. Every position is sent once.
 */
export class TimelineBackfill {
  private readonly buffered: PaseoAgentTimelineEvent[] = [];
  private pageCursor: TimelinePosition | null;
  private finished = false;
  private resetReason: ResetReason | null = null;
  readonly cursor: TimelineCursor;
  private readonly limit: number;

  constructor(cursor: TimelineCursor, limit = 200) {
    this.cursor = cursor;
    this.limit = limit;
    this.pageCursor = cursor.position;
  }

  get done(): boolean {
    return this.finished;
  }

  /** Keeps a live event until the backfill is done (a `replacement` ends it with a reset). */
  buffer(event: PaseoAgentTimelineEvent): void {
    if (event.event.type === "replacement") this.resetReason = "replacement";
    this.buffered.push(event);
  }

  /** The options of the next `timeline.refetch`. */
  request(): RefetchRequest {
    return { direction: "after", limit: this.limit, ...(this.pageCursor ? { cursor: this.pageCursor } : {}) };
  }

  accept(page: PaseoTimelinePage): PageResult {
    if (this.resetReason !== null) return this.reset(this.resetReason);
    if (page.error) return { kind: "error", error: String(page.error) };
    if (page.staleCursor) return this.reset("stale_cursor");
    if (page.gap) return this.reset("gap");
    if (page.reset) return this.reset("reset");
    const known = this.cursor.epoch;
    if (known !== null && page.epoch !== known) return this.reset("epoch_changed");
    const entries: { entry: PaseoTimelineEntry; coverage: Exclude<Coverage, "duplicate"> }[] = [];
    for (const entry of page.entries) {
      const ranges = entryRanges(entry as PaseoTimelineEntry & { sourceSeqRanges?: SeqRange[] });
      const coverage = this.cursor.classifyEntry(page.epoch, ranges);
      if (coverage !== "duplicate") entries.push({ entry, coverage });
      this.cursor.applyRanges(page.epoch, ranges);
    }
    const next = page.endCursor;
    const progressed = next !== null && next !== undefined && (this.pageCursor === null || next.seq > this.pageCursor.seq || next.epoch !== this.pageCursor.epoch);
    if (next) this.pageCursor = { epoch: next.epoch, seq: next.seq };
    this.finished = !page.hasNewer || !progressed;
    return { kind: "entries", entries, done: this.finished };
  }

  private reset(reason: ResetReason): PageResult {
    this.finished = true;
    this.resetReason = reason;
    return { kind: "reset", reason };
  }

  /**
   * The buffered live events to map now, in order: events without a position (turns, permissions)
   * all, timeline events only if their seq was not sent by the backfill. After a reset, nothing
   * (the session must be loaded again). Marks the drained timeline events as sent.
   */
  drain(): PaseoAgentTimelineEvent[] {
    const events = this.buffered.splice(0);
    if (this.resetReason !== null) return [];
    const out: PaseoAgentTimelineEvent[] = [];
    for (const event of events) {
      const seq = (event as { seq?: number }).seq;
      const epoch = (event as { epoch?: string }).epoch;
      if (event.event.type === "timeline" && seq !== undefined && epoch !== undefined) {
        if (this.cursor.has(epoch, seq)) continue;
        this.cursor.apply(epoch, seq);
      }
      out.push(event);
    }
    return out;
  }
}
