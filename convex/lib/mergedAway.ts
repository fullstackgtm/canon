/**
 * Records merged into another (CP15a), as a write that names them must see them. A merge answers when it commits; its
 * losers stay listed in the register until the projector hides them, and every identity lookup follows `mergedInto` to
 * the survivor (canon.ts survivorOf). A write that takes a company or person a caller named reads the named record's OWN
 * entity here, never following `mergedInto`: judged for access first, then refused if merged away, so a name never
 * lands on the survivor it was merged into. Reads may keep following the survivor.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { ID } from "./canon/identity";

/** The named record's own entity when it was merged into another: by stream id, else its projection or `record:` identity. */
export async function mergedAwayEntity(ctx: QueryCtx, orgId: Id<"organizations">, object: "account" | "contact", id: string): Promise<Doc<"canonEntities"> | null> {
  const named = ctx.db.normalizeId("canonEntities", id);
  if (named) {
    const e = await ctx.db.get(named);
    return e && e.orgId === orgId && e.entityType === object && e.mergedInto ? e : null;
  }
  const provider = object === "account" ? ID.recordAccount : ID.recordContact;
  const projected = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", id)).take(4);
  const linked = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", id)).take(4);
  const entities = [...projected, ...(await Promise.all(linked.map((n) => ctx.db.get(n.entityId))))];
  return entities.find((e): e is Doc<"canonEntities"> => Boolean(e && e.entityType === object && e.mergedInto)) ?? null;
}

/** Of the register ids `ids`, those whose own record was merged into another. */
export async function mergedAway(ctx: QueryCtx, orgId: Id<"organizations">, object: "account" | "contact", ids: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of [...new Set(ids)]) if (await mergedAwayEntity(ctx, orgId, object, id)) out.push(id);
  return out;
}

/** The answer to a write naming a record merged away, once the caller has been judged on it. */
export const mergedAwayMessage = (id: string) => `${id} was merged into another record; reload and try again`;
