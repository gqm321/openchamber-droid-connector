/**
 * The single source of `durable.seq` for the V2.6 SSE stream (Phase 2).
 *
 * Two producers write durable envelopes to `GET /api/event`:
 *   - the `V2EventTranslator` (Track B) translating the adapter's OCEvents,
 *   - the route modules (Track A/C) emitting their own V2 envelopes through
 *     `ctx.emitV2Event`.
 *
 * Both must draw from ONE per-aggregate counter, otherwise the same aggregate
 * gets interleaved duplicate seq values and Rune's durable replay sees a broken
 * ordering. `DurableSequencer` is that counter: server.ts creates one instance
 * and injects it into both the translator (`seq`/`releaseSeq` options) and the
 * V2 context (`ctx.durableSeq`).
 *
 * Semantics (docs/v2.6/SSE-EVENTS.md §3):
 *   - `next(aggregateID)` returns 1, 2, 3, … per aggregate, strictly monotonic;
 *     it never resets on `session.idle`.
 *   - `release(aggregateID)` reclaims the counter — called only on
 *     `session.deleted`, after that aggregate's final (version 2) frame.
 */

export interface DurableSequencerLike {
  /** Allocate and return the next seq for the aggregate (starts at 1). */
  next(aggregateID: string): number;
  /** Reclaim the aggregate counter (session.deleted). */
  release(aggregateID: string): void;
  /** Highest seq handed out for the aggregate so far (0 when none). */
  last(aggregateID: string): number;
}

export class DurableSequencer implements DurableSequencerLike {
  private readonly seqs = new Map<string, number>();

  next(aggregateID: string): number {
    const seq = (this.seqs.get(aggregateID) ?? 0) + 1;
    this.seqs.set(aggregateID, seq);
    return seq;
  }

  release(aggregateID: string): void {
    this.seqs.delete(aggregateID);
  }

  last(aggregateID: string): number {
    return this.seqs.get(aggregateID) ?? 0;
  }
}
