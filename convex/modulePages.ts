/**
 * A person's own versions of the pages modules add (docs/module-page-versions.md): saved, set aside, deleted and
 * listed. The page itself draws with them in api.modules.page. A version only arranges a page: what it reads and who
 * may run what stay the module's, checked where the page reads and writes.
 */
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireUser } from "./lib";
import { accessFor } from "./permissions";
import { callerOf } from "./lib/recipeCaller";
import { cuttingOver, moduleScope } from "./lib/modules/scope";
import { installedModule, isEnabled, manifestOf, packageRow } from "./lib/modules/packages";
import { originOf, OWN_MODULE_PAGES, ownModuleLayers, ownScope, stored, versionedPage } from "./lib/modules/pageVersions";
import { pageIdOf, pageParts } from "../modules/kernel/pageVersion.ts";
import type { ModuleManifest, PageDecl } from "../modules/kernel/manifest.ts";

/** The page `pageId` names, if it is on for this member. */
async function pageOf(ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, module: string, pageId: string) {
  const pkg = await installedModule(ctx, orgId, module);
  if (!pkg || cuttingOver(pkg)) return null;
  const scope = await moduleScope(ctx, module);
  const page = scope?.manifest.pages.find((p) => pageIdOf(p) === pageId && (!p.roles || p.roles.includes(scope.role)));
  return scope && page ? { pkg, scope, page, parts: pageParts(page, scope.role) } : null;
}

/** The signed-in person: an agent and "view as" change nobody's page. */
async function person(ctx: MutationCtx): Promise<Doc<"users">> {
  const user = await requireUser(ctx);
  if ((await callerOf(ctx))?.agent) throw new ConvexError("Sign in to customize your page.");
  return user;
}

async function ownRow(ctx: MutationCtx, id: Id<"modulePageLayers">): Promise<Doc<"modulePageLayers">> {
  const user = await person(ctx), row = await ctx.db.get(id);
  if (!row || row.orgId !== user.orgId || row.scope !== ownScope(user._id)) throw new ConvexError("You have no such version of a page.");
  return row;
}

/** Save the caller's own version of a page. `stamp` is what they were looking at: a page that changed since is refused. */
export const save = mutation({
  args: { module: v.string(), page: v.string(), text: v.string(), stamp: v.string() },
  handler: async (ctx, args) => {
    const user = await person(ctx);
    const at = await pageOf(ctx, user.orgId, args.module, args.page);
    if (!at) throw new ConvexError("This page isn't on for you.");
    const now = await versionedPage(ctx, at.pkg, at.scope, at.page, at.parts, false);
    if (now.version.stamp !== args.stamp) throw new ConvexError("This page changed while you were editing it. Reload it, then make your change again.");
    const next = stored(now, at.parts, args.text);
    if ("error" in next) throw new ConvexError(next.error);
    if (next.text === next.base) {
      // Everything is as the page beneath has it, so there is no version to keep.
      if (now.own) await ctx.db.delete(now.own._id);
      return { kept: false };
    }
    if (!now.own && (await ownModuleLayers(ctx, user.orgId, user._id)).length >= OWN_MODULE_PAGES) throw new ConvexError(`You can keep your own version of at most ${OWN_MODULE_PAGES} module pages. Delete one in Customization first.`);
    const fields = {
      orgId: user.orgId, scope: ownScope(user._id), moduleId: at.pkg.moduleId, pageId: args.page, origin: originOf(at.pkg.source),
      text: next.text, base: next.base, revision: (now.own?.revision ?? 0) + 1, updatedAt: Date.now(), active: true,
    };
    if (now.own) await ctx.db.replace(now.own._id, fields);
    else await ctx.db.insert("modulePageLayers", fields);
    return { kept: true };
  },
});

/** Switch between the caller's own version and the module's page; both are kept. */
export const setActive = mutation({
  args: { id: v.id("modulePageLayers"), active: v.boolean() },
  handler: async (ctx, args) => {
    const row = await ownRow(ctx, args.id);
    if (row.active !== args.active) await ctx.db.patch(row._id, { active: args.active, updatedAt: Date.now() });
    return null;
  },
});

/** Delete the caller's own version. It also works for a page or a module that is gone. */
export const reset = mutation({
  args: { id: v.id("modulePageLayers") },
  handler: async (ctx, args) => {
    await ctx.db.delete((await ownRow(ctx, args.id))._id);
    return null;
  },
});

/** What a page is called where it isn't open: its tab, else its title without the values it shows. */
function nameOf(m: ModuleManifest, page: PageDecl | undefined, pageId: string): string {
  const said = (page?.tab?.label ?? page?.title ?? "").replace(/\{[^{}]*\}/g, "").replace(/\s+/g, " ").trim();
  return /[A-Za-z]/.test(said) && said !== m.title ? said : pageId.replace(/\/?:[^/]+/g, "").replace(/[/_-]+/g, " ").trim().replace(/^./, (c) => c.toUpperCase()) || m.title;
}

/** The caller's own versions of module pages, for Customization, whatever became of the module since. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const caller = await callerOf(ctx);
    if (!caller) return [];
    const { user } = caller;
    // In "view as" the pages are another member's, so these rows are listed without what the page would make of them.
    const preview = (await accessFor(ctx, user)).preview !== undefined;
    return Promise.all((await ownModuleLayers(ctx, user.orgId, user._id)).map(async (row) => {
      const pkg = await packageRow(ctx, user.orgId, row.moduleId);
      const m = pkg ? manifestOf(pkg) : null;
      const page = m?.pages.find((p) => pageIdOf(p) === row.pageId);
      const on = pkg?.status === "installed" && (await isEnabled(ctx, user.orgId, row.moduleId));
      const at = !preview && on && page && originOf(pkg.source) === row.origin ? await pageOf(ctx, user.orgId, pkg.moduleId, row.pageId) : null;
      const version = at ? (await versionedPage(ctx, at.pkg, at.scope, at.page, at.parts, false)).version : null;
      return {
        id: row._id, active: row.active, updatedAt: row.updatedAt, module: m?.title ?? row.moduleId, page: m ? nameOf(m, page, row.pageId) : row.pageId,
        // A page of one record opens from its list, so it links to the module.
        href: at && pkg ? `/dashboard/m/${pkg.slug}${page!.path.includes(":") ? "" : `/${page!.path}`}` : null,
        conflicts: version?.conflicts.length ?? 0, lost: version?.lost ?? 0,
        // Why no page draws with it now, or null.
        idle: at || preview ? null : !on ? "The module is off. Your version comes back with it." : originOf(pkg.source) !== row.origin ? "Made for a module of the same name from another source." : page ? "Your role no longer has this page." : "The module no longer has this page.",
      };
    }));
  },
});
