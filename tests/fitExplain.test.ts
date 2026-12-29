import assert from "node:assert/strict";
import { test } from "node:test";
import { fitUnderWeights } from "../convex/lib/fitWeights.ts";
import { explainFit, explainGates, parseCitation } from "../convex/lib/fitExplain.ts";
import { evidenceText } from "../convex/lib/research/agentLoop.ts";
import type { IcpGate, IcpWeights } from "../convex/lib/recordContract.ts";

const weights: IcpWeights = {
  industries: { "computer software": 40, internet: 30 },
  countries: { "united states": 25 },
  employeeBands: [{ min: 51, max: 200, weight: 25 }, { min: 201, max: 500, weight: 8 }],
};

test("explainFit lists the terms of the stored score and refuses a score it cannot reproduce", () => {
  const hit = { industry: "Computer Software", country: "united kingdom", employees: 120 };
  const fit = fitUnderWeights(hit, weights);
  const explained = explainFit(hit, weights, fit);
  assert.equal(explained?.total, fit * 100);
  assert.deepEqual(explained?.reasons.map((r) => [r.dimension, r.points, r.matched]), [
    ["industry", 40, true],
    ["country", 0, false],
    ["employees", 25, true],
  ]);
  // The workspace was re-scored with weights this copy has not seen: no explanation beats a wrong one.
  assert.equal(explainFit(hit, weights, 0.99), null);
  assert.equal(explainFit(hit, {}, fit), null);
});

test("parseCitation reads the quote and URL of a research fact and nothing else", () => {
  const evidence = evidenceText({ quote: 'We serve "mid-market" teams', sourceUrl: "https://acme.example/about" });
  assert.deepEqual(parseCitation(evidence), { quote: 'We serve "mid-market" teams', sourceUrl: "https://acme.example/about" });
  assert.equal(parseCitation("imported from Salesforce"), null);
  assert.equal(parseCitation('"quote"\n\nSource: javascript:alert(1)'), null);
});

test("a company is outside an ICP only by something known, and otherwise not ranked yet", () => {
  const gate: IcpGate = {
    id: "i", base: 0, max: 100, industries: { software: 50 }, countries: { "united states": 25 }, employees: [{ min: 51, max: 200, weight: 25 }],
    excludeIndustries: [], excludeCountries: [], custom: [],
  };
  const why = (account: { industry?: string; country?: string; employees?: number }, gates = [gate]) => {
    const e = explainGates({ ...account, icpIds: [] }, gates, 0, () => "Mid-market");
    return [e?.unranked ?? false, e?.reasons[0].text];
  };
  const us = { industry: "software", country: "United States" };
  assert.deepEqual(why(us), [true, "Not ranked in Mid-market yet: its size is not known"]);
  assert.deepEqual(why({ ...us, employees: 9000 }), [false, "Not in Mid-market: 9000 employees is outside its sizes"]);
  // What rules it out is said before what is missing.
  assert.deepEqual(why({ country: "France" }), [false, "Not in Mid-market: country France is outside it"]);
  // One ICP it may still fit is enough.
  assert.equal(why({ ...us, employees: 9000 }, [gate, { ...gate, employees: [], buyer: { levels: ["vp"], departments: [], topics: [], titles: [], exclude: [] } }])[0], true);
});
