/**
 * People's versions of a module's page (docs/module-page-versions.md): the rows, and the page one draws. The server
 * reads what the module's own page reads, whatever a version says; a version only arranges it afterwards.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { ModuleManifest, Node, PageDecl } from "../../../modules/kernel/manifest.ts";
import { identify, linesOf, offeredColumns, PAGE_VERSION_MAX_CHARS, pageIdOf, parseLines, renderLines, settle, type Offered, type PartLine } from "../../../modules/kernel/pageVersion.ts";
import { rebase, withRest } from "./pageRebase.ts";
import type { ModuleScope } from "./scope";
import { sha256 } from "./shares";

type Db = Pick<QueryCtx, "db">;
type Layer = Doc<"modulePageLayers">;

/** The most module pages one person keeps a version of. */
export const OWN_MODULE_PAGES = 40;
export const ownScope = (userId: string) => `user:${userId}`;

/** The package an install came from, whatever its version: a version made on another module's page of the same id doesn't apply. */
export function originOf(s: Doc<"modulePackages">["source"]): string {
  return "id" in s ? `${s.kind}:${s.id}` : `github:${s.owner.toLowerCase()}/${s.repo.toLowerCase()}/${s.path ?? ""}`;
}

export const ownModuleLayers = (ctx: Db, orgId: Id<"organizations">, userId: string) => ctx.db.query("modulePageLayers")
  .withIndex("by_orgId_and_scope_and_moduleId_and_pageId", (q) => q.eq("orgId", orgId).eq("scope", ownScope(userId))).take(OWN_MODULE_PAGES);

/** The version of a page made on this source's module. One made on another source's stays beside it, for when that is back. */
export const moduleLayer = async (ctx: Db, orgId: Id<"organizations">, scope: string, moduleId: string, pageId: string, origin: string) => (await ctx.db.query("modulePageLayers")
  .withIndex("by_orgId_and_scope_and_moduleId_and_pageId", (q) => q.eq("orgId", orgId).eq("scope", scope).eq("moduleId", moduleId).eq("pageId", pageId)).take(OWN_MODULE_PAGES)).find((row) => row.origin === origin) ?? null;

const ROLES = ["admin", "manager", "rep", "other"] as const;
/** The whole page, every role's parts named, and the columns any role that sees it may add. What a version is kept against. */
export function wholePage(m: ModuleManifest, page: PageDecl): { parts: Node[]; offered: () => Offered } {
  return { parts: identify(page.body), offered: () => {
    const offers = ROLES.filter((r) => !page.roles || page.roles.includes(r)).map((r) => offeredColumns(m, page, r));
    return Object.fromEntries(Object.keys(page.bind ?? {}).map((from) => [from, Object.assign({}, ...offers.map((o) => o[from] ?? {}))]));
  } };
}

export type PageVersionView = {
  pageId: string;
  /** What the person looked at, checked when they save: their own row, the installed module and the page beneath. */
  stamp: string;
  own: { id: Id<"modulePageLayers">; active: boolean; updatedAt: number } | null;
  /** Where their version and the module changed the same part (theirs shows), and how many of their edits no longer apply. */
  conflicts: string[]; lost: number;
  /** For the editor: the page's parts, the columns they may add, the lines beneath their version and the version's own. */
  edit: { parts: Node[]; offered: Offered; beneath: PartLine[]; lines: PartLine[] } | null;
};

const adds = (lines: readonly PartLine[]) => lines.some((l) => l.id.includes("/+"));

/**
 * The page `scope`'s member sees, from {@link pageParts}, and their version of it. A version is kept against the whole
 * page and drawn on the member's part of it, so what it says of a part their role doesn't see waits, unchanged.
 */
export async function versionedPage(ctx: Db, pkg: Doc<"modulePackages">, scope: ModuleScope, page: PageDecl, parts: Node[], editing: boolean): Promise<{ body: Node[]; version: PageVersionView; whole: { beneath: PartLine[]; lines: PartLine[] }; offered: () => Offered; own: Layer | null }> {
  const pageId = pageIdOf(page);
  const own = scope.userId === null ? null : await moduleLayer(ctx, scope.orgId, ownScope(scope.userId), scope.moduleId, pageId, originOf(pkg.source));
  let columns: Offered | undefined;
  const offered = () => (columns ??= offeredColumns(scope.manifest, page, scope.role));
  const see = (lines: readonly PartLine[]) => settle(parts, lines, adds(lines) ? offered() : {});
  const whole = wholePage(scope.manifest, page), beneath = linesOf(settle(whole.parts, []));
  const moved = own ? rebase(own, beneath) : null, lines = moved?.lines ?? beneath;
  const below = see(beneath), mine = own ? see(lines) : below;
  const here = new Set(mine.parts.map((p) => p.id));
  // Gone are the parts no role has any more, and the added columns no role is shown any more.
  const all = moved && adds(lines) ? new Set(settle(whole.parts, lines, whole.offered()).parts.map((p) => p.id)) : null;
  const undrawn = all ? lines.filter((l) => l.shown && !all.has(l.id)).length : 0;
  const stamp = await sha256(JSON.stringify([own?._id ?? null, own?.revision ?? 0, pkg._id, pkg.epoch ?? 1, pkg.manifestHash, renderLines(beneath)]));
  return {
    body: (own?.active ? mine : below).body, whole: { beneath, lines }, offered, own,
    version: {
      pageId, stamp, own: own && { id: own._id, active: own.active, updatedAt: own.updatedAt },
      // A group's order clashes under its parent's name.
      conflicts: moved?.conflicts.filter((id) => id === "page" || here.has(id.replace(/\/$/, ""))) ?? [], lost: (moved?.lost.length ?? 0) + undrawn,
      edit: editing ? { parts, offered: offered(), beneath: linesOf(below), lines: linesOf(mine) } : null,
    },
  };
}

/**
 * `text`, what a member's page says once they changed it, as a version is stored: the whole page's lines with theirs in
 * place, and the page it was made from. Or why it can't be stored.
 */
export function stored(now: Awaited<ReturnType<typeof versionedPage>>, parts: Node[], text: string): { text: string; base: string } | { error: string } {
  const read = parseLines(text);
  if (read.problems.length) return { error: read.problems[0] };
  const theirs = new Map(linesOf(settle(parts, read.lines, now.offered())).map((l) => [l.id, l]));
  // A column they added and took out again is one the page would still draw.
  const seen = new Set(settle(parts, now.whole.lines, now.offered()).parts.map((p) => p.id));
  const rest = new Map(now.whole.lines.filter((l) => theirs.has(l.id) || !seen.has(l.id)).map((l) => [l.id, l]));
  const next = renderLines(withRest([...theirs.keys()], [...rest.keys()]).map((id) => theirs.get(id) ?? rest.get(id)!));
  if (next.length > PAGE_VERSION_MAX_CHARS) return { error: "These names are too long to keep together. Shorten some of them." };
  return { text: next, base: renderLines(now.whole.beneath) };
}
