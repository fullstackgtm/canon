import type { AcquireContinuation } from "./acquireCheckpoint.ts";

/** Keep cursor and offset together. Opaque cursors cannot break a progress tie. */
export function advancesCheckpoint(local: AcquireContinuation, incoming: AcquireContinuation, preferTie = false): boolean {
  const offset = local.offset ?? 0;
  const next = incoming.offset ?? 0;
  if (next < offset || (local.exhausted && !incoming.exhausted)) return false;
  return next > offset || (!local.exhausted && incoming.exhausted) || preferTie;
}
