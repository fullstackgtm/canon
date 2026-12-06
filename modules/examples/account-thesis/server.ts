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
const expect = (collection: string, key: string, doc: ReadDoc | null) => ({ collection, key, version: doc?.version ?? null });

export const calls: CallFunctions = {
  writeThesis(ctx, reads) {
    const company = (reads.company as Array<{ id: string; name?: string; domain?: string }>)[0];
    if (!company?.name || !company.domain) throw new Error("A visible company name and domain are required.");
    const current = reads.current as ReadDoc | null, run = reads.run as ReadDoc | null;
    if (current) owned(ctx, current);
    if (run) { owned(ctx, run); if (["researching", "readingWeb", "readingJobs", "readingAds"].includes(String(run.data.state))) throw new Error("Research is already running."); }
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
      { op: "put", collection: "runs", key, data: { companyId: key, owner: ctx.caller.userId, name: String(company.name ?? "").slice(0, 300), domain: company.domain, offer, productName, runAt: ctx.now, researchPlan: plan, runWeb: active.some(m => m.source === "web.search"), runJobs: !!job, runAds: !!ad, queries: active.filter(m => m.source === "web.search").flatMap(m => m.params), jobQuery: company.domain, adCountry: ad?.params[0] ?? "ALL", pages: [], searchPages: [], jobs: [], adResearch: { pages: [], skipped: ad ? "" : "No approved enabled ad method" } }, expect: [expect("runs", key, run), expect("theses", key, current)] },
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
    if (current) owned(ctx, current);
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
    const data = { companyId: key, owner: ctx.caller.userId, runAt: d.runAt, runBy: ctx.caller.userId, version: Number(current?.data.version ?? 0) + 1, methods: (d.researchPlan as PlannedMethod[] ?? []).filter(m => !m.skipped).map(m => m.key), researchPlan: d.researchPlan ?? [], adResearch: d.adResearch ?? { pages: [], skipped: "" }, status: "untested", trigger: d.trigger, ownerPersona: d.ownerPersona, costOfInaction: d.costOfInaction, whyNow: d.whyNow, observation: d.observation, question: d.question, disproofs, candidates, ...checked };
    const intents: Intent[] = [];
    if (current) intents.push({ op: "put", collection: "history", key: `${key}|${current.data.version}`, data: current.data, expect: [expect("history", `${key}|${current.data.version}`, null)] });
    intents.push({ op: "put", collection: "theses", key, data, expect: [expect("theses", key, current)] }, { op: "patch", collection: "runs", key: run.key, data: { error: "" }, expect: [expect("runs", run.key, run)] });
    return { intents };
  },
  grade(ctx, reads) {
    const doc = owned(ctx, reads.current);
    const grade = personGrade(ctx.args.status, ctx.args.note, ctx.caller.userId, ctx.now);
    return { intents: [{ op: "patch", collection: "theses", key: doc.key, data: { status: grade.status, grade }, expect: [expect("theses", doc.key, doc)] }] };
  },
  show(ctx, reads) {
    if (!reads.current) return { value: { evidence: [], disproofs: [], ads: [], adSkipped: "", methods: [] } };
    const doc = owned(ctx, reads.current);
    return { value: { methods: (doc.data.researchPlan as PlannedMethod[] ?? []).map(m => ({ ...m, params: m.params.join("; "), outcome: m.skipped || "Ran" })), evidence: doc.data.evidence, ads: (doc.data.adResearch as AdsResult | undefined)?.pages ?? [], adSkipped: (doc.data.adResearch as AdsResult | undefined)?.skipped ?? "", disproofs: (doc.data.disproofs as string[]).map((text) => ({ text })) } };
  },
};

function retain(ctx: CallContext, reads: Record<string, unknown>, source: string, data: Record<string, unknown>) {
  const run = owned(ctx, reads.run);
  return { intents: [{ op: "patch", collection: "runs", key: run.key, data, expect: [expect("runs", run.key, run)] }, { op: "transition", machine: "run", name: nextStage(run.data.researchPlan as PlannedMethod[], source), key: run.key }] as Intent[] };
}
