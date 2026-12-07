import { aggregateTheses, triggerClass, verifiedMethods } from "./learning.ts";
import { deriveWatches, lifecycle, watchInputs, diffWatches, expired, type Watch } from "./watches.ts";
import type { AdsResult } from "../../kernel/ads.ts";
import type { CallContext, CallFunctions, Intent, ReadDoc } from "../../kernel/calls.ts";
import { gateEvidence, checkOpener, personGrade, type Evidence, type Page, type Strength } from "./gates.ts";

import { BUILTINS, methodInput, researchPlan, type PlannedMethod } from "./methods.ts";
const seed = (docs: ReadDoc[]): Intent[] => BUILTINS.filter(m => !docs.some(d => d.key === m.key)).map(({key,...data}) => ({ op: "put", collection: "methods", key, data: { ...data, paramsText: data.params.join("; ") }, ifAbsent: true }));
const displayMethod = (raw: Record<string, unknown>) => { const method = methodInput(raw); return { ...method, paramsText: method.params.join("; ") }; };
const docs = (value: unknown) => (value ?? []) as ReadDoc[];
const nextStage = (plan: PlannedMethod[], after = "") => {
  const sources = ["web.search", "jobs", "ads.library"];
  const next = sources.find((s,i) => i > sources.indexOf(after) && plan.some(m => m.source === s && !m.skipped));
  return next === "web.search" ? "readWeb" : next === "jobs" ? "readJobs" : next === "ads.library" ? "readAds" : "start";
};
const owned = (ctx: CallContext, value: unknown): ReadDoc => {
  const doc = value as ReadDoc | null;
  if (!doc || doc.owner !== ctx.caller.userId) throw new Error("This thesis belongs to another member or no longer exists.");
  return doc;
};
const visibleCompany = (reads: Record<string, unknown>, key: string) => {
  if (!(reads.company as Array<{ id: string }> ?? []).some(c => c.id === key)) throw new Error("You cannot see this company.");
};
const expect = (collection: string, key: string, doc: ReadDoc | null) => ({ collection, key, version: doc?.version ?? null });

export const calls: CallFunctions = {
  learningContext(_ctx, reads) {
    const companies = reads.learningCompanies as Array<{ id: string; name?: string }> ?? [];
    const result = aggregateTheses([...docs(reads.learningHistory), ...docs(reads.learningCurrent)], companies.map(c => c.id));
    return { value: { workspaceHistory: result.groups.filter(g => g.rate !== null && g.confirmed > 0 && !g.label.startsWith("unclassified")).slice(0, 10).map(g => ({ ...g, context: "This workspace's history, visible companies only; evidence contribution, not causation." })) } };
  },
  learning(ctx, reads) {
    const companies = reads.learningCompanies as Array<{ id: string; name?: string }> ?? [];
    const result = aggregateTheses([...docs(reads.learningHistory), ...docs(reads.learningCurrent)], companies.map(c => c.id));
    const selected = result.members.get(String(ctx.args.group ?? "")) ?? [];
    return { value: {
      groups: result.groups.map(g => {
        const parts = g.parts;
        const label = g.kind === "method" ? docs(reads.methods).find(m => m.key === parts[0])?.data.label : (Array.isArray(reads.icps) ? docs(reads.icps).find(i => i.key === parts[1])?.data.name : null);
        return { ...g, label: label ? g.kind === "method" ? String(label) : `${parts[0]} × ${label}` : g.label };
      }),
      methods: docs(reads.methods).map(m => ({ key: m.key, ...m.data, rateText: result.groups.find(g => g.kind === "method" && g.label === m.key)?.rateText ?? "No attributed evidence yet" })),
      summary: `${result.versions} visible versions. ${result.unknownMethods} versions have unknown method attribution.`,
      theses: selected.map(d => ({ companyId: d.data.companyId, companyName: companies.find(c => c.id === d.data.companyId)?.name ?? "Unnamed company", version: d.data.version, status: d.data.status, trigger: d.data.trigger, note: (d.data.grade as { note?: string } | undefined)?.note ?? "Ungraded" })),
    } };
  },
  writeThesis(ctx, reads) {
    const company = (reads.company as Array<{ id: string; name?: string; domain?: string; icpIds?: string[] | null }>)[0];
    if (!company?.name || !company.domain) throw new Error("A visible company name and domain are required.");
    const current = reads.current as ReadDoc | null, run = reads.run as ReadDoc | null;

    if (run) { if (["researching", "readingWeb", "readingJobs", "readingAds"].includes(String(run.data.state))) throw new Error("Research is already running."); }
    const signup = (reads.signup as Array<{ sells?: string[]; domain?: string }>)[0];
    const offer = String(ctx.args.offer || signup?.sells?.join("\n") || "").trim().slice(0, 2000);
    const productName = ctx.args.offer ? offer.split(":")[0].trim() : (signup?.domain ?? "").replace(/^www\./, "").split(".")[0];
    if (ctx.args.offer && (!offer.includes(":") || !productName)) throw new Error("Use Product: the problem it solves so the opener can exclude your product name.");
    if (!offer) throw new Error("Add what you sell, beginning with the product name followed by a colon (Product: the problem it solves).");
    const key = String(ctx.args.companyId), year = new Date(ctx.now).getUTCFullYear();
    const name = company.name.slice(0, 100);
    const methods = docs(reads.methods);
    const defaults = seed(methods);
    const available = [...methods, ...defaults.map(i => { if (i.op !== "put") throw new Error("Invalid seed"); return { key: i.key!, data: i.data } as ReadDoc; })];
    const plan = researchPlan(available, name, company.domain, year);
    if (!plan.some(m => !m.skipped)) throw new Error("Approve and enable at least one research method.");
    const active = plan.filter(m => !m.skipped);
    const job = active.find(m => m.source === "jobs"), ad = active.find(m => m.source === "ads.library");
    return { intents: [
      ...defaults,
      { op: "put", collection: "runs", key, data: { companyId: key, owner: ctx.caller.userId, ...(Array.isArray(company.icpIds) ? { icpIds: company.icpIds } : {}), name: String(company.name ?? "").slice(0, 300), domain: company.domain, offer, productName, runAt: ctx.now, researchPlan: plan, runWeb: active.some(m => m.source === "web.search"), runJobs: !!job, runAds: !!ad, queries: active.filter(m => m.source === "web.search").flatMap(m => m.params), jobQuery: company.domain, adCountry: ad?.params[0] ?? "ALL", pages: [], searchPages: [], jobs: [], adResearch: { pages: [], skipped: ad ? "" : "No approved enabled ad method" } }, expect: [expect("runs", key, run), expect("theses", key, current)] },
      { op: "transition", machine: "run", name: nextStage(plan), key },
    ] };
  },
  initialize(_ctx, reads) { return { intents: seed(docs(reads.methods)) }; },
  addMethod(ctx) {
    return { intents: [{ op: "put", collection: "methods", data: { ...displayMethod(ctx.args), enabled: true, status: "approved", origin: "manual", approvedBy: ctx.caller.userId, approvedAt: ctx.now } }] };
  },
  editMethod(ctx, reads) {
    const method = reads.method as ReadDoc | null;
    if (!method) throw new Error("Method no longer exists.");
    const data = displayMethod({ ...method.data, params: ctx.args.params });
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { ...data, ...(method.data.status === "approved" ? { approvedBy: ctx.caller.userId, approvedAt: ctx.now } : {}) }, expect: [expect("methods", method.key, method)] }] };
  },
  approveMethod(ctx, reads) {
    const method = reads.method as ReadDoc | null;
    if (!method || method.data.status !== "proposed") throw new Error("Only a proposed method can be approved.");
    methodInput(method.data);
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { status: "approved", approvedBy: ctx.caller.userId, approvedAt: ctx.now }, expect: [expect("methods", method.key, method)] }] };
  },
  retireMethod(_ctx, reads) {
    const method = reads.method as ReadDoc | null;
    if (!method) throw new Error("Method no longer exists.");
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { status: "retired", enabled: false }, expect: [expect("methods", method.key, method)] }] };
  },
  toggleMethod(_ctx, reads) {
    const method = reads.method as ReadDoc | null;
    if (!method || method.data.status === "retired") throw new Error("Retired methods cannot be enabled.");
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { enabled: !method.data.enabled }, expect: [expect("methods", method.key, method)] }] };
  },
  beginProposal(ctx, reads) {
    const key = `proposal-${ctx.now}-${ctx.caller.userId}`;
    return { intents: [...seed(docs(reads.methods)), { op: "put", collection: "proposals", key, data: { owner: ctx.caller.userId, proposals: [] }, expect: [expect("proposals", key, null)] }, { op: "transition", machine: "proposal", name: "start", key }] };
  },
  keepMethods(ctx, reads) {
    const run = owned(ctx, reads.run);
    const proposals = run.data.proposals as Record<string, unknown>[];
    if (!Array.isArray(proposals) || proposals.length < 2 || proposals.length > 5) throw new Error("Propose two to five methods.");
    return { intents: proposals.map((p,i): Intent => ({ op: "put", collection: "methods", key: `${run.key}-${i}`, data: { ...displayMethod(p), enabled: true, status: "proposed", origin: "proposed" }, expect: [expect("methods", `${run.key}-${i}`, null)] })) };
  },
  readWeb(ctx, reads) { return retain(ctx, reads, "web.search", { pages: reads.pages, searchPages: reads.search }); },
  readJobs(ctx, reads) {
    const run = owned(ctx, reads.run);
    const keywords = (run.data.researchPlan as PlannedMethod[]).find(m => m.source === "jobs" && !m.skipped)?.params ?? [];
    const jobs = (reads.jobs as Array<{ text: string }>).filter(j => !keywords.length || keywords.some(k => j.text.split("\n")[0].toLowerCase().includes(k.toLowerCase())));
    return retain(ctx, reads, "jobs", { jobs });
  },
  readAds(ctx, reads) { return retain(ctx, reads, "ads.library", { adResearch: reads.ads }); },
  keepThesis(ctx, reads) {
    const run = owned(ctx, reads.run), current = reads.current as ReadDoc | null;

    if (run.data.state !== "researching") throw new Error("This run is no longer researching.");
    const d = run.data;
    const pages = [...(d.pages as Page[] ?? []), ...(d.searchPages as Page[] ?? [])];
    const checked = gateEvidence(d.evidence as Evidence[] ?? [], d.strength as Strength, pages, (d.adResearch as AdsResult | undefined)?.pages ?? []);
    const productName = String(d.productName ?? "");
    const problems = checkOpener(String(d.observation ?? ""), String(d.question ?? ""), productName);
    const disproofs = d.disproofs as string[] ?? [], candidates = d.candidates as unknown[] ?? [];
    if (disproofs.length < 2 || disproofs.length > 3 || candidates.length < 1 || candidates.length > 3) problems.push("Research needs 2–3 disproofs and 1–3 alternate triggers.");
    if (problems.length) throw new Error(problems.join(" "));
    const key = String(d.companyId);
    const version = Number(current?.data.version ?? 0) + 1;
    const stale = expired(String(d.whyNow), ctx.now);
    const derived = deriveWatches(d.watchNext, d.researchPlan as PlannedMethod[] ?? [], checked.evidence, d.jobs as Page[] ?? [], version);
    const watches = lifecycle(derived.watches, version, stale);
    const data = { triggerClass: triggerClass(d.triggerClass), ...(Array.isArray(d.icpIds) ? { icpIds: d.icpIds } : {}), verifiedMethods: verifiedMethods(checked.evidence, d.researchPlan as PlannedMethod[] ?? []), watches, watchNote: derived.note, ...watchInputs(watches, String(d.domain ?? "")), domain: String(d.domain ?? ""), needsReview: stale, reviewChanges: stale ? "The explicit why-now date has passed." : "", stale, checkedAt: ctx.now, companyId: key, owner: ctx.caller.userId, runAt: d.runAt, runBy: ctx.caller.userId, version: Number(current?.data.version ?? 0) + 1, methods: (d.researchPlan as PlannedMethod[] ?? []).filter(m => !m.skipped).map(m => m.key), researchPlan: d.researchPlan ?? [], adResearch: d.adResearch ?? { pages: [], skipped: "" }, status: "untested", trigger: d.trigger, ownerPersona: d.ownerPersona, costOfInaction: d.costOfInaction, whyNow: d.whyNow, observation: d.observation, question: d.question, disproofs, candidates, ...checked };
    const intents: Intent[] = [];
    if (current) intents.push({ op: "put", collection: "history", key: `${key}|${current.data.version}`, data: { ...current.data, watches: lifecycle(current.data.watches as Watch[] ?? [], Number(current.data.version), true), checkUrls: [], checkDomain: "" }, expect: [expect("history", `${key}|${current.data.version}`, null)] });
    intents.push({ op: "put", collection: "theses", key, data, expect: [expect("theses", key, current)] }, { op: "patch", collection: "runs", key: run.key, data: { error: "" }, expect: [expect("runs", run.key, run)] });
    return { intents };
  },
  acceptGrade(ctx, reads) {
    const suggestion = owned(ctx, reads.suggestion);
    const doc = reads.current as ReadDoc | null;
    if (!doc || suggestion.data.companyId !== doc.key || suggestion.data.thesisVersion !== doc.data.version || suggestion.data.decision !== "pending") throw new Error("This suggestion is no longer current.");
    const result = calls.grade({ ...ctx, args: { status: suggestion.data.status, note: suggestion.data.evidence } }, reads);
    if (result instanceof Promise) throw new Error("Grade must be synchronous.");
    return { intents: [...result.intents ?? [], { op: "patch", collection: "gradeSuggestions", key: suggestion.key, data: { decision: "accepted" }, expect: [expect("gradeSuggestions", suggestion.key, suggestion)] }] as Intent[] };
  },
  dismissGrade(ctx, reads) {
    const suggestion = owned(ctx, reads.suggestion);
    return { intents: [{ op: "patch", collection: "gradeSuggestions", key: suggestion.key, data: { decision: "dismissed" }, expect: [expect("gradeSuggestions", suggestion.key, suggestion)] }] };
  },
  grade(ctx, reads) {
    const doc = reads.current as ReadDoc;
    if (!doc) throw new Error("Thesis no longer exists.");
    visibleCompany(reads, doc.key);
    const grade = personGrade(ctx.args.status, ctx.args.note, ctx.caller.userId, ctx.now);
    return { intents: [{ op: "patch", collection: "theses", key: doc.key, data: { status: grade.status, grade, ...(grade.status === "confirmed" ? { buyerPremise: grade.note } : {}), needsReview: false, reviewChanges: "", stale: false, ...(grade.status === "disproved" ? { watches: lifecycle(doc.data.watches as Watch[] ?? [], Number(doc.data.version), true), checkUrls: [], checkDomain: "" } : {}) }, expect: [expect("theses", doc.key, doc)] }] };
  },
  scheduleChecks(ctx, reads) {
    const due = docs(reads.theses).filter(d => d.data.status !== "disproved" && (d.data.watches as Watch[] ?? []).some(w => w.active) && Number(d.data.checkedAt ?? 0) <= ctx.now - 7 * 86400000).sort((a,b) => Number(a.data.checkedAt ?? 0) - Number(b.data.checkedAt ?? 0)).slice(0,10);
    return { intents: due.map(d => ({ op: "dirty", job: "check", key: d.key })) as Intent[] };
  },
  checkScheduled(ctx, reads) {
    const current = reads.current as ReadDoc | null;
    return { byKey: Object.fromEntries((ctx.args.keys as string[]).map(key => [key, current?.key === key ? check(ctx, current, reads.sources) : []])) };
  },
  checkNow(ctx, reads) {
    visibleCompany(reads, String(ctx.args.companyId));
    const doc = reads.current as ReadDoc;
    if (!doc) throw new Error("Thesis no longer exists.");
    if (!(doc.data.watches as Watch[] ?? []).some(w => w.active)) return { value: { message: "No active watches. Run the thesis again to derive watches." } };
    return { intents: check(ctx, doc, reads.sources), value: { message: "Watch checks completed." } };
  },
  show(ctx, reads) {
    visibleCompany(reads, String(ctx.args.companyId));
    if (!reads.current) return { value: { thesis: null, run: (reads.run as ReadDoc | null)?.data ?? {}, suggestions: [], evidence: [], disproofs: [], ads: [], adSkipped: "", methods: [] } };
    const doc = reads.current as ReadDoc;
    if (!doc) throw new Error("Thesis no longer exists.");
    return { value: { thesis: doc.data, run: (reads.run as ReadDoc | null)?.data ?? {}, suggestions: docs(reads.suggestions).map(s => ({ key: s.key, ...s.data })), watchNote: doc.data.watchNote || (!(doc.data.watches as Watch[] ?? []).some(w => w.active) ? "No active watches. Run the thesis again to derive watches." : ""), review: doc.data.needsReview ? `Needs review: ${doc.data.reviewChanges}` : "", status: doc.data.status !== "disproved" && (doc.data.stale || expired(String(doc.data.whyNow), ctx.now)) ? "stale" : doc.data.status, watches: (doc.data.watches as Watch[] ?? []).map(w => ({ ...w, paramsText: w.params.join("; "), checked: w.lastChecked ? new Date(w.lastChecked).toISOString() : "Not checked yet", cadence: !w.active ? "Stopped" : w.source === "ads.library" ? "Checked when you run the thesis again" : "Weekly, free" })), methods: (doc.data.researchPlan as PlannedMethod[] ?? []).map(m => ({ ...m, params: m.params.join("; "), outcome: m.skipped || "Ran" })), evidence: doc.data.evidence, ads: (doc.data.adResearch as AdsResult | undefined)?.pages ?? [], adSkipped: (doc.data.adResearch as AdsResult | undefined)?.skipped ?? "", disproofs: (doc.data.disproofs as string[]).map((text) => ({ text })) } };
  },
};

function retain(ctx: CallContext, reads: Record<string, unknown>, source: string, data: Record<string, unknown>) {
  const run = owned(ctx, reads.run);
  return { intents: [{ op: "patch", collection: "runs", key: run.key, data, expect: [expect("runs", run.key, run)] }, { op: "transition", machine: "run", name: nextStage(run.data.researchPlan as PlannedMethod[], source), key: run.key }] as Intent[] };
}

function check(ctx: CallContext, doc: ReadDoc, sources: unknown): Intent[] {
  if (doc.data.status === "disproved") return [];
  const { watches, hits } = diffWatches(lifecycle(doc.data.watches as Watch[] ?? [], Number(doc.data.version), false), sources as Array<Page & { kind: string }>, ctx.now);
  const stale = !!doc.data.stale || expired(String(doc.data.whyNow), ctx.now) || hits.some(w => w.meaning === "retires");
  const stopped = lifecycle(watches, Number(doc.data.version), stale);
  return [{ op: "patch", collection: "theses", key: doc.key, data: { watches: stopped, ...watchInputs(stopped, String(doc.data.domain ?? "")), checkedAt: ctx.now, stale, needsReview: !!doc.data.needsReview || hits.length > 0 || stale, reviewChanges: hits.map(w => w.change).join("\n").slice(0, 8000) || (stale ? "The explicit why-now date has passed." : String(doc.data.reviewChanges ?? "")) }, expect: [expect("theses", doc.key, doc)] }];
}
