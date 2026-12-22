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
import { add, nearest } from "../../modules/kernel/layers.ts";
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

/**
 * A version some members share is a `rolePageLayers` row: a role's under the role's key, a team's under `team:<id>`,
 * which no role key can be. Canon's order is workspace, role, team, person (modules/kernel/layers.ts).
 */
export type SharedLayer = Doc<"rolePageLayers">;
const TEAM = "team:";
export const teamKey = (id: Id<"teamGroups">) => `${TEAM}${id}`;
export const teamOfKey = (key: string) => (key.startsWith(TEAM) ? (key.slice(TEAM.length) as Id<"teamGroups">) : null);

export const MAX_ROLE_PAGES = 20;
/** Team versions one workspace keeps, over all its teams, so a page read stays small however many teams a person is in. */
export const MAX_TEAM_PAGES = 40;
const TEAMS_READ = 100;
export const roleLayers = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, roleKey: string) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).eq("roleKey", roleKey)).take(MAX_ROLE_PAGES);
export const roleLayer = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, roleKey: string, target: PageTarget) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).eq("roleKey", roleKey).eq("target.point", target.point).eq("target.key", target.key)).unique();

export const teamLayers = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">) => ctx.db.query("rolePageLayers")
  .withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId).gte("roleKey", TEAM).lt("roleKey", "team;")).take(MAX_TEAM_PAGES);

type Viewer = Pick<Doc<"users">, "_id" | "orgId" | "role">;
/** The teams a person is in or leads, by name: the order in which one team's version of a page wins over another's. */
async function viewerTeams(ctx: Pick<QueryCtx, "db">, user: Viewer) {
  const teams = await ctx.db.query("teamGroups").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).take(TEAMS_READ);
  return teams.filter((t) => t.managerId === user._id || t.memberIds.includes(user._id)).sort((a, b) => a.name.localeCompare(b.name) || a._id.localeCompare(b._id));
}

/** The versions of one page a person shares, farthest first: their role's, then the first of their teams' that has one. */
export async function sharedLayers(ctx: Pick<QueryCtx, "db">, user: Viewer, target: PageTarget): Promise<SharedLayer[]> {
  const [role, teams] = await Promise.all([roleLayer(ctx, user.orgId, user.role, target), viewerTeams(ctx, user)]);
  const versions = await Promise.all(teams.map((t) => roleLayer(ctx, user.orgId, teamKey(t._id), target)));
  return [role, nearest(versions.reverse())].filter((layer) => layer !== null);
}

/** Every version a person shares, by the role or team that has it, farthest first. */
async function sharedBy(ctx: Pick<QueryCtx, "db">, user: Viewer): Promise<SharedLayer[][]> {
  const teams = await viewerTeams(ctx, user);
  return Promise.all([user.role as string, ...teams.map((t) => teamKey(t._id)).reverse()].map((key) => roleLayers(ctx, user.orgId, key)));
}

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

/** A version merged onto the page beneath it as it stands now; where both changed the same lines, the version's hold. */
export function resolvedMarkdown(layer: Pick<Doc<"pageLayers">, "baseMarkdown" | "markdown">, base: string) {
  const { merge, conflict } = rebaseLayer(layer, base);
  return { conflict, markdown: conflictsIn(merge).reduceRight((markdown, _, i) => resolveConflict(markdown, i, "ours"), merge) };
}

/** The page under a personal version: the workspace's, with each shared version merged onto the one below it. `shared` is the closest. */
export async function rolePageBase(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, target: PageTarget, recipeId: string, layers: readonly SharedLayer[]) {
  const base = await pageBase(ctx, orgId, recipeId, target);
  return { ...base, roleMarkdown: layers.reduce((markdown, layer) => resolvedMarkdown(layer, markdown).markdown, base.markdown), hasRole: layers.length > 0, shared: nearest(layers) };
}

export async function viewerRoleBase(ctx: Pick<QueryCtx, "db">, user: Doc<"users">, target: PageTarget, recipeId: string) {
  const direct = await sharedLayers(ctx, user, target);
  const base = await rolePageBase(ctx, user.orgId, target, recipeId, direct);
  if (direct.length || target.point !== "workspace.pages" || isListPage(target.key) || isCustomObjectName(target.key)) return base;
  if (parseRecipe(base.markdown).recipe.workspacePages?.some((page) => page.slug === target.key)) return base;
  // The page may be one a role's or a team's version of another page added: the closest that did.
  const source = (await sharedBy(ctx, user)).reverse().flat().find((layer) => workspacePagesInLayer(layer).some((page) => page.slug === target.key));
  return source ? rolePageBase(ctx, user.orgId, source.target, source.recipeId, await sharedLayers(ctx, user, source.target)) : base;
}

/** A personal layer the person set aside (`active: false`) stays saved but no page draws from it; absent means active. */
export const isActiveLayer = (layer: Pick<Doc<"pageLayers">, "active">) => layer.active !== false;

/** Whether the workspace (or the viewer's role or team) has its own version of the page, so setting a personal one aside leaves a page. */
export function hasWorkspaceVersion(markdown: string, target: PageTarget) {
  if (target.point !== "workspace.pages" || isListPage(target.key) || isCustomObjectName(target.key)) return true;
  return parseRecipe(markdown).recipe.workspacePages?.some((page) => page.slug === target.key) ?? false;
}

export async function viewerPageLayers(ctx: Pick<QueryCtx, "db">, user: Doc<"users">) {
  const [shared, personal] = await Promise.all([sharedBy(ctx, user), ownLayers(ctx, user)]);
  // One version for each page: layeredPage merges every shared version of it.
  return [{ layers: add(shared, (layer) => `${layer.target.point}\n${layer.target.key}`), scope: "role" as const }, { layers: personal.filter(isActiveLayer), scope: "viewer" as const }];
}

/**
 * The page the viewer sees at `target`: the workspace's, under their role's version, under a team's, under their own.
 * `scope: "role"` stops below their own. A personal layer
 * they set aside is skipped unless `inactive` asks for it (the pencil's shelf shows it, and edits made on it reactivate it).
 */
export async function layeredPage(ctx: Pick<QueryCtx, "db">, user: Doc<"users">, target: PageTarget, recipeId: string, scope: "viewer" | "role" = "viewer", opts: { inactive?: boolean } = {}) {
  const [shared, own] = await Promise.all([
    sharedLayers(ctx, user, target),
    scope === "viewer" ? ownLayer(ctx, user, target) : null,
  ]);
  const personal = own && (opts.inactive || isActiveLayer(own)) ? own : null;
  if (!shared.length && !personal) return null;
  const base = personal && !shared.length ? await viewerRoleBase(ctx, user, target, recipeId) : await rolePageBase(ctx, user.orgId, target, recipeId, shared);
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
