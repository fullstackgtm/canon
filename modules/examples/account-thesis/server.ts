import type { AdsResult } from "../../kernel/ads.ts";
import type { CallContext, CallFunctions, Intent, ReadDoc } from "../../kernel/calls.ts";
import { gateEvidence, checkOpener, personGrade, type Evidence, type Page, type Strength } from "./gates.ts";

export const METHODS = ["executive-and-earnings", "own-job-posts", "trade-press", "ad-library"];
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
    if (run) { owned(ctx, run); if (run.data.state === "researching") throw new Error("Research is already running."); }
    const signup = (reads.signup as Array<{ sells?: string[]; domain?: string }>)[0];
    const offer = String(ctx.args.offer || signup?.sells?.join("\n") || "").trim().slice(0, 2000);
    const productName = ctx.args.offer ? offer.split(":")[0].trim() : (signup?.domain ?? "").replace(/^www\./, "").split(".")[0];
    if (ctx.args.offer && (!offer.includes(":") || !productName)) throw new Error("Use Product: the problem it solves so the opener can exclude your product name.");
    if (!offer) throw new Error("Add what you sell, beginning with the product name followed by a colon (Product: the problem it solves).");
    const key = String(ctx.args.companyId), year = new Date(ctx.now).getUTCFullYear();
    const name = company.name.slice(0, 100);
    return { intents: [
      { op: "put", collection: "runs", key, data: { companyId: key, owner: ctx.caller.userId, name: String(company.name ?? "").slice(0, 300), domain: company.domain, offer, productName, runAt: ctx.now, queries: [`${name} earnings call transcript ${year}`, `${name} investor day marketing ${year}`, `${name} trade press operational challenges ${year}`].map((q) => q.slice(0, 200)) }, expect: [expect("runs", key, run), expect("theses", key, current)] },
      { op: "transition", machine: "run", name: "start", key },
    ] };
  },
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
    const data = { companyId: key, owner: ctx.caller.userId, runAt: d.runAt, runBy: ctx.caller.userId, version: Number(current?.data.version ?? 0) + 1, methods: METHODS, adResearch: d.adResearch ?? { pages: [], skipped: "" }, status: "untested", trigger: d.trigger, ownerPersona: d.ownerPersona, costOfInaction: d.costOfInaction, whyNow: d.whyNow, observation: d.observation, question: d.question, disproofs, candidates, ...checked };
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
    if (!reads.current) return { value: { evidence: [], disproofs: [], ads: [], adSkipped: "" } };
    const doc = owned(ctx, reads.current);
    return { value: { evidence: doc.data.evidence, ads: (doc.data.adResearch as AdsResult | undefined)?.pages ?? [], adSkipped: (doc.data.adResearch as AdsResult | undefined)?.skipped ?? "", disproofs: (doc.data.disproofs as string[]).map((text) => ({ text })) } };
  },
};
