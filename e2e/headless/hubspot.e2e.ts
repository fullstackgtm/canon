// HubSpot end-to-end: private-token import + incremental resync (zero CRM writes) AND full OAuth 2.0
// connect flow (getAuthUrl -> twin authorization_code -> completeOAuth -> token exchange + sync).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId } from "./harness.ts";

test("HubSpot private-token connect, import, external rename resync, and read-only invariant", { timeout: 180_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const name = (n: string) => `Twin ${n} ${id}`;

  await canon.twins.reset({
    hubspot: {
      companies: [
        { properties: { name: name("Alpha"), domain: `alpha-${id}.example`, industry: "COMPUTER_SOFTWARE", numberofemployees: "120" } },
        { properties: { name: name("Beta"), domain: `beta-${id}.example`, industry: "FINANCIAL_SERVICES", numberofemployees: "45" } },
      ],
      contacts: [
        { properties: { firstname: "Casey", lastname: `Buyer${id}`, email: `casey-${id}@alpha-${id}.example`, jobtitle: "VP RevOps" } },
      ],
      deals: [],
    },
  });

  const connectedAt = Date.now();
  const connected = await canon.hubspot.connectWithToken(`twin:${id}`);
  assert.ok(connected.ok);

  const runs = await canon.syncsSettled("hubspot", connectedAt);
  assert.ok(runs.every((r) => r.status === "success"), `the first import finishes cleanly: ${JSON.stringify(runs)}`);
  // The record service lists what an import wrote a moment after the run ends, one company at a time. Count once both are there.
  const imported = async (n: string) => (await canon.crm.findAccounts(name(n))).filter((r) => r.name === name(n));
  const [alphas, betas] = await canon.eventually("both imported HubSpot companies", async () => {
    const found = await Promise.all([imported("Alpha"), imported("Beta")]);
    return found.every((rows) => rows.length > 0) && found;
  }, 120_000);
  assert.equal(alphas.length, 1, "Alpha imports once");
  assert.equal(betas.length, 1, "Beta imports once");
  const [alpha] = alphas;

  // External user renames Alpha inside HubSpot; incremental resync updates the same Canon company.
  const hsState = await canon.twins.state("hubspot");
  const hsAlpha = hsState.companies.find((c: { properties: Record<string, string | null> }) => c.properties.name === name("Alpha"));
  assert.ok(hsAlpha, "Alpha exists in HubSpot twin");
  await canon.twins.hubspotUpsert("companies", [{ id: hsAlpha.id, properties: { name: name("Alpha Renamed") } }]);

  await canon.hubspot.syncAll();
  const renamed = await canon.eventually(
    "renamed HubSpot company",
    async () => (await canon.crm.findAccounts(name("Alpha Renamed"))).find((r) => r.name === name("Alpha Renamed")),
    60_000,
  );
  assert.equal(renamed.id, alpha.id, "rename updates the same Canon company without duplicating");
  assert.equal((await imported("Beta")).length, 1, "the resync does not import Beta again");

  // Read-only guarantee: import and resync never mutate the customer's HubSpot portal.
  const writes = (await canon.twins.calls("hubspot")).filter(
    (c) => c.method !== "GET" && !/\/search$|\/batch\/read$|access-token-info$/.test(c.path),
  );
  assert.deepEqual(writes, [], "sync sends zero writes to HubSpot");
});

test("HubSpot OAuth 2.0 connect flow exchanges code against twin and rejects reused state/code", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const authCode = `twin-hs-code-${id}`;

  await canon.twins.reset({
    hubspot: {
      portalId: 77_001_234,
      domain: `oauth-${id}.example`,
      validAuthCodes: [authCode],
      companies: [{ properties: { name: `OAuth Co ${id}`, domain: `oauth-co-${id}.example` } }],
      contacts: [],
      deals: [],
    },
  });

  const { authUrl } = await canon.hubspot.getAuthUrl();
  const parsed = new URL(authUrl);
  const state = parsed.searchParams.get("state");
  assert.ok(state && /^[a-f0-9]{64}$/.test(state), "getAuthUrl issues a 64-hex OAuth state");

  const done = await canon.hubspot.completeOAuth(authCode, state);
  assert.equal(done.success, true, "OAuth code exchange succeeds against HubSpot twin");

  // Reusing the one-time state must fail.
  const replay = await canon.hubspot.completeOAuth(authCode, state);
  assert.equal(replay.error, "invalid_state", "OAuth state cannot be replayed");

  const conn = await canon.hubspot.connection();
  assert.equal(conn?.isActive, true);
  assert.equal(conn?.externalOrgDomain, `oauth-${id}.example`);

  const tokenCalls = (await canon.twins.calls("hubspot")).filter((c) => c.path === "/oauth/v1/token" && c.status === 200);
  assert.equal(tokenCalls.length, 1, "HubSpot twin served the OAuth token exchange");

  // Sync imports the OAuth portal's company.
  const oauthCo = await canon.eventually(
    "OAuth HubSpot company imported",
    async () => (await canon.crm.findAccounts(`OAuth Co ${id}`)).find((r) => r.name === `OAuth Co ${id}`),
    90_000,
  );
  assert.ok(oauthCo);
});
