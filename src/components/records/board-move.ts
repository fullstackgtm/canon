/**
 * Moving a board card: the same edit the record page makes to that one field, so validation, field permissions,
 * the record's visibility, the ledger and its history treat it as an edit from the record page. Pure of React and
 * of the app's path aliases, so a test drives it against the real mutations.
 */
import type { ListRow, Scalar } from "../../../convex/lib/objects/listSpec";
import { editParty, type Patch, type PartyEditCalls } from "./party-edit.ts";

export type Save = { shard: number; seq: number };
export type SaveResult = { status: string; version?: number; expectedVersion?: number; shard?: number; seq?: number; errors?: Array<{ field: string; message: string }> };

export const saveOf = (r: SaveResult): Save[] => (typeof r.shard === "number" && typeof r.seq === "number" ? [{ shard: r.shard, seq: r.seq }] : []);

/** A save that didn't land, as a sentence; null when it did (or changed nothing). */
export function saveProblem(r: SaveResult): string | null {
  switch (r.status) {
    case "applied":
    case "proposed":
    case "unchanged":
      return null;
    case "conflict":
      return "Someone else changed this record; reload and try again.";
    case "invalid":
      return r.errors?.map((e) => e.message).join("; ") || "Invalid value";
    default:
      return r.status;
  }
}

function messageOf(cause: unknown): string {
  const data = typeof cause === "object" && cause !== null && "data" in cause ? (cause as { data: unknown }).data : undefined;
  if (typeof data === "string") return data;
  return cause instanceof Error ? cause.message : "Something went wrong";
}

/** The edit endpoints the record pages call: `objects.write` for ledger records and worked companies, `records.edit` for the rest (party-edit.ts). */
export type MoveCalls = {
  write: (args: { object: string; streamId?: string; id?: string; values: Patch; expectedVersion?: number; idempotencyKey?: string }) => Promise<SaveResult>;
  edit: PartyEditCalls["edit"];
};

/** `version`: the record's version after the save, which a second move of the same card expects. */
export type MoveOutcome = { saves: Save[]; problem: string | null; version?: number };

/** Set `field` on the card's record to the column's key (null clears it), as the caller, at the version the card shows. */
export async function moveRecord(calls: MoveCalls, target: { object: string; register: boolean; field: string }, row: Pick<ListRow, "id" | "version"> & { stream?: string | null }, key: Scalar | null, idempotencyKey: string): Promise<MoveOutcome> {
  try {
    if (target.register) {
      // A company's move answers its save, a first move of one nobody worked included, so the columns reload once the
      // projector passes it; records.edit (a field only the register takes) returns once the row shows the move.
      const r = await editParty(calls, { object: target.object as "account" | "contact", id: row.id, values: { [target.field]: key }, idempotencyKey, expectedVersion: row.version });
      return { saves: r.status === "applied" ? r.saves : [], problem: saveProblem(r), ...("version" in r ? { version: r.version } : {}) };
    }
    const r = await calls.write({ object: target.object, streamId: row.id, values: { [target.field]: key }, expectedVersion: row.version });
    return { saves: saveOf(r), problem: saveProblem(r), ...(typeof r.version === "number" ? { version: r.version } : {}) };
  } catch (cause) {
    return { saves: [], problem: messageOf(cause) };
  }
}
