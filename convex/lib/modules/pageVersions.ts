/**
 * People's versions of a module's page (docs/module-page-versions.md): the rows, and the page one draws. The server
 * reads what the module's own page reads, whatever a version says; a version only arranges it afterwards.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { Node, PageDecl } from "../../../modules/kernel/manifest.ts";
import { linesOf, offeredColumns, pageIdOf, renderLines, settle, type Offered, type PartLine } from "../../../modules/kernel/pageVersion.ts";
import { over, standing, wholePage } from "./pageRebase.ts";
import type { ModuleScope } from "./scope";
import { MODULE_PAGES_EACH, moduleLayersOf, ownScope, roleScope, teamKey, teamWords, viewerTeams, WORKSPACE_SCOPE } from "../sharedPageLayers";
import { sha256 } from "./shares";

type Db = Pick<QueryCtx, "db">;
type Layer = Doc<"modulePageLayers">;

/** The most shared versions one workspace keeps, over its roles, teams and itself, so listing them stays one read. */
export const SHARED_MODULE_PAGES = 100;

/** The package an install came from, whatever its version: a version made on another module's page of the same id doesn't apply. */
export function originOf(s: Doc<"modulePackages">["source"]): string {
  return "id" in s ? `${s.kind}:${s.id}` : `github:${s.owner.toLowerCase()}/${s.repo.toLowerCase()}/${s.path ?? ""}`;
}

const byScope = (ctx: Db) => ctx.db.query("modulePageLayers");
/** Every shared version of the workspace: its own, then roles' and teams' (lib/sharedPageLayers.ts orders the scopes). */
export async function sharedModuleLayers(ctx: Db, orgId: Id<"organizations">): Promise<Layer[]> {
  const [all, some] = await Promise.all([
    moduleLayersOf(ctx, orgId, WORKSPACE_SCOPE),
    byScope(ctx).withIndex("by_orgId_and_scope_and_moduleId_and_pageId", (q) => q.eq("orgId", orgId).lt("scope", "user:")).take(SHARED_MODULE_PAGES),
  ]);
  return [...all, ...some];
}
/** The personal versions of the workspace's members. */
export const personalModuleLayers = (ctx: Db, orgId: Id<"organizations">) => byScope(ctx)
  .withIndex("by_orgId_and_scope_and_moduleId_and_pageId", (q) => q.eq("orgId", orgId).gte("scope", "user:").lt("scope", "user;")).take(SHARED_MODULE_PAGES);

/** The version of a page made on this source's module. One made on another source's stays beside it, for when that is back. */
const moduleLayer = async (ctx: Db, orgId: Id<"organizations">, scope: string, moduleId: string, pageId: string, origin: string) => (await ctx.db.query("modulePageLayers")
  .withIndex("by_orgId_and_scope_and_moduleId_and_pageId", (q) => q.eq("orgId", orgId).eq("scope", scope).eq("moduleId", moduleId).eq("pageId", pageId)).take(MODULE_PAGES_EACH)).find((row) => row.origin === origin) ?? null;

export type PageVersionView = {
  pageId: string;
  /** What the person looked at, checked when they save: their own row, the installed module and the page beneath. */
  stamp: string;
  own: { id: Id<"modulePageLayers">; active: boolean; updatedAt: number } | null;
  /** What the page beneath their own version is called: the module's, or the closest version they share. */
  beneath: string;
  /** Where their version and the page beneath changed the same part (theirs shows), and how many of their edits no longer apply. */
  conflicts: string[]; lost: number;
  /** For the editor: the page's parts, the columns they may add, the lines beneath their version and the version's own. */
  edit: { parts: Node[]; offered: Offered; beneath: PartLine[]; lines: PartLine[] } | null;
};

/** A member as a page's versions tell them apart. */
export type Member = { orgId: Id<"organizations">; userId: string; roleKey: string };
/** The shared versions of one page a member has, farthest first: everyone's, their role's, the first of their teams' with one. */
async function sharedOver(ctx: Db, who: Member, moduleId: string, pageId: string, origin: string): Promise<Array<{ row: Layer; name: string }>> {
  const at = (scope: string) => moduleLayer(ctx, who.orgId, scope, moduleId, pageId, origin);
  const teams = viewerTeams(ctx, { _id: who.userId as Id<"users">, orgId: who.orgId });
  const [everyone, role, team] = await Promise.all([at(WORKSPACE_SCOPE), at(roleScope(who.roleKey)),
    teams.then((ts) => Promise.all(ts.map(async (t) => ({ row: await at(teamKey(t._id)), name: `The ${teamWords(t)}'s page` })))).then((rows) => rows.find((x) => x.row) ?? null)]);
  return [{ row: everyone, name: "The workspace's page" }, { row: role, name: "Your role's page" }, ...(team ? [team] : [])].flatMap(({ row, name }) => (row ? [{ row, name }] : []));
}
/** What a member's page says beneath their own version. */
export const sharedLines = async (ctx: Db, who: Member, row: Pick<Layer, "moduleId" | "pageId" | "origin">, lines: PartLine[]) => over((await sharedOver(ctx, who, row.moduleId, row.pageId, row.origin)).map((x) => x.row), lines);

const adds = (lines: readonly PartLine[]) => lines.some((l) => l.id.includes("/+"));

/**
 * The page `scope`'s member sees, from {@link pageParts}, and their version of it. A version is kept against the whole
 * page and drawn on the member's part of it, so what it says of a part their role doesn't see waits, unchanged.
 */
export async function versionedPage(ctx: Db, pkg: Doc<"modulePackages">, scope: ModuleScope, page: PageDecl, parts: Node[], editing: boolean): Promise<{ body: Node[]; version: PageVersionView; whole: { beneath: PartLine[]; lines: PartLine[] }; offered: () => Offered; own: Layer | null }> {
  const pageId = pageIdOf(page);
  const { orgId, userId, roleKey, moduleId } = scope, origin = originOf(pkg.source);
  const [own, shared] = userId === null ? [null, []] : await Promise.all([moduleLayer(ctx, orgId, ownScope(userId), moduleId, pageId, origin), sharedOver(ctx, { orgId, userId, roleKey }, moduleId, pageId, origin)]);
  let columns: Offered | undefined;
  const offered = () => (columns ??= offeredColumns(scope.manifest, page, scope.role));
  const see = (lines: readonly PartLine[]) => settle(parts, lines, adds(lines) ? offered() : {});
  const whole = wholePage(scope.manifest, page), source = linesOf(settle(whole.parts, [])), beneath = over(shared.map((x) => x.row), source);
  const moved = own ? standing(own, beneath, source) : null, lines = own ? over([own], beneath, source) : beneath;
  const below = see(beneath), mine = own ? see(lines) : below;
  const here = new Set(mine.parts.map((p) => p.id));
  // Gone are the parts no role has any more, and the added columns no role is shown any more.
  const all = moved && adds(lines) ? new Set(settle(whole.parts, lines, whole.offered()).parts.map((p) => p.id)) : null;
  const theirs = new Set(beneath.map((l) => l.id)), undrawn = all ? lines.filter((l) => l.shown && !theirs.has(l.id) && !all.has(l.id)).length : 0;
  const stamp = await sha256(JSON.stringify([own?._id ?? null, own?.revision ?? 0, pkg._id, pkg.epoch ?? 1, pkg.manifestHash, scope.role, renderLines(beneath)]));
  return {
    body: (own?.active ? mine : below).body, whole: { beneath, lines }, offered, own,
    version: {
      pageId, stamp, beneath: shared.at(-1)?.name ?? "The module's page", own: own && { id: own._id, active: own.active, updatedAt: own.updatedAt },
      // A group's order clashes under its parent's name.
      conflicts: moved?.conflicts.filter((id) => id === "page" || here.has(id.replace(/\/$/, ""))) ?? [], lost: (moved?.lost.length ?? 0) + undrawn,
      edit: editing ? { parts, offered: offered(), beneath: linesOf(below), lines: linesOf(mine) } : null,
    },
  };
}
