/**
 * Try a new version of an installed module on the workspace's own records before publishing it (docs/modules.md, "Try
 * it on your data"): both versions run on the same input, nothing they return is applied, and the person who asked
 * sees what differs. What can be tried and what counts as different is modules/kernel/trial.ts's.
 */
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { callerOf, mayDecide } from "./lib/recipeCaller";
import type { Admit, ModuleScope } from "./lib/modules/scope";
import { admitRecords, admitV, draftsRun, fetchModule, localModule, previewOf, readPlanned, scopeOrRefuse, written } from "./modules";
import { filesOf, RUN_REFUSED } from "./moduleDrafts";
import { refKey, type Snapshot } from "./lib/modules/scope";
import { isMissingBundle, runModuleCall } from "./lib/recipeRuntime";
import { isSuperseded, moduleErrorMessage, superseded } from "./lib/modules/revision";
import { reserveDaily } from "./lib/spendLimits";
import { workspaceMembers } from "./permissions";
import { outputProblems, type CallOutput } from "../modules/kernel/calls.ts";
import { canonicalJson } from "../modules/kernel/integrity.ts";
import type { ModuleManifest } from "../modules/kernel/manifest.ts";
import { coreOf, type RefValidator } from "../modules/kernel/schema.ts";
import { formatValue, moneyDecimals } from "../modules/kernel/text.ts";
import { touchedBy, compareSides, examplesFor, formatOf, refsOf, RUN_TIME, sideOf, trialPlan, words, type Change, type Compared, type Example, type Held, type Side, type Skipped, type TrialCall, type TrialSource } from "../modules/kernel/trial.ts";

export const TRIALS_PER_DAY = 30;
const EXAMPLES_PER_CALL = 20;
const EXAMPLES_PER_TRIAL = 200;
const TRIAL_MS = 60_000;
const PARALLEL = 4;
const SAMPLED_DOCS = 100;
const SAMPLED_PARENTS = 10;
const TEXT_SHOWN = 300;
/** The most stored docs one result may touch, docs it may write in all and sets it may replace, and still be compared, and the most names looked up for an answer. */
const DOCS_COMPARED = 200;
const ROWS_COMPARED = 1000;
const SETS_COMPARED = 10;
const NAMES_LOOKED_UP = 500;
const CHANGED = "The installed version changed while you were looking. Open this again to try the new version.";
const SWITCHED = "Your workspace, your role or whom you view as changed while it ran. Try it again.";

type Shown = { what: string; name: string | null; field: string; before: string; after: string };
type CallTried = {
  label: string; tried: number; differ: number;
  /** What its examples are ("statements"), or null for one that takes nothing. */
  noun: string | null;
  /** Examples neither version could run on, or whose records the person can't all see: never counted as tried. */
  untried: Array<{ why: string; count: number }>;
  examples: Array<{ name: string | null; changes: Shown[]; more: number }>;
};
export type Trial = { from: string; to: string; calls: CallTried[]; skipped: Skipped[]; stopped: "time" | "limit" | null };

/** Admit one trial: a person who decides on modules, on the version they saw, outside "view as", within the day's trials. */
export const begin = internalMutation({
  args: { module: v.string(), epoch: v.number() },
  handler: async (ctx, a): Promise<Id<"organizations">> => {
    const caller = await callerOf(ctx);
    if (!caller || !mayDecide(caller)) throw new ConvexError("Only an admin or manager tries a new version.");
    const { orgId } = await scopeOrRefuse(ctx, a.module, undefined, undefined, a.epoch);
    if (!(await reserveDaily(ctx, `module-trial:${orgId}`, TRIALS_PER_DAY))) throw new ConvexError(`This workspace tried ${TRIALS_PER_DAY} versions on its data today, the most in a day.`);
    return orgId;
  },
});

const at = { module: v.string(), epoch: v.number(), orgId: v.id("organizations") };
type At = { module: string; epoch: number; orgId: Id<"organizations"> };

/**
 * The scope each query of a trial reads through: the person's own, while they are still who began it. They can switch
 * workspace, lose the role or start a "view as" while it runs, and another workspace can have the module at the same epoch.
 */
async function trialScope(ctx: QueryCtx, a: At, admit?: Admit, callData = false): Promise<ModuleScope> {
  const caller = await callerOf(ctx);
  if (!caller || !mayDecide(caller) || caller.user.orgId !== a.orgId) throw superseded(SWITCHED);
  const scope = await scopeOrRefuse(ctx, a.module, undefined, undefined, a.epoch, admit, callData);
  if (scope.orgId !== a.orgId || scope.preview !== null) throw superseded(SWITCHED);
  return scope;
}

type Sampled = { key: string; parentKey: string | null; data: Record<string, unknown> };

/** One page of the docs the person reads, with the fields a trial's examples are made of. Convex runs one such page a query. */
export const sample = internalQuery({
  args: { ...at, collection: v.string(), parent: v.optional(v.string()), limit: v.number(), fields: v.array(v.string()) },
  handler: async (ctx, a): Promise<Sampled[]> => {
    const scope = await trialScope(ctx, a);
    const { docs } = await scope.page(a.collection, { ...(a.parent === undefined ? {} : { parent: a.parent }), limit: a.limit });
    return docs.map((d) => ({ key: d.key, parentKey: d.parentKey, data: Object.fromEntries(a.fields.filter((f) => d.data[f] !== undefined).map((f) => [f, d.data[f]])) }));
  },
});

/**
 * One example's read plan. A person's call reads as them. A call only Canon runs reads as Canon, beside what the person
 * reads of the same plan, in this one query so both see the same moment. Either is null when it can't be read: why Canon
 * couldn't may name a record the person can't see, so it is never said.
 */
export const plan = internalQuery({
  args: { ...at, call: v.string(), args: v.record(v.string(), v.any()), admit: admitV },
  handler: async (ctx, a): Promise<{ run: Snapshot | null; mine: Snapshot | null }> => {
    const asCanon = (await trialScope(ctx, a)).manifest.calls?.[a.call]?.system === true;
    const scope = await trialScope(ctx, a, a.admit, !asCanon);
    if (!asCanon) { const run = await written(scope, scope.snapshot(a.call, a.args)); return { run, mine: run }; }
    const unread = (e: unknown) => { if (e instanceof ConvexError) return null; throw e; };
    const mine = await scope.trialReads(a.call, a.args).catch(unread);
    const run = mine && await (await scopeOrRefuse(ctx, a.module, scope.orgId, undefined, a.epoch)).snapshot(a.call, a.args, true).catch(unread);
    return written(scope, Promise.resolve({ run, mine }));
  },
});

/** Stored docs as the person sees them, in the order asked: a key can hold what Convex takes in no field name. */
export const held = internalQuery({
  args: { ...at, docs: v.array(v.object({ collection: v.string(), key: v.string() })) },
  handler: async (ctx, a): Promise<Array<Record<string, unknown> | null>> => (await trialScope(ctx, a)).trialDocs(a.docs),
});

export const heldSet = internalQuery({
  args: { ...at, collection: v.string(), parentKey: v.string() },
  handler: async (ctx, a): Promise<Held["sets"][string]> => (await trialScope(ctx, a)).trialSet(a.collection, a.parentKey),
});

/** What the person sees each ref named as, and how the workspace writes money. */
export const names = internalQuery({
  args: { ...at, refs: v.array(v.object({ ref: v.any(), id: v.string() })) },
  handler: async (ctx, a) => {
    const scope = await trialScope(ctx, a);
    const org = await ctx.db.get(scope.orgId);
    return {
      refs: Object.entries(await scope.refLabels(a.refs as Array<{ ref: RefValidator; id: string }>)),
      members: Object.fromEntries((await workspaceMembers(ctx, scope.orgId)).map((u) => [u.id as string, u.name])),
      currency: org?.defaultCurrency ?? "USD", decimals: moneyDecimals(org?.currencyDecimals),
    };
  },
});

/** One slow or oversized read (Convex stops a query after a second) costs its own call, not the whole trial. */
const unfinished = (call: TrialCall, e: unknown): { state: "untried"; why: string; halt: true } => {
  if (e instanceof ConvexError) throw e;
  console.error(`module trial: ${call.name}`, e);
  return { state: "untried", why: "Canon couldn't read what it needs in time.", halt: true };
};

type Code = { from: ModuleManifest; to: ModuleManifest; toCode: { hash: string; code: () => Promise<string> }; isolates: [string, string] };
type Ran = { state: "untried"; why: string; halt?: true } | (Compared & { halt?: true });

/** Run one example through both versions. Only the reads differ from a real run: nothing after the code runs. */
async function runExample(ctx: ActionCtx, where: At, code: Code, call: TrialCall, ex: Example): Promise<Ran> {
  let snap: Snapshot;
  try {
    const read: { run: Snapshot | null; mine: Snapshot | null } = await admitRecords(ctx, (admit) => ctx.runQuery(internal.moduleTrials.plan, { ...where, call: call.name, args: ex.args, admit }));
    const unseen = { state: "untried" as const, why: "It reads records you can't see, so the result would not be the real one." };
    if (!read.mine || !read.run) return unseen;
    snap = read.run;
    await readPlanned(ctx, read.mine, read.mine.reads);
    if (call.system) {
      try { await readPlanned(ctx, snap, snap.reads, where.orgId); }
      catch (e) { if (isSuperseded(e) || !(e instanceof ConvexError)) throw e; return unseen; }
      if (canonicalJson(snap.reads) !== canonicalJson(read.mine.reads)) return unseen;
      snap = { ...snap, reads: read.mine.reads };
    } else snap = read.mine;
  } catch (e) {
    if (isSuperseded(e) || !(e instanceof ConvexError)) throw e;
    return { state: "untried", why: moduleErrorMessage(e) };
  }
  const now = Date.now();
  let halt = false;
  const side = async (m: ModuleManifest, bundle: Parameters<typeof runModuleCall>[1], isolate: string): Promise<Side> => {
    const result = await runModuleCall(ctx, bundle, { isolate, call: call.name, ctx: { now, caller: snap.caller, args: ex.args, workspace: snap.workspace }, reads: snap.reads });
    if (!result.ok) {
      halt ||= result.error.kind !== "threw";
      return { failed: result.error.kind === "threw" ? `Refuses: ${result.error.message}` : `Fails in its code (${result.error.kind}): ${result.error.message}` };
    }
    const problems = outputProblems(result.value);
    return problems.length ? { failed: `Returns writes Canon can't apply: ${problems[0]}` } : sideOf(call, m.calls![call.name].returns, ex.key, result.value as CallOutput);
  };
  let a: Side, b: Side;
  try { [a, b] = await Promise.all([side(code.from, snap.bundle!, code.isolates[0]), side(code.to, code.toCode, code.isolates[1])]); }
  catch (e) {
    if (isMissingBundle(e)) throw new ConvexError(CHANGED);
    if (!(e instanceof ConvexError)) throw e;
    return { state: "untried", why: moduleErrorMessage(e), halt: true };
  }
  const touched = [touchedBy(code.from, a), touchedBy(code.to, b)];
  const docs = [...new Map(touched.flatMap((n) => n.docs).map((d) => [`${d.collection}/${d.key}`, d]))];
  const sets = [...new Map(touched.flatMap((n) => n.sets).map((s) => [`${s.collection}/${s.parentKey}`, s]))];
  if (docs.length > DOCS_COMPARED || sets.length > SETS_COMPARED || touched.some((n) => n.rows > ROWS_COMPARED)) return { state: "untried", why: "It writes more records at once than a trial compares." };
  let base: Held;
  try {
    const [stored, ...rows]: [Array<Record<string, unknown> | null>, ...Array<Held["sets"][string]>] = await Promise.all([
      docs.length ? ctx.runQuery(internal.moduleTrials.held, { ...where, docs: docs.map(([, d]) => d) }) : [],
      ...sets.map(([, s]) => ctx.runQuery(internal.moduleTrials.heldSet, { ...where, ...s }))]);
    base = { docs: Object.fromEntries(docs.map(([id], i) => [id, stored[i]])), sets: Object.fromEntries(sets.map(([id], i) => [id, rows[i]])) };
  } catch (e) {
    if (isSuperseded(e) || !(e instanceof ConvexError)) throw e;
    return { state: "untried", why: "Canon couldn't look up the records it writes." };
  }
  return { ...compareSides(code.from, code.to, a, b, base, now), ...(halt ? { halt } : {}) };
}

/** What the person sees a ref called, or null: a doc with no title is labelled with a key, its own or another doc's, which says nothing. */
const titled = (n: Names, ref: RefValidator, id: string) => { const t = n.members[id] ?? n.refs[refKey(ref, id)]; return t && !n.keys.has(t) ? t : null; };
type Names = { keys: Set<string>; refs: Record<string, string>; members: Record<string, string>; currency: string; decimals: ReturnType<typeof moneyDecimals> };
function shown(c: Change, n: Names, timeZone: string | undefined): Shown {
  const core = c.type && coreOf(c.type.fieldType), item = core?.type === "array" ? coreOf(core.value) : core;
  const format = formatOf(c.type);
  const one = (x: unknown): string => {
    if (x === RUN_TIME) return RUN_TIME;
    if (item?.type === "ref") return titled(n, item, String(x)) ?? "A record not named here";
    if (item?.type === "union" && item.labels?.[String(x)]) return item.labels[String(x)];
    return typeof x === "object" && x !== null ? JSON.stringify(x) : formatValue(x, format, { members: new Map(Object.entries(n.members)), currency: n.currency, decimals: n.decimals, timeZone });
  };
  const text = (x: unknown) => {
    const t = x === undefined || x === null || x === "" ? "Empty" : Array.isArray(x) ? (x.length ? x.map(one).join(", ") : "Empty") : one(x);
    return t.length > TEXT_SHOWN ? `${t.slice(0, TEXT_SHOWN)}…` : t;
  };
  return { what: c.what, name: c.ref && c.id !== null ? titled(n, c.ref, c.id) : null, field: c.field, before: text(c.before), after: text(c.after) };
}

/**
 * Try the version an install screen shows (`hash`) over the installed one it was planned against (`epoch`). A person's,
 * as publishing is (D20): the answer is the workspace's records computed by code nobody has approved yet, and it goes to
 * them alone.
 */
export const run = action({
  args: { of: v.union(v.object({ draft: v.id("moduleDrafts") }), v.object({ source: v.string(), sha: v.string() })), hash: v.string(), epoch: v.number(), timeZone: v.optional(v.string()) },
  handler: async (ctx, a): Promise<Trial> => {
    try { return await tryOut(ctx, a); }
    catch (e) { throw isSuperseded(e) ? new ConvexError(moduleErrorMessage(e) === SWITCHED ? SWITCHED : CHANGED) : e; }
  },
});

async function tryOut(ctx: ActionCtx, a: { of: { draft: Id<"moduleDrafts"> } | { source: string; sha: string }; hash: string; epoch: number; timeZone?: string }): Promise<Trial> {
  let fetched: Awaited<ReturnType<typeof fetchModule>>;
  if ("draft" in a.of) {
    if (!draftsRun()) throw new ConvexError(RUN_REFUSED);
    const { row }: { row: Doc<"moduleDrafts"> } = await ctx.runQuery(internal.moduleDrafts.build, { draft: a.of.draft });
    fetched = await localModule(ctx, await filesOf(ctx, row), "workspace");
  } else fetched = await fetchModule(ctx, a.of.source, a.of.sha);
  const preview = await previewOf(fetched);
  const { checked: { manifest: to }, code, codeHash } = fetched;
  if (preview.manifestHash !== a.hash) throw new ConvexError("This version changed since you looked. Open it again to try it.");
  const installed = fetched.state.installed.find((p) => p.moduleId === to.id);
  if (!installed || installed.epoch !== a.epoch || !preview.installed?.sameSource) throw new ConvexError(CHANGED);
  if (installed.upgrading) throw new ConvexError(`${to.title} is updating to v${installed.upgrading}. Try this version when that is done.`);
  if (code === null || codeHash === null) throw new ConvexError("This version has no code of its own to try.");
  const from = JSON.parse(installed.manifest) as ModuleManifest;
  const done = { from: installed.version, to: to.version };
  const orgId: Id<"organizations"> = await ctx.runMutation(internal.moduleTrials.begin, { module: to.id, epoch: a.epoch });

  const where: At = { module: to.id, epoch: a.epoch, orgId };
  const deadline = Date.now() + TRIAL_MS;
  const { calls, skipped } = trialPlan(from, to, (preview.upgrade?.migrated ?? []).length > 0);
  // Each side has an isolate no other call, person, trial or draft_run shares, so what the code leaves in memory reaches nobody.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const versions: Code = { from, to, toCode: { hash: codeHash, code: async () => code }, isolates: [`${orgId}:user:trial${nonce}a`, `${orgId}:user:trial${nonce}b`] };

  const page = (collection: string, fields: string[], limit: number, parent?: string): Promise<Sampled[]> => ctx.runQuery(internal.moduleTrials.sample, { ...where, collection, fields, limit, parent });
  const sampleOf = async ({ collection, parent }: NonNullable<TrialSource>, fields: string[]) => {
    if (parent === undefined) return page(collection, fields, SAMPLED_DOCS);
    const parents = await page(parent, [], SAMPLED_PARENTS);
    return (await Promise.all(parents.map((d) => page(collection, fields, SAMPLED_DOCS / SAMPLED_PARENTS, d.key)))).flat();
  };
  const sampled = new Map<string, Promise<Sampled[]>>();
  const tries = await Promise.all(calls.map(async (call) => {
    const fields = call.args.flatMap((x) => ("field" in x && !x.field.startsWith("$") ? [x.field] : [])).sort();
    const id = canonicalJson([call.source, fields]);
    if (call.source !== null && !sampled.has(id)) sampled.set(id, sampleOf(call.source, fields));
    try { return { call, examples: examplesFor(from, call, call.source === null ? [] : await sampled.get(id)!, EXAMPLES_PER_CALL), refused: null }; }
    catch (e) { if (isSuperseded(e)) throw e; return { call, examples: [], refused: e instanceof ConvexError ? moduleErrorMessage(e) : unfinished(call, e).why }; }
  }));
  // The first example of every call, then the second: a call with many can't use up the trial.
  const queue = Array.from({ length: EXAMPLES_PER_CALL }, (_, i) => tries.flatMap((t) => (t.examples[i] ? [{ call: t.call, ex: t.examples[i] }] : []))).flat();
  const over = queue.length > EXAMPLES_PER_TRIAL;
  const halted = new Set<string>();
  const results: Array<{ call: TrialCall; ex: Example; ran: Ran }> = [];
  const todo = queue.slice(0, EXAMPLES_PER_TRIAL);
  let late = false, timer: ReturnType<typeof setTimeout> | undefined;
  const working = Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let next = todo.shift(); next; next = todo.shift()) {
      if (Date.now() > deadline) { late = true; return; }
      if (halted.has(next.call.name)) continue;
      const ran = await runExample(ctx, where, versions, next.call, next.ex).catch((e: unknown) => unfinished(next!.call, e));
      if (late) return;
      if (ran.halt) halted.add(next.call.name);
      results.push({ ...next, ran });
    }
  }));
  // An example still running when the time is up is not waited for: it counts as not reached.
  await Promise.race([working, new Promise<void>((done) => { timer = setTimeout(() => { late = true; done(); }, Math.max(0, deadline - Date.now())); })]).finally(() => clearTimeout(timer));
  if (late) working.catch(() => {});

  const differing = results.flatMap((r) => (r.ran.state === "differs" ? [{ ...r, ran: r.ran }] : []));
  const ofExample = (ex: Example) => [...(ex.doc ? [ex.doc] : []), ...ex.named];
  // What the examples are called comes first: with too many to look up, a value goes unnamed before an example does.
  const refs = new Map([...differing.flatMap((r) => ofExample(r.ex)), ...differing.flatMap((r) => r.ran.changes.flatMap(refsOf))].map((r) => [refKey(r.ref, r.id), r]));
  const found = await ctx.runQuery(internal.moduleTrials.names, { ...where, refs: [...refs.values()].slice(0, NAMES_LOOKED_UP) });
  const named: Names = { ...found, keys: new Set([...refs.values()].map((r) => r.id)), refs: Object.fromEntries(found.refs) };
  // A doc whose module gives it no title is called by what it was made for: "June 2026 · Ada".
  const nameOf = (ex: Example) => (ex.doc && titled(named, ex.doc.ref, ex.doc.id)) ?? (ex.named.map((r) => titled(named, r.ref, r.id)).filter((x) => x !== null).join(" · ") || null);
  return {
    ...done, stopped: late ? "time" : over ? "limit" : null, skipped,
    calls: tries.map(({ call, examples, refused }) => {
      const mine = results.filter((r) => r.call === call);
      const untried = new Map<string, number>();
      for (const { ran } of mine) {
        const why = ran.state === "untried" ? ran.why : ran.state === "failed" ? `Neither version ran. ${ran.failed}` : null;
        if (why) untried.set(why, (untried.get(why) ?? 0) + 1);
      }
      const unreached = examples.length - mine.length;
      if (unreached) untried.set(halted.has(call.name) ? "It didn't finish on an earlier example, so Canon stopped trying it." : "Not reached before the trial stopped.", unreached);
      if (refused) untried.set(refused, 1);
      else if (!examples.length) untried.set("There is nothing in your data to try it on yet.", 1);
      return {
        label: call.label, noun: call.source && words(call.source.collection).toLowerCase(), tried: mine.filter((r) => r.ran.state === "same" || r.ran.state === "differs").length, differ: mine.filter((r) => r.ran.state === "differs").length,
        untried: [...untried].map(([why, count]) => ({ why, count })),
        examples: differing.filter((r) => r.call === call).map(({ ex, ran }) => ({ name: nameOf(ex), changes: ran.changes.map((c) => shown(c, named, a.timeZone)), more: ran.more })),
      };
    }),
  };
}
