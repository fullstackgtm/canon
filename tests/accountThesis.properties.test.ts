import { adMetrics } from "../modules/kernel/ads.ts";
import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { gateEvidence, checkOpener, type Strength } from "../modules/examples/account-thesis/gates.ts";

const settings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 400), seed: 7 };
test("a thesis needs verified evidence and unverified quotes cannot yield strong confidence", () => {
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 10 }));
    const strength = tc.draw(gs.sampledFrom(["strong", "indirect", "speculative"] as const));
    const matches = Array.from({ length: count }, () => tc.draw(gs.booleans()));
    const evidence = matches.map((match, i) => ({ quote: match ? `Verbatim operational mandate number ${i}.` : `Fabricated quote number ${i}.`, url: `https://example.com/${i}`, sourceKind: "earnings", verified: tc.draw(gs.booleans()) }));
    const pages = matches.map((_, i) => ({ url: `https://example.com/${i}`, text: `Verbatim operational mandate number ${i}.` }));
    if (!matches.some(Boolean)) { assert.throws(() => gateEvidence(evidence, strength, pages)); return; }
    const result = gateEvidence(evidence, strength, pages);
    assert.deepEqual(result.evidence.map((e) => e.verified), matches);
    const expected: Strength = strength === "strong" && matches.some((x) => !x) ? "indirect" : strength;
    assert.equal(result.strength, expected);
  }, settings);
});
test("opener gate rejects seller names regardless of case and requires an escape hatch", () => {
  hegel.test((tc) => {
    const seller = tc.draw(gs.sampledFrom(["Lumen", "Acme", "CreativeX", "InventoryOS"]));
    const hasSeller = tc.draw(gs.booleans()), escape = tc.draw(gs.booleans());
    const observation = `Your team is expanding${hasSeller ? ` ${seller.toUpperCase()}` : ""}.`;
    const question = `How do decisions cross teams${escape ? ", or is that already handled?" : "?"}`;
    assert.equal(checkOpener(observation, question, seller).length === 0, !hasSeller && escape);
  }, settings);
});

test("ad age buckets partition distinct sampled ads and only the exact metric line verifies", () => {
  hegel.test((tc) => {
    const ages = Array.from({ length: tc.draw(gs.integers({ minValue: 1, maxValue: 50 })) }, () => tc.draw(gs.integers({ minValue: 0, maxValue: 365 })));
    const now = 1800000000000;
    const ads = ages.map((age, i) => ({ ad_archive_id: String(i), start_date: now / 1000 - age * 86400 }));
    const metrics = adMetrics("100001", "Fable Orchard", 500, [...ads, ...ads], now);
    assert.equal(metrics.sampled, ages.length);
    assert.equal(metrics.under30 + metrics.days30to90 + metrics.over90, metrics.sampled);
    const exact = tc.draw(gs.booleans()), sameUrl = tc.draw(gs.booleans()), sampled = tc.draw(gs.booleans());
    if (!sampled) metrics.sampled = 0;
    const quote = exact ? metrics.metricLine : metrics.metricLine.replace("500 active", "501 active");
    const evidence = [{ quote, url: sameUrl ? metrics.url : metrics.url + "&wrong=1", sourceKind: "ad_library", verified: true }];
    if (exact && sameUrl && sampled) {
      const result = gateEvidence(evidence, "strong", [], [metrics]);
      assert.equal(result.evidence[0].verified, true);
      assert.equal(result.strength, "indirect");
    }
    else assert.throws(() => gateEvidence(evidence, "strong", [{ url: metrics.url, text: quote }], [metrics]));
  }, settings);
});

test("workspace methods never run before approval and share one global research budget", async () => {
  const { researchPlan } = await import("../modules/examples/account-thesis/methods.ts");
  hegel.test((tc) => {
    const docs = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 30 })) }, (_, i) => ({ key: `custom-${i}`, version: 1, owner: null, parentKey: null, createdAt: 0, updatedAt: 0, data: {
      label: `Method ${i}`, detects: "Operational delay", source: tc.draw(gs.sampledFrom(["web.search", "jobs", "ads.library"])),
      status: tc.draw(gs.sampledFrom(["proposed", "approved", "retired"])), enabled: tc.draw(gs.booleans()),
      params: [] as string[],
    } }));
    for (const d of docs) d.data.params = d.data.source === "ads.library" ? ["ALL"] : ["{company} {domain} {year}"];
    const plan = researchPlan(docs, "Fable Orchard", "fable.test", 2026);
    for (const m of plan) {
      const original = docs.find(d => d.key === m.key)!;
      assert.equal(original.data.status, "approved"); assert.equal(original.data.enabled, true);
      assert.ok(m.params.every(p => !/[{}]/.test(p)));
    }
    const ran = plan.filter(m => !m.skipped);
    assert.ok(ran.filter(m => m.source === "web.search").flatMap(m => m.params).length <= 4);
    assert.ok(ran.filter(m => m.source === "jobs").length <= 1);
    assert.ok(ran.filter(m => m.source === "ads.library").length <= 1);
    assert.deepEqual(plan, researchPlan([...docs].reverse(), "Fable Orchard", "fable.test", 2026));
  }, settings);
});

test("watches can be active only on their owning live thesis version, and stopping is irreversible", async () => {
  const { lifecycle, diffWatches } = await import("../modules/examples/account-thesis/watches.ts");
  hegel.test(tc => {
    const version = tc.draw(gs.integers({ minValue: 1, maxValue: 20 }));
    const stopped = tc.draw(gs.booleans());
    const watches = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 6 })) }, () => ({ methodKey: "page", lookFor: "Mandate removed", meaning: "retires" as const, evidenceUrl: "https://example.com/", thesisVersion: tc.draw(gs.integers({ minValue: 1, maxValue: 20 })), source: "web.search", params: ["https://example.com/"], baseline: ["An exact purchasing mandate."], active: tc.draw(gs.booleans()), lastChecked: 0, change: "" }));
    const result = lifecycle(watches, version, stopped);
    result.forEach((w,i) => assert.equal(w.active, watches[i].active && watches[i].thesisVersion === version && !stopped));
    assert.deepEqual(lifecycle(result, version, false), result);
    const checked = diffWatches(result, [{ kind: "page", url: "https://example.com/", text: "The mandate has been removed." }], 123);
    assert.equal(diffWatches(checked.watches, [{ kind: "page", url: "https://example.com/", text: "The mandate has been removed." }], 124).hits.length, 0);
    checked.watches.forEach((w,i) => {
      assert.deepEqual(w.baseline, watches[i].baseline);
      assert.equal(Boolean(w.change), result[i].active);
    });
  }, settings);
});

test("the free watch request admits no paid source, inference, company-name lookup or excess pages", async () => {
  const { webWatchRequest } = await import("../modules/kernel/webWatch.ts");
  assert.deepEqual(webWatchRequest({ urls: [], domain: "example.com" }), { urls: [], domain: "example.com" });
  for (const args of [{ urls: [], domain: "Fable Orchard" }, { urls: [], domain: "", source: "ads.library" }, { urls: ["http://example.com/"], domain: "" }, { urls: Array.from({length: 7}, (_,i) => `https://example.com/${i}`), domain: "" }]) assert.throws(() => webWatchRequest(args));
});


test("jobs watches compare sampled title keywords and report only new changes", async () => {
  const { deriveWatches, diffWatches } = await import("../modules/examples/account-thesis/watches.ts");
  const { watches } = deriveWatches([{ methodKey: "hiring", lookFor: "Purchasing owner hired", meaning: "retires", evidenceUrl: "" }], [{ key: "hiring", label: "Hiring", detects: "Unfilled purchasing mandate", source: "jobs", params: ["Purchasing"], skipped: "" }], [], [{ url: "https://example.com/jobs/1", text: "Purchasing Lead\nOwn purchasing" }, { url: "https://example.com/jobs/2", text: "Designer" }], 1);
  assert.deepEqual(watches[0].baseline, ["Purchasing Lead"]);
  const changed = diffWatches(watches, [{ kind: "jobs-read", url: "", text: "" }], 100);
  assert.equal(changed.hits.length, 1);
  assert.match(changed.hits[0].change, /Removed: Purchasing Lead/);
  assert.equal(diffWatches(changed.watches, [{ kind: "jobs-read", url: "", text: "" }], 101).hits.length, 0);
  assert.equal(diffWatches(watches, [], 102).hits.length, 0);
  assert.deepEqual(changed.watches[0].baseline, ["Purchasing Lead"]);
});

test("learning partitions human grades and ignores hidden versions for every group", async () => {
  const { aggregateTheses } = await import("../modules/examples/account-thesis/learning.ts");
  hegel.test(tc => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 40 }));
    const rows = Array.from({ length: count }, (_, i) => {
      const status = tc.draw(gs.sampledFrom(["confirmed", "disproved", "untested"]));
      const by = tc.draw(gs.sampledFrom(["member", "system", ""]));
      return { key: `row-${i}`, version: 1, owner: null, parentKey: null, createdAt: 0, updatedAt: 0, data: { companyId: i % 2 ? "visible" : "hidden", version: i, status, grade: { status, by, note: "Buyer words" }, triggerClass: tc.draw(gs.sampledFrom(["cost", "handoff", "unknown"])), icpIds: [tc.draw(gs.sampledFrom(["icp-a", "icp-b"]))], verifiedMethods: ["method-a", "method-a"] } };
    });
    const visible = rows.filter(r => r.data.companyId === "visible");
    const all = aggregateTheses([...rows, ...rows], ["visible"]);
    const alone = aggregateTheses(visible, ["visible"]);
    assert.deepEqual(all, alone);
    for (const group of all.groups) {
      assert.equal(group.written, group.graded + group.untested);
      assert.equal(group.graded, group.confirmed + group.disproved);
      assert.equal(group.rate, group.known && group.graded >= 5 ? group.confirmed / group.graded : null);
    }
    const methodGroups = all.groups.filter(g => g.kind === "method");
    assert.equal(methodGroups.reduce((n,g) => n + g.written, 0), visible.length);
    assert.equal(methodGroups.reduce((n,g) => n + g.graded, 0), visible.filter(r => r.data.grade.by === "member" && r.data.status !== "untested").length);
    assert.equal(methodGroups.reduce((n,g) => n + g.confirmed, 0), visible.filter(r => r.data.grade.by === "member" && r.data.status === "confirmed").length);
    assert.deepEqual(aggregateTheses(rows, []).groups, []);
  }, settings);
});
