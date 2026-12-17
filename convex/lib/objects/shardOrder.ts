/**
 * The order a bounded pass over the ledger shards reads them in. A pass that shares one budget across shards and
 * always starts at shard 0 lets a busy low shard spend the budget every time, so later shards wait until it drains.
 * A pass starts instead where the last one ran out of budget, and the reader saves that shard with its cursors.
 * Each shard is still read in `seq` order.
 */
import { SHARDS } from "./write.ts";

/** Every shard once, from `start` round to the one before it; a missing or out-of-range start reads from 0. */
export function shardOrder(start: number | undefined): number[] {
  const from = start !== undefined && Number.isInteger(start) && start >= 0 && start < SHARDS ? start : 0;
  return Array.from({ length: SHARDS }, (_, i) => (from + i) % SHARDS);
}

/**
 * Where the next pass starts, given the pass's `order` and the shard it ran out of budget in. That shard again, so
 * the shards after it get their turn first next time, unless it was the pass's first: then the one after it, so one
 * shard whose entries each take the whole budget still yields to the others.
 */
export function nextStartShard(order: readonly number[], cut: number): number {
  return cut === order[0] ? order[1 % order.length] : cut;
}
