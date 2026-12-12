import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeFunnel } from "../convex/lib/researchFunnel.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const DAY = 86_400_000;

test("summarizeFunnel counts runs, domains, outcomes and waitlist per UTC day", () => {
  const summary = summarizeFunnel(
    [
      { id: "a", domain: "acme.com", status: "ready", createdAt: NOW - 1000, firstResultAt: NOW - 1000, feedback: [{ step: "team", vote: "down" }] },
      { id: "b", domain: "acme.com", status: "failed", createdAt: NOW - 2000, error: "no site" },
      { id: "c", domain: "beta.io", status: "ready", createdAt: NOW - DAY, claimedAt: NOW },
      { id: "old", domain: "old.com", status: "ready", createdAt: NOW - 40 * DAY, cached: true },
    ],
    [{ sessionId: "a", email: "x@acme.com", createdAt: NOW }],
    NOW,
    30,
  );
  assert.deepEqual(summary.totals, { runs: 3, domains: 2, ready: 2, failed: 1, waitlisted: 1, claimed: 1 });
  assert.deepEqual(summary.days[0], { day: "2026-12-05", runs: 2, domains: 1, ready: 1, failed: 1, waitlisted: 1, claimed: 0 });
  assert.equal(summary.days[1].runs, 1);
  assert.equal(summary.days.length, 31);
  assert.deepEqual(summary.downVotes, [{ step: "team", count: 1 }]);
  assert.deepEqual(summary.recent.map((row) => row.id), ["a", "b", "c", "old"]);
  assert.equal(summary.recent[0].waitlist?.email, "x@acme.com");
  assert.equal(summary.recent[0].firstResultMs, 0);
  assert.equal(summary.recent[0].savedMs, 1000);
  assert.equal(summary.recent[1].firstResultMs, null);
  assert.equal(summary.recent[1].error, "no site");
});
