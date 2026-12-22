import { ConvexError, v, type Infer } from "convex/values";
import { mutation, query } from "./_generated/server";
import { getCurrentUser, requireCap } from "./lib";
import { may, withoutHidden } from "./lib/access";
import { can } from "./lib/capabilities";
import { fromStored } from "./lib/objects/validators";
import { yearlySeatPriceUsd } from "./lib/offerings";
import { activeOfferings } from "./offerings";
import { accessFor, recordVisible } from "./permissions";

export const DEFAULT_SEAT_PRICE_USD = 100;
const offeringPrice = v.object({ id: v.id("canonEntities"), name: v.string(), seatPriceUsd: v.number() });

export const get = query({
  args: {},
  returns: v.object({
    seatPriceUsd: v.number(),
    isDefault: v.boolean(),
    source: v.union(v.literal("typed"), v.literal("offering"), v.literal("placeholder")),
    firstOffering: v.union(offeringPrice, v.null()),
    offeringPrices: v.record(v.string(), offeringPrice),
    canEdit: v.boolean(),
  }),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    const org = user ? await ctx.db.get(user.orgId) : null;
    const access = user && await accessFor(ctx, user);
    const offeringPrices: Record<string, Infer<typeof offeringPrice>> = {};
    let firstOffering: Infer<typeof offeringPrice> | null = null;
    if (org?.defaultCurrency === "USD" && access && may(access, "offering", "read")) {
      // A Convex object can hold 1024 keys. Pick the workspace's first row before filtering by access or price.
      const rows = await activeOfferings(ctx, org._id, 1024);
      for (const row of rows) {
        const values = fromStored<Record<string, unknown>>(row.values);
        if (!await recordVisible(ctx, access, { streamId: row.streamId, object: "offering", values })) continue;
        const visible = withoutHidden(access, "offering", values);
        const seatPriceUsd = yearlySeatPriceUsd(visible);
        if (seatPriceUsd === null) continue;
        const name = typeof visible.name === "string" ? visible.name : "Offering";
        const price = { id: row.streamId, name, seatPriceUsd };
        offeringPrices[row.streamId] = price;
        if (row === rows[0]) firstOffering = price;
      }
    }
    const typed = org?.tamSeatPriceUsd;
    const source = typed !== undefined ? "typed" : firstOffering ? "offering" : "placeholder";
    return {
      seatPriceUsd: typed ?? firstOffering?.seatPriceUsd ?? DEFAULT_SEAT_PRICE_USD,
      isDefault: source === "placeholder",
      source,
      firstOffering,
      offeringPrices,
      canEdit: !!user && !access?.preview && can(user, "strategy.edit"),
    } as const;
  },
});

export const setSeatPrice = mutation({
  args: { seatPriceUsd: v.union(v.number(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { seatPriceUsd }) => {
    const user = await requireCap(ctx, "strategy.edit");
    if (seatPriceUsd !== null && (!Number.isFinite(seatPriceUsd) || seatPriceUsd <= 0 || seatPriceUsd > 1_000_000)) {
      throw new ConvexError("Enter an annual price per employee between $1 and $1,000,000.");
    }
    await ctx.db.patch(user.orgId, { tamSeatPriceUsd: seatPriceUsd === null ? undefined : Math.round(seatPriceUsd * 100) / 100 });
    return null;
  },
});
