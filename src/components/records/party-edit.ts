/**
 * A person's edit of a company or person from the dashboard: its page, the accounts list, a board card, a record
 * block. A worked company saves in one Convex transaction (objects.writeScoped, docs/object-contract.md W3) and
 * answers the save's (shard, seq), so a list waits for the projector to pass it. A person, and a company with no
 * stream yet or whose owner only its register row knows (`promotion_required`), is written by records.edit, which
 * returns once the projector has written the row back. `expectedVersion` is the stream's version the edit started
 * from, 0 for a row with no stream (D7): both paths compare it in the transaction that writes, and a stale one
 * answers `conflict` and writes nothing. Pure of React, so a test drives it directly.
 */
export type Patch = Record<string, string | number | boolean | null | string[]>;
type Save = { shard: number; seq: number };
type Errors = Array<{ field: string; message: string }>;

export type PartyEditCalls = {
  write: (args: { object: "account"; id: string; values: Patch; idempotencyKey: string; expectedVersion?: number }) =>
    Promise<{ status: string; version?: number; shard?: number; seq?: number; expectedVersion?: number; errors?: Errors }>;
  edit: (args: { object: "account" | "contact"; id: string; patch: Patch; idempotencyKey: string; expectedVersion?: number }) => Promise<{ version: number }>;
};

/** `settled`: the register row already shows the edit (records.edit waited for the projector); `saves` is empty then. */
export type PartyEdit =
  | { status: "applied" | "unchanged"; version: number; saves: Save[]; settled: boolean }
  | { status: "conflict"; version: number; expectedVersion: number }
  | { status: "invalid"; errors: Errors };

const dataOf = (cause: unknown): Record<string, unknown> | null => {
  const data = typeof cause === "object" && cause !== null && "data" in cause ? (cause as { data: unknown }).data : null;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
};

export async function editParty(
  calls: PartyEditCalls,
  // `stream: null`: the caller listed the company with no stream, so only records.edit can write it.
  args: { object: "account" | "contact"; id: string; values: Patch; idempotencyKey: string; expectedVersion?: number; stream?: string | null },
): Promise<PartyEdit> {
  const expected = args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {};
  let id = args.id;
  if (args.object === "account" && args.stream !== null) {
    try {
      const out = await calls.write({ object: "account", id, values: args.values, idempotencyKey: args.idempotencyKey, ...expected });
      if (out.status === "invalid") return { status: "invalid", errors: out.errors ?? [] };
      if (out.status === "conflict") return { status: "conflict", version: out.version ?? 0, expectedVersion: out.expectedVersion ?? args.expectedVersion ?? 0 };
      const saves = typeof out.shard === "number" && typeof out.seq === "number" ? [{ shard: out.shard, seq: out.seq }] : [];
      if (out.status === "applied" || out.status === "unchanged") return { status: out.status, version: out.version ?? 0, saves, settled: false };
      throw new Error(`Company edits are never ${out.status}`);
    } catch (cause) {
      const data = dataOf(cause);
      if (data?.code !== "promotion_required") throw cause;
      // The refusal names the register id when the caller named the account by its stream.
      if (typeof data.id === "string") id = data.id;
    }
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
