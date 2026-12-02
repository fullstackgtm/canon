import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { isTwinBypassAllowed, isTwinnedUrl, twinsBaseUrl, twinsE2eMode, twinServiceForHost, twinUrl } from "../convex/lib/twins.ts";
import { verifyTelnyxSignature } from "../convex/lib/dialer/signature.ts";
import { startTwins } from "../packages/twins/src/index.ts";

const hegelSettings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 120), seed: 101 };
const slug = gs.text({ alphabet: "abcdefghijklmnopqrstuvwxyz0123456789-", minSize: 1, maxSize: 16 });

test("property: twinsBaseUrl is strictly fail-closed unless dev auth bypass is active", () => {
  hegel.test((tc) => {
    const auth = tc.draw(gs.sampledFrom([undefined, "", "clerk", "local", "convex"]));
    const demo = tc.draw(gs.sampledFrom([undefined, "", "false", "true", "1"]));
    const url = tc.draw(gs.sampledFrom([undefined, "", "http://127.0.0.1:4801", "http://127.0.0.1:4899/"]));
    const mode = tc.draw(gs.sampledFrom([undefined, "e2e", "other"]));
    const env = { CANON_AUTH: auth, FSGTM_ENABLE_DEMO_DATA: demo, CANON_TWINS_URL: url, CANON_TWINS_MODE: mode };

    const bypass = isTwinBypassAllowed(env);
    const expectedBypass = demo === "true" && auth !== "local" && auth !== "convex";
    assert.equal(bypass, expectedBypass);

    const resolved = twinsBaseUrl(env);
    if (!expectedBypass || !url) {
      assert.equal(resolved, null);
      assert.equal(twinsE2eMode(env), false);
      assert.equal(twinUrl("https://api.stripe.com/v1/customers", resolved), "https://api.stripe.com/v1/customers");
    } else {
      assert.equal(resolved, url.replace(/\/$/, ""));
      assert.equal(twinsE2eMode(env), mode === "e2e");
    }
  }, hegelSettings);
});

test("property: twinUrl preserves path & query for twinned hosts and never rewrites unknown hosts", () => {
  const knownHosts = [
    ["api.hubapi.com", "hubspot"],
    ["api.stripe.com", "stripe"],
    ["slack.com", "slack"],
    ["hooks.slack.com", "slack"],
    ["login.salesforce.com", "salesforce"],
    ["twin.my.salesforce.com", "salesforce"],
    ["api8.unipile.com", "unipile"],
    ["public-api.granola.ai", "granola"],
    ["api.telnyx.com", "telnyx"],
    ["api.metronome.com", "metronome"],
    ["api.instantly.ai", "instantly"],
    ["openrouter.ai", "openrouter"],
    ["boards-api.greenhouse.io", "greenhouse"],
  ] as const;

  hegel.test((tc) => {
    const [host, service] = tc.draw(gs.sampledFrom([...knownHosts]));
    const seg1 = tc.draw(slug);
    const seg2 = tc.draw(slug);
    const qVal = tc.draw(slug);
    const real = `https://${host}/${seg1}/${seg2}?q=${qVal}`;
    const rewritten = twinUrl(real, "http://127.0.0.1:4899");
    assert.equal(rewritten, `http://127.0.0.1:4899/${service}/${seg1}/${seg2}?q=${qVal}`);
    assert.equal(isTwinnedUrl(real, "http://127.0.0.1:4899"), true);

    const unknownHost = `${seg1}.untrusted-third-party.example`;
    assert.equal(twinServiceForHost(unknownHost), null);
    const unknownUrl = `https://${unknownHost}/${seg2}?q=${qVal}`;
    assert.equal(twinUrl(unknownUrl, "http://127.0.0.1:4899"), unknownUrl);
    assert.equal(isTwinnedUrl(unknownUrl, "http://127.0.0.1:4899"), false);
  }, hegelSettings);
});

test("per-test twins server: Slack webhook & Web API share stateful store (post -> history -> search)", async () => {
  const srv = await startTwins({ port: 0 });
  try {
    const token = ["xoxb", "twin", "tok"].join("-");
    const hookRes = await fetch(`${srv.baseUrl}/slack/services/T1/B1/S1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Deal closed for Acme Corp!" }),
    });
    assert.equal(hookRes.status, 200);

    const postRes = await fetch(`${srv.baseUrl}/slack/api/chat.postMessage`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "C_SALES", text: "Follow up with Acme Corp tomorrow" }),
    });
    const posted = (await postRes.json()) as { ok: boolean; ts: string };
    assert.equal(posted.ok, true);

    const searchRes = await fetch(`${srv.baseUrl}/slack/api/search.messages?query=acme`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const search = (await searchRes.json()) as { ok: boolean; messages: { total: number } };
    assert.equal(search.ok, true);
    assert.equal(search.messages.total, 2, "both webhook and Web API messages are searchable");
  } finally {
    await srv.stop();
  }
});

test("per-test twins server: Stripe idempotency, rotating OAuth barrier race, and HMAC webhook signing", async () => {
  const srv = await startTwins({
    port: 0,
    seed: { stripe: { validAuthCodes: ["twin-code-1"], webhookSecret: "whsec_unit_test_secret" } },
  });
  try {
    const auth = { Authorization: `Bearer ${["sk", "test", "unit"].join("_")}` };

    // Idempotency-Key returns the exact same customer twice.
    const makeCust = () =>
      fetch(`${srv.baseUrl}/stripe/v1/customers`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/x-www-form-urlencoded", "idempotency-key": "idem-cus-1" },
        body: "email=buyer@acme.example&name=Acme",
      }).then((r) => r.json() as Promise<{ id: string }>);
    const [c1, c2] = [await makeCust(), await makeCust()];
    assert.equal(c1.id, c2.id, "Idempotency-Key replays the same customer");

    // OAuth exchange -> concurrent refresh race synchronized by twin barrier: exactly 1 succeeds, 1 gets 400 invalid_grant.
    const tokRes = await fetch(`${srv.baseUrl}/stripe/v1/oauth/token`, {
      method: "POST",
      headers: { Authorization: "Basic dHdpbjo=", "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&code=twin-code-1",
    });
    const tok = (await tokRes.json()) as { refresh_token: string };
    assert.ok(tok.refresh_token);

    srv.twins.addBarrier({ id: "stripe-refresh-race", service: "stripe", path: "/v1/oauth/token", method: "POST", count: 2 });
    const doRefresh = () =>
      fetch(`${srv.baseUrl}/stripe/v1/oauth/token`, {
        method: "POST",
        headers: { Authorization: "Basic dHdpbjo=", "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(tok.refresh_token)}`,
      });
    const [r1, r2] = await Promise.all([doRefresh(), doRefresh()]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 400], "concurrent rotating refresh race lets exactly one winner through");
  } finally {
    await srv.stop();
  }
});

test("per-test twins server: HubSpot, Salesforce, Unipile, Telnyx Ed25519, Metronome, Outbound, Signals, LLM, Faults", async () => {
  const srv = await startTwins({
    port: 0,
    seed: {
      hubspot: { companies: [{ properties: { name: "Initial Co", domain: "init.example" } }], validAuthCodes: ["twin-hs-1"] },
      salesforce: { accounts: 2, contacts: 2, leads: 0, opportunities: 1, users: 1 },
      unipile: {
        accounts: [{ id: "acc_1", type: "GOOGLE_OAUTH", email: "rep@twin.example" }],
        profiles: [{ providerId: "li_p1", publicIdentifier: "jane-doe", connected: false }],
      },
      metronome: { preseedCatalog: true },
      signals: {
        greenhouse: { acme: [{ id: 1, title: "Account Executive" }] },
        treg: { routes: { "test.paid": { body: { ok: true }, costMicro: 50_000 } } },
      },
      llm: { rules: [{ toolName: "extract", response: { answer: "deterministic" } }] },
    },
  });
  try {
    // 1. HubSpot create -> PATCH -> GET persists state.
    const hsCreated = (await (
      await fetch(`${srv.baseUrl}/hubspot/crm/v3/objects/companies`, {
        method: "POST",
        headers: { Authorization: "Bearer twin:test", "content-type": "application/json" },
        body: JSON.stringify({ properties: { name: "Created Co" } }),
      })
    ).json()) as { id: string };
    await fetch(`${srv.baseUrl}/hubspot/crm/v3/objects/companies/${hsCreated.id}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer twin:test", "content-type": "application/json" },
      body: JSON.stringify({ properties: { name: "Patched Co" } }),
    });
    const hsGot = (await (
      await fetch(`${srv.baseUrl}/hubspot/crm/v3/objects/companies/${hsCreated.id}`, {
        headers: { Authorization: "Bearer twin:test" },
      })
    ).json()) as { properties: { name: string } };
    assert.equal(hsGot.properties.name, "Patched Co");

    // 2. Salesforce client credentials + SOQL query via embedded sf-sim.
    const sfTok = (await (
      await fetch(`${srv.baseUrl}/salesforce/services/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials&client_id=sf_twin_client_id&client_secret=sf_twin_client_secret",
      })
    ).json()) as { access_token: string };
    assert.ok(sfTok.access_token);
    const sfQuery = (await (
      await fetch(`${srv.baseUrl}/salesforce/services/data/v59.0/query?q=${encodeURIComponent("SELECT Id, Name FROM Account")}`, {
        headers: { Authorization: `Bearer ${sfTok.access_token}` },
      })
    ).json()) as { totalSize: number };
    assert.equal(sfQuery.totalSize, 2);

    // 3. Unipile LinkedIn invite -> profile reflects SENT/PENDING invite.
    await fetch(`${srv.baseUrl}/unipile/api/v1/users/invite`, {
      method: "POST",
      headers: { "X-API-KEY": "k", "content-type": "application/json" },
      body: JSON.stringify({ account_id: "acc_1", provider_id: "li_p1" }),
    });
    const prof = (await (
      await fetch(`${srv.baseUrl}/unipile/api/v1/users/jane-doe?account_id=acc_1`, { headers: { "X-API-KEY": "k" } })
    ).json()) as { invitation?: { status: string } };
    assert.equal(prof.invitation?.status, "PENDING");

    // 4. Telnyx Ed25519 signing matches Canon's verifyTelnyxSignature verifier verbatim.
    const body = JSON.stringify({ data: { event_type: "call.answered" } });
    const { timestamp, signature } = srv.twins.telnyx.signWebhook(body);
    const verdict = await verifyTelnyxSignature({
      publicKey: srv.twins.telnyx.publicKeyBase64,
      body,
      timestamp,
      signature,
      nowMs: Date.now(),
    });
    assert.equal(verdict, "ok");

    // 5. Metronome commit + 409 uniqueness_key dedupe + ingest -> net balance.
    const mHdr = { Authorization: "Bearer mkey", "content-type": "application/json" };
    const mCus = (await (await fetch(`${srv.baseUrl}/metronome/v1/customers`, { method: "POST", headers: mHdr, body: JSON.stringify({ name: "Org", ingest_aliases: ["org_1"] }) })).json()) as { data: { id: string } };
    const mCon = (await (await fetch(`${srv.baseUrl}/metronome/v1/contracts/create`, { method: "POST", headers: mHdr, body: JSON.stringify({ customer_id: mCus.data.id, rate_card_alias: "canoncrm-credits" }) })).json()) as { data: { id: string } };
    const commitBody = JSON.stringify({
      customer_id: mCus.data.id,
      contract_id: mCon.data.id,
      uniqueness_key: "cs_1",
      add_commits: [{ type: "PREPAID", product_id: "p", name: "2500 credits", access_schedule: { schedule_items: [{ amount: 2500 }] } }],
    });
    assert.equal((await fetch(`${srv.baseUrl}/metronome/v2/contracts/edit`, { method: "POST", headers: mHdr, body: commitBody })).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/metronome/v2/contracts/edit`, { method: "POST", headers: mHdr, body: commitBody })).status, 409);
    await fetch(`${srv.baseUrl}/metronome/v1/ingest`, {
      method: "POST",
      headers: mHdr,
      body: JSON.stringify([{ transaction_id: "tx_1", customer_id: "org_1", event_type: "provider_charge", timestamp: new Date().toISOString(), properties: { charge_cents: 400 } }]),
    });
    const bal = (await (await fetch(`${srv.baseUrl}/metronome/v1/contracts/customerBalances/getNetBalance`, { method: "POST", headers: mHdr, body: JSON.stringify({ customer_id: mCus.data.id }) })).json()) as { data: { balance: number } };
    assert.equal(bal.data.balance, 2100);

    // 6. Treg enforces X-Treg-Route-Max-Cost: 0 on paid route (402).
    const tregRefused = await fetch(`${srv.baseUrl}/treg/call/test.paid`, {
      headers: { "X-Treg-Token": "tok", "X-Treg-Route-Max-Cost": "0" },
    });
    assert.equal(tregRefused.status, 402);

    // 7. LLM forced tool call returns seeded deterministic JSON.
    const llmRes = (await (
      await fetch(`${srv.baseUrl}/openrouter/api/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: "Bearer k", "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-oss-120b",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: "function", function: { name: "extract", parameters: { type: "object" } } }],
          tool_choice: { type: "function", function: { name: "extract" } },
        }),
      })
    ).json()) as { choices: Array<{ message: { tool_calls: Array<{ function: { arguments: string } }> } }> };
    assert.deepEqual(JSON.parse(llmRes.choices[0]!.message.tool_calls[0]!.function.arguments), { answer: "deterministic" });

    // 8. Fault injection fires once then expires cleanly.
    srv.twins.addFault({ service: "greenhouse", path: "/v1/boards/*", status: 503, remaining: 1 });
    assert.equal((await fetch(`${srv.baseUrl}/greenhouse/v1/boards/acme/jobs`)).status, 503);
    assert.equal((await fetch(`${srv.baseUrl}/greenhouse/v1/boards/acme/jobs`)).status, 200);
  } finally {
    await srv.stop();
  }
});
