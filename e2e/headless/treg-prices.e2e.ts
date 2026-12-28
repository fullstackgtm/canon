import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import * as email from "../../convex/lib/emailFinder.ts";
import { ROW_LIMIT } from "../../convex/lib/employment.ts";
import { PAID_PROVIDERS, TEST_SIZE, type PaidProvider } from "../../convex/lib/paidProviders.ts";
import { PHONE_LOOKUP_MAX_COST_USD, TREG_PHONE_ENDPOINT } from "../../convex/lib/phoneFinder.ts";
import { SOCIAL_MAX_USD } from "../../modules/kernel/social.ts";
import { loadConvex } from "../../tests/convexHandlers.ts";

// The action modules use Convex's extensionless imports. Load their real exports as in the handler tests.
const actions = loadConvex([
  "callSuggestionActions.ts", "companyPeopleWorker.ts", "marketSourcesSearch.ts", "researchAgentActions.ts",
  "tamInvestigationWorker.ts", "populateActions.ts", "providerTests.ts", "lib/ads/library.ts",
  "lib/researchEnrich.ts", "lib/providers/enrich.ts", "lib/providers/networkCompany.ts", "lib/providers/networkHistory.ts",
]);
/** `rows`: the most results one call can be billed for, where treg charges per result. */
type Limit = [endpoint: string, usd: number, source: string, rows?: number];
function actionLimit(id: string, file: string, name: string, rows?: number, provider?: PaidProvider): Limit {
  const value: unknown = actions[file][name];
  const usd = provider && typeof value === "function" ? value(provider) : value;
  assert(typeof usd === "number" && Number.isFinite(usd), `Missing limit in ${file}: ${name}`);
  return [id, usd, `${file} ${name}`, rows];
}

const limits: Limit[] = [
  [email.TREG_EMAIL_ENDPOINT, email.HUNTER_COST_USD, "HUNTER_COST_USD"],
  [email.GETLEADS_EMAIL_ENDPOINT, email.GETLEADS_COST_USD, "GETLEADS_COST_USD"],
  ["millionverifier.people.email.verify", email.VERIFY_COST_USD, "VERIFY_COST_USD"],
  ["bounceban.people.email.verify", email.CATCH_ALL_COST_USD, "CATCH_ALL_COST_USD"],
  [TREG_PHONE_ENDPOINT, PHONE_LOOKUP_MAX_COST_USD, "PHONE_LOOKUP_MAX_COST_USD"],
  ["tikhub.x.reddit-app-fetch-dynamic-search", SOCIAL_MAX_USD.reddit, "SOCIAL_MAX_USD.reddit"],
  ["treg.x.search.posts", SOCIAL_MAX_USD.x, "SOCIAL_MAX_USD.x"],
  ["anyapi.linkedin.search.posts", SOCIAL_MAX_USD.linkedin_posts, "SOCIAL_MAX_USD.linkedin_posts"],
  ["anyapi.linkedin.search.jobs.full", SOCIAL_MAX_USD.linkedin_jobs, "SOCIAL_MAX_USD.linkedin_jobs"],
  actionLimit("anyapi.facebook.search_companies", "lib/ads/library.ts", "ADS_CALL_USD"),
  actionLimit("scrapecreators.x.v1-facebook-adlibrary-company-ads", "lib/ads/library.ts", "ADS_CALL_USD"),
  actionLimit("treg.people.enrich", "lib/researchEnrich.ts", "PERSON_MAX_USD"),
  actionLimit("treg.companies.enrich", "lib/researchEnrich.ts", "COMPANY_MAX_USD"),
  actionLimit("leadmagic.x.job-change-detector", "lib/researchEnrich.ts", "JOB_CHECK_MAX_USD"),
  actionLimit("treg.google.maps.reviews", "companyPeopleWorker.ts", "MAPS_REVIEWS_MAX_USD"),
  actionLimit("exa.web.answer", "companyPeopleWorker.ts", "EXA_ANSWER_MAX_USD"),
  actionLimit("crawl4ai.web.scrape", "tamInvestigationWorker.ts", "PAID_STEP_MAX_USD"),
  actionLimit("treg.google.serp.maps", "tamInvestigationWorker.ts", "PAID_STEP_MAX_USD"),
  actionLimit("blitzapi.companies.enrich", "lib/providers/networkCompany.ts", "BLITZ_MAX_USD"),
  actionLimit("fetchinio.linkedin.company.profile", "lib/providers/networkCompany.ts", "FETCHIN_MAX_USD"),
  actionLimit("blitzapi.people.enrich", "lib/providers/networkHistory.ts", "BLITZ_MAX_USD"),
  actionLimit("fetchinio.linkedin.user.profile", "lib/providers/networkHistory.ts", "FETCHIN_MAX_USD"),
  actionLimit("icypeas.people.search", "lib/providers/enrich.ts", "EMPLOYMENT_PAGE_MAX_USD", ROW_LIMIT),
];
for (const file of ["callSuggestionActions.ts", "researchAgentActions.ts", "marketSourcesSearch.ts"]) {
  limits.push(actionLimit("treg.google.serp.organic", file, "GOOGLE_MAX_USD"));
}
for (const p of PAID_PROVIDERS) {
  limits.push(
    actionLimit(p.endpoint, "providerTests.ts", "testCapUsd", Math.max(TEST_SIZE, p.billedRows ?? 0), p),
    actionLimit(p.endpoint, "populateActions.ts", "paidPageCeiling", p.pageSize, p),
  );
}

// Called with a $0 limit, so treg refuses them the day they stop being free.
for (const [id, use] of [
  ["companyenrich.companies.autocomplete", "company suggestions"],
  ["crustdata.companies.identify", "the domain lookup"],
  ["icypeas.people.search.count", "the count before buying a page"],
  ["quickenrich.people.search", "the signup people search"],
]) limits.push([id, 0, `${use}, which must stay free`]);

const unchecked = new Map([["leadsforge.people.search", "Has a list price; Canon only uses its free searches and refuses billable pages"]]);
const ids = new Set(limits.map(([id]) => id));

test("every treg endpoint has a price check or a reason to skip it", () => {
  const missing = new Set<string>();
  for (const dir of ["convex", "modules/kernel"]) {
    for (const file of readdirSync(dir, { recursive: true })) {
      if (!file.endsWith(".ts") || file.startsWith("_generated/")) continue;
      const source = readFileSync(`${dir}/${file}`, "utf8");
      const adapter = /\btreg(Call|For)\s*\(|\bmaxCostUsd\b/.test(source);
      const literals = /((?:\bendpoint|\w+_ENDPOINT)\s*[:=]\s*)?["'`]([a-z][\w-]*(?:\.[\w-]+){2,})["'`]/g;
      for (const [, named, id] of source.matchAll(literals)) {
        const known = /^(treg\.|[\w-]+\.(people|companies|web|google|linkedin|facebook|x)\.)/.test(id);
        if (!adapter && !named && !known) continue;
        // Google's own hosts (calendar.google.com) have the shape of an endpoint ID.
        if (id.startsWith("facts.companies.") || id.endsWith(".google.com")) continue;
        if (!ids.has(id) && !unchecked.has(id)) missing.add(`${id} in ${dir}/${file}`);
      }
    }
  }
  if (missing.size) assert.fail([...missing].join("\n"));
});

let unreadable = 0;
async function check(id: string): Promise<string[]> {
  // An answer this scenario can't read, as opposed to an outage or a paused provider.
  let odd = false;
  try {
    const res = await fetch(`https://treg.to/catalog/endpoints/${id}`, {
      signal: AbortSignal.timeout(5000), redirect: "manual",
    });
    if (!res.ok) {
      odd = res.status < 500 && ![408, 429].includes(res.status);
      throw new Error(`HTTP ${res.status}`);
    }
    const endpoint = (await res.json())?.endpoint;
    if (endpoint?.status === "paused") throw new Error("paused");
    odd = true;
    // Some legacy provider.x.tool IDs resolve to provider.tool.
    if (endpoint?.id !== id && endpoint?.id !== id.replace(".x.", ".")) throw new Error("no matching endpoint");
    if (endpoint.status != null && endpoint.status !== "active") throw new Error(`status ${endpoint.status}`);
    const cost = endpoint.cost;
    if (!Number.isFinite(cost?.usd) || cost.usd < 0 || !["free", "per_result", "per_call", "per_success"].includes(cost.type) || (cost.type === "free" && cost.usd > 0)) {
      throw new Error("no readable USD price");
    }
    // For routed tools cost.usd is the cheapest route. Prospeo bills once per successful page.
    const failures: string[] = [];
    for (const [endpointId, limit, source, rows] of limits) {
      if (endpointId !== id) continue;
      if (cost.type === "per_result" && cost.usd > 0 && !rows) {
        failures.push(`${id} is billed per result now, add the rows one call can return (${source})`);
        continue;
      }
      const price = cost.usd * (cost.type === "per_result" ? rows ?? 1 : 1);
      if (price > limit + 1e-10) failures.push(`${id} limit $${limit}, treg $${price} (${source})`);
    }
    return failures;
  } catch (error) {
    if (odd) unreadable++;
    console.log(`${id} not checked: ${error}`);
    return [];
  }
}

test("paid call limits cover treg's public prices", async () => {
  const pending = [...ids];
  const failures: string[] = [];
  while (pending.length) {
    const batch = await Promise.all(pending.splice(0, 3).map(check));
    failures.push(...batch.flat());
  }
  // One odd answer is no alarm. When most are odd, the catalog changed and this scenario checks nothing.
  if (unreadable > ids.size / 2) failures.push(`treg's catalog changed: ${unreadable} of ${ids.size} answers not readable`);
  if (failures.length) assert.fail(failures.join("\n"));
});
