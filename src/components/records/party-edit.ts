/**
 * A person's edit of a company or person from the dashboard: its page, the accounts list, a board card, a record
 * block. It saves in one Convex transaction (objects.writeScoped, docs/object-contract.md W3 to W6), a row nobody has
 * worked included: that transaction starts its stream from the row. It answers the save's (shard, seq), so a list
 * waits for the projector to pass it, and the stream it wrote (`stream`), so a list that showed the row with none
 * follows the stream's live row from then on. `expectedVersion` is the stream's version the edit started from, 0 for
 * a row with no stream (D7): compared in the transaction that writes, a stale one answers `conflict` and writes
 * nothing. Pure of React, so a test drives it directly.
 */
export type Patch = Record<string, string | number | boolean | null | string[]>;
type Save = { shard: number; seq: number };
type Errors = Array<{ field: string; message: string }>;

export type PartyEditCalls = {
  write: (args: { object: "account" | "contact"; id: string; values: Patch; idempotencyKey: string; expectedVersion?: number }) =>
    Promise<{ status: string; version?: number; shard?: number; seq?: number; expectedVersion?: number; streamId?: string; errors?: Errors }>;
};

/** `stream`: the stream the transaction wrote. */
export type PartyEdit =
  | { status: "applied" | "unchanged"; version: number; saves: Save[]; stream?: string }
  | { status: "conflict"; version: number; expectedVersion: number }
  | { status: "invalid"; errors: Errors };

export async function editParty(
  calls: PartyEditCalls,
  args: { object: "account" | "contact"; id: string; values: Patch; idempotencyKey: string; expectedVersion?: number },
): Promise<PartyEdit> {
  const expected = args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {};
  const out = await calls.write({ object: args.object, id: args.id, values: args.values, idempotencyKey: args.idempotencyKey, ...expected });
  if (out.status === "invalid") return { status: "invalid", errors: out.errors ?? [] };
  if (out.status === "conflict") return { status: "conflict", version: out.version ?? 0, expectedVersion: out.expectedVersion ?? args.expectedVersion ?? 0 };
  const saves = typeof out.shard === "number" && typeof out.seq === "number" ? [{ shard: out.shard, seq: out.seq }] : [];
  if (out.status === "applied" || out.status === "unchanged") {
    return { status: out.status, version: out.version ?? 0, saves, ...(out.streamId ? { stream: out.streamId } : {}) };
  }
  throw new Error(`Edits of companies and people are never ${out.status}`);
}
