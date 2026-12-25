/** What a CRM sync left out, said to the person who has to act on it. Pure. */

/** Left-out deals a run keeps the names of (its `counts.leftOut`). */
export const NAMED_MAX = 3;

/**
 * Deals a sync left out because their owner's Canon user moved to another workspace while it ran. The next sync makes
 * the owner here again and reads every deal, so nothing needs fixing first. Their names are not in it: every member
 * reads a sync's error, and a role may not see these deals.
 */
export const leftOutDeals = (count: number, noun: { one: string; many: string }): string =>
  count === 1
    ? `1 ${noun.one} was left out: its owner moved to another Canon workspace while the sync ran. Choose Sync now to bring it in.`
    : `${count} ${noun.many} were left out: their owners moved to another Canon workspace while the sync ran. Choose Sync now to bring them in.`;

/** A sync's counts without the names of the deals it left out. */
export function withoutNames<T>(counts: T): T {
  if (!counts || typeof counts !== "object" || !("leftOut" in counts)) return counts;
  return { ...counts, leftOut: undefined };
}
