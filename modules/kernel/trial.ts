/**
 * Trying a new version of an installed module on the workspace's own records (docs/modules.md, "Try it on your data"):
 * which calls both versions can run on the same input, the arguments to try them with, and what their results change.
 * Pure: convex/moduleTrials.ts reads, runs both bundles and asks here.
 */
import { jobArgs, jobKeyProblem, type CallOutput, type Intent } from "./calls.ts";
import { canonicalJson } from "./integrity.ts";
import { CANON_READS, machineFields, type CallDecl, type CanonRead, type JobDecl, type ModuleManifest, type Predicate, type ReadDecl } from "./manifest.ts";
import { coreOf, literalChoices, widgetOf, type FieldSpec, type RefValidator, type ValidatorJSON } from "./schema.ts";

/** The Canon reads a trial makes: answered from what Canon holds, with no provider asked, nothing stored and nothing refreshed. */
export const TRIAL_READS: ReadonlySet<CanonRead> = new Set<CanonRead>([
  "deals.byIds", "deals.closedBetween", "deals.updatedSince", "deals.forOwner", "deals.asOf", "deals.changesBetween", "deals.people", "deals.latestClosed",
  "users.all", "users.withInactive", "teams.all", "targets.forYear", "senders.byIds", "senders.forMembers", "recording.policy", "offerings.all", "audiences.all", "audiences.people",
  "companies.byIds", "people.byIds", "people.forCompanies", "facts.forRecords", "proposals.byIds", "calls.between", "calls.byIds", "calls.transcript",
  "research.signup", "research.fields", "research.runs", "research.traces", "runs.between", "runs.cli", "runs.artifact", "runs.research",
  "agents.event", "agents.turns", "agents.options", "agents.grants", "me.status",
]);

/** What an argument names: a doc of a collection, a Canon record or member, or a value a collection's field holds. */
type Names = `doc:${string}` | `field:${string}.${string}` | Exclude<RefValidator["to"], "doc">;
type Doc = { key: string; parentKey: string | null; data: Record<string, unknown> };
type Needed = { name: string; list: boolean; field: string; ref: RefValidator | null } | { name: string; choices: ReadonlyArray<string | number | boolean> };
/** Where a call's examples come from: docs of `collection`, or none for a call that takes nothing. */
export type TrialSource = { collection: string; parent?: string } | null;
export type TrialCall = { name: string; label: string; job: string | null; system: boolean; args: Needed[]; source: TrialSource };
export type Skipped = { label: string; why: string };

const own = <T,>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** Why a trial never makes one of a call's reads, or null. A job's call reads as Canon, whose reads the person's must equal, so it makes fewer. */
function readRefused(m: ModuleManifest, call: CallDecl, r: ReadDecl): string | null {
  if ("report" in r || "aggregate" in r) return "It reads figures from a report.";
  if ("tree" in r || "icpTree" in r) return "It counts companies in a territory or ICP.";
  if ("module" in r || "interface" in r) return call.system ? "It reads another module as Canon." : null;
  if ("canon" in r) return TRIAL_READS.has(r.canon) ? null : `It reads ${r.canon}, which can ask a provider, store a copy or cost credits.`;
  return call.system && own(m.collections, own(m.views, r.view)?.collection ?? "")?.companyAccess ? "It reads company records only Canon reads." : null;
}

/** The collections a call reads, with the parents, sets and docs their read scopes can depend on. */
function readClosure(m: ModuleManifest, call: CallDecl): Set<string> {
  const out = new Set<string>();
  const add = (name: string | undefined) => {
    if (!name || out.has(name) || !own(m.collections, name)) return;
    out.add(name);
    const c = m.collections[name];
    add(c.setOf?.parent);
    for (const [child, x] of Object.entries(m.collections)) if (x.setOf?.parent === name) add(child);
    for (const f of Object.values(c.schema.value)) { const t = coreOf(f.fieldType); if (t.type === "ref" && t.to === "doc") add(t.collection); }
  };
  for (const r of Object.values(call.reads)) if ("view" in r) add(own(m.views, r.view)?.collection);
  return out;
}

/** Everything that decides what a call is given: two versions that agree on it read the same for the same person. */
function inputOf(m: ModuleManifest, name: string, job: JobDecl | null): unknown {
  const call = m.calls![name];
  const reads = Object.values(call.reads);
  const canon = [...new Set(reads.flatMap((r) => ("canon" in r ? [CANON_READS[r.canon].object] : [])))];
  return {
    args: call.args ?? null, reads: call.reads, roles: call.roles, capability: call.capability ?? null, system: call.system ?? false,
    companyRead: call.companyRead ?? null, companyListRead: call.companyListRead ?? null, job: job && { key: job.key, batchBy: job.batchBy ?? 0 },
    views: reads.flatMap((r) => { const v = "view" in r ? own(m.views, r.view) : undefined; return v ? [{ v, index: v.kind === "list" && v.index !== undefined ? m.collections[v.collection].indexes[v.index] : null }] : []; }),
    collections: [...readClosure(m, call)].sort().map((c) => {
      const { key, owner, setOf, access, sharing, companyAccess, retainedEvidence } = m.collections[c];
      return { c, key, owner, setOf, access, sharing, companyAccess, retainedEvidence };
    }),
    granted: canon.map((o) => [o, [...((m.reads as Record<string, readonly string[]> | undefined)?.[o] ?? [])].sort()]), facts: canon.includes("facts") ? m.facts ?? null : null,
    uses: reads.some((r) => "module" in r) ? m.uses ?? null : null, needs: reads.some((r) => "interface" in r) ? m.needs ?? null : null,
  };
}

const refName = (t: RefValidator): Names => (t.to === "doc" ? `doc:${t.collection}` : t.to);
/** The ref an argument's name stands for, so an example can be called by it: "June 2026 · Ada". */
const refOf = (names: readonly Names[]): RefValidator | null => {
  const n = names.find((x) => !x.startsWith("field:"));
  return n === undefined ? null : n.startsWith("doc:") ? { type: "ref", to: "doc", collection: n.slice(4) } : { type: "ref", to: n as Exclude<RefValidator["to"], "doc"> };
};
function fieldNames(m: ModuleManifest, collection: string, field: string | undefined): Names[] {
  const spec = field === undefined ? undefined : own(own(m.collections, collection)?.schema.value, field);
  if (!spec) return [];
  const t = coreOf(spec.fieldType);
  return [t.type === "ref" ? refName(t) : `field:${collection}.${field}`];
}

/** What one of a call's arguments names, from its own type and from what each read matches it with. */
function namesOf(m: ModuleManifest, call: CallDecl, arg: string, type: ValidatorJSON | undefined): Names[] {
  const out: Names[] = [];
  const t = type && coreOf(type), item = t?.type === "array" ? coreOf(t.value) : t;
  if (item?.type === "ref") out.push(refName(item));
  const isArg = (x: unknown, name: string) => typeof x === "object" && x !== null && "arg" in x && x.arg === name;
  for (const r of Object.values(call.reads)) for (const [p, x] of Object.entries(("args" in r && r.args) || {})) {
    if (!isArg(x, arg)) continue;
    if ("canon" in r) {
      if (p === "ids" && (r.canon === "deals.byIds" || r.canon === "deals.people")) out.push("deals");
      if (p === "ids" && (r.canon === "companies.byIds" || r.canon === "people.forCompanies")) out.push("companies");
      if (p === "ids" && r.canon === "people.byIds") out.push("people");
      if (p === "owner" && r.canon === "deals.forOwner") out.push("users");
    }
    const v = "view" in r ? own(m.views, r.view) : undefined;
    if (!v) continue;
    if (v.kind === "one") { if (isArg(v.key, p)) out.push(`doc:${v.collection}`); continue; }
    const parent = m.collections[v.collection].setOf?.parent;
    if (parent && isArg(v.parent, p)) out.push(`doc:${parent}`);
    const index = v.index === undefined ? [] : m.collections[v.collection].indexes[v.index] ?? [];
    (v.eq ?? []).forEach((e, i) => { if (isArg(e, p)) out.push(...fieldNames(m, v.collection, index[i])); });
  }
  return [...new Set(out)];
}

/** The field of a doc of `collection` that holds what an argument names: `$key`, `$parent` or one of its own. */
function holding(m: ModuleManifest, collection: string, names: readonly Names[]): string | null {
  const c = m.collections[collection];
  if (names.includes(`doc:${collection}`)) return "$key";
  if (c.setOf && names.includes(`doc:${c.setOf.parent}`)) return "$parent";
  return Object.keys(c.schema.value).find((f) => fieldNames(m, collection, f).some((n) => names.includes(n))) ?? null;
}

/** Where examples of a call's arguments come from: one collection whose docs hold them all. */
function sourceOf(m: ModuleManifest, call: CallDecl, job: JobDecl | null): { args: Needed[]; source: TrialSource } | { missing: string[] } {
  const fields: Array<[string, ValidatorJSON | undefined]> = job ? job.key.map((k) => [k, undefined]) : Object.entries(call.args?.value ?? {}).filter(([, s]) => !s.optional).map(([k, s]) => [k, s.fieldType]);
  const chosen: Needed[] = [], wanted: Array<{ name: string; list: boolean; names: Names[]; type?: ValidatorJSON }> = [];
  for (const [name, type] of fields) {
    const names = namesOf(m, call, name, type);
    const core = type && coreOf(type), choices = core && (core.type === "boolean" ? [false, true] : literalChoices(core));
    if (!names.length && choices) chosen.push({ name, choices: choices.filter((x) => x !== null) as Array<string | number | boolean> });
    else wanted.push({ name, names, list: core?.type === "array" });
  }
  if (!wanted.length) return { args: chosen, source: null };
  // A job that writes a doc for each of its keys (a statement for a period, plan and rep): the docs are its examples.
  for (const collection of job && job.key.length > 1 ? call.writes : []) {
    const c = m.collections[collection];
    if (c.setOf || c.companyAccess || c.key === "auto" || c.key.from.length !== job!.key.length) continue;
    const from = c.key.from;
    if (wanted.every((w, i) => coreOf(c.schema.value[from[i]].fieldType).type === "string" || fieldNames(m, collection, from[i]).some((n) => w.names.includes(n))))
      return { args: wanted.map((w, i) => ({ name: w.name, list: false, field: from[i], ref: refOf([...w.names, ...fieldNames(m, collection, from[i])]) })), source: { collection } };
  }
  const read = Object.values(call.reads).flatMap((r) => ("view" in r ? [m.views[r.view].collection] : []));
  for (const collection of new Set([...call.writes, ...read, ...Object.keys(m.collections)])) {
    const c = own(m.collections, collection);
    if (!c || c.companyAccess || (c.setOf && m.collections[c.setOf.parent].setOf)) continue;
    const found = wanted.map((w) => holding(m, collection, w.names));
    if (found.some((f) => f === null)) continue;
    return { args: [...chosen, ...wanted.map((w, i) => ({ name: w.name, list: w.list, field: found[i]!, ref: refOf(w.names) }))], source: { collection, ...(c.setOf ? { parent: c.setOf.parent } : {}) } };
  }
  return { missing: wanted.filter((w) => !Object.keys(m.collections).some((c) => holding(m, c, w.names) !== null)).map((w) => w.name) };
}

/** Which calls both versions can run on the same input, and why each other one can't be tried. `migrates`: the update rewrites stored docs, and its migrations may write any of the module's. */
export function trialPlan(from: ModuleManifest, to: ModuleManifest, migrates: boolean): { calls: TrialCall[]; skipped: Skipped[] } {
  const calls: TrialCall[] = [], skipped: Skipped[] = [];
  const migrations = new Set([from, to].flatMap((m) => Object.values(m.migrations ?? {}).flatMap((l) => l.map((x) => x.call))));
  for (const name of new Set([...Object.keys(to.calls ?? {}), ...Object.keys(from.calls ?? {})])) {
    if (migrations.has(name)) continue;
    const call = own(to.calls, name), old = own(from.calls, name);
    const skip = (why: string) => { skipped.push({ label: (call ?? old)!.label, why }); };
    if (!old) { skip("It is new in this version."); continue; }
    if (!call) { skip("This version removes it."); continue; }
    const jobOf = (m: ModuleManifest) => Object.entries(m.jobs ?? {}).find(([, j]) => j.call === name) ?? null;
    const job = jobOf(to), was = jobOf(from);
    const queued = [from, to].some((m) => m.calls?.[name]?.step || Object.values(m.calls ?? {}).some((c) => c.ai?.queue?.next === name));
    const why = call.ai || old.ai ? "It asks an AI model." : call.canon || old.canon ? "It changes Canon's own records." : queued ? "It runs only after an AI step."
      : [...(to.watches ?? []), ...Object.values(to.feeds ?? {})].some((x) => x.call === name) ? "It runs when a record changes or a connector sends something."
        : call.system && !job && !Object.values(to.schedules ?? {}).some((s) => s.call === name) ? "Only Canon starts it."
          : [...Object.values(old.reads), ...Object.values(call.reads)].map((r) => readRefused(to, call, r)).find((x) => x !== null) ?? null;
    if (why) { skip(why); continue; }
    if (!same(inputOf(from, name, was?.[1] ?? null), inputOf(to, name, job?.[1] ?? null))) { skip("This version reads something else for it, so the results can't be compared."); continue; }
    if (migrates && (readClosure(to, call).size || call.writes.length)) { skip("This update rewrites the module's data first, which a trial can't do yet."); continue; }
    const found = sourceOf(from, old, was?.[1] ?? null);
    if ("missing" in found) { skip(found.missing.length ? `Canon found no example of what it needs (${found.missing.join(", ")}).` : "Canon found no record that holds all it needs."); continue; }
    calls.push({ name, label: call.label, job: was?.[0] ?? null, system: call.system === true, ...found });
  }
  return { calls, skipped };
}

/** `named`: the doc it comes from, then what its arguments name. The first Canon has a title for is what a person reads. */
export type Example = { args: Record<string, unknown>; key: string | null; doc: Ref | null; named: Ref[] };
type Ref = { ref: RefValidator; id: string };

/** Up to `max` different arguments for a call, from sampled docs of its source. A call that takes nothing has one. */
export function examplesFor(m: ModuleManifest, call: TrialCall, docs: readonly Doc[], max: number): Example[] {
  const out = new Map<string, Example>();
  const of: RefValidator | null = call.source && { type: "ref", to: "doc", collection: call.source.collection };
  const chosen = call.args.reduce((n, a) => n * ("choices" in a ? a.choices.length : 1), 1);
  for (const [i, doc] of (call.source === null ? Array.from({ length: Math.min(chosen, max) }, () => null) : docs).entries()) {
    if (out.size >= max) break;
    const args: Record<string, unknown> = {};
    const named: Ref[] = [];
    let whole = true, step = i;
    for (const a of call.args) {
      if ("choices" in a) { args[a.name] = a.choices[step % a.choices.length]; step = Math.floor(step / a.choices.length); continue; }
      const v = a.field === "$key" ? doc!.key : a.field === "$parent" ? doc!.parentKey : doc!.data[a.field];
      if (v === undefined || v === null || typeof v === "object") { whole = false; break; }
      args[a.name] = a.list ? [v] : v;
      if (a.ref && a.field !== "$key") named.push({ ref: a.ref, id: String(v) });
    }
    if (!whole) continue;
    const job = call.job === null ? null : m.jobs![call.job];
    const key = job && job.key.map((k) => String(args[k])).join("|");
    if (job && (jobKeyProblem(key!, job.key.length) || key!.split("|").includes("*"))) continue;
    const given = job ? jobArgs(job, [key!]) : args;
    const id = canonicalJson(given);
    if (!out.has(id)) out.set(id, { args: given, key, doc: doc && of && { ref: of, id: doc.key }, named });
  }
  return [...out.values()];
}

/** One side's result: its writes in order and the value it returned, or why there is none. */
export type Side = { intents: Intent[]; value?: unknown } | { failed: string };

/** A call's output as a side: a job's writes for its one key. An output of the other kind fails, as it would in a run. */
export function sideOf(call: TrialCall, returns: CallDecl["returns"], key: string | null, out: CallOutput): Side {
  if (call.job !== null) {
    if (out.intents?.length) return { failed: "It returned writes outside the key it was given." };
    if (Object.keys(out.byKey ?? {}).some((k) => k !== key)) return { failed: "It returned writes for a key it wasn't given." };
    return { intents: own(out.byKey, key!) ?? [] };
  }
  if (out.byKey) return { failed: "It returned writes by job key." };
  return { intents: out.intents ?? [], ...(returns === "value" && !call.system ? { value: out.value ?? null } : {}) };
}

/** The stored doc a write names. A `put` with no key makes a new doc, which has none. */
function target(m: ModuleManifest, it: Intent): { collection: string; key: string } | null {
  if (it.op === "patch" || it.op === "delete" || it.op === "event") return { collection: it.collection, key: it.key };
  if (it.op === "replaceSet") { const parent = own(m.collections, it.collection)?.setOf?.parent; return parent ? { collection: parent, key: it.parentKey } : null; }
  if (it.op === "transition") { const c = own(m.machines, it.machine)?.collection; return c ? { collection: c, key: it.key } : null; }
  if (it.op === "op") { const c = own(m.ops, it.name)?.collection; return c && it.key !== undefined ? { collection: c, key: it.key } : null; }
  if (it.op !== "put") return null;
  const from = own(m.collections, it.collection)?.key;
  const key = it.key ?? (from && from !== "auto" ? from.from.map((f) => String(it.data[f])).join("|") : undefined);
  return key === undefined ? null : { collection: it.collection, key };
}

/** The stored docs and sets two results need read to be compared, and how many docs each writes in all (`rows`). */
export function touchedBy(m: ModuleManifest, side: Side): { docs: Array<{ collection: string; key: string }>; sets: Array<{ collection: string; parentKey: string }>; rows: number } {
  const docs = new Map<string, { collection: string; key: string }>(), sets = new Map<string, { collection: string; parentKey: string }>();
  let rows = 0;
  for (const it of "failed" in side ? [] : side.intents) {
    rows += it.op === "replaceSet" ? it.docs.length : 1;
    const at = target(m, it);
    if (at) docs.set(`${at.collection}/${at.key}`, at);
    if (it.op === "replaceSet") sets.set(`${it.collection}/${it.parentKey}`, { collection: it.collection, parentKey: it.parentKey });
  }
  return { docs: [...docs.values()], sets: [...sets.values()], rows };
}

/**
 * The conditions a result puts on its writes, each with the doc it is on and how many writes that doc had before it.
 * A trial never judges one: Canon does that while it saves, on docs the person may not see. Two versions that ask
 * otherwise differ.
 */
function conditionsOf(m: ModuleManifest, intents: readonly Intent[]): Array<{ at: ReturnType<typeof target>; after: number; collection: string; require: Predicate }> {
  const writes = new Map<string, number>();
  return intents.flatMap((it) => {
    const at = target(m, it), id = at ? `${at.collection}/${at.key}` : "", after = writes.get(id) ?? 0;
    writes.set(id, after + 1);
    return it.require ? [{ at, after, collection: at?.collection ?? ("collection" in it ? it.collection : ""), require: it.require }] : [];
  });
}

/** What Canon holds now, as the person reads it: docs by `<collection>/<key>` (null: none they can see), and whole sets. */
export type Held = { docs: Readonly<Record<string, Record<string, unknown> | null>>; sets: Readonly<Record<string, ReadonlyArray<Record<string, unknown>> | null>> };
export type Change = { what: string; ref: RefValidator | null; id: string | null; field: string; type: FieldSpec | null; before: unknown; after: unknown };
export type Compared = { state: "same" | "differs" | "failed"; changes: Change[]; more: number; failed?: string };
export const CHANGES_SHOWN = 20;
const TO_SAVE = "What must hold to save it";
/** Stands for a value that is the moment of the run: another one each time, so its digits say nothing. */
export const RUN_TIME = "The time it runs";

type Outcome = { docs: Map<string, Record<string, unknown> | null>; made: Map<string, Array<Record<string, unknown>>>; sets: Map<string, Array<Record<string, unknown>>>; actions: Array<{ what: string; ref: RefValidator | null; id: string | null; does: unknown }> };
const ACTIONS: Partial<Record<Intent["op"], string>> = { event: "Adds to its history", dirty: "Starts background work", notify: "Notifies members", send: "Sends a message", propose: "Proposes a change to Canon's records" };

/** What a result leaves behind: each doc as it would then be, and the actions besides. */
function outcomeOf(m: ModuleManifest, intents: readonly Intent[], held: Held): Outcome {
  const out: Outcome = { docs: new Map(), made: new Map(), sets: new Map(), actions: [] };
  const push = (map: Map<string, Array<Record<string, unknown>>>, k: string, d: Record<string, unknown>) => { const l = map.get(k); if (l) l.push(d); else map.set(k, [d]); };
  for (const it of intents) {
    const at = target(m, it), id = at && `${at.collection}/${at.key}`;
    const now = id === null ? null : out.docs.has(id) ? out.docs.get(id)! : held.docs[id] ?? null;
    if (it.op === "put") {
      const c = m.collections[it.collection];
      if (id === null) { push(out.made, `${it.collection}/${it.parentKey ?? ""}`, it.data); continue; }
      if (now && it.ifAbsent) continue;
      const keeps = now && c ? [...machineFields(m, it.collection).keys(), ...(c.integrity ? [c.integrity.field] : []), ...(c.owner && it.data[c.owner] === undefined ? [c.owner] : [])].filter((f) => now[f] !== undefined) : [];
      out.docs.set(id, { ...it.data, ...Object.fromEntries(keeps.map((f) => [f, now![f]])) });
    } else if (it.op === "patch") {
      const data = { ...now, ...it.data };
      for (const f of it.unset ?? []) delete data[f];
      out.docs.set(id!, data);
    } else if (it.op === "delete") out.docs.set(id!, null);
    else if (it.op === "replaceSet") out.sets.set(`${it.collection}/${it.parentKey}`, it.docs);
    else {
      const { expect: _e, expectCount: _c, require: _r, ...does } = it;
      const decl = it.op === "transition" ? own(own(m.machines, it.machine)?.transitions, it.name) : it.op === "op" ? own(m.ops, it.name) : it.op === "send" ? own(m.templates, it.template) : undefined;
      const label = it.op === "transition" || it.op === "op" ? (decl as { label?: string } | undefined)?.label ?? it.name : ACTIONS[it.op]!;
      out.actions.push({ what: label, ref: at && { type: "ref", to: "doc", collection: at.collection }, id: at && at.key, does: decl === undefined ? does : { ...does, rule: decl } });
    }
  }
  return out;
}

/** A field's or collection's name as a person reads it: "Net commission". */
export const words = (name: string) => name.replace(/Id$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()).toLowerCase().replace(/^./, (c) => c.toUpperCase());
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const absent = (x: unknown) => x === undefined || x === null;

/** The fields two values differ in, each at the deepest place both still have the same shape. */
function leaves(a: unknown, b: unknown, spec: FieldSpec | null, path: string[], out: (field: string, type: FieldSpec | null, a: unknown, b: unknown) => void): void {
  if (same(a, b)) return;
  const core = spec && coreOf(spec.fieldType);
  if ((isRecord(a) || absent(a)) && (isRecord(b) || absent(b)) && path.length < 6 && !(absent(a) && absent(b)) && (path.length === 0 || (isRecord(a) && isRecord(b)))) {
    for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
      const child = core?.type === "object" ? own(core.value, k) ?? null : null;
      leaves((a as Record<string, unknown> | null)?.[k], (b as Record<string, unknown> | null)?.[k], child, [...path, child?.label ?? words(k)], out);
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b) && path.length < 6 && [...a, ...b].some(isRecord)) {
    const child: FieldSpec | null = core?.type === "array" ? { fieldType: core.value, optional: false } : null;
    for (let i = 0; i < Math.max(a.length, b.length); i++) leaves(a[i], b[i], child, [...path, String(i + 1)], out);
    return;
  }
  out(path.join(" › "), spec, a, b);
}

/** What one list has that the other hasn't, however often and in any order. */
function unmatched<T>(a: readonly T[], b: readonly T[]): [T[], T[]] {
  const left = new Map<string, T[]>();
  for (const x of a) { const k = canonicalJson(x), l = left.get(k); if (l) l.push(x); else left.set(k, [x]); }
  const right: T[] = [];
  for (const x of b) { const hit = left.get(canonicalJson(x)); if (hit?.length) hit.pop(); else right.push(x); }
  return [[...left.values()].flat(), right];
}

/** What differs between the installed version's result and the new one's, on one example. `held` covers `touchedBy` of both. */
export function compareSides(from: ModuleManifest, to: ModuleManifest, a: Side, b: Side, held: Held, now: number): Compared {
  if ("failed" in a && "failed" in b) return { state: "failed", changes: [], more: 0, failed: b.failed };
  if ("failed" in a || "failed" in b) {
    const says = (s: Side) => ("failed" in s ? s.failed : "Runs");
    return { state: "differs", changes: [{ what: "", ref: null, id: null, field: "Result", type: null, before: says(a), after: says(b) }], more: 0 };
  }
  const x = outcomeOf(from, a.intents, held), y = outcomeOf(to, b.intents, held);
  const changes: Change[] = [];
  const add = (c: Change) => { changes.push(c); };
  const docSpec = (collection: string): FieldSpec | null => { const c = own(to.collections, collection) ?? own(from.collections, collection); return c ? { fieldType: c.schema, optional: false } : null; };
  const ref = (collection: string): RefValidator => ({ type: "ref", to: "doc", collection });
  const split = (id: string): [string, string] => [id.slice(0, id.indexOf("/")), id.slice(id.indexOf("/") + 1)];
  for (const id of new Set([...x.docs.keys(), ...y.docs.keys()])) {
    const [collection, key] = split(id), base = held.docs[id] ?? null;
    const before = x.docs.has(id) ? x.docs.get(id)! : base, after = y.docs.has(id) ? y.docs.get(id)! : base;
    if ((before === null) !== (after === null)) { add({ what: words(collection), ref: ref(collection), id: key, field: "", type: null, before: before ? "Kept" : "None", after: after ? "Kept" : "None" }); }
    leaves(before, after, docSpec(collection), [], (field, type, l, r) => add({ what: words(collection), ref: ref(collection), id: key, field, type, before: l, after: r }));
  }
  const rows = (id: string, l: ReadonlyArray<Record<string, unknown>>, r: ReadonlyArray<Record<string, unknown>>, rewrites?: "from" | "to") => {
    // Rows only one version writes again may carry the time they were made: said once, so the rows still match by the rest.
    const stamps = new Set((rewrites === "from" ? l : rewrites === "to" ? r : []).flatMap((d) => Object.keys(d).filter((f) => d[f] === now)));
    const bare = (docs: typeof l) => (stamps.size ? docs.map((d) => Object.fromEntries(Object.entries(d).filter(([f]) => !stamps.has(f)))) : docs);
    const [collection] = split(id), [gone, come] = unmatched(bare(l), bare(r));
    for (let i = 0; i < Math.max(gone.length, come.length); i++) {
      const one = Math.max(gone.length, come.length) === 1 ? words(collection) : `${words(collection)} ${i + 1}`;
      if (!gone[i] || !come[i]) add({ what: one, ref: null, id: null, field: "", type: null, before: gone[i] ? "Has it" : "None", after: come[i] ? "Has it" : "None" });
      leaves(gone[i], come[i], docSpec(collection), [], (field, type, before, after) => add({ what: one, ref: null, id: null, field, type, before, after }));
    }
    for (const f of stamps) add({ what: words(collection), ref: null, id: null, field: own(own(to.collections, collection)?.schema.value, f)?.label ?? words(f), type: null, before: rewrites === "from" ? now : "As it was", after: rewrites === "to" ? now : "As it was" });
  };
  for (const id of new Set([...x.made.keys(), ...y.made.keys()])) rows(id, x.made.get(id) ?? [], y.made.get(id) ?? []);
  for (const id of new Set([...x.sets.keys(), ...y.sets.keys()])) {
    const stored = held.sets[id], l = x.sets.get(id) ?? stored, r = y.sets.get(id) ?? stored;
    if (l && r) rows(id, l, r, x.sets.has(id) && y.sets.has(id) ? undefined : x.sets.has(id) ? "from" : "to");
    else add({ what: words(split(id)[0]), ref: null, id: null, field: "", type: null, before: l ? `Rewrites ${l.length}` : "Leaves them", after: r ? `Rewrites ${r.length}` : "Leaves them" });
  }
  const [gone, come] = unmatched(x.actions, y.actions);
  for (let i = 0; i < Math.max(gone.length, come.length); i++) {
    const l = gone[i], r = come[i], at = (r ?? l)!;
    if (l && r && l.what === r.what && l.id === r.id) {
      const n = changes.length;
      const [{ rule: lr, ...ld }, { rule: rr, ...rd }] = [l.does, r.does] as Array<Record<string, unknown>>;
      leaves(ld, rd, null, [], (field, type, before, after) => add({ what: at.what, ref: at.ref, id: at.id, field, type, before, after }));
      if (!same(lr, rr) || changes.length === n) add({ what: at.what, ref: at.ref, id: at.id, field: "What it does", type: null, before: "As installed", after: "As this version defines it" });
    } else for (const [does, before] of [[l, true], [r, false]] as const) if (does) add({ what: does.what, ref: does.ref, id: does.id, field: "", type: null, before: before ? "Does it" : "Doesn't", after: before ? "Doesn't" : "Does it" });
  }
  if (!gone.length && !come.length && !same(x.actions.filter((q) => q.what !== ACTIONS.dirty), y.actions.filter((q) => q.what !== ACTIONS.dirty))) add({ what: "Its steps", ref: null, id: null, field: "Order", type: null, before: "As installed", after: "Another order" });
  const [dropped, asked] = unmatched(conditionsOf(from, a.intents), conditionsOf(to, b.intents));
  for (const [on, collection] of new Map([...dropped, ...asked].map((c) => [c.at && `${c.at.collection}/${c.at.key}`, c.collection]))) {
    const at = on === null ? null : split(on);
    add({ what: words(collection), ref: at && ref(at[0]), id: at && at[1], field: TO_SAVE, type: null, before: "As installed", after: "As this version asks" });
  }
  leaves(a.value, b.value, null, [], (field, type, before, after) => add({ what: "Answer", ref: null, id: null, field, type, before, after }));
  // What the module gives a name of its own first ("Net commission"), then the fields it keeps for itself, then when it ran.
  const rank = (c: Change) => (c.before === now || c.after === now ? 2 : Number((c.type !== null && !c.type.label) || c.what === ACTIONS.dirty || c.field === TO_SAVE));
  changes.sort((p, q) => rank(p) - rank(q));
  const timed = (v: unknown) => (v === now ? RUN_TIME : v);
  return { state: changes.length ? "differs" : "same", changes: changes.slice(0, CHANGES_SHOWN).map((c) => ({ ...c, before: timed(c.before), after: timed(c.after) })), more: Math.max(0, changes.length - CHANGES_SHOWN) };
}

/** The refs a change's values name, which a page shows by name. */
export function refsOf(c: Change): Array<{ ref: RefValidator; id: string }> {
  const t = c.type && coreOf(c.type.fieldType), ref = t?.type === "array" ? coreOf(t.value) : t;
  const ids = ref?.type === "ref" ? [c.before, c.after].flat().filter((x): x is string => typeof x === "string") : [];
  return [...(c.ref && c.id !== null ? [{ ref: c.ref, id: c.id }] : []), ...ids.map((id) => ({ ref: ref as RefValidator, id }))];
}

/** How a changed value is formatted (text.ts formatValue). */
export function formatOf(type: FieldSpec | null): string | undefined {
  const w = type && widgetOf(type);
  return w === "user" || w === "ref" || w === "money" || w === "percent" || w === "date" || w === "time" || w === "number" || w === "file" ? w : undefined;
}
