var TRIGGER_CLASSES = ["capacity", "cost", "compliance", "reliability", "handoff", "adoption", "leadership-change", "other"];
function triggerClass(value) {
  const key = String(value ?? "").trim().toLowerCase().replace(/[ _]+/g, "-");
  return TRIGGER_CLASSES.some((c) => c === key) ? key : "unclassified";
}
function verifiedMethods(evidence, plan) {
  return [...new Set(evidence.filter((e) => e.verified).flatMap((e) => plan.filter((m) => !m.skipped && m.key === e.methodKey && (e.sourceKind === "ad_library" ? m.source === "ads.library" : m.source === "web.search")).map((m) => m.key)))].sort();
}
function aggregateTheses(rows, visibleIds) {
  const allowed = new Set(visibleIds);
  const versions = /* @__PURE__ */ new Map();
  for (const row of rows) if (allowed.has(String(row.data.companyId))) versions.set(`${row.data.companyId}|${row.data.version}`, row);
  const groups = /* @__PURE__ */ new Map();
  const members = /* @__PURE__ */ new Map();
  let unknownMethods = 0;
  for (const row of versions.values()) {
    const d = row.data;
    const cls = triggerClass(d.triggerClass);
    const icps = Array.isArray(d.icpIds) ? [...new Set(d.icpIds.map(String))] : ["unknown"];
    const methods = Array.isArray(d.verifiedMethods) ? [...new Set(d.verifiedMethods.map(String))] : [];
    if (!Array.isArray(d.verifiedMethods)) unknownMethods++;
    const dimensions = [...(icps.length ? icps : ["none"]).map((icp) => ({ kind: "trigger", parts: [cls, icp], known: cls !== "unclassified" && icp !== "unknown", label: `${cls} × ${icp}` })), ...methods.map((method) => ({ kind: "method", parts: [method], known: true, label: method }))];
    for (const dim of dimensions) {
      const key = JSON.stringify([dim.kind, ...dim.parts]).split("").map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
      const g = groups.get(key) ?? { key, label: dim.label, kind: dim.kind, parts: dim.parts, known: dim.known, written: 0, graded: 0, confirmed: 0, disproved: 0, untested: 0, rate: null, rateText: "" };
      g.written++;
      const grade = d.grade;
      if (grade && grade.by && grade.by !== "system" && grade.note?.trim() && (grade.status === "confirmed" || grade.status === "disproved")) {
        g[grade.status]++;
        g.graded++;
      } else g.untested++;
      groups.set(key, g);
      members.set(key, [...members.get(key) ?? [], row]);
    }
  }
  for (const g of groups.values()) {
    g.rate = g.known && g.graded >= 5 ? g.confirmed / g.graded : null;
    g.rateText = !g.known ? `Unknown class or ICP: ${g.confirmed}/${g.graded} graded` : g.rate === null ? `Thin: ${g.confirmed}/${g.graded} graded (need 5)` : `${Math.round(g.rate * 100)}% (${g.confirmed}/${g.graded} graded)`;
  }
  return { groups: [...groups.values()].sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || a.key.localeCompare(b.key)), members, unknownMethods, versions: versions.size };
}

var QUOTE_MIN_CHARS = 12;
var foldText = (s) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
function quoteFound(quote, text, minLength = QUOTE_MIN_CHARS) {
  if (typeof quote !== "string" || quote.trim().length < minLength) return false;
  return foldText(text).includes(foldText(quote));
}

var titles = (jobs, keywords) => [...new Set(jobs.map((j) => j.text.split("\n")[0].trim()).filter((t) => !keywords.length || keywords.some((k) => t.toLowerCase().includes(k.toLowerCase()))))].sort();
function deriveWatches(proposals, plan, evidence, jobs, version) {
  if (!Array.isArray(proposals)) return { watches: [], note: "No usable watch proposals were returned. Run the thesis again to derive watches." };
  const watches = [], dropped = [];
  for (const [i, raw] of proposals.entries()) {
    const p = raw;
    const method = p && plan.find((m) => m.key === p.methodKey && !m.skipped);
    const quotes = evidence.filter((e) => e.verified && e.url === p?.evidenceUrl && e.sourceKind !== "ad_library");
    let reason = "";
    if (!method || !["web.search", "jobs", "ads.library"].includes(method.source)) reason = "method did not run";
    else if (typeof p?.lookFor !== "string" || !p.lookFor.trim() || !["strengthens", "weakens", "retires"].includes(String(p.meaning))) reason = "missing change or meaning";
    else if (method.source === "web.search" && !quotes.length) reason = "URL has no verified evidence from this run";
    else if (watches.length === 6) reason = "six-watch cap";
    if (reason) {
      dropped.push(`Watch ${i + 1} dropped: ${reason}.`);
      continue;
    }
    const proposal = { methodKey: method.key, lookFor: p.lookFor, meaning: p.meaning, evidenceUrl: typeof p.evidenceUrl === "string" ? p.evidenceUrl : "" };
    watches.push({ ...proposal, thesisVersion: version, source: method.source, params: method.source === "web.search" ? [proposal.evidenceUrl] : method.params, baseline: method.source === "jobs" ? titles(jobs, method.params) : method.source === "web.search" ? quotes.map((e) => e.quote) : evidence.filter((e) => e.verified && e.sourceKind === "ad_library").map((e) => e.quote), active: true, lastChecked: 0, change: "", lastResult: "" });
  }
  if (proposals.length < 3) dropped.push("Fewer than three watches were proposed; valid watches were kept.");
  if (!watches.length) dropped.push("No active watches. Run the thesis again to derive watches.");
  return { watches, note: dropped.join(" ").slice(0, 2e3) };
}
function lifecycle(watches, version, stopped) {
  return watches.map((w) => ({ ...w, active: w.active && w.thesisVersion === version && !stopped }));
}
function watchInputs(watches, domain) {
  const active = watches.filter((w) => w.active);
  return { checkUrls: [...new Set(active.filter((w) => w.source === "web.search").flatMap((w) => w.params))].slice(0, 6), checkDomain: active.some((w) => w.source === "jobs") ? domain : "" };
}
function diffWatches(watches, rows, now) {
  const hits = [];
  const checked = watches.map((w) => {
    if (!w.active || w.source === "ads.library") return w;
    let detail = "";
    if (w.source === "jobs") {
      if (!rows.some((r) => r.kind === "jobs-read")) return { ...w, lastChecked: now, change: w.change || "Jobs unavailable; baseline retained." };
      const current = titles(rows.filter((r) => r.kind === "job"), w.params);
      const added = current.filter((t) => !w.baseline.includes(t));
      const removed = w.baseline.filter((t) => !current.includes(t));
      if (added.length || removed.length) detail = `Sampled titles added: ${added.join("; ") || "none"}. Removed: ${removed.join("; ") || "none"}.`;
    } else {
      const page = rows.find((r) => r.kind === "page" && r.url === w.params[0]);
      if (!page) return { ...w, lastChecked: now, change: w.change || "Evidence page unavailable; baseline retained." };
      const missing = w.baseline.filter((q) => !quoteFound(q, page.text));
      if (missing.length) detail = `Quotes no longer found: ${missing.join("; ")}`;
    }
    const lastResult = detail ? `${w.meaning}: ${w.lookFor}. ${detail}`.slice(0, 2e3) : "";
    const checked2 = { ...w, lastChecked: now, lastResult, change: lastResult || w.change };
    if (lastResult && lastResult !== (w.lastResult ?? w.change)) hits.push(checked2);
    return checked2;
  });
  return { watches: checked, hits };
}
function expired(whyNow, now) {
  return [...whyNow.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].some(([date]) => Number.isFinite(Date.parse(date)) && Date.parse(date) + 864e5 <= now);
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
var visibleCompany = (reads, key) => {
  if (!(reads.company ?? []).some((c) => c.id === key)) throw new Error("You cannot see this company.");
};
var expect = (collection, key, doc) => ({ collection, key, version: doc?.version ?? null });
var calls = {
  learningContext(_ctx, reads) {
    const companies = reads.learningCompanies ?? [];
    const result = aggregateTheses([...docs(reads.learningHistory), ...docs(reads.learningCurrent)], companies.map((c) => c.id));
    return { value: { workspaceHistory: result.groups.filter((g) => g.rate !== null && g.confirmed > 0 && !g.label.startsWith("unclassified")).slice(0, 10).map((g) => ({ ...g, context: "This workspace's history, visible companies only; evidence contribution, not causation." })) } };
  },
  learning(ctx, reads) {
    const companies = reads.learningCompanies ?? [];
    const result = aggregateTheses([...docs(reads.learningHistory), ...docs(reads.learningCurrent)], companies.map((c) => c.id));
    const selected = result.members.get(String(ctx.args.group ?? "")) ?? [];
    return { value: {
      groups: result.groups.map((g) => {
        const parts = g.parts;
        const label = g.kind === "method" ? docs(reads.methods).find((m) => m.key === parts[0])?.data.label : Array.isArray(reads.icps) ? docs(reads.icps).find((i) => i.key === parts[1])?.data.name : null;
        return { ...g, label: label ? g.kind === "method" ? String(label) : `${parts[0]} × ${label}` : g.label };
      }),
      methods: docs(reads.methods).map((m) => ({ key: m.key, ...m.data, rateText: result.groups.find((g) => g.kind === "method" && g.label === m.key)?.rateText ?? "No attributed evidence yet" })),
      summary: `${result.versions} visible versions. ${result.unknownMethods} versions have unknown method attribution.`,
      theses: selected.map((d) => ({ companyId: d.data.companyId, companyName: companies.find((c) => c.id === d.data.companyId)?.name ?? "Unnamed company", version: d.data.version, status: d.data.status, trigger: d.data.trigger, note: d.data.grade?.note ?? "Ungraded" }))
    } };
  },
  writeThesis(ctx, reads) {
    const company = reads.company[0];
    if (!company?.name || !company.domain) throw new Error("A visible company name and domain are required.");
    const current = reads.current, run = reads.run;
    if (run) {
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
      { op: "put", collection: "runs", key, data: { companyId: key, owner: ctx.caller.userId, ...Array.isArray(company.icpIds) ? { icpIds: company.icpIds } : {}, name: String(company.name ?? "").slice(0, 300), domain: company.domain, offer, productName, runAt: ctx.now, researchPlan: plan, runWeb: active.some((m) => m.source === "web.search"), runJobs: !!job, runAds: !!ad, queries: active.filter((m) => m.source === "web.search").flatMap((m) => m.params), jobQuery: company.domain, adCountry: ad?.params[0] ?? "ALL", pages: [], searchPages: [], jobs: [], adResearch: { pages: [], skipped: ad ? "" : "No approved enabled ad method" } }, expect: [expect("runs", key, run), expect("theses", key, current)] },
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
    const version = Number(current?.data.version ?? 0) + 1;
    const stale = expired(String(d.whyNow), ctx.now);
    const derived = deriveWatches(d.watchNext, d.researchPlan ?? [], checked.evidence, d.jobs ?? [], version);
    const watches = lifecycle(derived.watches, version, stale);
    const data = { triggerClass: triggerClass(d.triggerClass), ...Array.isArray(d.icpIds) ? { icpIds: d.icpIds } : {}, verifiedMethods: verifiedMethods(checked.evidence, d.researchPlan ?? []), watches, watchNote: derived.note, ...watchInputs(watches, String(d.domain ?? "")), domain: String(d.domain ?? ""), needsReview: stale, reviewChanges: stale ? "The explicit why-now date has passed." : "", stale, checkedAt: ctx.now, companyId: key, owner: ctx.caller.userId, runAt: d.runAt, runBy: ctx.caller.userId, version: Number(current?.data.version ?? 0) + 1, methods: (d.researchPlan ?? []).filter((m) => !m.skipped).map((m) => m.key), researchPlan: d.researchPlan ?? [], adResearch: d.adResearch ?? { pages: [], skipped: "" }, status: "untested", trigger: d.trigger, ownerPersona: d.ownerPersona, costOfInaction: d.costOfInaction, whyNow: d.whyNow, observation: d.observation, question: d.question, disproofs, candidates, ...checked };
    const intents = [];
    if (current) intents.push({ op: "put", collection: "history", key: `${key}|${current.data.version}`, data: { ...current.data, watches: lifecycle(current.data.watches ?? [], Number(current.data.version), true), checkUrls: [], checkDomain: "" }, expect: [expect("history", `${key}|${current.data.version}`, null)] });
    intents.push({ op: "put", collection: "theses", key, data, expect: [expect("theses", key, current)] }, { op: "patch", collection: "runs", key: run.key, data: { error: "" }, expect: [expect("runs", run.key, run)] });
    return { intents };
  },
  acceptGrade(ctx, reads) {
    const suggestion = owned(ctx, reads.suggestion);
    const doc = reads.current;
    if (!doc || suggestion.data.companyId !== doc.key || suggestion.data.thesisVersion !== doc.data.version || suggestion.data.decision !== "pending") throw new Error("This suggestion is no longer current.");
    const result = calls.grade({ ...ctx, args: { status: suggestion.data.status, note: suggestion.data.evidence } }, reads);
    if (result instanceof Promise) throw new Error("Grade must be synchronous.");
    return { intents: [...result.intents ?? [], { op: "patch", collection: "gradeSuggestions", key: suggestion.key, data: { decision: "accepted" }, expect: [expect("gradeSuggestions", suggestion.key, suggestion)] }] };
  },
  dismissGrade(ctx, reads) {
    const suggestion = owned(ctx, reads.suggestion);
    return { intents: [{ op: "patch", collection: "gradeSuggestions", key: suggestion.key, data: { decision: "dismissed" }, expect: [expect("gradeSuggestions", suggestion.key, suggestion)] }] };
  },
  grade(ctx, reads) {
    const doc = reads.current;
    if (!doc) throw new Error("Thesis no longer exists.");
    visibleCompany(reads, doc.key);
    const grade = personGrade(ctx.args.status, ctx.args.note, ctx.caller.userId, ctx.now);
    return { intents: [{ op: "patch", collection: "theses", key: doc.key, data: { status: grade.status, grade, ...grade.status === "confirmed" ? { buyerPremise: grade.note } : {}, needsReview: false, reviewChanges: "", stale: false, ...grade.status === "disproved" ? { watches: lifecycle(doc.data.watches ?? [], Number(doc.data.version), true), checkUrls: [], checkDomain: "" } : {} }, expect: [expect("theses", doc.key, doc)] }] };
  },
  scheduleChecks(ctx, reads) {
    const due = docs(reads.theses).filter((d) => d.data.status !== "disproved" && (d.data.watches ?? []).some((w) => w.active) && Number(d.data.checkedAt ?? 0) <= ctx.now - 7 * 864e5).sort((a, b) => Number(a.data.checkedAt ?? 0) - Number(b.data.checkedAt ?? 0)).slice(0, 10);
    return { intents: due.map((d) => ({ op: "dirty", job: "check", key: d.key })) };
  },
  checkScheduled(ctx, reads) {
    const current = reads.current;
    return { byKey: Object.fromEntries(ctx.args.keys.map((key) => [key, current?.key === key ? check(ctx, current, reads.sources) : []])) };
  },
  checkNow(ctx, reads) {
    visibleCompany(reads, String(ctx.args.companyId));
    const doc = reads.current;
    if (!doc) throw new Error("Thesis no longer exists.");
    if (!(doc.data.watches ?? []).some((w) => w.active)) return { value: { message: "No active watches. Run the thesis again to derive watches." } };
    return { intents: check(ctx, doc, reads.sources), value: { message: "Watch checks completed." } };
  },
  show(ctx, reads) {
    visibleCompany(reads, String(ctx.args.companyId));
    if (!reads.current) return { value: { thesis: null, run: reads.run?.data ?? {}, suggestions: [], evidence: [], disproofs: [], ads: [], adSkipped: "", methods: [] } };
    const doc = reads.current;
    if (!doc) throw new Error("Thesis no longer exists.");
    return { value: { thesis: doc.data, run: reads.run?.data ?? {}, suggestions: docs(reads.suggestions).map((s) => ({ key: s.key, ...s.data })), watchNote: doc.data.watchNote || (!(doc.data.watches ?? []).some((w) => w.active) ? "No active watches. Run the thesis again to derive watches." : ""), review: doc.data.needsReview ? `Needs review: ${doc.data.reviewChanges}` : "", status: doc.data.status !== "disproved" && (doc.data.stale || expired(String(doc.data.whyNow), ctx.now)) ? "stale" : doc.data.status, watches: (doc.data.watches ?? []).map((w) => ({ ...w, paramsText: w.params.join("; "), checked: w.lastChecked ? new Date(w.lastChecked).toISOString() : "Not checked yet", cadence: !w.active ? "Stopped" : w.source === "ads.library" ? "Checked when you run the thesis again" : "Weekly, free" })), methods: (doc.data.researchPlan ?? []).map((m) => ({ ...m, params: m.params.join("; "), outcome: m.skipped || "Ran" })), evidence: doc.data.evidence, ads: doc.data.adResearch?.pages ?? [], adSkipped: doc.data.adResearch?.skipped ?? "", disproofs: doc.data.disproofs.map((text) => ({ text })) } };
  }
};
function retain(ctx, reads, source, data) {
  const run = owned(ctx, reads.run);
  return { intents: [{ op: "patch", collection: "runs", key: run.key, data, expect: [expect("runs", run.key, run)] }, { op: "transition", machine: "run", name: nextStage(run.data.researchPlan, source), key: run.key }] };
}
function check(ctx, doc, sources) {
  if (doc.data.status === "disproved") return [];
  const { watches, hits } = diffWatches(lifecycle(doc.data.watches ?? [], Number(doc.data.version), false), sources, ctx.now);
  const stale = !!doc.data.stale || expired(String(doc.data.whyNow), ctx.now) || hits.some((w) => w.meaning === "retires");
  const stopped = lifecycle(watches, Number(doc.data.version), stale);
  return [{ op: "patch", collection: "theses", key: doc.key, data: { watches: stopped, ...watchInputs(stopped, String(doc.data.domain ?? "")), checkedAt: ctx.now, stale, needsReview: !!doc.data.needsReview || hits.length > 0 || stale, reviewChanges: hits.map((w) => w.change).join("\n").slice(0, 8e3) || (stale ? "The explicit why-now date has passed." : String(doc.data.reviewChanges ?? "")) }, expect: [expect("theses", doc.key, doc)] }];
}
export {
  calls
};
