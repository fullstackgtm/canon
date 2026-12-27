/**
 * What the workspace's recipes put on screen: its theme, its nav, and the sections of each page. Every dashboard page
 * reads some of these, so they sit apart from convex/recipes.ts, whose installs, evals and proposals load most of the
 * backend (docs/dev-loop.md, "What a Convex query loads"). convex/recipes.ts exports them too, for callers of the
 * paths they had.
 */
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { getCurrentUser } from "./lib";
import { layeredPage, viewerPageLayers } from "./lib/pageLayers";
import { callerOf } from "./lib/recipeCaller";
import { enabledFor, modelSettings, orgRecipe, orgTheme, type FoundRecipe } from "./lib/recipes";
import { isCustomObjectName } from "../modules/kernel/reportLanguage.ts";
import { isListPage } from "../recipes/blocks.ts";
import { DEAL_FRAME, RECIPES, pageOf } from "../recipes/index.ts";
import { compareVersions } from "../recipes/manifest.ts";

/** The first version of each recipe whose deal page places its own header, products, splits and apps (C1). */
const FRAME_SINCE: Readonly<Record<string, string>> = { "canon-base": "1.5.0", "fsgtm-enterprise-deal": "1.2.0", "@fsgtm/velocity-deal": "3.1.0" };
/**
 * Whether the deal page was written before a recipe could place the header, products, splits and apps, so the page
 * draws them where they always were. A page from a version that could, and that leaves them out, means it.
 */
export function oldFrame(found: FoundRecipe): boolean {
  if (found.recipe.dealPage.some((s) => DEAL_FRAME.includes(s.component))) return false;
  const source = found.pkg?.source;
  const [id, version] = source?.kind === "workspace" ? [source.forkedFrom.id, source.forkedFrom.version] : [found.recipe.id, found.recipe.version];
  const since = FRAME_SINCE[id];
  return !since || compareVersions(version, since) < 0;
}

/**
 * Just what a deal page draws from the workspace's deal page recipe (forOrg's `dealPage` without its settings, and
 * without forOrg's catalogue of every recipe and contribution point), so opening a deal stays light.
 */
export const dealPage = query({
  args: {},
  handler: async (ctx) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    const found = await orgRecipe(ctx, caller.user.orgId);
    const personal = await layeredPage(ctx, caller.user, { point: "deal.page", key: "page" }, found.recipe.id);
    return {
      id: found.recipe.id, title: found.recipe.title, hasPlays: found.recipe.data !== null,
      sections: personal?.recipe.dealPage ?? found.recipe.dealPage, layoutTree: personal?.recipe.layouts?.deal ?? found.recipe.layouts?.deal, oldFrame: oldFrame(found),
    };
  },
});

const isDirectPage = (target: { point: string; key: string }, slug: string) => target.point === "workspace.pages" && target.key === slug;

export const workspacePages = query({
  args: {},
  handler: async (ctx) => {
    const caller = await callerOf(ctx);
    if (!caller) return [];
    const enabled = await enabledFor(ctx, caller.user.orgId, "workspace.pages");
    const pages = new Map(enabled.sort((a, b) => a.recipe.id.localeCompare(b.recipe.id) || (a.recipe.workspacePages ?? []).findIndex((p) => p.slug === a.contribution.key) - (b.recipe.workspacePages ?? []).findIndex((p) => p.slug === b.contribution.key)).flatMap(({ recipe, contribution }) => {
      const page = recipe.workspacePages?.find((p) => p.slug === contribution.key);
      return page ? [[page.slug, { slug: page.slug, title: page.title, icon: page.icon, nav: page.nav }] as const] : [];
    }));
    const enabledSlugs = new Set(pages.keys());
    for (const group of await viewerPageLayers(ctx, caller.user)) {
      const ordered = [...group.layers].sort((a, b) => Number(a.target.point === "workspace.pages") - Number(b.target.point === "workspace.pages"));
      for (const layer of ordered) {
        const resolved = await layeredPage(ctx, caller.user, layer.target, layer.recipeId, group.scope);
        for (const page of resolved?.recipe.workspacePages ?? []) {
          const direct = layer.target.point === "workspace.pages" && page.slug === layer.target.key;
          if (direct || (!enabledSlugs.has(page.slug) && !resolved!.basePages.includes(page.slug))) {
            pages.set(page.slug, { slug: page.slug, title: page.title, icon: page.icon, nav: page.nav });
          }
        }
      }
    }
    return [...pages.values()].filter((p) => !isCustomObjectName(p.slug) && !isListPage(p.slug));
  },
});
export const workspacePage = query({
  args: { slug: v.string() },
  handler: async (ctx, { slug }) => {
    const caller = await callerOf(ctx);
    if (!caller || isListPage(slug)) return null;
    const found = (await enabledFor(ctx, caller.user.orgId, "workspace.pages")).find((e) => e.contribution.key === slug);
    if (!found) {
      const groups = await viewerPageLayers(ctx, caller.user);
      for (const group of groups.reverse()) {
        const ordered = [...group.layers].sort((a, b) => Number(isDirectPage(b.target, slug)) - Number(isDirectPage(a.target, slug)));
        for (const layer of ordered) {
          const resolved = await layeredPage(ctx, caller.user, layer.target, layer.recipeId, group.scope);
          const page = resolved?.recipe.workspacePages?.find((p) => p.slug === slug);
          if (resolved && page && (isDirectPage(layer.target, slug) || !resolved.basePages.includes(slug))) {
            return { ...page, recipeId: resolved.recipe.id, recipeTitle: resolved.recipe.title, layoutTree: resolved.recipe.layouts?.[slug], canEdit: true };
          }
        }
      }
      return null;
    }
    const layered = await layeredPage(ctx, caller.user, { point: "workspace.pages", key: slug }, found.recipe.id);
    const recipe = layered?.recipe ?? found.recipe;
    const page = recipe?.workspacePages?.find((p) => p.slug === slug);
    return found && page ? { ...page, recipeId: found.recipe.id, recipeTitle: found.recipe.title, layoutTree: recipe?.layouts?.[slug], canEdit: true } : null;
  },
});
export const listPage = query({
  args: { slug: v.union(v.literal("accounts"), v.literal("contacts"), v.literal("deals")) },
  handler: async (ctx, { slug }) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    const found = (await enabledFor(ctx, caller.user.orgId, "workspace.pages")).find((entry) => entry.contribution.key === slug);
    const base = found?.recipe ?? RECIPES["canon-base"];
    const layered = await layeredPage(ctx, caller.user, { point: "workspace.pages", key: slug }, base.id);
    const recipe = layered?.recipe ?? base;
    return { recipeId: recipe.id, title: recipe.title, sections: pageOf(recipe, slug) };
  },
});

/** The sections of the account or contact page the workspace has on (account.page, contact.page), in the recipe's order. */
export const recordPage = query({
  args: { object: v.union(v.literal("account"), v.literal("contact")) },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    const [found] = await enabledFor(ctx, caller.user.orgId, `${args.object}.page`);
    const personal = await layeredPage(ctx, caller.user, { point: `${args.object}.page`, key: "page" }, found.recipe.id);
    const recipe = personal?.recipe ?? found.recipe;
    return { recipeId: recipe.id, title: recipe.title, sections: pageOf(recipe, args.object), layoutTree: recipe.layouts?.[args.object], canEdit: true };
  },
});

/** The workspace's theme as CSS variables, for the dashboard shell; null when nobody is signed in to a workspace. */
export const theme = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    return user ? orgTheme(ctx, user.orgId) : null;
  },
});

/** What workspace.nav says to someone of this role: the pages it adds, the ones it hides from them, and the one Canon opens on. */
export async function navSettings(ctx: QueryCtx, orgId: Id<"organizations">, role: string) {
  const { shown, hidden, repHidden, home } = await modelSettings(ctx, orgId, "workspace.nav");
  return { shown, hidden: role === "admin" || role === "manager" ? hidden : [...hidden, ...repHidden], home };
}

/** The pages hidden from the signed-in member's nav and the page Canon opens on (workspace.nav); null when signed out. */
export const nav = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    return navSettings(ctx, user.orgId, user.role);
  },
});
