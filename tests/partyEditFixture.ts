/**
 * A person's edit written to the ledger as objects.ts writeParty writes it once its checks pass (canon.saveRecordEditIn),
 * answered in the shape the deleted canon.saveRecordEdit mutation had: a fixture for tests that need a worked company
 * or person, or a ledger write to observe. It skips writeParty's own checks on purpose; tests of those checks call
 * objects.writeScoped, objects.writeFor or the actions that use them.
 */
type Canon = Record<string, unknown>;

export const editFixture = (canon: Canon) => async (ctx: unknown, args: Record<string, unknown>) => {
  const out = await (canon.saveRecordEditIn as (ctx: unknown, args: unknown) => Promise<{ entityId: string; result: { status: string; version?: number }; rejected: unknown[] }>)(ctx, args);
  return { entityId: out.entityId, status: out.result.status, rejected: out.rejected, ...(out.result.version !== undefined ? { version: out.result.version } : {}) };
};

/** canon.checkRecordEditIn, the checks writeParty runs before it writes, in the caller's transaction. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the checks' answer, read loosely as the deleted query's was
export const checkFixture = (canon: Canon) => (ctx: unknown, args: Record<string, unknown>): Promise<any> =>
  (canon.checkRecordEditIn as (ctx: unknown, args: unknown) => Promise<unknown>)(ctx, args);
