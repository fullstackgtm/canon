import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex } from "./convexHandlers.ts";

test("Stripe GETs back off on transient GET failures and respect Retry-After and the retry budget", async () => {
  const waits: number[] = [];
  const responses: Response[] = [];
  const stripe = loadConvex(["stripeActions.ts"], {
    "lib/tokenHelpers.ts": real => ({ ...real, decryptFromStorage: async () => "fixture" }),
  }, {
    fetch: async () => {
      const response = responses.shift();
      assert.ok(response, "unexpected retry");
      return response;
    },
    setTimeout: (resolve: () => void, ms: number) => { waits.push(ms); resolve(); },
  })["stripeActions.ts"];
  const connect = () => stripe.connect.handler({
    runQuery: async () => ({ role: "admin", orgId: "org", _id: "admin" }),
    runMutation: async () => {},
  }, { secretKey: "rk_fixture" });
  const emptyPage = () => Response.json({ data: [], has_more: false });
  responses.push(new Response(null, { status: 429, headers: { "Retry-After": "2" } }), new Response(null, { status: 503 }), emptyPage(), emptyPage());
  const result = await stripe.importRevenue.handler({
    runQuery: async () => ({ role: "admin", orgId: "org", _id: "admin", isActive: true }),
    runMutation: async () => ({ updated: 0 }),
  }, {});
  assert.equal(result.contracts, 0);
  assert.equal(responses.length, 0);
  assert.deepEqual(waits.splice(0), [2000, 500]);
  for (const status of [401, 429]) {
    responses.push(new Response(null, { status, headers: { "Retry-After": "3600" } }));
    await assert.rejects(connect(), new RegExp("HTTP " + status));
    assert.deepEqual(waits, []);
  }
  responses.push(...Array.from({ length: 4 }, () => new Response(null, { status: 500 })));
  await assert.rejects(connect(), /HTTP 500/);
  assert.deepEqual(waits, [250, 500, 1000]);
});
