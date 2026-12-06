var QUOTE_MIN_CHARS = 12;
var foldText = (s) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
function quoteFound(quote, text, minLength = QUOTE_MIN_CHARS) {
  if (typeof quote !== "string" || quote.trim().length < minLength) return false;
  return foldText(text).includes(foldText(quote));
}

function gateEvidence(evidence, strength, pages, ads = []) {
  const checked = evidence.map((e) => ({ ...e, verified: /^https:\/\//.test(e.url) && (e.sourceKind === "ad_library" ? ads.some((a) => a.sampled > 0 && a.url === e.url && a.metricLine === e.quote) : pages.some((p) => p.url === e.url && quoteFound(e.quote, p.text))) }));
  if (!checked.some((e) => e.verified)) throw new Error("No verbatim evidence from a fetched page or recorded ad metric. No thesis was saved.");
  return { evidence: checked, strength: strength === "strong" && (checked.some((e) => !e.verified) || !checked.some((e) => e.verified && e.sourceKind !== "ad_library")) ? "indirect" : strength };
}
function checkOpener(observation, question, productName) {
  const text = `${observation} ${question}`.toLowerCase();
  const problems = [];
  if (!observation.trim() || !question.trim()) problems.push("An observation and diagnostic question are required.");
  const name = productName.trim().toLowerCase();
  if (!name) problems.push("Name the seller's product so the opener can leave it out.");
  else if (new RegExp(`(^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text)) problems.push("Remove the seller product name from the opener.");
  if (/\b(demo|book a meeting|our (platform|solution|product)|we (help|offer)|revolutionize|unlock|supercharge|best.in.class)\b/i.test(text)) problems.push("Remove pitch language from the opener.");
  if (!/\bor (?:is (?:that|this) already (?:handled|solved|covered)|have you already (?:handled|solved|covered) (?:that|this)|am i (?:off|missing something))\?\s*$/i.test(question)) problems.push("End the question with an escape hatch, such as: or is that already handled?");
  return problems;
}
function personGrade(status, note, userId, now) {
  if (userId === "system" || !["confirmed", "disproved"].includes(String(status))) throw new Error("A member must grade this thesis.");
  if (typeof note !== "string" || !note.trim()) throw new Error("Record the buyer's words or why you graded it.");
  return { status, note: note.trim(), by: userId, at: now };
}

var METHODS = ["executive-and-earnings", "own-job-posts", "trade-press", "ad-library"];
var owned = (ctx, value) => {
  const doc = value;
  if (!doc || doc.owner !== ctx.caller.userId) throw new Error("This thesis belongs to another member or no longer exists.");
  return doc;
};
var expect = (collection, key, doc) => ({ collection, key, version: doc?.version ?? null });
var calls = {
  writeThesis(ctx, reads) {
    const company = reads.company[0];
    if (!company?.name || !company.domain) throw new Error("A visible company name and domain are required.");
    const current = reads.current, run = reads.run;
    if (current) owned(ctx, current);
    if (run) {
      owned(ctx, run);
      if (run.data.state === "researching") throw new Error("Research is already running.");
    }
    const signup = reads.signup[0];
    const offer = String(ctx.args.offer || signup?.sells?.join("\n") || "").trim().slice(0, 2e3);
    const productName = ctx.args.offer ? offer.split(":")[0].trim() : (signup?.domain ?? "").replace(/^www\./, "").split(".")[0];
    if (ctx.args.offer && (!offer.includes(":") || !productName)) throw new Error("Use Product: the problem it solves so the opener can exclude your product name.");
    if (!offer) throw new Error("Add what you sell, beginning with the product name followed by a colon (Product: the problem it solves).");
    const key = String(ctx.args.companyId), year = new Date(ctx.now).getUTCFullYear();
    const name = company.name.slice(0, 100);
    return { intents: [
      { op: "put", collection: "runs", key, data: { companyId: key, owner: ctx.caller.userId, name: String(company.name ?? "").slice(0, 300), domain: company.domain, offer, productName, runAt: ctx.now, queries: [`${name} earnings call transcript ${year}`, `${name} investor day marketing ${year}`, `${name} trade press operational challenges ${year}`].map((q) => q.slice(0, 200)) }, expect: [expect("runs", key, run), expect("theses", key, current)] },
      { op: "transition", machine: "run", name: "start", key }
    ] };
  },
  keepThesis(ctx, reads) {
    const run = owned(ctx, reads.run), current = reads.current;
    if (current) owned(ctx, current);
    if (run.data.state !== "researching") throw new Error("This run is no longer researching.");
    const d = run.data;
    const pages = [...d.pages ?? [], ...d.searchPages ?? []];
    const checked = gateEvidence(d.evidence ?? [], d.strength, pages, d.adResearch?.pages ?? []);
    const productName = String(d.productName ?? "");
    const problems = checkOpener(String(d.observation ?? ""), String(d.question ?? ""), productName);
    const disproofs = d.disproofs ?? [], candidates = d.candidates ?? [];
    if (disproofs.length < 2 || disproofs.length > 3 || candidates.length < 1 || candidates.length > 3) problems.push("Research needs 2–3 disproofs and 1–3 alternate triggers.");
    if (problems.length) throw new Error(problems.join(" "));
    const key = String(d.companyId);
    const data = { companyId: key, owner: ctx.caller.userId, runAt: d.runAt, runBy: ctx.caller.userId, version: Number(current?.data.version ?? 0) + 1, methods: METHODS, adResearch: d.adResearch ?? { pages: [], skipped: "" }, status: "untested", trigger: d.trigger, ownerPersona: d.ownerPersona, costOfInaction: d.costOfInaction, whyNow: d.whyNow, observation: d.observation, question: d.question, disproofs, candidates, ...checked };
    const intents = [];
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
    return { value: { evidence: doc.data.evidence, ads: doc.data.adResearch?.pages ?? [], adSkipped: doc.data.adResearch?.skipped ?? "", disproofs: doc.data.disproofs.map((text) => ({ text })) } };
  }
};
export {
  METHODS,
  calls
};
