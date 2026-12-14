import type { EventEnvelope, StreamReset } from "@mermaide/protocol";

/** What the SSE endpoint needs from the event bus. */
export interface ReplaySource {
  readonly epoch: string;
  readonly lastSeq: number;
  readonly oldestSeq: number | undefined;
  since(after: number): EventEnvelope[];
}

export type ReplayPlan =
  | { readonly kind: "fresh" }
  | { readonly kind: "replay"; readonly events: readonly EventEnvelope[] }
  | { readonly kind: "reset"; readonly reset: StreamReset };

/** SSE ids are `<epoch>-<seq>`, so an id from an earlier Core process never matches this one. */
export const eventId = (epoch: string, seq: number): string => `${epoch}-${seq}`;

export const formatEvent = (epoch: string, event: EventEnvelope): string =>
  `id: ${eventId(epoch, event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/**
 * Decide how to serve a reconnecting client (design: "Every event has a monotonic seq").
 * Replay what the ring buffer still holds; if it can't cover the gap, or the id came from
 * another Core, send a reset so the client refetches its snapshots instead of silently
 * missing events.
 */
export function planReplay(lastEventId: string | undefined, source: ReplaySource): ReplayPlan {
  if (lastEventId === undefined || lastEventId === "") return { kind: "fresh" };
  const reset = (reason: StreamReset["reason"]): ReplayPlan => ({
    kind: "reset",
    reset: { reason, epoch: source.epoch, oldestSeq: source.oldestSeq ?? null, lastSeq: source.lastSeq },
  });
  const match = /^([0-9a-f]{1,32})-(\d{1,15})$/.exec(lastEventId);
  if (!match?.[1] || !match[2]) return reset("malformed");
  if (match[1] !== source.epoch) return reset("other_core");
  const seq = Number(match[2]);
  if (seq > source.lastSeq) return reset("malformed");
  if (seq === source.lastSeq) return { kind: "replay", events: [] };
  // The next event the client needs is seq + 1; the buffer must still hold it.
  if (source.oldestSeq === undefined || seq + 1 < source.oldestSeq) return reset("gap");
  return { kind: "replay", events: source.since(seq) };
}
