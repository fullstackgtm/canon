/**
 * Versions of the pages modules add (docs/module-page-versions.md): a person's own, saved, set aside, deleted and
 * listed, and the ones an admin or manager puts on a team, a role or everyone. The page itself draws with them in api.modules.page. A version only arranges a page: what it reads and who
 * may run what stay the module's, checked where the page reads and writes.
 */
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireUser } from "./lib";
import { accessFor } from "./permissions";
import { callerOf, mayDecide } from "./lib/recipeCaller";
import { cuttingOver, moduleScope } from "./lib/modules/scope";
import { installedModule, isEnabled, manifestOf, packageRow } from "./lib/modules/packages";
import { sha256 } from "./lib/modules/shares";
import { baseRole } from "./lib/roles";
import { requireDecider } from "./recipes";
import { promoteTarget, promotionAudience, sharedName, sharedWho, type PromoteTarget } from "./lib/promotion";
import { MODULE_PAGES_EACH, moduleLayersOf, onTeam, ownScope, roleScope, teamKey, teamOfKey, teamWords, WORKSPACE_SCOPE } from "./lib/sharedPageLayers";
import { roleIn } from "./permissions";
import { originOf, personalModuleLayers, SHARED_MODULE_PAGES, sharedLines, sharedModuleLayers, versionedPage } from "./lib/modules/pageVersions";
import { over, promoted, savedOver, standing, stored, versionsOf, waits, wholePage, type Kept } from "./lib/modules/pageRebase";
import { PAGE_EDITS_MAX, partsForAgent } from "./lib/modules/pageAsk";
import { changesIn, editAll, linesOf, offeredColumns, pageIdOf, pageParts, parseLines, renderLines, settle } from "../modules/kernel/pageVersion.ts";
import type { ModuleManifest, PageDecl, Role } from "../modules/kernel/manifest.ts";

/** The page `pageId` names, if it is on for this member. */
async function pageOf(ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, module: string, pageId: string) {
  const pkg = await installedModule(ctx, orgId, module);
  if (!pkg || cuttingOver(pkg)) return null;
  return pageIn(pkg, await moduleScope(ctx, module), pageId);
}
function pageIn(pkg: Doc<"modulePackages">, scope: Awaited<ReturnType<typeof moduleScope>>, pageId: string) {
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
    return keep(ctx, user, at, now, args.page, args.text, false);
  },
});

/**
 * `text` as the member's own version of the page, or none once it says what the page beneath does. `waiting` keeps
 * their edits that wait for the module too: the pencil says that some no longer apply and saving there lets them go,
 * which only the person may do.
 */
async function keep(ctx: MutationCtx, user: Doc<"users">, at: NonNullable<Awaited<ReturnType<typeof pageOf>>>, now: Awaited<ReturnType<typeof versionedPage>>, page: string, text: string, waiting: boolean) {
  const saved = stored(now, at.parts, text);
  if ("error" in saved) throw new ConvexError(saved.error);
  const next: Kept = waiting && now.own ? savedOver(saved, now.own, now.whole.beneath, linesOf(settle(wholePage(at.scope.manifest, at.page).parts, []))) : saved;
  if (!next.earlier && next.text === next.base) {
    // Everything is as the page beneath has it, so there is no version to keep.
    if (now.own) await ctx.db.delete(now.own._id);
    return { kept: false };
  }
  if (!now.own && (await moduleLayersOf(ctx, user.orgId, ownScope(user._id))).length >= MODULE_PAGES_EACH) throw new ConvexError(`You can keep your own version of at most ${MODULE_PAGES_EACH} module pages. Delete one in Customization first.`);
  const fields = {
    orgId: user.orgId, scope: ownScope(user._id), moduleId: at.pkg.moduleId, pageId: page, origin: originOf(at.pkg.source),
    ...next, revision: (now.own?.revision ?? 0) + 1, updatedAt: Date.now(), active: true,
  };
  if (now.own) await ctx.db.replace(now.own._id, fields);
  else await ctx.db.insert("modulePageLayers", fields);
  return { kept: true };
}

// ── Over /mcp, and for the workflow agent ───────────────────────────────────────────────────────────────────────────

/** The page as its member's version leaves it now, part by part, with what each may do. */
async function readable(ctx: QueryCtx, orgId: Id<"organizations">, module: string, pageId: string) {
  const at = await pageOf(ctx, orgId, module, pageId);
  if (!at) return null;
  const { version } = await versionedPage(ctx, at.pkg, at.scope, at.page, at.parts, true), { offered, lines } = version.edit!, m = at.scope.manifest;
  return { at, version, offered, lines, says: { module: m.title, page: nameOf(m, at.page, pageId), parts: partsForAgent(at.parts, settle(at.parts, lines, offered).parts, offered) } };
}

/** A module's pages the caller sees, or one page's parts with their own version of it, for their agent to change. */
export const read = query({
  args: { module: v.string(), page: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    const { user } = caller;
    if ((await accessFor(ctx, user)).preview !== undefined) return null;
    if (args.page === undefined) {
      const pkg = await installedModule(ctx, user.orgId, args.module), scope = pkg && !cuttingOver(pkg) ? await moduleScope(ctx, args.module) : null;
      return scope && { module: scope.manifest.title, pages: scope.manifest.pages.filter((p) => !p.roles || p.roles.includes(scope.role)).map((p) => ({ page: pageIdOf(p), name: nameOf(scope.manifest, p, pageIdOf(p)) })) };
    }
    const got = await readable(ctx, user.orgId, args.module, args.page);
    if (!got) return null;
    const { stamp, own, beneath, conflicts, lost } = got.version;
    return { ...got.says, stamp, own: own && { active: own.active, updatedAt: own.updatedAt }, beneath, conflicts, lost };
  },
});

const partEdit = v.union(
  v.object({ op: v.union(v.literal("show"), v.literal("hide")), id: v.string() }),
  v.object({ op: v.literal("rename"), id: v.string(), label: v.string() }),
  v.object({ op: v.literal("move"), id: v.string(), before: v.union(v.string(), v.null()) }),
  v.object({ op: v.literal("addColumn"), table: v.string(), field: v.string(), before: v.optional(v.union(v.string(), v.null())) }),
);

/** The caller's own version after `edits`, all of them or none. An agent may, for its member; it never changes a shared one. */
export const edit = mutation({
  args: { module: v.string(), page: v.string(), stamp: v.string(), edits: v.array(partEdit) },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx), agent = (await callerOf(ctx))?.agent ?? null;
    if (!args.edits.length || args.edits.length > PAGE_EDITS_MAX) throw new ConvexError(`Send 1 to ${PAGE_EDITS_MAX} edits.`);
    const at = await pageOf(ctx, user.orgId, args.module, args.page);
    if (!at) throw new ConvexError("This page isn't on for you.");
    const now = await versionedPage(ctx, at.pkg, at.scope, at.page, at.parts, true), { lines, offered } = now.version.edit!;
    if (now.version.stamp !== args.stamp) throw new ConvexError("This page changed since you read it. Read it again, then make your change.");
    if (now.own && !now.own.active) throw new ConvexError("This person set their own version of the page aside. They can switch back to it with the pencil, then it can be changed.");
    const next = editAll(at.parts, lines, offered, args.edits);
    if ("error" in next) throw new ConvexError(`Nothing was changed. ${next.error} (${JSON.stringify(next.edit).slice(0, 300)})`);
    const done = await keep(ctx, user, at, now, args.page, renderLines(linesOf(next)), agent !== null);
    if (agent) await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: "module_page.save", status: "applied", details: { module: at.pkg.moduleId, page: args.page, agent }, createdAt: Date.now() });
    return done;
  },
});

/** What the workflow agent works from (convex/pageCustomize.ts): the person's page, with their unsaved changes in place. */
export const askBase = internalQuery({
  args: { module: v.string(), page: v.string(), text: v.string() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx), got = await readable(ctx, user.orgId, args.module, args.page), draft = parseLines(args.text);
    if (!got) return null;
    if (draft.problems.length) throw new ConvexError("Your unsaved changes to this page can't be read. Reset them, then ask again.");
    const { at, offered, says } = got;
    return { userId: user._id, body: at.parts, offered, lines: draft.lines, says: { ...says, parts: partsForAgent(at.parts, settle(at.parts, draft.lines, offered).parts, offered) } };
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

type Row = Doc<"modulePageLayers">;
/** `read` of each module at most once: a package is up to a megabyte, and a list names the same one on many rows. */
function oncePer<T>(read: (moduleId: string) => Promise<T>): (moduleId: string) => Promise<T> {
  const seen = new Map<string, Promise<T>>();
  return (id) => { const had = seen.get(id) ?? read(id); seen.set(id, had); return had; };
}
const packagesOf = (ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">) => oncePer(async (moduleId) => {
  const pkg = await packageRow(ctx, orgId, moduleId);
  return { pkg, on: pkg?.status === "installed" && (await isEnabled(ctx, orgId, moduleId)) };
});
/** The installed module's page a version was made on, whoever sees it, or why no page draws with the version now. */
async function placeOf(packages: ReturnType<typeof packagesOf>, row: Row) {
  const { pkg, on } = await packages(row.moduleId), m = pkg ? manifestOf(pkg) : null;
  const page = m?.pages.find((p) => pageIdOf(p) === row.pageId);
  const idle = on && pkg && cuttingOver(pkg) ? "The module is updating. This version comes back with it." : !on || !pkg ? "The module is off. This version comes back with it." : originOf(pkg.source) !== row.origin ? "Made for a module of the same name from another source." : page ? null : "The module no longer has this page.";
  return {
    named: { module: m?.title ?? row.moduleId, page: m ? nameOf(m, page, row.pageId) : row.pageId },
    // A page of one record opens from its list, so it links to the module.
    href: page && pkg ? `/dashboard/m/${pkg.slug}${page.path.includes(":") ? "" : `/${page.path}`}` : null,
    idle, at: idle === null ? { pkg: pkg!, m: m!, page: page! } : null,
  };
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
    const packages = packagesOf(ctx, user.orgId), scopes = oncePer((id) => moduleScope(ctx, id));
    return Promise.all((await moduleLayersOf(ctx, user.orgId, ownScope(user._id))).map(async (row) => {
      const place = await placeOf(packages, row);
      const at = !preview && place.at ? pageIn(place.at.pkg, await scopes(row.moduleId), row.pageId) : null;
      const version = at ? (await versionedPage(ctx, at.pkg, at.scope, at.page, at.parts, false)).version : null;
      return {
        id: row._id, active: row.active, updatedAt: row.updatedAt, ...place.named, href: at ? place.href : null,
        conflicts: version?.conflicts.length ?? 0, lost: version?.lost ?? 0,
        // Why no page draws with it now, or null.
        idle: at ? null : place.idle ?? (preview ? null : "Your role no longer has this page."),
      };
    }));
  },
});

// ── Shared versions ─────────────────────────────────────────────────────────────────────────────────────────────────

async function promotable(ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, id: Id<"modulePageLayers">): Promise<Row | null> {
  const row = await ctx.db.get(id);
  return row?.orgId === orgId && row.scope.startsWith(ownScope("")) ? row : null;
}

/** The most times one shared version is added to, and how long it may get, before it must be reset. */
const PROMOTIONS_EACH = 50, SHARED_MAX_CHARS = 64 * 1024;

type Audience = Awaited<ReturnType<typeof promotionAudience>>;
/**
 * One person's version put on `target`: the row to keep, and what that changes for the members it reaches, worked out on
 * the page each of them sees. `stamp` is all of it, so a promotion does what its preview said or nothing.
 */
async function proposal(ctx: QueryCtx | MutationCtx, row: Row, target: PromoteTarget, { inOrder }: Audience, targets: NonNullable<Audience["targets"]>) {
  const { at, idle } = await placeOf(packagesOf(ctx, row.orgId), row);
  if (!at) return { idle: idle! };
  const who = await sharedWho(ctx, row.orgId, target);
  const scope = who === null ? WORKSPACE_SCOPE : target.kind === "role" ? roleScope(who.key) : who.key;
  const rows = new Map((await sharedModuleLayers(ctx, row.orgId)).filter((r) => r.moduleId === row.moduleId && r.pageId === row.pageId && r.origin === row.origin).map((r) => [r.scope, r]));
  const existing = rows.get(scope) ?? null, everyone = target.kind === "everyone" ? undefined : rows.get(WORKSPACE_SCOPE);
  const whole = wholePage(at.m, at.page), source = linesOf(settle(whole.parts, [])), plain = over(everyone ? [everyone] : [], source), any = whole.offered();
  const drawn = (lines: Parameters<typeof settle>[1]) => settle(whole.parts, lines, any).parts;
  // A team's version is over the versions of its members' roles.
  const own = target.kind === "team" ? targets.flatMap(({ member }) => { const r = rows.get(roleScope(member.role)); return r ? [{ key: member.role, lines: over([r], plain, source) }] : []; }) : [];
  const next = promoted(row, existing, [plain, ...own.map((r) => r.lines)], source, (lines) => new Set(drawn(lines).map((p) => p.id)));
  const changesAt = next.now.map((now, i) => changesIn(drawn(now), drawn(next.then[i])));
  // One role's members can still see different pages: each is on the first of their teams with a version of this one.
  const groups = targets.flatMap(({ member, role, ids }) => {
    type Team = Audience["inOrder"][number] | undefined;
    const by = new Map<string, { team: Team; before: Team; ids: string[] }>();
    for (const id of ids) {
      const theirs = inOrder.filter((t) => onTeam(t, id)), has = (t: { _id: Id<"teamGroups"> }) => rows.has(teamKey(t._id));
      const team = theirs.find((t) => teamKey(t._id) === scope || has(t)), before = theirs.find(has), k = `${team?._id} ${before?._id}`;
      by.set(k, { team, before, ids: [...(by.get(k)?.ids ?? []), id] });
    }
    return (by.size ? [...by.values()] : [{ team: undefined, before: undefined, ids: [] }]).map((g) => ({ ...g, member, role }));
  });
  const people = groups.map(({ member, role, team, before, ids }) => {
    const base = baseRole(member.role, { [member.role]: member.base }) as Role, i = own.findIndex((r) => r.key === member.role) + 1;
    const one = { roleKey: role.roleKey, who: team && teamKey(team._id) !== scope ? `${role.roleName}, ${teamWords(team)}` : role.roleName, memberCount: ids.length };
    if (at.page.roles && !at.page.roles.includes(base)) return { ...one, ids, i, page: false, without: [], set: [], setBy: "", also: [], instead: null };
    const roleRow = target.kind === "everyone" ? rows.get(roleScope(member.role)) : undefined, teamRow = team && teamKey(team._id) !== scope ? rows.get(teamKey(team._id)) : undefined;
    // Another team's version stands where this one would, else the nearer versions go over it.
    const upper = [roleRow, teamRow].flatMap((r) => r ?? []), hidden = target.kind === "team" && teamRow !== undefined;
    // A team's first version comes before one its members had from a team whose name is later, so that one stops for them.
    const instead = target.kind === "team" && before && before !== team ? before : null;
    const is = hidden ? next.now[i] : over(upper, next.then[i], source), was = hidden ? is : over(instead ? [rows.get(teamKey(instead._id))!] : upper, next.now[i], source);
    const seen = changesIn(drawn(was), drawn(is)), kind = (c: { id: string; says: string }) => `${c.id} ${c.says.split(" ")[0]} ${c.says.startsWith("Calls ") ? c.says.slice(c.says.lastIndexOf("“")) : ""}`, kinds = new Set(seen.map(kind)), mine = new Set(changesAt[i].map(kind));
    const sees = new Set(settle(pageParts(at.page, base), is, offeredColumns(at.m, at.page, base)).parts.map((p) => p.id));
    // A part this version no longer has is gone for them, not kept from their role.
    const has = new Set(drawn(is).map((p) => p.id)), kept = (c: { id: string }) => c.id !== "page" && has.has(c.id) && !sees.has(c.id);
    return {
      ...one, ids, i, page: true, instead: instead && teamWords(instead), without: seen.filter(kept).map((c) => c.says), also: seen.filter((c) => !mine.has(kind(c))).map((c) => c.says),
      set: changesAt[i].filter((c) => !kinds.has(kind(c))).map((c) => c.says), setBy: [...(roleRow ? ["their role's"] : []), ...(teamRow ? [`the ${teamWords(team!)}'s`] : [])].join(" or "),
    };
  });
  const reached = people.length ? [...new Set(people.map((p) => p.i))] : [0];
  const changes = [...new Set([...reached.flatMap((i) => changesAt[i].map((c) => c.says)), ...people.flatMap((p) => p.also)])], clashes = new Set(reached.flatMap((i) => next.conflicts[i])).size, lost = next.lost.length;
  const stamp = await sha256(JSON.stringify([row._id, row.revision, scope, who?.id ?? null, [...rows.values()].map((r) => [r._id, r.revision]), at.pkg._id, at.pkg.epoch ?? 1, at.pkg.manifestHash, next.next, changes, clashes, lost, people]));
  return { at, scope, existing, source, next, changes, clashes, lost, people: people.map(({ i: _i, ids: _ids, ...p }) => p), stamp };
}

/** Whom a person's version can be promoted to, what it would change for `target`, and what some of them wouldn't see of it. */
export const previewPromote = query({
  args: { id: v.id("modulePageLayers"), target: promoteTarget },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller || !mayDecide(caller)) return null;
    const { orgId } = caller.user, row = await promotable(ctx, orgId, args.id);
    if (!row) return null;
    const audience = await promotionAudience(ctx, orgId, args.target), { roles, teams, targets } = audience;
    const to = targets && (await proposal(ctx, row, args.target, audience, targets));
    if (!to || !to.at) return { roles, teams, idle: to?.idle ?? "That team is gone.", changes: [], clashes: 0, lost: 0, people: [], stamp: null };
    return { roles, teams, idle: null, changes: to.changes, clashes: to.clashes, lost: to.lost, people: to.people, stamp: to.stamp };
  },
});

/** Put a person's version of a page on everyone's, a role's or a team's. `stamp` is the preview it was decided on. */
export const promote = mutation({
  args: { id: v.id("modulePageLayers"), target: promoteTarget, stamp: v.string() },
  handler: async (ctx, args) => {
    const user = await requireDecider(ctx), row = await promotable(ctx, user.orgId, args.id);
    if (!row) throw new ConvexError("That version is gone.");
    const audience = await promotionAudience(ctx, user.orgId, args.target), { targets } = audience;
    if (!targets) throw new ConvexError(`That ${args.target.kind} is gone.`);
    const to = await proposal(ctx, row, args.target, audience, targets);
    if (!to.at) throw new ConvexError(to.idle);
    if (to.stamp !== args.stamp) throw new ConvexError("This page, its version or who would get it changed since you looked. Review it again.");
    if (!to.changes.length) throw new ConvexError("They already see this page that way.");
    const { existing, scope, next: { next } } = to;
    if ((next.earlier?.length ?? 0) >= PROMOTIONS_EACH || JSON.stringify(next).length > SHARED_MAX_CHARS) throw new ConvexError("Their version of this page has been added to too many times. Reset it in Customization, then promote again.");
    if (!existing) {
      if ((await moduleLayersOf(ctx, user.orgId, scope)).length >= MODULE_PAGES_EACH) throw new ConvexError(`${args.target.kind === "everyone" ? "The workspace" : `A ${args.target.kind}`} can have its own version of at most ${MODULE_PAGES_EACH} module pages. Reset one in Customization first.`);
      if ((await sharedModuleLayers(ctx, user.orgId)).length >= SHARED_MODULE_PAGES) throw new ConvexError(`A workspace can share at most ${SHARED_MODULE_PAGES} versions of module pages. Reset one in Customization first.`);
    }
    const at = Date.now(), fields = { orgId: user.orgId, scope, moduleId: row.moduleId, pageId: row.pageId, origin: row.origin, ...next, revision: (existing?.revision ?? 0) + 1, updatedAt: at, active: true };
    if (existing) await ctx.db.replace(existing._id, fields);
    else await ctx.db.insert("modulePageLayers", fields);
    const from = row.scope.slice(ownScope("").length) as Id<"users">;
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: `module_page.promote_to_${args.target.kind}`,
      status: "applied", details: { ...args.target, module: row.moduleId, page: row.pageId, from }, createdAt: at });
    // Their own version goes once the shared ones give them all it held, what waits for a part to come back included.
    const author = await ctx.db.get(from), roleKey = author && (await roleIn(ctx, author, user.orgId));
    const beneath = roleKey ? await sharedLines(ctx, { orgId: user.orgId, userId: from, roleKey }, row, to.source) : to.next.then[0], left = over([row], beneath, to.source);
    if (!versionsOf(row).some((v) => waits(v, beneath, to.source)) && renderLines(left) === renderLines(beneath)) await ctx.db.delete(row._id);
    return null;
  },
});

/** Teammates' versions of module pages, and the shared ones, for whoever may promote or reset them. */
export const forDeciders = query({
  args: {},
  handler: async (ctx) => {
    const caller = await callerOf(ctx);
    if (!caller || !mayDecide(caller)) return { teammates: [], shared: [], more: false };
    const { user } = caller, W = (row: Row) => row.scope === WORKSPACE_SCOPE;
    const [people, shared] = await Promise.all([personalModuleLayers(ctx, user.orgId), sharedModuleLayers(ctx, user.orgId)]);
    const packages = packagesOf(ctx, user.orgId);
    const line = (row: Row, place: Awaited<ReturnType<typeof placeOf>>) => ({ id: row._id, updatedAt: row.updatedAt, revision: row.revision, ...place.named, href: place.href, idle: place.idle });
    return {
      more: people.length >= SHARED_MODULE_PAGES,
      teammates: await Promise.all(people.filter((row) => row.scope !== ownScope(user._id)).map(async (row) => {
        const from = await ctx.db.get(row.scope.slice(ownScope("").length) as Id<"users">);
        return { ...line(row, await placeOf(packages, row)), name: from?.name ?? "Someone" };
      })),
      shared: await Promise.all(shared.map(async (row) => {
        const place = await placeOf(packages, row), everyone = W(row) ? undefined : shared.find((x) => W(x) && x.moduleId === row.moduleId && x.pageId === row.pageId && x.origin === row.origin);
        const source = place.at && linesOf(settle(wholePage(place.at.m, place.at.page).parts, []));
        const moved = source && standing(row, over(everyone ? [everyone] : [], source), source);
        // A column that only a role's version adds is on that role's page.
        const theirs = shared.filter((x) => x.scope.startsWith(roleScope("")) && x.moduleId === row.moduleId && x.pageId === row.pageId && x.origin === row.origin).flatMap((x) => versionsOf(x).flatMap((v) => parseLines(v.text, Infinity).lines.map((l) => l.id)));
        return { ...line(row, place), who: W(row) ? "Everyone" : await sharedName(ctx, user.orgId, teamOfKey(row.scope) ? row.scope : row.scope.slice(roleScope("").length)), conflicts: moved?.conflicts.length ?? 0, lost: moved?.lost.filter((id) => !(id.includes("/+") && theirs.includes(id))).length ?? 0 };
      })),
    };
  },
});

/** Take a shared version off: its members go back to the page beneath it. */
export const resetShared = mutation({
  args: { id: v.id("modulePageLayers"), revision: v.number() },
  handler: async (ctx, args) => {
    const user = await requireDecider(ctx), row = await ctx.db.get(args.id);
    if (!row || row.orgId !== user.orgId || row.scope.startsWith(ownScope(""))) return null;
    if (row.revision !== args.revision) throw new ConvexError("This page version changed. Review the latest version before resetting.");
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: "module_page.reset", status: "applied", details: { scope: row.scope, module: row.moduleId, page: row.pageId }, createdAt: Date.now() });
    await ctx.db.delete(row._id);
    return null;
  },
});
