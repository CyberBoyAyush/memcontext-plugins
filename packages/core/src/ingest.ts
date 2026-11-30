import { AccountChangedError, type MemContextClient, type TranscriptMessage } from "./api.js";
import { segmentBounds, segmentSessionId } from "./transcript.js";

export interface IngestProgress {
  /** Segments fully sent with final:true (never sent again). */
  acked: number;
  /** False when the server deferred or refused part of the upload: retry next time. */
  complete: boolean;
}

/**
 * Send every segment not yet acknowledged. Earlier segments go out with final:true once,
 * the last one with the caller's `final`. Stops (without advancing) on deferred/limit responses.
 */
export async function ingestSegments(
  client: MemContextClient,
  opts: { sessionId: string; messages: TranscriptMessage[]; project?: string; final: boolean; acked: number; timeoutMs?: number; deadline?: number; account?: string | null; allowed?: () => boolean },
): Promise<IngestProgress> {
  const bounds = segmentBounds(opts.messages);
  // Pin the account for the whole upload: if the sign-in changes between segments, stop.
  const pinned = opts.account !== undefined ? opts.account : client.fingerprint();
  if (!pinned) return { acked: opts.acked, complete: false };
  let acked = Math.min(opts.acked, Math.max(0, bounds.length - 1));
  for (let i = acked; i < bounds.length; i++) {
    const [start, end] = bounds[i] ?? [0, 0];
    const last = i === bounds.length - 1;
    // One absolute deadline across all segments; stop cleanly when it is nearly spent.
    const remaining = opts.deadline ? opts.deadline - Date.now() : undefined;
    if (remaining !== undefined && remaining < 300) return { acked, complete: false };
    if (client.fingerprint() !== pinned) throw new AccountChangedError();
    if (opts.allowed && !opts.allowed()) return { acked, complete: false };
    const res = await client.ingest({
      sessionId: segmentSessionId(opts.sessionId, i),
      messages: opts.messages.slice(start, end),
      project: opts.project,
      final: last ? opts.final : true,
      timeoutMs: remaining !== undefined ? Math.min(remaining, opts.timeoutMs ?? remaining) : opts.timeoutMs,
      // Checked against the credential actually sent (no check-then-use gap).
      expectAccount: pinned,
    });
    if (res.deferred || res.limitExceeded) return { acked, complete: false };
    if (!last) acked = i + 1;
  }
  return { acked, complete: true };
}
