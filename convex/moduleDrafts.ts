/**
 * Modules made in the workspace (docs/module-objects.md, D18 to D22): an agent saves module.json and its built bundle
 * as a draft, tries its calls on reads it supplies, and a person publishes it on Customization. A draft serves
 * nobody: no scope, page or job looks here. Checks, the install screen and the upgrade are modules.ts's.
 */
import { requireWritableAgent } from "./agentIdentityData";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { callerOf, mayDecide } from "./lib/recipeCaller";
import { consentArgs, draftsRun, localModule, planBase, previewOf, storeFetched, type Installed } from "./modules";
import { reserveDaily } from "./lib/spendLimits";
import { runModuleCall } from "./lib/recipeRuntime";
import { outputProblems } from "../modules/kernel/calls.ts";
import { readProblems } from "../modules/kernel/testing.ts";
import { valueProblems } from "../modules/kernel/schema.ts";
import { moduleSlug, type ModuleManifest } from "../modules/kernel/manifest.ts";
import { MODULE_EXAMPLES } from "../modules/examples/_examples.generated.ts";

const MODULES_MAX = 20;
/** Builds kept of one module; a save past them deletes the oldest. */
const BUILDS_KEPT = 10;
export const DRAFT_RUNS_PER_DAY = 200;
const PROBLEMS_SHOWN = 8;
export const RUN_REFUSED = "This Canon doesn't run or publish modules made in a workspace: its operator turns that on with CANON_MODULE_DRAFTS. A saved draft is still checked.";
const EDITORS_ONLY = "Only an admin or manager drafts modules.";

/** An admin or manager, or the agent working for one: drafting serves nothing, so an agent may. */
async function drafter(ctx: QueryCtx | MutationCtx) {
  const caller = await callerOf(ctx);
  if (!caller || !mayDecide({ user: caller.user, agent: null })) throw new ConvexError(EDITORS_ONLY);
  return caller;
}

const requireDraft = async (ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, id: Id<"moduleDrafts">): Promise<Doc<"moduleDrafts">> => {
  const row = await ctx.db.get(id);
  if (!row || row.orgId !== orgId) throw new ConvexError("This workspace has no such draft.");
  return row;
};

async function removeBuild(ctx: MutationCtx, row: Doc<"moduleDrafts">) {
  await ctx.storage.delete(row.manifestStorageId);
  if (row.bundleStorageId) await ctx.storage.delete(row.bundleStorageId);
  await ctx.db.delete(row._id);
}

/** Why a draft can't have this id: Canon gives its own modules authority and an address by id, and one id has one source, whose data an uninstall keeps (D20a). */
async function idProblem(ctx: QueryCtx | MutationCtx, orgId: Id<"organizations">, moduleId: string): Promise<string | null> {
  if (moduleId.startsWith("@canon/")) return `${moduleId} is Canon's to name. Give the module an id of your own, such as @acme/${moduleId.slice("@canon/".length)}.`;
  const slug = moduleSlug(moduleId);
  if (Object.hasOwn(MODULE_EXAMPLES, slug)) return `${slug} is the address of a module Canon ships. Give the draft another name.`;
  const stored = await ctx.db.query("modulePackages").withIndex("by_orgId_and_moduleId", (q) => q.eq("orgId", orgId).eq("moduleId", moduleId)).unique();
  return stored && stored.source.kind !== "workspace" ? `${moduleId} is a module this workspace has, or kept the data of, from another source. Give the draft an id of its own.` : null;
}

export const admitDraft = internalQuery({
  args: {},
  handler: async (ctx): Promise<null> => { await drafter(ctx); return null; },
});

/** One saved build's files, for the actions here. */
export const build = internalQuery({
  args: { draft: v.id("moduleDrafts") },
  handler: async (ctx, a) => {
    const { user } = await drafter(ctx);
    const org = await ctx.db.get(user.orgId);
    return { row: await requireDraft(ctx, user.orgId, a.draft), orgId: user.orgId, userId: user._id, workspace: { fiscalYearStartMonth: org?.fiscalYearStartMonth ?? 1, currency: org?.defaultCurrency ?? "USD" } };
  },
});

export const keep = internalMutation({
  args: {
    moduleId: v.string(), title: v.string(), version: v.string(), hash: v.string(),
    manifestStorageId: v.id("_storage"), bundleStorageId: v.optional(v.id("_storage")), bundleHash: v.optional(v.string()),
  },
  handler: async (ctx, a): Promise<{ draft: Id<"moduleDrafts">; stored: boolean }> => {
    const { user, agent } = await drafter(ctx);
    const problem = await idProblem(ctx, user.orgId, a.moduleId);
    if (problem) throw new ConvexError(problem);
    const all = await ctx.db.query("moduleDrafts").withIndex("by_orgId_and_moduleId", (q) => q.eq("orgId", user.orgId)).take(MODULES_MAX * BUILDS_KEPT + 1);
    const builds = all.filter((r) => r.moduleId === a.moduleId).sort((x, y) => x.savedAt - y.savedAt);
    if (!builds.length && new Set(all.map((r) => r.moduleId)).size >= MODULES_MAX) throw new ConvexError(`This workspace has ${MODULES_MAX} drafts, the most it keeps. Discard one first.`);
    // Always later than every build kept, so the latest build's id and time name what a person saw (discard).
    const saved = { savedBy: user._id, agent, savedAt: Math.max(Date.now(), (builds.at(-1)?.savedAt ?? 0) + 1) };
    const same = builds.find((r) => r.hash === a.hash);
    if (same) {
      await ctx.db.patch(same._id, saved);
      return { draft: same._id, stored: false };
    }
    for (const old of builds.slice(0, Math.max(0, builds.length + 1 - BUILDS_KEPT))) await removeBuild(ctx, old);
    return { draft: await ctx.db.insert("moduleDrafts", { orgId: user.orgId, ...a, ...saved }), stored: true };
  },
});

/** Save a build after every check an install runs, and answer with what installing it would add. Saving the same files again keeps one build. */
export const save = action({
  args: { manifest: v.string(), bundle: v.optional(v.string()) },
  handler: async (ctx, a): Promise<{ draft: Id<"moduleDrafts">; runs: boolean; preview: Awaited<ReturnType<typeof previewOf>> }> => {
    await requireWritableAgent(ctx);
    await ctx.runQuery(internal.moduleDrafts.admitDraft, {});
    const built = await localModule(ctx, a, "workspace");
    const { checked: { manifest: m }, code, codeHash, previewHash } = built;
    const files: Id<"_storage">[] = [];
    const store = async (text: string, type: string) => { const id = await ctx.storage.store(new Blob([text], { type })); files.push(id); return id; };
    let stored = false;
    try {
      const manifestStorageId = await store(a.manifest, "application/json");
      const bundle = code === null ? {} : { bundleStorageId: await store(code, "text/javascript"), bundleHash: codeHash! };
      const kept: { draft: Id<"moduleDrafts">; stored: boolean } = await ctx.runMutation(internal.moduleDrafts.keep, { moduleId: m.id, title: m.title, version: m.version, hash: previewHash, manifestStorageId, ...bundle });
      stored = kept.stored;
      return { draft: kept.draft, runs: draftsRun(), preview: await previewOf(built) };
    } finally {
      if (!stored) for (const id of files) await ctx.storage.delete(id);
    }
  },
});

/** The workspace's drafts, newest first: each module's latest build, how many are kept, and whether it is the version installed. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const caller = await callerOf(ctx);
    if (!caller || !mayDecide({ user: caller.user, agent: null })) return { canPublish: false, runs: draftsRun(), drafts: [] };
    const { orgId } = caller.user;
    const latest = new Map<string, { row: Doc<"moduleDrafts">; builds: number }>();
    for (const row of await ctx.db.query("moduleDrafts").withIndex("by_orgId_and_moduleId", (q) => q.eq("orgId", orgId)).take(MODULES_MAX * BUILDS_KEPT)) {
      const seen = latest.get(row.moduleId);
      latest.set(row.moduleId, { row: !seen || row.savedAt >= seen.row.savedAt ? row : seen.row, builds: (seen?.builds ?? 0) + 1 });
    }
    const drafts = await Promise.all([...latest.values()].sort((x, y) => y.row.savedAt - x.row.savedAt).map(async ({ row, builds }) => {
      const pkg = await ctx.db.query("modulePackages").withIndex("by_orgId_and_moduleId", (q) => q.eq("orgId", orgId).eq("moduleId", row.moduleId)).unique();
      return {
        draft: row._id, module: row.moduleId, title: row.title, version: row.version, hash: row.hash, builds, savedAt: row.savedAt,
        savedBy: (await ctx.db.get(row.savedBy))?.name ?? null, byAgent: row.agent !== null,
        published: pkg?.status === "installed" && (pkg.source.sha === row.hash || (!pkg.pending?.error && pkg.pending?.source.sha === row.hash)),
      };
    }));
    return { canPublish: mayDecide(caller), runs: draftsRun(), drafts };
  },
});

/**
 * Delete one module's draft, every build of it, as `list` showed it: `draft` its latest build and when that was saved.
 * Anything saved since refuses, also a draft made anew after this one was discarded: no two builds share an id. The
 * installed module, if a person published one, stays.
 */
export const discard = mutation({
  args: { draft: v.id("moduleDrafts"), savedAt: v.number() },
  handler: async (ctx, a): Promise<{ discarded: number }> => {
    const { user } = await drafter(ctx);
    const { moduleId } = await requireDraft(ctx, user.orgId, a.draft);
    const rows = await ctx.db.query("moduleDrafts").withIndex("by_orgId_and_moduleId", (q) => q.eq("orgId", user.orgId).eq("moduleId", moduleId)).take(BUILDS_KEPT + 1);
    const latest = rows.reduce((x, y) => (y.savedAt > x.savedAt ? y : x));
    if (latest._id !== a.draft || latest.savedAt !== a.savedAt) throw new ConvexError(`${moduleId} was saved again since you looked. Look at it before you discard the draft.`);
    for (const row of rows) await removeBuild(ctx, row);
    return { discarded: rows.length };
  },
});

export async function filesOf(ctx: ActionCtx, row: Doc<"moduleDrafts">): Promise<{ manifest: string; bundle?: string }> {
  const text = async (id: Id<"_storage">) => {
    const blob = await ctx.storage.get(id);
    if (!blob) throw new ConvexError("This draft's files are gone. Save it again.");
    return blob.text();
  };
  return { manifest: await text(row.manifestStorageId), ...(row.bundleStorageId ? { bundle: await text(row.bundleStorageId) } : {}) };
}

/** What publishing a saved build would add or change now: the install screen's content, and the server code itself to read. */
export const preview = action({
  args: { draft: v.id("moduleDrafts") },
  handler: async (ctx, a): Promise<Awaited<ReturnType<typeof previewOf>> & { code: string | null }> => {
    const { row }: { row: Doc<"moduleDrafts"> } = await ctx.runQuery(internal.moduleDrafts.build, a);
    const built = await localModule(ctx, await filesOf(ctx, row), "workspace");
    return { ...await previewOf(built), code: built.code };
  },
});

/**
 * Publish a draft: a person's, after the install screen. It installs exactly the build they saw (`hash`), over exactly
 * the stored version they saw it planned against (`over`): the reads it newly asks for and the collections it drops
 * follow from those two, so any change to them asks again. storeModule holds both, and that the draft is still saved,
 * in the transaction that installs it.
 */
export const publish = action({
  args: { draft: v.id("moduleDrafts"), hash: v.string(), over: planBase, ...consentArgs },
  handler: async (ctx, a): Promise<Installed> => {
    if (!draftsRun()) throw new ConvexError(RUN_REFUSED);
    const { row }: { row: Doc<"moduleDrafts"> } = await ctx.runQuery(internal.moduleDrafts.build, { draft: a.draft });
    return storeFetched(ctx, await localModule(ctx, await filesOf(ctx, row), "workspace"), a.hash, { approveReads: a.approveReads, drop: a.drop, publishes: { draft: a.draft, over: a.over } });
  },
});

export const reserveRun = internalMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const { user } = await drafter(ctx);
    if (!(await reserveDaily(ctx, `module-draft-run:${user.orgId}`, DRAFT_RUNS_PER_DAY))) throw new ConvexError(`This workspace tried ${DRAFT_RUNS_PER_DAY} draft calls today, the most in a day.`);
    return null;
  },
});

type RunResult = { ok: true; value?: unknown; writes: unknown[] } | { ok: false; problems: string[] };
/**
 * Run one call of a draft in the module sandbox on the reads the caller supplies (D19). Nothing is read from the
 * workspace and nothing is applied: the writes the call returned are the answer.
 */
export const run = action({
  args: {
    draft: v.id("moduleDrafts"), call: v.string(), reads: v.optional(v.record(v.string(), v.any())), args: v.optional(v.record(v.string(), v.any())),
    now: v.optional(v.number()), role: v.optional(v.union(v.literal("admin"), v.literal("manager"), v.literal("rep"))),
  },
  handler: async (ctx, a): Promise<RunResult> => {
    await requireWritableAgent(ctx);
    if (!draftsRun()) throw new ConvexError(RUN_REFUSED);
    // Its isolate is the draft's own: what a trial leaves in the code's memory never reaches a published module's calls.
    const { row, orgId, userId, workspace }: { row: Doc<"moduleDrafts">; orgId: Id<"organizations">; userId: Id<"users">; workspace: { fiscalYearStartMonth: number; currency: string } }
      = await ctx.runQuery(internal.moduleDrafts.build, { draft: a.draft });
    const m = JSON.parse((await filesOf(ctx, row)).manifest) as ModuleManifest;
    const decl = Object.hasOwn(m.calls ?? {}, a.call) ? m.calls![a.call]! : null;
    if (!decl) return { ok: false, problems: [`${m.id} declares no call ${a.call}. It has: ${Object.keys(m.calls ?? {}).join(", ") || "none"}.`] };
    if (!row.bundleStorageId || decl.ai || decl.canon) return { ok: false, problems: [`${a.call} runs no code of the module's, so there is nothing to try.`] };
    const reads = a.reads ?? {}, args = a.args ?? {};
    const problems = [...readProblems(m, a.call, reads), ...valueProblems(args, decl.args ?? { type: "object", value: {} }, "args", () => true)];
    if (problems.length) return { ok: false, problems: problems.slice(0, PROBLEMS_SHOWN) };
    await ctx.runMutation(internal.moduleDrafts.reserveRun, {});
    const result = await runModuleCall(ctx, { hash: row.bundleHash!, storageId: row.bundleStorageId }, {
      isolate: `${orgId}:user:draft${row.hash.slice(0, 32)}`, call: a.call, ctx: { now: a.now ?? Date.now(), caller: { userId, role: a.role ?? "admin" }, args, workspace }, reads,
    });
    if (!result.ok) return { ok: false, problems: [`${result.error.kind}: ${result.error.message}`] };
    const wrong = outputProblems(result.value);
    if (wrong.length) return { ok: false, problems: wrong.slice(0, PROBLEMS_SHOWN) };
    const out = result.value as { value?: unknown; intents?: unknown[]; byKey?: unknown };
    return { ok: true, ...(out.value === undefined ? {} : { value: out.value }), writes: out.byKey !== undefined ? [out.byKey] : out.intents ?? [] };
  },
});
