import { isListPage } from "../../recipes/blocks.ts";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { FIRST_PARTY_MARKDOWN } from "../../recipes/_bundles.generated.ts";
import { fromManifest, toManifest } from "../../recipes/manifest.ts";
import { parseRecipe } from "../../recipes/md/parse.ts";
import { enabledFor, orgRecipe } from "./recipes";
import { apply } from "../../recipes/md/edit.ts";
import { isCustomObjectName } from "../../modules/kernel/reportLanguage.ts";
import { conflictsIn, merge3, resolveConflict } from "../../recipes/merge.ts";

export type PageTarget = { point: string; key: string };
export const objectForTarget = (target: PageTarget) => target.point === "workspace.pages" ? target.key : target.point.split(".")[0];
export function workspacePagesInLayer(layer: Pick<Doc<"pageLayers">, "target" | "markdown" | "baseMarkdown">) {
  const base = new Set(parseRecipe(layer.baseMarkdown).recipe.workspacePages?.map((p) => p.slug));
  return (parseRecipe(layer.markdown).recipe.workspacePages ?? []).filter((p) =>
    (layer.target.point === "workspace.pages" && layer.target.key === p.slug) || !base.has(p.slug));
}

export const targetFor = (object: string): PageTarget => ["account", "contact", "deal"].includes(object)
  ? { point: `${object}.page`, key: "page" } : { point: "workspace.pages", key: object };
export const ownLayers = (ctx: Pick<QueryCtx, "db">, user: Doc<"users">) => ctx.db.query("pageLayers")
  .withIndex("by_orgId_and_userId_and_target_point_and_target_key", (q) => q.eq("orgId", user.orgId).eq("userId", user._id)).take(20);
export const ownLayer = (ctx: Pick<QueryCtx, "db">, user: Doc<"users">, target: PageTarget) => ctx.db.query("pageLayers")
  .withIndex("by_orgId_and_userId_and_target_point_and_target_key", (q) => q.eq("orgId", user.orgId).eq("userId", user._id).eq("target.point", target.point).eq("target.key", target.key)).unique();

export const MAX_ROLE_PAGES = 20;
export const roleLayers = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, roleKey: string) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).eq("roleKey", roleKey)).take(MAX_ROLE_PAGES);
export const roleLayer = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, roleKey: string, target: PageTarget) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).eq("roleKey", roleKey).eq("target.point", target.point).eq("target.key", target.key)).unique();

function withRecordPage(markdown: string, target?: PageTarget) {
  if (target?.point !== "workspace.pages" || !isCustomObjectName(target.key)) return markdown;
  if (parseRecipe(markdown).recipe.workspacePages?.some((p) => p.slug === target.key)) return markdown;
  const page = apply(markdown, { op: "addPage", slug: target.key, title: "Record", record: true });
  if ("error" in page) throw new ConvexError(page.error);
  const fields = apply(page.markdown, { op: "addSection", object: target.key, component: "fields", title: "Details", fields: ["rest"], before: null });
  if ("error" in fields) throw new ConvexError(fields.error);
  return fields.markdown;
}

export async function pageBase(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, recipeId: string, target?: PageTarget) {
  if (target?.point === "deal.page") recipeId = (await orgRecipe(ctx, orgId)).recipe.id;
  else if (target?.point === "account.page" || target?.point === "contact.page" || target?.point === "workspace.pages") {
    recipeId = (await enabledFor(ctx, orgId, target.point)).find((e) => e.contribution.key === target.key)?.recipe.id ?? (target.point === "workspace.pages" && isListPage(target.key) ? "canon-base" : recipeId);
  }
  const first = (FIRST_PARTY_MARKDOWN as Record<string, string>)[recipeId];
  if (first) return { recipeId, markdown: withRecordPage(first, target), revision: null };
  for await (const row of ctx.db.query("recipeMarkdownRevisions").withIndex("by_orgId_and_recipeId_and_revision", (q) => q.eq("orgId", orgId).eq("recipeId", recipeId)).order("desc")) {
    if (row.status === "current") return { recipeId, markdown: withRecordPage(row.markdown, target), revision: row.revision };
  }
  throw new ConvexError("This page has no editable markdown. Customize its package first.");
}

export function rebaseLayer(layer: Pick<Doc<"pageLayers">, "baseMarkdown" | "markdown">, current: string) {
  const merged = merge3(layer.baseMarkdown, layer.markdown, current, "workspace");
  return { markdown: merged.conflicts ? layer.markdown : merged.text, conflict: merged.conflicts > 0, merge: merged.text };
}

function resolvedMarkdown(layer: Pick<Doc<"pageLayers">, "baseMarkdown" | "markdown">, base: string) {
  const { merge, conflict } = rebaseLayer(layer, base);
  return { conflict, markdown: conflictsIn(merge).reduceRight((markdown, _, i) => resolveConflict(markdown, i, "ours"), merge) };
}

export async function rolePageBase(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, target: PageTarget, recipeId: string, layer: Doc<"rolePageLayers"> | null) {
  const base = await pageBase(ctx, orgId, recipeId, target);
  return { ...base, roleMarkdown: layer ? resolvedMarkdown(layer, base.markdown).markdown : base.markdown, hasRole: layer !== null };
}

export async function viewerRoleBase(ctx: Pick<QueryCtx, "db">, user: Doc<"users">, target: PageTarget, recipeId: string) {
  const direct = await roleLayer(ctx, user.orgId, user.role, target);
  const base = await rolePageBase(ctx, user.orgId, target, recipeId, direct);
  if (direct || target.point !== "workspace.pages" || isListPage(target.key) || isCustomObjectName(target.key)) return base;
  if (parseRecipe(base.markdown).recipe.workspacePages?.some((page) => page.slug === target.key)) return base;
  const source = (await roleLayers(ctx, user.orgId, user.role)).find((layer) => workspacePagesInLayer(layer).some((page) => page.slug === target.key));
  return source ? rolePageBase(ctx, user.orgId, source.target, source.recipeId, source) : base;
}

/** A personal layer the person set aside (`active: false`) stays saved but no page draws from it; absent means active. */
export const isActiveLayer = (layer: Pick<Doc<"pageLayers">, "active">) => layer.active !== false;

/** Whether the workspace (or the viewer's role) has its own version of the page, so setting a personal one aside leaves a page. */
export function hasWorkspaceVersion(markdown: string, target: PageTarget) {
  if (target.point !== "workspace.pages" || isListPage(target.key) || isCustomObjectName(target.key)) return true;
  return parseRecipe(markdown).recipe.workspacePages?.some((page) => page.slug === target.key) ?? false;
}

export async function viewerPageLayers(ctx: Pick<QueryCtx, "db">, user: Doc<"users">) {
  const [role, personal] = await Promise.all([roleLayers(ctx, user.orgId, user.role), ownLayers(ctx, user)]);
  return [{ layers: role, scope: "role" as const }, { layers: personal.filter(isActiveLayer), scope: "viewer" as const }];
}

/**
 * The page the viewer sees at `target`: the workspace's, under their role's version, under their own. A personal layer
 * they set aside is skipped unless `inactive` asks for it (the pencil's shelf shows it, and edits made on it reactivate it).
 */
export async function layeredPage(ctx: Pick<QueryCtx, "db">, user: Doc<"users">, target: PageTarget, recipeId: string, scope: "viewer" | "role" = "viewer", opts: { inactive?: boolean } = {}) {
  const [role, own] = await Promise.all([
    roleLayer(ctx, user.orgId, user.role, target),
    scope === "viewer" ? ownLayer(ctx, user, target) : null,
  ]);
  const personal = own && (opts.inactive || isActiveLayer(own)) ? own : null;
  if (!role && !personal) return null;
  const base = personal && !role ? await viewerRoleBase(ctx, user, target, recipeId) : await rolePageBase(ctx, user.orgId, target, recipeId, role);
  const roleBased = base.hasRole || personal?.roleBased;
  const resolved = personal ? (roleBased ? resolvedMarkdown(personal, base.roleMarkdown) : rebaseLayer(personal, base.roleMarkdown))
    : { markdown: base.roleMarkdown, conflict: false };
  const lower = personal ? [base.roleMarkdown, ...(roleBased ? [personal.baseMarkdown] : [])] : [base.markdown];
  return {
    ...resolved,
    basePages: lower.flatMap((text) => (parseRecipe(text).recipe.workspacePages ?? []).map((p) => p.slug)),
    layerId: personal?._id ?? null, revision: personal?.revision ?? 0, active: personal ? isActiveLayer(personal) : true,
    recipe: fromManifest(toManifest(parseRecipe(resolved.markdown).recipe)),
  };
}
