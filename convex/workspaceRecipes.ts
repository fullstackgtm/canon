import { isListPage } from "../recipes/blocks.ts";
/**
 * A workspace's own recipes (docs/recipes.md, "Customizing in the app"). Customize copies a recipe, first-party or
 * installed, into a package whose source is the workspace; its recipe.md is then edited in the app and each save is
 * a revision, as settings are. Customize, save and revert are an admin's or manager's (requireDecider); agents read
 * the markdown and its revisions.
 */
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { paginationOptsValidator } from "convex/server";
import { invalidateFit } from "./lib/fitInvalidation";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type QueryCtx, type MutationCtx } from "./_generated/server";
import { callerOf, mayDecide } from "./lib/recipeCaller";
import { requireDecider, setEnabled } from "./recipes";
import { orgRecipe, enabledFor, currentRevision, modelSettings, upstreamChange, orgConnections, packageRow, recipeIn, requireRecipe, storedOverrides } from "./lib/recipes";
import { proposalEvals } from "./lib/recipeAgent";
import { runEvals } from "./lib/recipeRuntime";
import { recipeAgentStandIn } from "./lib/recipeAgentStandIn";
import { openSource, type Connection } from "./lib/recipeSources";
import { BUILTINS_BUNDLE, FIRST_PARTY_MARKDOWN, RECIPE_BUNDLES } from "../recipes/_bundles.generated.ts";
import { codeNames, markdownBundle, runnable } from "../recipes/compose.ts";
import { contributionsOf, planEnable, pointOf, isFirstParty, parseOverrides } from "../recipes/index.ts";
import { RECIPE_MAX_BYTES, fromManifest, parseManifest, toManifest, type Manifest } from "../recipes/manifest.ts";
import { parseRecipe, type Runnable } from "../recipes/md/parse.ts";
import { apply } from "../recipes/md/edit.ts";
import { copySlug, copyTitle, forkMarkdown, isWorkspaceId, lineDiff, orgSlug, workspaceId, workspaceProblems, type WorkspaceSource } from "../recipes/workspace.ts";
import { bundleHash } from "../services/recipe-runtime/src/protocol.ts";

import { customObjectRows, loadOrgObject } from "./lib/objects/orgDefs";
import { isCustomObjectName } from "../modules/kernel/reportLanguage";
import { may } from "./lib/access";
import { accessAs, accessFor, MAX_TEAMS, orgRolesOf, requireRoleKey, roleIn, workspaceMembers } from "./permissions";
import { BUILT_IN_ROLES } from "./lib/roles";
import { can } from "./lib/capabilities";
import { describeObject } from "./lib/objects/describe";
import { describeApiMethod, describeRuleMethod } from "./lib/objects/methods";
import { enabledSources } from "./apiSources";
import { isRegisterObject } from "./lib/objects/listSpec";
import { metadataFields } from "./lib/metadataFields";
import { isAutomationObject } from "../modules/kernel/automation";
import { activeManualRules } from "./automations";
import { promotePreview } from "./lib/promotePreview";
import { requireUser } from "./lib";
import { hasWorkspaceVersion, isActiveLayer, layeredPage, objectForTarget, ownLayer, ownLayers, pageBase, rebaseLayer, resolvedMarkdown, rolePageBase, sharedLayers, targetFor, viewerPageLayers, viewerRoleBase, workspacePagesInLayer } from "./lib/pageLayers";
import { MAX_ROLE_PAGES, MAX_TEAM_PAGES, roleLayer, roleLayers, teamKey, teamLayers, teamOfKey } from "./lib/sharedPageLayers";

const REVISIONS_SHOWN = 20;
const NOTE_MAX = 300;
const ERRORS_SHOWN = 8;
const PACKAGES_READ = 200;
const REFUSED = "Only an admin or manager customizes or edits the workspace's packages, in person. An agent reads them with canon_customization get_markdown.";

type Db = Pick<QueryCtx, "db">;
type Workspace = Doc<"recipePackages"> & { source: WorkspaceSource };
const isWorkspace = (pkg: Doc<"recipePackages"> | null): pkg is Workspace => pkg?.source.kind === "workspace";

const revisionAt = (ctx: Db, orgId: Id<"organizations">, recipeId: string, revision: number) =>
  ctx.db.query("recipeMarkdownRevisions").withIndex("by_orgId_and_recipeId_and_revision", (q) => q.eq("orgId", orgId).eq("recipeId", recipeId).eq("revision", revision)).unique();

/** Revisions a lookup reads back from the newest: the one in force sits at the top, behind any open proposals. */
const REVISIONS_SCANNED = 200;

async function currentMarkdown(ctx: Db, orgId: Id<"organizations">, recipeId: string): Promise<Doc<"recipeMarkdownRevisions">> {
  const rows = await ctx.db.query("recipeMarkdownRevisions").withIndex("by_orgId_and_recipeId_and_revision", (q) => q.eq("orgId", orgId).eq("recipeId", recipeId)).order("desc").take(REVISIONS_SCANNED);
  const row = rows.find((r) => r.status === "current");
  if (row) return row;
  throw new ConvexError(`${recipeId} has no markdown in force.`);
}

async function requireWorkspace(ctx: Db, orgId: Id<"organizations">, recipeId: string): Promise<Workspace> {
  const pkg = await packageRow(ctx, orgId, recipeId);
  if (!isWorkspace(pkg) || pkg.status !== "installed") throw new ConvexError(`This workspace has no package of its own called ${recipeId}. Customize a package on the Customization page first.`);
  return pkg;
}

/**
 * `markdown` as a workspace recipe, checked as the editor checks it, with the manifest a save stores. A kept bundle
 * pins the prompts and logic to `frozen`, the ones its bundle carries.
 */
function checked(markdown: string, rules: { id: string; frozen: Runnable | null }, parse?: ReturnType<typeof parseRecipe>, opts: { checkTiming?: boolean } = {}) {
  if (markdown.length > RECIPE_MAX_BYTES) throw new ConvexError(`A customization.md is at most ${RECIPE_MAX_BYTES / 1024} KB.`);
  const { recipe, problems } = workspaceProblems(markdown, rules, parse ?? (opts.checkTiming ? parseRecipe(markdown, opts) : undefined));
  const errors = problems.filter((p) => p.level === "error").map((p) => `line ${p.line}: ${p.message}`);
  const listed = (e: string[]) => `${e.slice(0, ERRORS_SHOWN).join("; ")}${e.length > ERRORS_SHOWN ? ` (and ${e.length - ERRORS_SHOWN} more)` : ""}`;
  if (errors.length) throw new ConvexError(`customization.md has ${errors.length} error${errors.length === 1 ? "" : "s"}: ${listed(errors)}.`);
  const manifest = toManifest(recipe);
  const parsed = parseManifest(JSON.parse(JSON.stringify(manifest)), opts);
  if (!parsed.ok) throw new ConvexError(`customization.md doesn't hold together: ${listed(parsed.errors)}.`);
  return { recipe, manifest, manifestText: JSON.stringify(manifest) };
}

const frozenOf = (bundle: WorkspaceSource["bundle"], markdown: string): Runnable | null => (bundle === "kept" ? runnable(parseRecipe(markdown).recipe) : null);

// ───────────────────────────── Customize ─────────────────────────────

type PackageSource = { pkg: { source: Doc<"recipePackages">["source"]; bundleHash: string; bundleStorageId: Id<"_storage"> }; connections: Connection[] };
type CustomizeBase = { canDecide: boolean; org: { name: string; slug: string }; taken: string[]; title: string; version: string; from: PackageSource | null };

export const customizeBase = internalQuery({
  args: { recipeId: v.string() },
  handler: async (ctx, args): Promise<CustomizeBase> => {
    const caller = await callerOf(ctx);
    if (!caller) throw new ConvexError("Not authenticated");
    const orgId = caller.user.orgId;
    const org = await ctx.db.get(orgId);
    if (!org) throw new ConvexError("No workspace");
    if (isWorkspaceId(args.recipeId)) throw new ConvexError(`${args.recipeId} is already this workspace's own package. Edit it instead.`);
    const { recipe, pkg } = await requireRecipe(ctx, orgId, args.recipeId);
    const rows = await ctx.db.query("recipePackages").withIndex("by_orgId_and_recipeId", (q) => q.eq("orgId", orgId)).take(PACKAGES_READ);
    return {
      canDecide: mayDecide(caller), org: { name: org.name, slug: org.slug }, taken: rows.map((r) => r.recipeId), title: recipe.title, version: recipe.version,
      from: pkg && { pkg: { source: pkg.source, bundleHash: pkg.bundleHash, bundleStorageId: pkg.bundleStorageId }, connections: await orgConnections(ctx, orgId) },
    };
  },
});

/** The source recipe's recipe.md, and the bundle a copy keeps when the source has TypeScript (null when it has none). */
async function sourceOf(ctx: ActionCtx, recipeId: string, from: PackageSource | null): Promise<{ markdown: string; kept: { code: string; hash: string } | null }> {
  if (!from) {
    if (!isFirstParty(recipeId)) throw new ConvexError(`This workspace has no package ${recipeId}.`);
    const markdown = FIRST_PARTY_MARKDOWN[recipeId];
    const bundle = RECIPE_BUNDLES[recipeId];
    return { markdown, kept: codeNames(parseRecipe(markdown).recipe).length && bundle ? bundle : null };
  }
  const s = from.pkg.source;
  if (s.kind === "workspace") throw new ConvexError(`${recipeId} is already this workspace's own package.`);
  const { markdown, code } = await (await openSource(s, from.connections)).fetchPackage(s.sha);
  if (code === null) return { markdown, kept: null };
  const hash = await bundleHash(code);
  if (hash !== from.pkg.bundleHash) throw new ConvexError(`The package at ${s.sha.slice(0, 12)} isn't the one installed. Check it for updates, then customize it.`);
  return { markdown, kept: { code, hash } };
}

/**
 * Copy a recipe into the workspace as `@workspace/<name>`, titled "<Org>'s <title>": its recipe.md, and when it has
 * TypeScript the exact bundle it runs. The copy starts on the source's settings in force. It is off everywhere
 * until someone picks it at a point, like any recipe.
 */
export const customize = action({
  args: { recipeId: v.string() },
  handler: async (ctx, args): Promise<{ recipeId: string }> => copyOf(ctx, args),
});

/**
 * Customize's work. `text` stands in for the source's recipe.md only on a local stack (devSeed.customizeLocal), whose
 * locally installed packages have no GitHub commit to fetch again.
 */
export async function copyOf(ctx: ActionCtx, args: { recipeId: string }, text?: string): Promise<{ recipeId: string }> {
  const base: CustomizeBase = await ctx.runQuery(internal.workspaceRecipes.customizeBase, { recipeId: args.recipeId });
  if (!base.canDecide) throw new ConvexError(REFUSED);
  const source = text === undefined ? await sourceOf(ctx, args.recipeId, base.from) : { markdown: text, kept: null };
  const id = workspaceId(copySlug(args.recipeId, new Set(base.taken)));
  const markdown = forkMarkdown(source.markdown, { id, title: copyTitle(base.org.name, base.title), org: orgSlug(base.org.slug) });
  const bundle = source.kept ? "kept" : "builtins";
  const { recipe, manifestText } = checked(markdown, { id, frozen: frozenOf(bundle, source.markdown) }, undefined, { checkTiming: true });
  const markdownHash = await bundleHash(markdown);
  const code = source.kept?.code ?? markdownBundle(BUILTINS_BUNDLE, recipe, markdownHash);
  const storageId = await ctx.storage.store(new Blob([code], { type: "text/javascript" }));
  try {
    await ctx.runMutation(internal.workspaceRecipes.storeCopy, {
      recipeId: id, sourceId: args.recipeId, version: recipe.meta.version, manifest: manifestText, markdown, markdownHash, bundle,
      forkedFrom: { id: args.recipeId, version: text === undefined ? base.version : recipe.meta.version, markdownHash: await bundleHash(source.markdown) },
      diff: lineDiff(source.markdown, markdown), bundleHash: source.kept?.hash ?? await bundleHash(code), storageId,
    });
  } catch (e) {
    await ctx.storage.delete(storageId);
    throw e;
  }
  return { recipeId: id };
}

const diffValidator = v.object({ added: v.number(), removed: v.number(), text: v.string() });

export const storeCopy = internalMutation({
  args: {
    recipeId: v.string(), sourceId: v.string(), version: v.string(), manifest: v.string(), markdown: v.string(), markdownHash: v.string(),
    bundle: v.union(v.literal("builtins"), v.literal("kept")), forkedFrom: v.object({ id: v.string(), version: v.string(), markdownHash: v.string() }),
    diff: diffValidator, bundleHash: v.string(), storageId: v.id("_storage"),
  },
  handler: async (ctx, args) => {
    const user = await requireDecider(ctx);
    if (!isWorkspaceId(args.recipeId)) throw new ConvexError(`${args.recipeId} isn't a workspace package id.`);
    if (await packageRow(ctx, user.orgId, args.recipeId)) throw new ConvexError(`${args.recipeId} was just made. Reload the Customization page.`);
    const at = Date.now();
    await ctx.db.insert("recipePackages", {
      orgId: user.orgId, recipeId: args.recipeId, version: args.version, manifest: args.manifest, bundleHash: args.bundleHash, bundleStorageId: args.storageId,
      source: { kind: "workspace", markdownHash: args.markdownHash, bundle: args.bundle, forkedFrom: args.forkedFrom },
      installedBy: user._id, installedAt: at, status: "installed",
    });
    const from = await requireRecipe(ctx, user.orgId, args.sourceId);
    await ctx.db.insert("recipeMarkdownRevisions", {
      orgId: user.orgId, recipeId: args.recipeId, revision: 1, markdown: args.markdown, markdownHash: args.markdownHash, parent: null,
      author: { kind: "user", id: user._id }, note: `Customized from ${from.recipe.title} v${args.forkedFrom.version}`, diff: args.diff,
      ...(args.bundle === "kept" ? { bundle: { hash: args.bundleHash, storageId: args.storageId } } : {}), status: "current", createdAt: at,
    });
    const settings = await currentRevision(ctx, user.orgId, args.sourceId);
    const copy = fromManifest(JSON.parse(args.manifest) as Manifest);
    const { overrides } = parseOverrides(copy, storedOverrides(from.recipe, settings));
    if (settings && Object.keys(overrides).length) {
      await ctx.db.insert("recipeRevisions", {
        orgId: user.orgId, recipeId: args.recipeId, revision: 1, settings: overrides, parent: null, author: { kind: "user", id: user._id },
        note: `Copied from ${from.recipe.title}'s settings revision ${settings.revision}`, status: "current", createdAt: at,
      });
    }
    return null;
  },
});

// ───────────────────────────── Edit, save and revert ─────────────────────────────

type EditBase = {
  orgId: Id<"organizations">;
  canDecide: boolean; revision: number; markdown: string; markdownHash: string; bundle: WorkspaceSource["bundle"]; bundleHash: string; storageId: Id<"_storage">;
  target: string | null; overrides: Record<string, unknown>; forkedFrom: WorkspaceSource["forkedFrom"];
  /** A revert on a kept bundle: the bundle the revision it goes back to ran on, which the revert puts back. */
  restore: Bundle | null;
};
type Bundle = { hash: string; storageId: Id<"_storage"> };

/**
 * The kept bundle `target` ran on. A revision records it (#499); one from before that ran on the bundle in force,
 * unless an upstream merge since may have replaced it, whose code is then gone: that revert is refused.
 */
async function bundleAt(ctx: Db, pkg: Workspace, target: Doc<"recipeMarkdownRevisions">): Promise<Bundle> {
  if (target.bundle) return target.bundle;
  const later = ctx.db.query("recipeMarkdownRevisions").withIndex("by_orgId_and_recipeId_and_revision", (q) => q.eq("orgId", pkg.orgId).eq("recipeId", pkg.recipeId).gt("revision", target.revision));
  for await (const row of later) {
    if (!row.upstream) continue;
    throw new ConvexError(
      `Revision ${target.revision} doesn't record the TypeScript bundle it ran on (it was saved before Canon kept each revision's bundle), and upstream v${row.upstream.version} was merged after it in revision ${row.revision}, so that code is gone. ` +
      `Revert to revision ${row.revision} or later, or customize ${pkg.source.forkedFrom.id} again.`,
    );
  }
  return { hash: pkg.bundleHash, storageId: pkg.bundleStorageId };
}

/** The markdown in force for a workspace recipe, and for a revert the markdown of the revision it goes back to. */
export const editBase = internalQuery({
  args: { recipeId: v.string(), revertTo: v.optional(v.number()) },
  handler: async (ctx, args): Promise<EditBase> => {
    const caller = await callerOf(ctx);
    if (!caller) throw new ConvexError("Not authenticated");
    const orgId = caller.user.orgId;
    const pkg = await requireWorkspace(ctx, orgId, args.recipeId);
    const current = await currentMarkdown(ctx, orgId, args.recipeId);
    const target = args.revertTo === undefined ? null : await revisionAt(ctx, orgId, args.recipeId, args.revertTo);
    if (args.revertTo !== undefined && !target) throw new ConvexError(`No revision ${args.revertTo}`);
    return {
      orgId,
      canDecide: mayDecide(caller), revision: current.revision, markdown: current.markdown, markdownHash: current.markdownHash,
      bundle: pkg.source.bundle, bundleHash: pkg.bundleHash, storageId: pkg.bundleStorageId, target: target?.markdown ?? null,
      overrides: (await currentRevision(ctx, orgId, args.recipeId))?.settings ?? {}, forkedFrom: pkg.source.forkedFrom,
      restore: target && pkg.source.bundle === "kept" ? await bundleAt(ctx, pkg, target) : null,
    };
  },
});

type EvalView = { name: string; ok: boolean; detail: string | null };
type Saved = { revision: number; changed: boolean; ignoredSettings: string[]; evals: EvalView[]; evalsNotRun: string | null; blocked: boolean };

/** The upstream a merge takes: its recipe.md as copied (`markdown`), and the raw text's hash and bundle a save records. */
type Upstream = { version: string; markdown: string; rawHash: string; kept: { code: string; hash: string } | null };

function markdownEvals({ recipe, manifest, markdown, overrides, orgId, kept }: {
  recipe: ReturnType<typeof checked>["recipe"]; manifest: Manifest; markdown: string;
  overrides: Record<string, unknown>; orgId: Id<"organizations">; kept: boolean;
}) {
  if (kept) return { evals: [], notRun: "this copy runs the TypeScript bundle it copied, so its evals run where that package's do" };
  const def = fromManifest(manifest);
  return proposalEvals(recipe, markdown, runEvals, orgId, { ...def.settings, ...parseOverrides(def, overrides).overrides });
}

/**
 * Check `markdown` against the recipe in force, run its evals, and make it the current revision on top of
 * `baseRevision`. Failing evals stop the save, with their results, unless `acceptFailingEvals`. A save that merges
 * `upstream` checks a kept bundle's prompts and logic against the upstream's, takes its bundle, and records it. A
 * revert of a kept copy puts back `base.restore`, the bundle its revision ran on, and checks the prompts and logic
 * against that bundle's: those of the revision's own markdown, which was checked against it when saved.
 */
async function saveMarkdown(ctx: ActionCtx, base: EditBase, args: { recipeId: string; markdown: string; note?: string; baseRevision: number; acceptFailingEvals?: boolean }, upstream: Upstream | null = null): Promise<Saved> {
  if (!base.canDecide) throw new ConvexError(REFUSED);
  if (base.revision !== args.baseRevision) throw new ConvexError("Someone saved this package since you opened it. Reload to see their change.");
  const restore = base.restore;
  const frozenFrom = upstream?.markdown ?? (restore ? args.markdown : base.markdown);
  const { recipe, manifest, manifestText } = checked(args.markdown, { id: args.recipeId, frozen: frozenOf(base.bundle, frozenFrom) }, undefined, { checkTiming: true });
  const markdownHash = await bundleHash(args.markdown);
  if (markdownHash === base.markdownHash && !upstream && (!restore || restore.hash === base.bundleHash)) return { revision: base.revision, changed: false, ignoredSettings: [], evals: [], evalsNotRun: null, blocked: false };
  // A kept bundle's evals would run its own TypeScript, which only a package's install runs; a builtins copy's run in the runtime.
  const { evals, notRun } = await markdownEvals({ recipe, manifest, markdown: args.markdown, overrides: base.overrides, orgId: base.orgId, kept: base.bundle === "kept" });
  const failing = evals.filter((e) => !e.ok).length;
  if (failing && !args.acceptFailingEvals) return { revision: base.revision, changed: false, ignoredSettings: [], evals, evalsNotRun: notRun, blocked: true };
  // A kept copy stores a bundle only when a merge brings one it doesn't have; a revert reuses the revision's.
  const kept: Bundle = restore ?? { hash: base.bundleHash, storageId: base.storageId };
  const code = base.bundle === "builtins" ? markdownBundle(BUILTINS_BUNDLE, recipe, markdownHash) : upstream?.kept && upstream.kept.hash !== kept.hash ? upstream.kept.code : null;
  const storageId = code === null ? kept.storageId : await ctx.storage.store(new Blob([code], { type: "text/javascript" }));
  try {
    const out = await ctx.runMutation(internal.workspaceRecipes.storeRevision, {
      recipeId: args.recipeId, markdown: args.markdown, markdownHash, manifest: manifestText, version: recipe.meta.version, baseRevision: args.baseRevision,
      note: args.note ?? (upstream ? `Merged upstream v${upstream.version}` : undefined),
      bundleHash: code === null ? kept.hash : upstream?.kept?.hash ?? await bundleHash(code), storageId,
      upstream: upstream ? { version: upstream.version, markdown: upstream.markdown, markdownHash: upstream.rawHash } : undefined,
    });
    return { ...out, evals, evalsNotRun: notRun, blocked: false };
  } catch (e) {
    if (code !== null) await ctx.storage.delete(storageId);
    throw e;
  }
}

/** The recipe a copy came from, as it is now: its recipe.md, raw and as this copy, and the bundle a kept copy takes. */
async function upstreamNow(ctx: ActionCtx, recipeId: string, forkedFrom: WorkspaceSource["forkedFrom"]): Promise<Upstream> {
  const from: CustomizeBase = await ctx.runQuery(internal.workspaceRecipes.customizeBase, { recipeId: forkedFrom.id });
  const source = await sourceOf(ctx, forkedFrom.id, from.from);
  const markdown = forkMarkdown(source.markdown, { id: recipeId, title: copyTitle(from.org.name, from.title), org: orgSlug(from.org.slug) });
  return { version: from.version, markdown, rawHash: await bundleHash(source.markdown), kept: source.kept };
}

/**
 * Save a new recipe.md for a workspace recipe. Refused on top of a revision that is no longer current, or with any
 * error. `upstreamVersion` says the draft merges that upstream version, which must still be the upstream's.
 */
export const save = action({
  args: { recipeId: v.string(), markdown: v.string(), note: v.optional(v.string()), baseRevision: v.number(), acceptFailingEvals: v.optional(v.boolean()), upstreamVersion: v.optional(v.string()) },
  handler: async (ctx, args): Promise<Saved> => {
    const base: EditBase = await ctx.runQuery(internal.workspaceRecipes.editBase, { recipeId: args.recipeId });
    if (!base.canDecide) throw new ConvexError(REFUSED);
    let upstream: Upstream | null = null;
    if (args.upstreamVersion !== undefined) {
      upstream = await upstreamNow(ctx, args.recipeId, base.forkedFrom);
      if (upstream.version !== args.upstreamVersion) throw new ConvexError(`${base.forkedFrom.id} is at v${upstream.version} now, not v${args.upstreamVersion}. Merge it again.`);
      if (Boolean(upstream.kept) !== (base.bundle === "kept")) throw new ConvexError(`${base.forkedFrom.id} v${upstream.version} ${upstream.kept ? "has" : "no longer has"} TypeScript, so this copy can't merge it. Customize it again.`);
    }
    return saveMarkdown(ctx, base, args, upstream);
  },
});

/**
 * Put an earlier revision's recipe.md back in force, as a new revision, and on a kept copy the bundle it ran on. It
 * went in force once, so its evals don't gate it.
 */
export const revert = action({
  args: { recipeId: v.string(), revision: v.number() },
  handler: async (ctx, args): Promise<Saved> => {
    const base: EditBase = await ctx.runQuery(internal.workspaceRecipes.editBase, { recipeId: args.recipeId, revertTo: args.revision });
    return saveMarkdown(ctx, base, { recipeId: args.recipeId, markdown: base.target!, note: `Reverted to revision ${args.revision}`, baseRevision: base.revision, acceptFailingEvals: true });
  },
});

/** The base of a merge: the upstream recipe.md, as copied, of the last merge, else the copy's first revision. */
async function mergeBase(ctx: Db, orgId: Id<"organizations">, recipeId: string): Promise<string> {
  const revisions = () => ctx.db.query("recipeMarkdownRevisions").withIndex("by_orgId_and_recipeId_and_revision", (q) => q.eq("orgId", orgId).eq("recipeId", recipeId));
  const recent = await revisions().order("desc").take(REVISIONS_SCANNED);
  const merged = recent.find((r) => r.upstream);
  if (merged?.upstream) return merged.upstream.markdown;
  // No merge in the recent revisions: the copy's first. Past the scan, that base is older than the last merge, and
  // the changes both sides already share merge cleanly.
  const first = recent.length < REVISIONS_SCANNED ? recent.at(-1) : await revisions().order("asc").first();
  if (!first) throw new ConvexError(`${recipeId} has no revisions.`);
  return first.markdown;
}

export const upstreamBase = internalQuery({
  args: { recipeId: v.string() },
  handler: async (ctx, args): Promise<{ base: string; forkedFrom: WorkspaceSource["forkedFrom"] }> => {
    const caller = await callerOf(ctx);
    if (!caller) throw new ConvexError("Not authenticated");
    const pkg = await requireWorkspace(ctx, caller.user.orgId, args.recipeId);
    return { base: await mergeBase(ctx, caller.user.orgId, args.recipeId), forkedFrom: pkg.source.forkedFrom };
  },
});

/**
 * What a three-way merge with the upstream reads (recipes/merge.ts): the base, the upstream's text now, both as this
 * copy, and the upstream's version. The editor merges them into the draft, and the save records the merge. A read,
 * for agents too (canon_customization get_upstream).
 */
export const upstream = action({
  args: { recipeId: v.string() },
  handler: async (ctx, args): Promise<{ version: string; base: string; theirs: string }> => {
    const u: { base: string; forkedFrom: WorkspaceSource["forkedFrom"] } = await ctx.runQuery(internal.workspaceRecipes.upstreamBase, { recipeId: args.recipeId });
    const now = await upstreamNow(ctx, args.recipeId, u.forkedFrom);
    return { version: now.version, base: u.base, theirs: now.markdown };
  },
});

export const storeRevision = internalMutation({
  args: {
    recipeId: v.string(), markdown: v.string(), markdownHash: v.string(), manifest: v.string(), version: v.string(), note: v.optional(v.string()), baseRevision: v.number(),
    bundleHash: v.string(), storageId: v.id("_storage"), upstream: v.optional(v.object({ version: v.string(), markdown: v.string(), markdownHash: v.string() })),
  },
  handler: async (ctx, args): Promise<Omit<Saved, "evals" | "evalsNotRun" | "blocked">> => {
    const user = await requireDecider(ctx);
    const pkg = await requireWorkspace(ctx, user.orgId, args.recipeId);
    const current = await currentMarkdown(ctx, user.orgId, args.recipeId);
    if (current.revision !== args.baseRevision) throw new ConvexError("Someone saved this package since you opened it. Reload to see their change.");
    const now = fromManifest(JSON.parse(args.manifest) as Manifest);
    // The fit model in force before this save, read before the package changes: a save can take the point away from it.
    const fitBefore = JSON.stringify(await modelSettings(ctx, user.orgId, "scoring.fit"));
    const latest = await ctx.db.query("recipeMarkdownRevisions").withIndex("by_orgId_and_recipeId_and_revision", (q) => q.eq("orgId", user.orgId).eq("recipeId", args.recipeId)).order("desc").first();
    const revision = (latest?.revision ?? 0) + 1;
    const keptBundle = pkg.source.bundle === "kept";
    // A kept copy's revision from before #499 records its bundle when superseded: the one in force until now.
    await ctx.db.patch(current._id, { status: "superseded", ...(keptBundle && !current.bundle ? { bundle: { hash: pkg.bundleHash, storageId: pkg.bundleStorageId } } : {}) });
    const note = args.note?.trim().slice(0, NOTE_MAX);
    await ctx.db.insert("recipeMarkdownRevisions", {
      orgId: user.orgId, recipeId: args.recipeId, revision, markdown: args.markdown, markdownHash: args.markdownHash, parent: current.revision,
      author: { kind: "user", id: user._id }, ...(note ? { note } : {}), diff: lineDiff(current.markdown, args.markdown),
      ...(args.upstream ? { upstream: { version: args.upstream.version, markdown: args.upstream.markdown } } : {}),
      ...(keptBundle ? { bundle: { hash: args.bundleHash, storageId: args.storageId } } : {}), status: "current", createdAt: Date.now(),
    });
    const beforePages = new Set((parseRecipe(current.markdown).recipe.workspacePages ?? []).map((p) => p.slug));
    const on = await enabledFor(ctx, user.orgId, "workspace.pages");
    for (const next of contributionsOf(now).filter((c) => c.point === "workspace.pages" && !beforePages.has(c.key))) {
      const plan = planEnable(pointOf("workspace.pages"), on.map((e) => e.contribution), next);
      if (!plan.ok) throw new ConvexError(plan.error);
      await setEnabled(ctx, user, "workspace.pages", args.recipeId, next.key, true);
    }
    const old = pkg.bundleStorageId;
    const forkedFrom = args.upstream ? { ...pkg.source.forkedFrom, version: args.upstream.version, markdownHash: args.upstream.markdownHash } : pkg.source.forkedFrom;
    await ctx.db.patch(pkg._id, { manifest: args.manifest, version: args.version, bundleHash: args.bundleHash, bundleStorageId: args.storageId, source: { ...pkg.source, markdownHash: args.markdownHash, forkedFrom } });
    // A built-ins bundle is rebuilt from its markdown, so the one replaced goes. A kept bundle stays while any revision
    // records it, which is every one: it changes only on a merge, so a copy holds one per merge that brought new code.
    if (!keptBundle && old !== args.storageId) await ctx.storage.delete(old);
    // The workspace's settings revision stays as saved; an override the new markdown no longer accepts is ignored until it does again.
    const settings = await currentRevision(ctx, user.orgId, args.recipeId);
    const kept = Object.keys(storedOverrides(now, settings));
    const ignoredSettings = Object.keys(settings?.settings ?? {}).filter((k) => !kept.includes(k));
    // A saved recipe.md can move the ICP fit in force, which rescores the workspace as a settings save does.
    if (JSON.stringify(await modelSettings(ctx, user.orgId, "scoring.fit")) !== fitBefore) await invalidateFit(ctx, user.orgId);
    return { revision, changed: true, ignoredSettings };
  },
});

// ───────────────────────────── Reads ─────────────────────────────

async function revisionViews(ctx: QueryCtx, rows: Doc<"recipeMarkdownRevisions">[]) {
  const names = new Map<string, string>();
  return Promise.all(rows.map(async (row) => {
    if (!names.has(row.author.id)) names.set(row.author.id, (await ctx.db.get(row.author.id))?.name || "Someone");
    return { revision: row.revision, parent: row.parent, status: row.status, note: row.note ?? null, createdAt: row.createdAt, author: names.get(row.author.id)!, diff: row.diff };
  }));
}

const latestRevisions = (ctx: QueryCtx, orgId: Id<"organizations">, recipeId: string) =>
  ctx.db.query("recipeMarkdownRevisions").withIndex("by_orgId_and_recipeId_and_revision", (q) => q.eq("orgId", orgId).eq("recipeId", recipeId)).order("desc").take(REVISIONS_SHOWN);

/** What the editor opens: the recipe.md in force, where it was copied from, its latest revisions, and who may save. */
export const editor = query({
  args: { recipeId: v.string() },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    const orgId = caller.user.orgId;
    const pkg = await packageRow(ctx, orgId, args.recipeId);
    if (!isWorkspace(pkg) || pkg.status !== "installed") return { found: false as const };
    const current = await currentMarkdown(ctx, orgId, args.recipeId);
    const { recipe } = (await recipeIn(ctx, orgId, args.recipeId))!;
    return {
      found: true as const, recipeId: args.recipeId, title: recipe.title, version: recipe.version, forkedFrom: pkg.source.forkedFrom, bundle: pkg.source.bundle,
      markdown: current.markdown, revision: current.revision, revisions: await revisionViews(ctx, await latestRevisions(ctx, orgId, args.recipeId)), canEdit: mayDecide(caller),
      agentStandIn: recipeAgentStandIn(), upstream: await upstreamChange(ctx, orgId, pkg.source.forkedFrom),
    };
  },
});

/** A recipe's recipe.md: a workspace recipe's at its current revision or `revision`, or a first-party recipe's as Canon ships it. */
export const markdown = query({
  args: { recipeId: v.string(), revision: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    if (isFirstParty(args.recipeId)) return { recipeId: args.recipeId, revision: null, markdown: FIRST_PARTY_MARKDOWN[args.recipeId] };
    const orgId = caller.user.orgId;
    await requireWorkspace(ctx, orgId, args.recipeId);
    const row = args.revision === undefined ? await currentMarkdown(ctx, orgId, args.recipeId) : await revisionAt(ctx, orgId, args.recipeId, args.revision);
    if (!row) throw new ConvexError(`No revision ${args.revision}`);
    return { recipeId: args.recipeId, revision: row.revision, markdown: row.markdown };
  },
});

/** A workspace recipe's latest revisions, newest first, each with its author, note and diff against its parent. */
export const revisions = query({
  args: { recipeId: v.string() },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    await requireWorkspace(ctx, caller.user.orgId, args.recipeId);
    return { recipeId: args.recipeId, revisions: await revisionViews(ctx, await latestRevisions(ctx, caller.user.orgId, args.recipeId)) };
  },
});


export const personal = query({
  args: { object: v.string(), recipeId: v.string() },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller) return null;
    const { user } = caller;
    const target = targetFor(args.object);
    const base = await viewerRoleBase(ctx, user, target, args.recipeId);
    // The person's own version, also when they set it aside: the pencil's shelf offers it back.
    let layer = await layeredPage(ctx, user, target, args.recipeId, "viewer", { inactive: true });
    if (!layer && !isListPage(args.object) && targetFor(args.object).point === "workspace.pages") {
      for (const source of (await ownLayers(ctx, caller.user)).filter(isActiveLayer)) {
        const candidate = await layeredPage(ctx, caller.user, source.target, source.recipeId);
        if (candidate?.recipe.workspacePages?.some((p) => p.slug === args.object) && !candidate.basePages.includes(args.object)) {
          layer = { ...candidate, revision: 0 };
          break;
        }
      }
    }
    const hasPersonal = Boolean(layer?.layerId), personalActive = layer?.active ?? true;
    const roleLabel = base.shared ? await sharedName(ctx, user.orgId, base.shared.roleKey) : null;
    return { userId: user._id, markdown: personalActive ? layer?.markdown ?? base.roleMarkdown : base.roleMarkdown, revision: base.revision, layerRevision: layer?.revision ?? 0,
      layerId: layer?.layerId ?? null, conflict: personalActive ? layer?.conflict ?? false : false, canDecide: mayDecide(caller), workspaceMarkdown: base.markdown,
      hasPersonal, personalActive, personalMarkdown: hasPersonal ? layer!.markdown : null, roleLabel,
      hasWorkspace: hasWorkspaceVersion(base.roleMarkdown, target) };
  },
});

/**
 * Switch between the person's own version of a page and the workspace's (or their role's or team's) without losing either:
 * `active: false` sets the personal layer aside and keeps its row, `true` puts it back. resetPersonal deletes it.
 */
export const setPersonalActive = mutation({
  args: { object: v.string(), layerId: v.id("pageLayers"), active: v.boolean() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const caller = await callerOf(ctx);
    if (!caller || caller.agent) throw new ConvexError("Sign in to switch your page.");
    const layer = await ctx.db.get(args.layerId);
    const target = targetFor(args.object);
    if (!layer || layer.orgId !== user.orgId || layer.userId !== user._id || layer.target.point !== target.point || layer.target.key !== target.key) {
      throw new ConvexError("No personal version of this page.");
    }
    if (!args.active && !hasWorkspaceVersion((await viewerRoleBase(ctx, user, target, layer.recipeId)).roleMarkdown, target)) {
      throw new ConvexError("This page is only yours; there is no workspace version to switch to. Delete it instead.");
    }
    if (isActiveLayer(layer) !== args.active) await ctx.db.patch(layer._id, { active: args.active, updatedAt: Date.now() });
    return { active: args.active };
  },
});

const personalArgs = { object: v.string(), recipeId: v.string(), markdown: v.string(), layerRevision: v.number(), baseMarkdown: v.string() };
type PersonalSave = { object: string; recipeId: string; markdown: string; layerRevision: number; baseMarkdown: string };
async function savePersonalPage(ctx: MutationCtx, args: PersonalSave) {
  const caller = await callerOf(ctx);
  if (!caller || caller.agent) throw new ConvexError("Sign in to customize your page.");
  const user = caller.user, target = targetFor(args.object);
  const base = await viewerRoleBase(ctx, user, target, args.recipeId);
  const existing = await ownLayer(ctx, user, target);
  if ((existing?.revision ?? 0) !== args.layerRevision) throw new ConvexError("Your page changed. Reload before saving.");
  if (!existing && (await ownLayers(ctx, user)).length >= 20) throw new ConvexError("You can keep at most 20 personal pages. Use the workspace page for one before saving another.");
  // Quick edits carry the workspace markdown as their base and open on the viewer's resolved page.
  const draftBase = args.baseMarkdown === base.markdown ? base.roleMarkdown : args.baseMarkdown;
  const merged = rebaseLayer({ baseMarkdown: draftBase, markdown: args.markdown }, base.roleMarkdown);
  if (merged.conflict) throw new ConvexError("The workspace page changed; your version kept. Review before saving.");
  if (merged.markdown.length > RECIPE_MAX_BYTES) throw new ConvexError(`A customization.md is at most ${RECIPE_MAX_BYTES / 1024} KB.`);
  const mergedParse = parseRecipe(merged.markdown);
  if (mergedParse.recipe.meta.id !== args.recipeId) throw new ConvexError("The page recipe id cannot change.");
  const firstParty = isFirstParty(args.recipeId);
  const validationId = firstParty ? "@workspace/personal-validation" : args.recipeId;
  const validationText = firstParty ? forkMarkdown(merged.markdown, { id: validationId, title: mergedParse.recipe.meta.title, org: "personal" }) : merged.markdown;
  checked(validationText, { id: validationId, frozen: runnable(parseRecipe(base.markdown).recipe) }, firstParty ? undefined : mergedParse);
  const fields = { orgId: user.orgId, userId: user._id, target, recipeId: args.recipeId, markdown: merged.markdown,
    baseMarkdown: base.roleMarkdown, baseRevision: base.revision, roleBased: base.hasRole || undefined, revision: (existing?.revision ?? 0) + 1, updatedAt: Date.now(),
    // A save is on the person's own version, so it is the one they see again.
    active: true };
  // The layer's id: the pencil's workflow can wrap the saved pages in a change set (convex/workspaceProposals.ts).
  const layerId = existing ? existing._id : await ctx.db.insert("pageLayers", fields);
  if (existing) await ctx.db.patch(existing._id, fields);
  return { revision: fields.revision, layerId };
}
export const savePersonal = mutation({ args: personalArgs, handler: savePersonalPage });
export const saveWorkflow = mutation({
  args: { targets: v.array(v.object(personalArgs)) },
  handler: async (ctx, args) => {
    if (!args.targets.length || args.targets.length > 20 || new Set(args.targets.map((t) => t.object)).size !== args.targets.length) throw new ConvexError("Choose 1–20 distinct pages.");
    const revisions = [];
    for (const target of args.targets) revisions.push(await savePersonalPage(ctx, target));
    return revisions;
  },
});

export const workflowBases = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ userId: Id<"users">; pages: import("./lib/workflowAgent").WorkflowPage[] }> => {
    const caller = await callerOf(ctx);
    if (!caller || caller.agent) throw new ConvexError("Sign in to customize your pages.");
    const { user } = caller;
    const { recipe, plays } = await orgRecipe(ctx, user.orgId);
    const fallback = recipe.id;
    const targets = new Map<string, string>([["deal", fallback], ["account", "canon-base"], ["contact", "canon-base"]]);
    for (const row of await enabledFor(ctx, user.orgId, "workspace.pages")) if (!isListPage(row.contribution.key)) targets.set(row.contribution.key, row.recipe.id);
    for (const group of await viewerPageLayers(ctx, user)) {
      for (const layer of group.layers) {
        const resolved = await layeredPage(ctx, user, layer.target, layer.recipeId, group.scope);
        for (const page of resolved?.recipe.workspacePages ?? []) if (!isListPage(page.slug) && (!resolved!.basePages.includes(page.slug) || layer.target.key === page.slug)) targets.set(page.slug, resolved!.recipe.id);
      }
    }
    const access = await accessFor(ctx, user);
    for (const row of await customObjectRows(ctx, user.orgId)) {
      if (row.object?.archivedAt === undefined && may(access, row.apiName, "read") && !targets.has(row.apiName)) targets.set(row.apiName, "canon-base");
    }
    const pages = [];
    for (const [target, recipeId] of targets) {
      if (isCustomObjectName(target) && !may(access, target, "read")) continue;
      const pageTarget = targetFor(target);
      const base = await viewerRoleBase(ctx, user, pageTarget, recipeId);
      // A version set aside is still the person's: the workflow edits it, and saving puts it back.
      let personal = await layeredPage(ctx, user, targetFor(target), base.recipeId, "viewer", { inactive: true });
      if (!personal && !["deal", "account", "contact"].includes(target)) {
        for (const layer of (await ownLayers(ctx, user)).filter(isActiveLayer)) {
          const candidate = await layeredPage(ctx, user, layer.target, layer.recipeId);
          if (candidate?.recipe.workspacePages?.some((p) => p.slug === target) && !candidate.basePages.includes(target)) { personal = { ...candidate, revision: 0 }; break; }
        }
      }
      pages.push({ target, recipeId: base.recipeId, markdown: personal?.markdown ?? base.roleMarkdown, baseMarkdown: base.roleMarkdown, layerRevision: personal?.revision ?? 0,
        ...(target === "deal" ? { dealPlay: plays ? { available: true as const } : { available: false as const, reason: "This workspace’s deal page has no deal play enabled." } } : {}) });
    }
    return { userId: user._id, pages };
  },
});

export const resetPersonal = mutation({
  args: { object: v.string(), layerId: v.optional(v.id("pageLayers")) },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller || caller.agent) throw new ConvexError("Sign in to reset your page.");
    const layer = args.layerId ? await ctx.db.get(args.layerId) : await ownLayer(ctx, caller.user, targetFor(args.object));
    if (!layer || layer.orgId !== caller.user.orgId || layer.userId !== caller.user._id) return null;
    const target = targetFor(args.object);
    if (target.point === "workspace.pages") {
      if ((layer.target.point !== target.point || layer.target.key !== target.key) &&
          !workspacePagesInLayer(layer).some((p) => p.slug === target.key)) return null;
      // A pencil edit on a record can create a standalone page in that record's layer.
      // An edit from the standalone page can then save a second copy under its slug.
      for (const source of await ownLayers(ctx, caller.user)) {
        if (source.target.point === target.point && source.target.key === target.key) {
          await ctx.db.delete(source._id);
        } else if (workspacePagesInLayer(source).some((p) => p.slug === target.key)) {
          const edit = apply(source.markdown, { op: "removePage", slug: target.key });
          if ("error" in edit) throw new ConvexError(edit.error);
          if (edit.markdown.trimEnd() === source.baseMarkdown.trimEnd()) await ctx.db.delete(source._id);
          else await ctx.db.patch(source._id, { markdown: edit.markdown, revision: source.revision + 1, updatedAt: Date.now() });
        }
      }
    } else if (target.point === layer.target.point && target.key === layer.target.key) {
      await ctx.db.delete(layer._id);
    }
    return null;
  },
});

export const personalVersions = query({
  args: { target: v.optional(v.object({ point: v.string(), key: v.string() })), all: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller) return [];
    const own = await ownLayers(ctx, caller.user);
    const rows = mayDecide(caller) && args.all
      ? [...own, ...(await ctx.db.query("pageLayers").withIndex("by_orgId_and_target_point_and_target_key", (q) => q.eq("orgId", caller.user.orgId)).take(100)).filter((layer) => layer.userId !== caller.user._id)]
      : mayDecide(caller) && args.target
      ? await ctx.db.query("pageLayers").withIndex("by_orgId_and_target_point_and_target_key", (q) => q.eq("orgId", caller.user.orgId).eq("target.point", args.target!.point).eq("target.key", args.target!.key)).take(100)
      : own;
    return Promise.all(rows.map(async (layer) => ({ ...layer, name: (await ctx.db.get(layer.userId))?.name ?? "Someone",
      isOwn: layer.userId === caller.user._id, pages: workspacePagesInLayer(layer).map(({ slug, title }) => ({ slug, title })),
      diff: lineDiff((await pageBase(ctx, caller.user.orgId, layer.recipeId, layer.target)).markdown, layer.markdown) })));
  },
});

const sharedTarget = v.union(v.object({ kind: v.literal("role"), roleKey: v.string() }), v.object({ kind: v.literal("team"), teamId: v.id("teamGroups") }));
const promoteTarget = v.union(v.object({ kind: v.literal("everyone") }), ...sharedTarget.members);
type PromoteTarget = import("convex/values").Infer<typeof promoteTarget>;

/** The role or team a version is promoted to, by the key its versions are kept under; it must be this workspace's. */
async function sharedWho(ctx: QueryCtx, orgId: Id<"organizations">, target: PromoteTarget | undefined): Promise<{ key: string; id: string | null } | null> {
  if (target?.kind === "role") return { key: target.roleKey, id: (await requireRoleKey(ctx, orgId, target.roleKey))?._id ?? null };
  if (target?.kind !== "team") return null;
  const team = await ctx.db.get(target.teamId);
  if (team?.orgId !== orgId) throw new ConvexError("That team isn't in this workspace.");
  return { key: teamKey(team._id), id: team._id };
}

async function promotionCandidate(ctx: QueryCtx, orgId: Id<"organizations">, layer: Doc<"pageLayers">, target?: PromoteTarget) {
  const who = await sharedWho(ctx, orgId, target);
  const existing = who && await roleLayer(ctx, orgId, who.key, layer.target);
  const current = await rolePageBase(ctx, orgId, layer.target, layer.recipeId, existing ? [existing] : []);
  const draft = rebaseLayer(layer, current.roleMarkdown);
  const stamp = await bundleHash(JSON.stringify([layer._id, layer.revision, who?.key ?? null, who?.id ?? null, existing?._id ?? null,
    existing?.revision ?? null, current.revision, current.markdown]));
  return { who, current, existing, draft, stamp };
}

export const promotionBase = internalQuery({
  args: { layerId: v.id("pageLayers"), target: v.optional(promoteTarget) },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller || !mayDecide(caller)) throw new ConvexError(REFUSED);
    const layer = await ctx.db.get(args.layerId);
    if (!layer || layer.orgId !== caller.user.orgId) throw new ConvexError("No personal version in this workspace.");
    const { current, draft, stamp } = await promotionCandidate(ctx, caller.user.orgId, layer, args.target);
    const name = (await ctx.db.get(layer.userId))?.name ?? "Someone";
    const result = { ...layer, ...draft, recipeId: current.recipeId, name, baseRevision: current.revision, stamp };
    if (!args.target || args.target.kind === "everyone") return { ...result, validation: null };
    const { recipe, pkg } = await requireRecipe(ctx, layer.orgId, current.recipeId);
    const settings = await currentRevision(ctx, layer.orgId, current.recipeId);
    const kept = pkg?.source.kind === "workspace" ? pkg.source.bundle === "kept"
      : pkg !== null || (isFirstParty(current.recipeId) && Boolean(RECIPE_BUNDLES[current.recipeId]) && codeNames(parseRecipe(current.markdown).recipe).length > 0);
    return { ...result, validation: { currentMarkdown: current.markdown, overrides: storedOverrides(recipe, settings), kept } };
  },
});

export const promotionArgs = {
  layerId: v.id("pageLayers"), target: v.optional(promoteTarget), markdown: v.optional(v.string()),
  baseRevision: v.optional(v.union(v.number(), v.null())), layerRevision: v.optional(v.number()),
  stamp: v.optional(v.string()), acceptFailingEvals: v.optional(v.boolean()),
};
type PromotionArgs = import("convex/values").ObjectType<typeof promotionArgs>;
type PromotionResult = { conflict: boolean; markdown: string; blocked: boolean; baseRevision: number | null; layerRevision: number; stamp: string };

export async function runPromotion(ctx: ActionCtx, args: PromotionArgs): Promise<PromotionResult> {
  const layer = await ctx.runQuery(internal.workspaceRecipes.promotionBase, { layerId: args.layerId, target: args.target });
  if ((args.stamp !== undefined && args.stamp !== layer.stamp) || (args.markdown !== undefined &&
      (args.baseRevision !== layer.baseRevision || args.layerRevision !== layer.revision || (args.target && args.target.kind !== "everyone" && args.stamp === undefined)))) {
    throw new ConvexError("The promotion source or destination changed. Open promotion again.");
  }
  const revisions = { baseRevision: layer.baseRevision, layerRevision: layer.revision, stamp: layer.stamp };
  if (layer.conflict && args.markdown === undefined) return { ...revisions, conflict: true, markdown: layer.merge, blocked: false };
  const markdown = args.markdown ?? layer.markdown;
  if (!args.target || args.target.kind === "everyone") {
    const result = await ctx.runAction(api.pageCustomize.save, { object: objectForTarget(layer.target), recipeId: layer.recipeId, markdown,
      scope: "workspace", baseRevision: layer.baseRevision ?? undefined, note: `Promoted from ${layer.name}`, acceptFailingEvals: args.acceptFailingEvals });
    if (!result.blocked) await ctx.runMutation(internal.workspaceRecipes.removePromoted, { layerId: args.layerId, revision: layer.revision });
    return { ...revisions, conflict: false, markdown, blocked: result.blocked };
  }
  if (!layer.validation) throw new ConvexError("The role page could not be validated.");
  const { currentMarkdown, overrides, kept } = layer.validation;
  const parsed = parseRecipe(markdown, { checkTiming: true });
  if (parsed.recipe.meta.id !== layer.recipeId) throw new ConvexError("The page recipe id cannot change.");
  const validationId = isWorkspaceId(layer.recipeId) ? layer.recipeId : "@workspace/role-validation";
  const validationText = validationId === layer.recipeId ? markdown
    : forkMarkdown(markdown, { id: validationId, title: parsed.recipe.meta.title, org: "workspace" });
  const { recipe, manifest } = checked(validationText, { id: validationId, frozen: frozenOf(kept ? "kept" : "builtins", currentMarkdown) },
    validationId === layer.recipeId ? parsed : undefined, { checkTiming: true });
  const { evals } = await markdownEvals({ recipe, manifest, markdown: validationText, overrides, orgId: layer.orgId, kept });
  if (!args.acceptFailingEvals && evals.some((result) => !result.ok)) return { ...revisions, conflict: false, markdown, blocked: true };
  await ctx.runMutation(internal.workspaceRecipes.storeRolePromotion, { layerId: args.layerId, target: args.target, markdown, stamp: layer.stamp });
  return { ...revisions, conflict: false, markdown, blocked: false };
}

export const promote = action({ args: promotionArgs, handler: runPromotion });

export const storeRolePromotion = internalMutation({
  args: { layerId: v.id("pageLayers"), target: sharedTarget, markdown: v.string(), stamp: v.string() },
  handler: async (ctx, args) => {
    const user = await requireDecider(ctx);
    const layer = await ctx.db.get(args.layerId);
    if (!layer || layer.orgId !== user.orgId) throw new ConvexError("No personal version in this workspace.");
    const { who, current, existing, draft, stamp } = await promotionCandidate(ctx, user.orgId, layer, args.target);
    if (!who || stamp !== args.stamp) throw new ConvexError("The promotion source or destination changed. Open promotion again.");
    if (!existing && (await roleLayers(ctx, user.orgId, who.key)).length >= MAX_ROLE_PAGES) {
      throw new ConvexError(`A ${args.target.kind} can have at most ${MAX_ROLE_PAGES} page versions. Reset one before promoting another.`);
    }
    if (!existing && args.target.kind === "team" && (await teamLayers(ctx, user.orgId)).length >= MAX_TEAM_PAGES) {
      throw new ConvexError(`A workspace's teams can have at most ${MAX_TEAM_PAGES} page versions. Reset one before promoting another.`);
    }
    const note = `Promoted from ${(await ctx.db.get(layer.userId))?.name ?? "Someone"}`;
    const fields = { markdown: args.markdown, baseMarkdown: current.markdown, recipeId: current.recipeId, note,
      revision: (existing?.revision ?? 0) + 1, updatedAt: Date.now() };
    if (existing) await ctx.db.patch(existing._id, fields);
    else await ctx.db.insert("rolePageLayers", { ...fields, orgId: user.orgId, roleKey: who.key, target: layer.target });
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: `page_layer.promote_to_${args.target.kind}`,
      status: "applied", details: { ...whoOf(who.key), target: layer.target, from: layer.userId, note }, createdAt: fields.updatedAt });
    // Their own version goes once the shared ones give them all it held: promoted as it was, and nothing over it.
    const whole = !draft.conflict && args.markdown.trimEnd() === draft.markdown.trimEnd();
    const role = whole ? await roleIn(ctx, { _id: layer.userId }, user.orgId) : null;
    if (role) {
      const now = await rolePageBase(ctx, user.orgId, layer.target, current.recipeId, await sharedLayers(ctx, { _id: layer.userId, orgId: user.orgId, role }, layer.target));
      if (now.roleMarkdown.trimEnd() === args.markdown.trimEnd()) await ctx.db.delete(layer._id);
    }
    return null;
  },
});

/** A shared version's role or team, as the audit log names it. */
const whoOf = (key: string) => { const teamId = teamOfKey(key); return teamId ? { teamId } : { roleKey: key }; };

const ROLE_NAMES = { admin: "Admin", manager: "Manager", rep: "Rep", other: "Other" };
async function promotionRoles(ctx: QueryCtx, orgId: Id<"organizations">) {
  const custom = await orgRolesOf(ctx, orgId);
  return [
    ...BUILT_IN_ROLES.map((role) => ({ role, name: ROLE_NAMES[role], capabilities: undefined })),
    ...custom.map(({ key: role, name, capabilities }) => ({ role, name, capabilities })),
  ];
}

/** What a member calls the role or team whose version they see. */
async function sharedName(ctx: QueryCtx, orgId: Id<"organizations">, key: string) {
  const teamId = teamOfKey(key);
  if (teamId) return `${(await ctx.db.get(teamId))?.name ?? "Removed"} (team)`;
  return (await promotionRoles(ctx, orgId)).find(({ role }) => role === key)?.name ?? key;
}

export const previewPromote = query({
  args: { layerId: v.id("pageLayers"), promoteTarget, markdown: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller || !mayDecide(caller)) return null;
    const { orgId } = caller.user;
    const layer = await ctx.db.get(args.layerId);
    if (!layer || layer.orgId !== orgId) return null;
    const [roles, everyone, teamRows] = await Promise.all([promotionRoles(ctx, orgId), workspaceMembers(ctx, orgId),
      ctx.db.query("teamGroups").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(MAX_TEAMS)]);
    const membersOf = (t: Doc<"teamGroups">) => everyone.filter(({ id }) => t.managerId === id || t.memberIds.includes(id));
    const teams = teamRows.sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ teamId: t._id, name: t.name, memberCount: membersOf(t).length }));
    const to = args.promoteTarget;
    const team = to.kind === "team" ? teamRows.find((t) => t._id === to.teamId) : undefined;
    if (to.kind === "team" && !team) return { roles: [], teams, previews: [], stamp: null };
    const members = team ? membersOf(team) : everyone;
    const groups = roles.map((member) => {
      const assigned = members.filter(({ role }) => role === member.role);
      return { member, userId: assigned[0]?.id ?? caller.user._id,
        role: { roleKey: member.role, roleName: member.name, memberCount: assigned.length } };
    });
    const choices = { roles: groups.map(({ role }) => role), teams };
    const selected = to.kind === "role" ? to.roleKey : null;
    const targets = groups.filter(({ role }) => selected === null ? role.memberCount > 0 : role.roleKey === selected);
    if (selected !== null && !targets.length) return { ...choices, previews: [], stamp: null };
    const { current, draft, stamp } = await promotionCandidate(ctx, orgId, layer, to);
    const markdown = args.markdown ?? draft.markdown;
    if ((draft.conflict && args.markdown === undefined) || markdown.length > RECIPE_MAX_BYTES) return { ...choices, previews: [], stamp };
    const parsed = parseRecipe(markdown);
    if (parsed.problems.some((problem) => problem.level === "error")) return { ...choices, previews: [], stamp };
    const object = objectForTarget(layer.target);
    const recordPage = ["deal", "account", "contact", "lead"].includes(object) || isCustomObjectName(object);
    const def = recordPage ? await loadOrgObject(ctx, orgId, object) : null;
    if (recordPage && (!def || def.archivedAt !== undefined)) return { ...choices, previews: [], stamp };
    const rules = def && isAutomationObject(object) ? await activeManualRules(ctx, orgId, object) : [];
    const apiSources = def ? await enabledSources(ctx, orgId, object) : [];
    const agents = def && isRegisterObject(object)
      ? await ctx.db.query("researchAgents").withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId)).take(50) : [];
    const aiSlugs = new Set(agents.map((agent) => agent.slug));
    const fieldLabels = new Map(def?.fields.map((field) => [field.apiName, field.label]));
    const previews = await Promise.all(targets.map(async ({ member, userId, role }) => {
      // A team's members see its version over their role's.
      const under = team ? await roleLayer(ctx, orgId, member.role, layer.target) : null;
      const shown = under ? parseRecipe(resolvedMarkdown({ baseMarkdown: current.markdown, markdown }, resolvedMarkdown(under, current.markdown).markdown).markdown) : parsed;
      if (!def) return { ...role, ...promotePreview(shown.recipe, null) };
      const access = await accessAs(ctx, orgId, userId, member.role);
      const methodCaller = { access, member, agent: null };
      const described = describeObject({ object, def, access, member, agent: null, dealsWrite: can(member, "deals.write"),
        withheld: (await metadataFields(ctx, orgId, access)).get(object), icpOptions: [], aiSlugs });
      described.methods.push(...rules.map((rule) => describeRuleMethod(methodCaller, object, rule)));
      described.methods.push(...apiSources.map((source) => describeApiMethod(methodCaller, object, source)));
      return { ...role, ...promotePreview(shown.recipe, { object, described, caller: methodCaller, fieldLabels }) };
    }));
    return { ...choices, previews, stamp };
  },
});

export const roleVersions = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const caller = await callerOf(ctx);
    if (!caller || !mayDecide(caller)) return { page: [], isDone: true, continueCursor: "" };
    const { orgId } = caller.user;
    const versions = await ctx.db.query("rolePageLayers").withIndex("by_orgId_and_roleKey_and_target_point_and_target_key", (q) => q.eq("orgId", orgId))
      .paginate({ ...args.paginationOpts, maximumRowsRead: 20, maximumBytesRead: 8 * 1024 * 1024 });
    return { ...versions, page: await Promise.all(versions.page.map(async ({ _id, roleKey, target, note, revision, updatedAt }) =>
      ({ _id, roleName: await sharedName(ctx, orgId, roleKey), object: objectForTarget(target), note, revision, updatedAt }))) };
  },
});

export const resetRole = mutation({
  args: { layerId: v.id("rolePageLayers"), revision: v.number() },
  handler: async (ctx, args) => {
    const user = await requireDecider(ctx);
    const layer = await ctx.db.get(args.layerId);
    if (!layer || layer.orgId !== user.orgId) return null;
    if (layer.revision !== args.revision) throw new ConvexError("This page version changed. Review the latest version before resetting.");
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: teamOfKey(layer.roleKey) ? "page_layer.reset_team" : "page_layer.reset_role",
      status: "applied", details: { ...whoOf(layer.roleKey), target: layer.target }, createdAt: Date.now() });
    await ctx.db.delete(layer._id);
    return null;
  },
});

export const removePromoted = internalMutation({
  args: { layerId: v.id("pageLayers"), revision: v.number() },
  handler: async (ctx, args) => {
    const user = await requireDecider(ctx);
    const layer = await ctx.db.get(args.layerId);
    if (layer?.orgId === user.orgId && layer.revision === args.revision) await ctx.db.delete(layer._id);
    return null;
  },
});
