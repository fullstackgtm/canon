import assert from "node:assert/strict";
import { test } from "node:test";
import { SYSTEMS_MAX_AGE, SYSTEMS_RETRY_AFTER_ERROR, systemsStale } from "../convex/lib/companySystemsValidator.ts";

test("a missing read is stale; a clean read lasts 30 days; a read with failed lookups retries after a day", () => {
  const now = 100 * SYSTEMS_MAX_AGE;
  assert.equal(systemsStale(null, now), true);
  assert.equal(systemsStale({ probedAt: now - SYSTEMS_MAX_AGE + 1, errors: [] }, now), false);
  assert.equal(systemsStale({ probedAt: now - SYSTEMS_MAX_AGE - 1, errors: [] }, now), true);
  assert.equal(systemsStale({ probedAt: now - SYSTEMS_RETRY_AFTER_ERROR - 1, errors: ["TXT acme.com: DNS status 2"] }, now), true);
  assert.equal(systemsStale({ probedAt: now - 1000, errors: ["x"] }, now), false);
});
