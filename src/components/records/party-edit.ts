/**
 * A person's edit of a company or person from the dashboard: its page, the accounts list, a board card, a record
 * block. It saves in one Convex transaction (objects.writeScoped, docs/object-contract.md W3 to W5), a row nobody has
 * worked included: that transaction starts its stream from the row. It answers the save's (shard, seq), so a list
 * waits for the projector to pass it, and the stream it wrote (`stream`), so a list that showed the row with none
 * follows the stream's live row from then on. An edit only the register can take (`promotion_required`: a person's
 * triage status, no record service) is written by records.edit, which returns once the projector has written the row
 * back. `expectedVersion` is the stream's version the edit started from, 0 for a row with no stream (D7): both paths
 * compare it in the transaction that writes, and a stale one answers `conflict` and writes nothing. Pure of React, so
 * a test drives it directly.
 */
export type Patch = Record<string, string | number | boolean | null | string[]>;
type Save = { shard: number; seq: number };
type Errors = Array<{ field: string; message: string }>;

export type PartyEditCalls = {
  write: (args: { object: "account" | "contact"; id: string; values: Patch; idempotencyKey: string; expectedVersion?: number }) =>
    Promise<{ status: string; version?: number; shard?: number; seq?: number; expectedVersion?: number; streamId?: string; errors?: Errors }>;
  edit: (args: { object: "account" | "contact"; id: string; patch: Patch; idempotencyKey: string; expectedVersion?: number }) => Promise<{ version: number }>;
};

/**
 * `settled`: the register row already shows the edit (records.edit waited for the projector); `saves` is empty then.
 * `stream`: the stream the one transaction wrote, absent for records.edit's path.
 */
export type PartyEdit =
  | { status: "applied" | "unchanged"; version: number; saves: Save[]; settled: boolean; stream?: string }
  | { status: "conflict"; version: number; expectedVersion: number }
  | { status: "invalid"; errors: Errors };

const dataOf = (cause: unknown): Record<string, unknown> | null => {
  const data = typeof cause === "object" && cause !== null && "data" in cause ? (cause as { data: unknown }).data : null;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
};

export async function editParty(
  calls: PartyEditCalls,
  args: { object: "account" | "contact"; id: string; values: Patch; idempotencyKey: string; expectedVersion?: number },
): Promise<PartyEdit> {
  const expected = args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {};
  let id = args.id;
  try {
    const out = await calls.write({ object: args.object, id, values: args.values, idempotencyKey: args.idempotencyKey, ...expected });
    if (out.status === "invalid") return { status: "invalid", errors: out.errors ?? [] };
    if (out.status === "conflict") return { status: "conflict", version: out.version ?? 0, expectedVersion: out.expectedVersion ?? args.expectedVersion ?? 0 };
    const saves = typeof out.shard === "number" && typeof out.seq === "number" ? [{ shard: out.shard, seq: out.seq }] : [];
    if (out.status === "applied" || out.status === "unchanged") return { status: out.status, version: out.version ?? 0, saves, settled: false, ...(out.streamId ? { stream: out.streamId } : {}) };
    throw new Error(`Edits of companies and people are never ${out.status}`);
  } catch (cause) {
    const data = dataOf(cause);
    if (data?.code !== "promotion_required") throw cause;
    // The refusal names the register id when the caller named the account by its stream.
    if (typeof data.id === "string") id = data.id;
  }
  try {
    const { version } = await calls.edit({ object: args.object, id, patch: args.values, idempotencyKey: args.idempotencyKey, ...expected });
    return { status: "applied", version, saves: [], settled: true };
  } catch (cause) {
    const data = dataOf(cause);
    if (data?.code !== "version_conflict" || typeof data.currentVersion !== "number" || typeof data.expectedVersion !== "number") throw cause;
    return { status: "conflict", version: data.currentVersion, expectedVersion: data.expectedVersion };
  }
}
