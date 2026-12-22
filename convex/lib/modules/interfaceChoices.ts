/**
 * Which module serves a shared interface in a workspace (docs/module-objects.md, D10): an admin's choice, else the
 * first installed that is on. The rule is modules/kernel/interfaces.ts `resolveProvider`; this reads what it judges.
 */
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { conforms, resolveProvider, type InterfaceName, type Provider, type Resolved } from "../../../modules/kernel/interfaces.ts";
import { installedModule, isEnabled, manifestOf } from "./packages";

type Db = Pick<QueryCtx, "db">;
/** The most installed packages looked through for a provider, the first installed first. */
const PACKAGES_READ = 200;

export const interfaceChoice = (ctx: Db, orgId: Id<"organizations">, name: InterfaceName) =>
  ctx.db.query("moduleInterfaceChoices").withIndex("by_orgId_and_interface", (q) => q.eq("orgId", orgId).eq("interface", name)).unique();

/**
 * The installed modules that declare an interface, and the chosen one even when it no longer does: whether each is on,
 * and whether it meets the contract. A module that needs the interface can't also provide it (the manifest's checks).
 */
export async function interfaceProviders(ctx: Db, orgId: Id<"organizations">, name: InterfaceName, chosen: string | null): Promise<Array<Provider & { title: string }>> {
  const rows = await ctx.db.query("modulePackages").withIndex("by_orgId_and_status", (q) => q.eq("orgId", orgId).eq("status", "installed")).take(PACKAGES_READ);
  // The chosen one is read by its id, so a choice holds however many modules are installed.
  const pick = chosen === null || rows.some((r) => r.moduleId === chosen) ? null : await installedModule(ctx, orgId, chosen);
  return Promise.all([...rows, ...(pick ? [pick] : [])].filter((r) => r.moduleId === chosen || manifestOf(r).provides?.[name]).map(async (r) => ({
    moduleId: r.moduleId, title: manifestOf(r).title, on: await isEnabled(ctx, orgId, r.moduleId), conforms: conforms(manifestOf(r), name), since: r._creationTime,
  })));
}

/** The module that serves an interface here now, or why none does. */
export async function resolveInterface(ctx: Db, orgId: Id<"organizations">, name: InterfaceName): Promise<Resolved> {
  const chosen = (await interfaceChoice(ctx, orgId, name))?.moduleId ?? null;
  return resolveProvider(await interfaceProviders(ctx, orgId, name, chosen), chosen);
}
