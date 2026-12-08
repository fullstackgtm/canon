import assert from "node:assert/strict";
import test from "node:test";
import { researchArgs, runBelongsToOrg } from "../convex/lib/prospectResearch.ts";

test("licensed company values never enter research arguments and retries share a workspace-domain key", () => {
  const input = { domain: "https://www.Acme.com/path", name: "Licensed Name", employees: 123, industry: "Software", country: "United States", handle: " @sam ", evidence: " a post " };
  assert.deepEqual(researchArgs(input, "org-a"), { domain: "acme.com", source: "extension", externalId: "ext:org-a:acme.com", triggerMeta: { handle: "@sam", evidence: "a post" } });
  assert.equal(researchArgs({ domain: "acme.com" }, "org-a").externalId, researchArgs(input, "org-a").externalId);
  assert.notEqual(researchArgs(input, "org-b").externalId, researchArgs(input, "org-a").externalId);
});

test("research status refuses unowned legacy runs and another workspace's run", () => {
  assert.equal(runBelongsToOrg({ orgId: "org-a" }, "org-a"), true);
  for (const run of [null, {}, { orgId: "org-b" }]) assert.equal(runBelongsToOrg(run, "org-a"), false);
});

import { audienceIcpIds } from "../convex/lib/prospectResearch.ts";
test("audience ICP extraction includes related positive membership and ignores exclusions", () => {
  assert.deepEqual(audienceIcpIds({filter: [{field: "accountIcpIds", op: "hasAny", value: ["a", "b", "a"]}, {field: "accountIcpIds", op: "neq", value: "c"}], related: [{filter: [{field: "accountIcpIds", op: "eq", value: "d"}, {field: "other", op: "hasAny", value: ["e"]}]}]}), ["a", "b", "d"]);
  assert.deepEqual(audienceIcpIds({filter: [{field: "accountIcpIds", op: "hasAny", value: [null, 2]}]}), []);
});
