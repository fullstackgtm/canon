/**
 * A CRM sync's upserts hold the wakes a ledger write schedules (the record service's nudge, webhooks, automations,
 * module feeds, deal history, the party mirror's drain): one per transaction, they ran beside the sync and took more
 * of the deployment than the sync's own writes. The readers follow cursors, so one wake reaches every write before
 * it: the sync wakes them on a timer and when it ends (convex/objects.ts wakeHeldWrites).
 */
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";

const held = new WeakSet<object>();

/** Hold this transaction's wakes; whoever calls it must see wakeHeldWrites run after. */
export const holdWakes = (ctx: object) => void held.add(ctx);

export const wakesHeld = (ctx: object) => held.has(ctx);

/**
 * One action step shares a clock across all its writers. Check elapsed time at batch boundaries so this also
 * works in actions without Node timers. Await all writers before flushing in finally or reading the register.
 * `userId`: the person whose action this is, whose role the lookup of its companies keeps to; absent for a CRM sync.
 */
export function bulkWaker(ctx: ActionCtx, orgId: Id<"organizations">, userId?: Id<"users">) {
  // Track reader wakes (`pending`) and mirror drains (`needsDrain`) independently: a periodic or checkpoint
  // flush wakes downstream readers without draining partyMirrorQueue, so finish() must still issue a
  // `drain: true` wake before cancelling the 11-minute fallback even when no write ran after the last flush.
  const periodicArgs = { orgId };
  const finalArgs = { orgId, drain: true, ...(userId ? { userId } : {}) };
  // A killed action never reaches finally. Arm one wake beyond the ten-minute action limit before any batch commits.
  let fallback: Promise<Id<"_scheduled_functions">> | undefined;
  let pending = false;
  let needsDrain = false;
  let next = Date.now() + 20_000;
  async function wake(drain: boolean) {
    const wakeReaders = pending;
    const drainMirror = drain && needsDrain;
    if (!wakeReaders && !drainMirror) return;
    // A concurrent commit during the wake still needs the next one.
    pending = false;
    if (drainMirror) needsDrain = false;
    next = Date.now() + 20_000;
    try {
      await ctx.runMutation(internal.objects.wakeHeldWrites, drain ? finalArgs : periodicArgs);
    } catch (error) {
      if (wakeReaders) pending = true;
      if (drainMirror) needsDrain = true;
      throw error;
    }
  }
  async function write<T>(mutation: () => Promise<T>): Promise<T> {
    if (!fallback) {
      const armed = ctx.scheduler.runAfter(11 * 60_000, internal.objects.wakeHeldWrites, finalArgs).catch((error) => {
        if (fallback === armed) fallback = undefined;
        throw error;
      });
      fallback = armed;
    }
    await fallback;
    try {
      return await mutation();
    } finally {
      pending = true;
      needsDrain = true;
      // A failed periodic wake must not make a committed batch look retryable. The final flush retries it.
      if (Date.now() >= next) await wake(false).catch(() => undefined);
    }
  }
  const flush = () => wake(false);
  async function finish() {
    try {
      await wake(true);
    } catch {
      // Never throw out of finally (which would skip checkpoints or mask the step error); the armed 11m fallback covers it.
      return;
    }
    // Only cancel the fallback after both reader wake and mirror drain succeed; a failed cancellation leaves an extra idempotent wake.
    if (fallback) {
      const id = await fallback.catch(() => undefined);
      fallback = undefined;
      if (id) await ctx.scheduler.cancel(id).catch(() => undefined);
    }
  }
  return { write, flush, finish };
}
