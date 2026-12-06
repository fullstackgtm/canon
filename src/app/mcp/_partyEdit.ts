/**
 * A company's or person's field edit, as the record API and canon_update_record make it. A worked company or person
 * saves in one Convex transaction (objects.writeScoped). One with no stream yet, whose owner only its register row
 * knows, or whose edit names a field the register still takes (a person's triage status), is written by records.edit,
 * which reads the row first. `expectedVersion` is the stream's
 * version, 0 for a record with no stream yet (docs/object-contract.md D7); both paths compare it in the transaction
 * that writes, and a stale one answers `conflict` with the version the record is at.
 */
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../convex/_generated/api.js";
import { explainConvexError } from "../../lib/convexErrorText.ts";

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
  let id = args.id;
  try {
    const out = await convex.action(api.objects.writeScoped, { object: args.object, id: args.id, values: args.values, idempotencyKey: args.idempotencyKey, ...expected });
    if (out.status === "invalid") return out;
    const named = "id" in out ? out.id : args.id;
    if (out.status === "conflict") return { status: "conflict", id: named, version: out.version, expectedVersion: out.expectedVersion };
    if (out.status === "unchanged") return { status: "unchanged", id: named, version: out.version };
    if (out.status === "applied") return { status: "applied", id: named, version: out.version, shard: out.shard, seq: out.seq };
    throw new Error(`Edits of companies and people are never ${out.status}`);
  } catch (error) {
    const data = explainConvexError(error).data;
    if (data?.code !== "promotion_required") throw error;
    // The refusal names the register id when the caller named the record by its stream.
    if (typeof data.id === "string") id = data.id;
  }
  try {
    const { version } = await convex.action(api.records.edit, { object: args.object, id, patch: args.values, idempotencyKey: args.idempotencyKey, ...expected });
    return { status: "applied", id, version };
  } catch (error) {
    const data = explainConvexError(error).data;
    if (data?.code !== "version_conflict" || typeof data.currentVersion !== "number" || typeof data.expectedVersion !== "number") throw error;
    return { status: "conflict", id, version: data.currentVersion, expectedVersion: data.expectedVersion };
  }
}
