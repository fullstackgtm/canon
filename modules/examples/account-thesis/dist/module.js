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

var BUILTINS = [
  { key: "executive-and-earnings", label: "Executive and earnings language", detects: "Leadership describes an operational constraint.", source: "web.search", params: ["{company} earnings call transcript {year}", "{company} investor day marketing {year}"] },
  { key: "trade-press", label: "Trade press", detects: "Industry coverage describes a costly operational problem.", source: "web.search", params: ["{company} trade press operational challenges {year}"] },
  { key: "own-job-posts", label: "Own job mandates", detects: "The company is hiring to fix an operational gap.", source: "jobs", params: [] },
  { key: "ad-library", label: "Ad Library", detects: "Active creative volume and reuse suggest a creative operations problem.", source: "ads.library", params: ["ALL"] }
].map((m) => ({ ...m, enabled: true, status: "approved", origin: "builtin", approvedBy: "builtin", approvedAt: 0 }));
function methodInput(raw) {
  const label = String(raw.label ?? "").trim(), detects = String(raw.detects ?? "").trim();
  if (!label || label.length > 200 || !detects || detects.length > 500 || !["web.search", "jobs", "ads.library"].includes(String(raw.source))) throw new Error("Supply a label, a problem class and an available source.");
  const params = typeof raw.params === "string" ? raw.params.split("\n").map((s) => s.trim()).filter(Boolean) : raw.params;
  if (!Array.isArray(params) || params.length > 4 || params.some((p) => typeof p !== "string" || !p.trim() || p.length > 200 || /[{}]/.test(p.replace(/\{(company|domain|year)\}/g, "")))) throw new Error("Use up to four templates with only {company}, {domain} and {year} placeholders.");
  if (raw.source === "web.search" && !params.length) throw new Error("Search needs a query template.");
  if (raw.source === "ads.library" && (params.length !== 1 || !/^(ALL|[A-Z]{2})$/.test(params[0]))) throw new Error("Ad Library params must be ALL or a two-letter country code.");
  return { label, detects, source: raw.source, params };
}
function researchPlan(docs2, company, domain, year) {
  let searches = 0, jobs = 0, ads = 0;
  const rank = (key) => {
    const i = BUILTINS.findIndex((m) => m.key === key);
    return i < 0 ? BUILTINS.length : i;
  };
  return docs2.filter((d) => d.data.status === "approved" && d.data.enabled === true).sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key)).map((d) => {
    const m = methodInput(d.data);
    const params = m.params.map((p) => p.replace(/\{(company|domain|year)\}/g, (_, k) => ({ company, domain, year: String(year) })[k]).slice(0, 200));
    let skipped = "";
    if (m.source === "web.search") {
      if (searches + params.length > 4) skipped = "Global four-query cap";
      else searches += params.length;
    }
    if (m.source === "jobs" && jobs++) skipped = "Global one jobs query / ten rows cap";
    if (m.source === "ads.library" && ads++) skipped = "Global one Ad Library request cap";
    return { key: d.key, ...m, params, skipped };
  });
}

var seed = (docs2) => BUILTINS.filter((m) => !docs2.some((d) => d.key === m.key)).map(({ key, ...data }) => ({ op: "put", collection: "methods", key, data: { ...data, paramsText: data.params.join("; ") }, ifAbsent: true }));
var displayMethod = (raw) => {
  const method = methodInput(raw);
  return { ...method, paramsText: method.params.join("; ") };
};
var docs = (value) => value ?? [];
var nextStage = (plan, after = "") => {
  const sources = ["web.search", "jobs", "ads.library"];
  const next = sources.find((s, i) => i > sources.indexOf(after) && plan.some((m) => m.source === s && !m.skipped));
  return next === "web.search" ? "readWeb" : next === "jobs" ? "readJobs" : next === "ads.library" ? "readAds" : "start";
};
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
      if (["researching", "readingWeb", "readingJobs", "readingAds"].includes(String(run.data.state))) throw new Error("Research is already running.");
    }
    const signup = reads.signup[0];
    const offer = String(ctx.args.offer || signup?.sells?.join("\n") || "").trim().slice(0, 2e3);
    const productName = ctx.args.offer ? offer.split(":")[0].trim() : (signup?.domain ?? "").replace(/^www\./, "").split(".")[0];
    if (ctx.args.offer && (!offer.includes(":") || !productName)) throw new Error("Use Product: the problem it solves so the opener can exclude your product name.");
    if (!offer) throw new Error("Add what you sell, beginning with the product name followed by a colon (Product: the problem it solves).");
    const key = String(ctx.args.companyId), year = new Date(ctx.now).getUTCFullYear();
    const name = company.name.slice(0, 100);
    const methods = docs(reads.methods);
    const defaults = seed(methods);
    const available = [...methods, ...defaults.map((i) => {
      if (i.op !== "put") throw new Error("Invalid seed");
      return { key: i.key, data: i.data };
    })];
    const plan = researchPlan(available, name, company.domain, year);
    if (!plan.some((m) => !m.skipped)) throw new Error("Approve and enable at least one research method.");
    const active = plan.filter((m) => !m.skipped);
    const job = active.find((m) => m.source === "jobs"), ad = active.find((m) => m.source === "ads.library");
    return { intents: [
      ...defaults,
      { op: "put", collection: "runs", key, data: { companyId: key, owner: ctx.caller.userId, name: String(company.name ?? "").slice(0, 300), domain: company.domain, offer, productName, runAt: ctx.now, researchPlan: plan, runWeb: active.some((m) => m.source === "web.search"), runJobs: !!job, runAds: !!ad, queries: active.filter((m) => m.source === "web.search").flatMap((m) => m.params), jobQuery: company.domain, adCountry: ad?.params[0] ?? "ALL", pages: [], searchPages: [], jobs: [], adResearch: { pages: [], skipped: ad ? "" : "No approved enabled ad method" } }, expect: [expect("runs", key, run), expect("theses", key, current)] },
      { op: "transition", machine: "run", name: nextStage(plan), key }
    ] };
  },
  initialize(_ctx, reads) {
    return { intents: seed(docs(reads.methods)) };
  },
  addMethod(ctx) {
    return { intents: [{ op: "put", collection: "methods", data: { ...displayMethod(ctx.args), enabled: true, status: "approved", origin: "manual", approvedBy: ctx.caller.userId, approvedAt: ctx.now } }] };
  },
  editMethod(ctx, reads) {
    const method = reads.method;
    if (!method) throw new Error("Method no longer exists.");
    const data = displayMethod({ ...method.data, params: ctx.args.params });
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { ...data, ...method.data.status === "approved" ? { approvedBy: ctx.caller.userId, approvedAt: ctx.now } : {} }, expect: [expect("methods", method.key, method)] }] };
  },
  approveMethod(ctx, reads) {
    const method = reads.method;
    if (!method || method.data.status !== "proposed") throw new Error("Only a proposed method can be approved.");
    methodInput(method.data);
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { status: "approved", approvedBy: ctx.caller.userId, approvedAt: ctx.now }, expect: [expect("methods", method.key, method)] }] };
  },
  retireMethod(_ctx, reads) {
    const method = reads.method;
    if (!method) throw new Error("Method no longer exists.");
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { status: "retired", enabled: false }, expect: [expect("methods", method.key, method)] }] };
  },
  toggleMethod(_ctx, reads) {
    const method = reads.method;
    if (!method || method.data.status === "retired") throw new Error("Retired methods cannot be enabled.");
    return { intents: [{ op: "patch", collection: "methods", key: method.key, data: { enabled: !method.data.enabled }, expect: [expect("methods", method.key, method)] }] };
  },
  beginProposal(ctx, reads) {
    const key = `proposal-${ctx.now}-${ctx.caller.userId}`;
    return { intents: [...seed(docs(reads.methods)), { op: "put", collection: "proposals", key, data: { owner: ctx.caller.userId, proposals: [] }, expect: [expect("proposals", key, null)] }, { op: "transition", machine: "proposal", name: "start", key }] };
  },
  keepMethods(ctx, reads) {
    const run = owned(ctx, reads.run);
    const proposals = run.data.proposals;
    if (!Array.isArray(proposals) || proposals.length < 2 || proposals.length > 5) throw new Error("Propose two to five methods.");
    return { intents: proposals.map((p, i) => ({ op: "put", collection: "methods", key: `${run.key}-${i}`, data: { ...displayMethod(p), enabled: true, status: "proposed", origin: "proposed" }, expect: [expect("methods", `${run.key}-${i}`, null)] })) };
  },
  readWeb(ctx, reads) {
    return retain(ctx, reads, "web.search", { pages: reads.pages, searchPages: reads.search });
  },
  readJobs(ctx, reads) {
    const run = owned(ctx, reads.run);
    const keywords = run.data.researchPlan.find((m) => m.source === "jobs" && !m.skipped)?.params ?? [];
    const jobs = reads.jobs.filter((j) => !keywords.length || keywords.some((k) => j.text.split("\n")[0].toLowerCase().includes(k.toLowerCase())));
    return retain(ctx, reads, "jobs", { jobs });
  },
  readAds(ctx, reads) {
    return retain(ctx, reads, "ads.library", { adResearch: reads.ads });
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
    const data = { companyId: key, owner: ctx.caller.userId, runAt: d.runAt, runBy: ctx.caller.userId, version: Number(current?.data.version ?? 0) + 1, methods: (d.researchPlan ?? []).filter((m) => !m.skipped).map((m) => m.key), researchPlan: d.researchPlan ?? [], adResearch: d.adResearch ?? { pages: [], skipped: "" }, status: "untested", trigger: d.trigger, ownerPersona: d.ownerPersona, costOfInaction: d.costOfInaction, whyNow: d.whyNow, observation: d.observation, question: d.question, disproofs, candidates, ...checked };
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
    if (!reads.current) return { value: { evidence: [], disproofs: [], ads: [], adSkipped: "", methods: [] } };
    const doc = owned(ctx, reads.current);
    return { value: { methods: (doc.data.researchPlan ?? []).map((m) => ({ ...m, params: m.params.join("; "), outcome: m.skipped || "Ran" })), evidence: doc.data.evidence, ads: doc.data.adResearch?.pages ?? [], adSkipped: doc.data.adResearch?.skipped ?? "", disproofs: doc.data.disproofs.map((text) => ({ text })) } };
  }
};
function retain(ctx, reads, source, data) {
  const run = owned(ctx, reads.run);
  return { intents: [{ op: "patch", collection: "runs", key: run.key, data, expect: [expect("runs", run.key, run)] }, { op: "transition", machine: "run", name: nextStage(run.data.researchPlan, source), key: run.key }] };
}
export {
  calls
};
