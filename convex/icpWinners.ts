import { action, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { callerClient, requireCaller } from "./records";
import { CUSTOMERS, seesCustomers } from "./lib/customers";
import { readIcps } from "./lib/icpsInterface";
import { winnersCheck, type WinnersCheck } from "./lib/tam/winnersCheck";

export const active = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    return (await readIcps(ctx, orgId)).some((icp) => icp.active);
  },
});

export type IcpWinnersRead = { sampled: boolean; check: WinnersCheck } | null;
export const read = action({
  args: {},
  handler: async (ctx): Promise<IcpWinnersRead> => {
    const caller = await requireCaller(ctx, { read: true });
    if (!await ctx.runQuery(internal.icpWinners.active, { orgId: caller.orgId as Id<"organizations"> })) return null;
    const client = callerClient(ctx, caller);
    // Their customers, whoever said so: a won deal, a file, a CRM or a person (lib/customers.ts).
    const fits: number[] = [];
    let read = 0;
    let cursor: string | undefined;
    if (seesCustomers(caller.access)) do {
      const page = await client.listRegister(caller.orgId, "account", { filter: [CUSTOMERS], limit: 100, ...(cursor ? { cursor } : {}) });
      read += page.rows.length;
      for (const { values } of page.rows) if (typeof values.fit === "number") fits.push(values.fit / 100);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && read < 500);
    const distribution = await client.aggregate(caller.orgId, "account", { groupBy: [{ field: "fit" }], measures: [{ fn: "count" }] });
    if (distribution.truncated) throw new Error("The fit distribution is incomplete");
    // Lists and aggregates expose register points (0..100); the check takes unit fit (0..1).
    const histogram = distribution.groups.flatMap(({ keys, values }) =>
      typeof keys[0] === "number" && typeof values[0] === "number" ? [{ fit: keys[0] / 100, count: values[0] }] : []);
    return { sampled: Boolean(cursor), check: winnersCheck(histogram, fits) };
  },
});
