/**
 * A company's or person's field edit, as the record API and canon_update_record make it: one Convex transaction
 * (objects.writeScoped, docs/object-contract.md W6), which reads the register row first when the write must be judged
 * by it, a record nobody has worked included. `expectedVersion` is the stream's version, 0 for a record with no stream
 * yet (D7), compared in the transaction that writes: a stale one answers `conflict` with the version the record is at.
 */
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../convex/_generated/api.js";

type Patch = Record<string, string | number | boolean | null | string[]>;

export type PartyEditResult =
  | { status: "applied" | "unchanged"; id: string; version: number; shard?: number; seq?: number }
  | { status: "conflict"; id: string; version: number; expectedVersion: number }
  | { status: "invalid"; errors: Array<{ field: string; message: string }> };

export async function editParty(
  convex: Pick<ConvexHttpClient, "action">,
  args: { object: "account" | "contact"; id: string; values: Patch; idempotencyKey: string; expectedVersion?: number },
): Promise<PartyEditResult> {
  const expected = args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {};
  const out = await convex.action(api.objects.writeScoped, { object: args.object, id: args.id, values: args.values, idempotencyKey: args.idempotencyKey, ...expected });
  if (out.status === "invalid") return out;
  const named = "id" in out ? out.id : args.id;
  if (out.status === "conflict") return { status: "conflict", id: named, version: out.version, expectedVersion: out.expectedVersion };
  if (out.status === "unchanged") return { status: "unchanged", id: named, version: out.version };
  if (out.status === "applied") return { status: "applied", id: named, version: out.version, shard: out.shard, seq: out.seq };
  throw new Error(`Edits of companies and people are never ${out.status}`);
}
