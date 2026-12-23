/**
 * The change feed's pure parts (convex/recordChanges.ts, docs/record-api.md "Change feed"): its cursor, and what a
 * caller's role leaves of an event. A change is the event a record webhook sends (lib/recordWebhooks.ts eventOf).
 */
import { SHARDS } from "./objects/write.ts";
import type { RecordEventBody } from "./recordWebhooks.ts";

export const CHANGES_DEFAULT = 100;
export const CHANGES_MAX = 200;

/** The last ledger `seq` read of each shard, in shard order. */
export type Position = readonly number[];
type Heads = Readonly<Record<string, number>>;

export const positionOf = (heads: Heads): Position => Array.from({ length: SHARDS }, (_, shard) => heads[String(shard)] ?? 0);

/**
 * The workspace's shard heads: the last `seq` of each, and `epoch`, when the first of them was made (0 while there are
 * none). A purge deletes the ledger and its heads and counts from 1 again, so a cursor holds the epoch it was made in.
 */
export type Ledger = { heads: Heads; epoch: number };

export const cursorOf = (orgId: string, epoch: number, position: Position): string => `v1.${orgId}.${epoch}.${position.join("-")}`;

/** Read a cursor, or say why it can't be used here. One made before the first change (epoch 0) reads everything since. */
export function parseCursor(cursor: string, orgId: string, ledger: Ledger): { position: Position } | { error: string } {
  const [version, org, epoch, at, ...rest] = cursor.split(".");
  if (version !== "v1" || !org || !epoch || !/^\d{1,15}$/.test(epoch) || !at || rest.length || !/^\d{1,15}(-\d{1,15})*$/.test(at)) return { error: "This is not a change feed cursor. Pass the cursor of an earlier answer unchanged." };
  if (org !== orgId) return { error: "This cursor belongs to another workspace." };
  const position = at.split("-").map(Number);
  const end = positionOf(ledger.heads);
  if ((Number(epoch) !== 0 && Number(epoch) !== ledger.epoch) || position.length !== SHARDS || position.some((seq, shard) => seq > end[shard]!))
    return { error: "This cursor no longer matches the workspace's history. Read the records again, then start a new cursor." };
  return { position };
}

/**
 * The shards with something to read, in the order a page takes them. The start moves on by the number of entries read
 * so far, so pages too small for every shard take turns and a busy shard holds none of the others back.
 */
export function shardsToRead(after: Position, until: Position): number[] {
  const start = after.reduce((sum, seq) => sum + seq, 0) % SHARDS;
  return Array.from({ length: SHARDS }, (_, i) => (start + i) % SHARDS).filter((shard) => until[shard]! > after[shard]!);
}

/** An event without the fields a role may not see; null for an update that changed nothing else. */
export function withoutHidden<E extends RecordEventBody>(event: E, hidden: readonly string[]): E | null {
  const changedFields = event.changedFields.filter((field) => !hidden.includes(field));
  if (changedFields.length === event.changedFields.length) return event;
  if (!changedFields.length && event.event === "record.updated") return null;
  return { ...event, changedFields, values: Object.fromEntries(changedFields.map((field) => [field, event.values[field]])) };
}
