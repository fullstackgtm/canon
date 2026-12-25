// HubSpot end-to-end: private-token import + incremental resync (zero CRM writes) AND full OAuth 2.0
// connect flow (getAuthUrl -> twin authorization_code -> completeOAuth -> token exchange + sync).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { api, runId } from "./harness.ts";

test("HubSpot private-token connect, import, external rename resync, and read-only invariant", { timeout: 180_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const companyId = `1${id}`;
  const contactId = `2${id}`;
  const saleId = `3${id}`;
  const name = (n: string) => `Twin ${n} ${id}`;

  await canon.twins.reset({
    hubspot: {
      companies: [
        { id: companyId, properties: { name: name("Alpha"), domain: `alpha-${id}.example`, industry: "COMPUTER_SOFTWARE", numberofemployees: "120" } },
        { id: `6${id}`, properties: { name: name("Beta"), domain: `beta-${id}.example`, industry: "FINANCIAL_SERVICES", numberofemployees: "45" } },
      ],
      contacts: [
        { id: contactId, properties: { firstname: "Casey", lastname: `Buyer${id}`, email: `casey-${id}@alpha-${id}.example`, jobtitle: "VP RevOps" } },
        { id: `5${id}`, properties: { firstname: "Morgan", lastname: `Buyer${id}` } },
      ],
      deals: [
        { id: saleId, properties: { dealname: name("Sale"), amount: "1234.56", closedate: "2027-03-01T00:00:00.000Z", pipeline: "default", dealstage: "qualifiedtobuy", hubspot_owner_id: "101" } },
        { id: `4${id}`, properties: { dealname: name("Renewal"), pipeline: "7001", dealstage: "7001001", hubspot_owner_id: "102" } },
      ],
      associations: { "contacts/companies": { [contactId]: [companyId] }, "deals/companies": { [saleId]: [companyId] } },
    },
  });

  await canon.twins.injectFault({ service: "hubspot", path: "/account-info/v3/details", status: 401, remaining: 1 });
  await assert.rejects(canon.hubspot.connectWithToken("twin:invalid"), /rejected this token/);
  await canon.twins.injectFault({
    service: "hubspot", path: "/oauth/v2/private-apps/get/access-token-info", status: 200, remaining: 1,
    body: { scopes: ["crm.objects.contacts.read", "crm.objects.companies.read", "crm.objects.deals.read"] },
  });
  await assert.rejects(canon.hubspot.connectWithToken("twin:limited"), /missing crm.objects.owners.read/);

  const connectedAt = Date.now();
  const connected = await canon.hubspot.connectWithToken(`twin:${id}`);
  assert.ok(connected.ok);

  const runs = await canon.syncsSettled("hubspot", connectedAt);
  assert.ok(runs.every((r) => r.status === "success"), `the first import finishes cleanly: ${JSON.stringify(runs)}`);
  const counts = runs.find((run) => run.trigger === "oauth")?.counts;
  assert.deepEqual([counts?.accounts, counts?.contacts, counts?.deals], [2, 2, 2]);
  const steps = await canon.client.query(api.onboarding.getSteps, {});
  assert.ok(steps.some((step: { id: string; done: boolean }) => step.id === "connect_crm" && step.done));
  // The record service lists what an import wrote a moment after the run ends, one company at a time. Count once both are there.
  const imported = async (n: string) => (await canon.crm.findAccounts(name(n))).filter((r) => r.name === name(n));
  const [alphas, betas] = await canon.eventually("both imported HubSpot companies", async () => {
    const found = await Promise.all([imported("Alpha"), imported("Beta")]);
    return found.every((rows) => rows.length > 0) && found;
  }, 120_000);
  assert.equal(alphas.length, 1, "Alpha imports once");
  assert.equal(betas.length, 1, "Beta imports once");
  const [alpha] = alphas;

  const checkImport = async () => {
    const people = await canon.eventually("both HubSpot contacts", async () => {
      const rows = await canon.crm.findContacts(`Buyer${id}`);
      return rows.length >= 2 && rows;
    });
    assert.equal(people.length, 2);
    const buyer = people.find((person) => person.email === `casey-${id}@alpha-${id}.example`);
    assert.equal(buyer?.accountId, alpha.id);
    assert.ok(people.some((person) => person.fullName === `Morgan Buyer${id}` && !person.email));
    const company = await canon.client.action(api.records.get, { id: alpha.id });
    assert.ok(company.contacts.some((person: { id: string }) => person.id === buyer?.id));
    // The sync sets a deal's company once the register has it, a moment after the run ends.
    const deals = await canon.eventually("the HubSpot deal at its company", async () => {
      const rows = (await canon.client.query(api.deals.list, {})).filter((deal: { name: string }) => deal.name.endsWith(id));
      return rows.some((deal: { name: string; companyId?: string }) => deal.name === name("Sale") && deal.companyId) && rows;
    });
    assert.equal(deals.length, 2);
    const sale = deals.find((deal: { name: string }) => deal.name === name("Sale"));
    assert.equal(sale.companyId, alpha.id);
    assert.equal(sale.amount, 123456);
    assert.equal(sale.closeDate, "2027-03-01");
    assert.equal(sale.primaryRepName, "Morgan Lee");
    const renewal = deals.find((deal: { name: string }) => deal.name === name("Renewal"));
    assert.equal(renewal.company.kind, "none");
    assert.equal(renewal.primaryRepName, "Avery Kim");
    return [buyer?.id, sale._id, renewal._id];
  };
  const originals = await checkImport();
  await canon.eventually("HubSpot stage labels in opportunity search", async () => {
    const deal = await canon.client.query(api.objects.describe, { object: "deal", includeMethods: false });
    const stages = deal.fields.find((field: { apiName: string }) => field.apiName === "stage")?.options;
    const result = await canon.client.action(api.objects.search, { q: name("Renewal"), limit: 30, perObject: 5 });
    const hit = result.hits.find((row: { title: string }) => row.title === name("Renewal"));
    return stages?.some((o: { value: string; label: string }) => o.value === hit?.detail?.stage && o.label === "Renewal due");
  });

  // External user renames Alpha inside HubSpot; incremental resync updates the same Canon company.
  const hsState = await canon.twins.state("hubspot");
  const hsAlpha = hsState.companies.find((c: { properties: Record<string, string | null> }) => c.properties.name === name("Alpha"));
  assert.ok(hsAlpha, "Alpha exists in HubSpot twin");
  await canon.twins.hubspotUpsert("companies", [{ id: hsAlpha.id, properties: { name: name("Alpha Renamed") } }]);

  assert.equal((await canon.hubspot.syncAll()).mode, "incremental");
  const renamed = await canon.eventually(
    "renamed HubSpot company",
    async () => (await canon.crm.findAccounts(name("Alpha Renamed"))).find((r) => r.name === name("Alpha Renamed")),
    60_000,
  );
  assert.equal(renamed.id, alpha.id, "rename updates the same Canon company without duplicating");
  assert.equal((await imported("Beta")).length, 1, "the resync does not import Beta again");

  await canon.twins.injectFault({ service: "hubspot", path: "/crm/v3/owners", status: 403, body: { message: "Owners permission removed" } });
  try {
    await assert.rejects(canon.hubspot.syncAll());
    const failed = await canon.hubspot.connection();
    assert.equal(failed?.lastSyncStatus, "error");
    assert.ok(failed.lastSyncError);
  } finally {
    await canon.twins.clearFaults();
  }
  assert.equal((await canon.hubspot.syncAll()).mode, "full");
  const recovered = await canon.hubspot.connection();
  assert.equal(recovered?.lastSyncStatus, "success");
  assert.ok(!recovered.lastSyncError);
  assert.deepEqual(await checkImport(), originals);
  assert.equal((await imported("Alpha Renamed")).length, 1);
  assert.equal((await imported("Alpha")).length, 0);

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
