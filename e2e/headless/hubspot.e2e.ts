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
        { id: companyId, properties: { name: name("Alpha"), domain: `alpha-${id}.example`, industry: "COMPUTER_SOFTWARE", numberofemployees: "120", country: "USA", lifecyclestage: "customer" } },
        { id: `6${id}`, properties: { name: name("Beta"), domain: `beta-${id}.example`, industry: "FINANCIAL_SERVICES", numberofemployees: "45", lifecyclestage: "lead" } },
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

  await canon.twins.injectFault({ service: "hubspot", path: "/crm/v3/owners", status: 401, remaining: 1 });
  await assert.rejects(canon.hubspot.connectWithToken("twin:invalid"), /doesn't accept this key/);
  await canon.twins.injectFault({
    service: "hubspot", path: "/crm/v3/owners", status: 403, remaining: 1,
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
  // The company's lifecycle stage says who is a customer; every company has some stage, so another word says nothing.
  const saidOf = async (accountId: string) => {
    const { account } = await canon.client.action(api.records.get, { id: accountId });
    return [account.customerStatus ?? null, account.isCustomer];
  };
  assert.deepEqual(await Promise.all([alpha.id, betas[0].id].map(saidOf)), [["customer", true], [null, false]]);
  // Its country comes as HubSpot spells it, and "USA" fits an ICP for the United States.
  const icpId = await canon.client.mutation(api.icps.create, { name: name("US"), query: "country:us", active: true });
  const fitted = await canon.eventually("Alpha in the ICP for its country", async () => {
    const { account } = await canon.client.action(api.records.get, { id: alpha.id });
    return account.icpIds?.includes(icpId) && account;
  }, 60_000);
  assert.equal(fitted.country, "USA");
  assert.ok(!(await canon.client.action(api.records.get, { id: betas[0].id })).account.icpIds?.includes(icpId));
  await canon.client.mutation(api.icps.remove, { icpId });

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

  // A person says Beta is a customer. Its stage in HubSpot moves on, and says nothing of that.
  await canon.client.action(api.objects.writeScoped, { object: "account", id: betas[0].id, values: { customerStatus: "customer" } });
  await canon.twins.hubspotUpsert("companies", [{ id: `6${id}`, properties: { lifecyclestage: "opportunity" } }, { id: hsAlpha.id, properties: { lifecyclestage: "opportunity" } }]);
  assert.equal((await canon.hubspot.syncAll()).mode, "incremental");
  const renamed = await canon.eventually(
    "renamed HubSpot company",
    async () => (await canon.crm.findAccounts(name("Alpha Renamed"))).find((r) => r.name === name("Alpha Renamed")),
    60_000,
  );
  assert.equal(renamed.id, alpha.id, "rename updates the same Canon company without duplicating");
  assert.equal((await imported("Beta")).length, 1, "the resync does not import Beta again");
  await canon.eventually("HubSpot takes back only its own word", async () =>
    JSON.stringify(await Promise.all([alpha.id, betas[0].id].map(saidOf))) === JSON.stringify([[null, false], ["customer", true]]));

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

test("Connecting HubSpot brings in who was already spoken to, once, and each sync what changed", { timeout: 420_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const [company, buyer, other, sale] = [`71${id}`, `72${id}`, `73${id}`, `74${id}`];
  const spoke = "2026-11-02T15:30:00.000Z";
  await canon.twins.reset({
    hubspot: {
      // A portal of its own, so that the first read is of everything.
      portalId: Number(id.slice(-9)),
      companies: [{ id: company, properties: { name: `History Co ${id}`, domain: `history-${id}.example` } }],
      contacts: [
        { id: buyer, properties: { firstname: "Hana", lastname: `History${id}`, email: `hana@history-${id}.example`, phone: "+14155550177" } },
        { id: other, properties: { firstname: "Omar", lastname: `History${id}`, email: `omar@history-${id}.example` } },
      ],
      deals: [{ id: sale, properties: { dealname: `History Deal ${id}`, amount: "987654999", pipeline: "default", dealstage: "qualifiedtobuy", hubspot_owner_id: "101" } }],
      calls: [{ id: `81${id}`, properties: { hs_timestamp: spoke, hubspot_owner_id: "101", hs_call_title: "Pricing call", hs_call_direction: "OUTBOUND", hs_call_disposition: "f240bbac-87c9-4f6e-bf70-924b57d47db7" } }],
      meetings: [{ id: `82${id}`, properties: { hs_timestamp: "2026-10-01T15:00:00.000Z", hs_meeting_title: "Kickoff", hs_meeting_start_time: "2026-10-01T15:00:00.000Z", hs_meeting_outcome: "COMPLETED" } }],
      notes: [{ id: `83${id}`, properties: { hs_timestamp: "2026-10-02T09:00:00.000Z", hs_note_body: "<p>Wants SSO</p>" } }],
      tasks: [{ id: `84${id}`, properties: { hs_timestamp: "2024-01-05T09:00:00.000Z", hs_task_subject: "Ancient follow-up", hs_task_status: "NOT_STARTED" } }],
      emails: [{ id: `85${id}`, properties: { hs_timestamp: "2026-10-20T10:00:00.000Z", hs_email_subject: "Quote", hs_email_text: "Here it is", hs_email_direction: "EMAIL", hs_email_from_email: "morgan@fullstackgtm.demo", hs_email_to_email: `hana@history-${id}.example` } }],
      associations: {
        "contacts/companies": { [buyer]: [company], [other]: [company] }, "deals/companies": { [sale]: [company] }, "deals/contacts": { [sale]: [buyer] },
        ...Object.fromEntries([["calls", "81"], ["meetings", "82"], ["notes", "83"], ["tasks", "84"], ["emails", "85"]].map(([object, n]) => [`${object}/contacts`, { [`${n}${id}`]: [buyer] }])),
        "calls/deals": { [`81${id}`]: [sale] }, "tasks/deals": { [`84${id}`]: [sale] },
      },
    },
  });
  // The token may not read emails at first.
  await canon.twins.injectFault({ service: "hubspot", path: "/crm/v3/objects/emails*", status: 403, body: { category: "MISSING_SCOPES" } });
  const connectedAt = Date.now();
  await canon.hubspot.connectWithToken(`twin:${id}`);
  const first = await canon.historyIn("hubspot", connectedAt);
  assert.deepEqual([first.skipped, first.keeps, first.error], [["emails"], true, undefined], "it says emails were left out");
  assert.equal(first.counts.find((c: { object: string }) => c.object === "calls")?.count, 1);

  const hana = await canon.eventually("Hana", async () => (await canon.crm.findContacts(`History${id}`)).find((p) => p.fullName === `Hana History${id}`));
  const shown = () => canon.eventually("Hana's calls, meetings, notes and tasks", async () => {
    const rows = await canon.crm.timeline("contact", hana.id);
    return rows.length >= 4 && rows;
  });
  const before = await shown();
  assert.deepEqual(before.map((a) => a.kind).sort(), ["call", "meeting", "note", "task"]);
  const call = await canon.client.query(api.objects.get, { streamId: before.find((a) => a.kind === "call")!.id });
  assert.equal(call.values.callAt, Date.parse(spoke), "the call keeps its date");
  assert.ok(call.values.ownerId, "and its owner");
  const deal = await canon.eventually("the deal's person", async () => {
    const found = await canon.crm.dealWithPeople(`History Deal ${id}`);
    return found?.people.length ? found : undefined;
  });
  assert.deepEqual(deal.people, [hana.id]);
  assert.deepEqual((await canon.crm.timeline("deal", deal.id)).map((a) => a.kind).sort(), ["call", "task"]);
  // Home counts the call as contact, and a follow-up nobody did in 2024 is not due today.
  const row = await canon.eventually("Home's row", async () => {
    const list = await canon.client.action(api.callList.forHome, { today: new Date().toISOString().slice(0, 10) });
    const found = list?.rows.find((r: { id: string }) => r.id === deal.id);
    return found?.lastContact && found;
  }, 90_000);
  assert.deepEqual([row.lastContact.at, row.lastContact.channel, row.reason, row.task], [Date.parse(spoke), "call", "value", null]);

  // Once allowed, the next sync brings the emails, with a call logged since and a new title on the old one.
  await canon.twins.clearFaults();
  const later = "2026-12-01T10:00:00.000Z";
  await canon.twins.hubspotUpsert("calls", [{ id: `81${id}`, properties: { hs_call_title: "Pricing call, signed" } }, { id: `86${id}`, properties: { hs_timestamp: later, hs_call_title: "About nobody" } }]);
  for (const round of [1, 2]) {
    const since = Date.now();
    await canon.hubspot.syncAll();
    const again = await canon.historyIn("hubspot", since);
    assert.deepEqual([again.skipped, again.error], [[], undefined], `sync ${round}`);
    const now = await canon.eventually("the call's new title", async () => {
      const rows = await canon.crm.timeline("contact", hana.id);
      return rows.some((a) => a.subject === "Pricing call, signed") && rows;
    });
    assert.deepEqual(now.map((a) => a.id).sort(), before.map((a) => a.id).sort(), "nothing is added twice");
    assert.deepEqual(await canon.crm.emails(hana.id), [{ at: Date.parse("2026-10-20T10:00:00.000Z"), direction: "outbound", subject: "Quote" }]);
  }
  const writes = (await canon.twins.calls("hubspot")).filter((c) => c.method !== "GET" && !/\/search$|\/batch\/read$|access-token-info$/.test(c.path));
  assert.deepEqual(writes, [], "nothing is written to HubSpot");
});

test("A note logged in Canon is in HubSpot once when an admin allowed it, also after a lost answer and a sync", { timeout: 420_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const company = `91${id}`;
  await canon.twins.reset({ hubspot: { portalId: Number(id.slice(-9)), companies: [{ id: company, properties: { name: `Entry Co ${id}`, domain: `entry-${id}.example` } }] } });
  // With Salesforce connected too, HubSpot could copy it there, and the switch stays off.
  if ((await canon.salesforce.connection())?.isActive) await canon.salesforce.disconnect();
  const connectedAt = Date.now();
  await canon.hubspot.connectWithToken(`twin:${id}`);
  await canon.historyIn("hubspot", connectedAt);
  const account = await canon.eventually("the company", async () => (await canon.crm.findAccounts(`Entry Co ${id}`))[0], 90_000);
  const log = async (body: string) => (await canon.client.action(api.activityTargets.logScoped, { object: "note", values: { body }, targets: [{ object: "account", id: account.id }] })).streamId as string;
  const creates = async () => (await canon.twins.calls("hubspot")).filter((c) => c.method === "POST" && c.path === "/crm/v3/objects/notes").length;
  const status = async (note: string) => (await canon.client.query(api.crmEntries.statuses, { ids: [note] }))[0]?.state;
  const written = (note: string) => canon.eventually("the note in HubSpot", async () => (await status(note)) === "written", 150_000);

  const before = await log("Logged before");
  await canon.client.action(api.crmEntryActions.save, { kinds: ["note"] });
  try {
    const first = await log("Budget approved");
    await written(first);
    await canon.twins.injectFault({ service: "hubspot", method: "POST", path: "/crm/v3/objects/notes", status: 502, after: true, remaining: 1 });
    const second = await log("Its answer is lost");
    await written(second);
    assert.equal(await creates(), 2, "one request each");
    const { notes } = await canon.twins.state("hubspot");
    assert.deepEqual(notes.map((n: { properties: Record<string, string> }) => n.properties.hs_note_body.split("<br>")[0]).sort(), ["Budget approved", "Its answer is lost"]);
    const since = Date.now();
    await canon.hubspot.syncAll();
    await canon.historyIn("hubspot", since);
    assert.deepEqual((await canon.crm.timeline("account", account.id)).filter((a) => a.kind === "note").map((a) => a.id).sort(), [before, first, second].sort(), "reading them back adds nothing");
    assert.equal(await status(before), undefined);
  } finally {
    await canon.twins.clearFaults();
    await canon.client.mutation(api.crmEntries.turnOff, {});
  }
  await log("After it was turned off");
  assert.equal(await creates(), 2);
});

test("A deal moved in Canon is moved in HubSpot once an admin allowed it, and follows HubSpot again", { timeout: 420_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const [saleId, wonId] = [`95${id}`, `96${id}`];
  await canon.twins.reset({ hubspot: { portalId: Number(id.slice(-9)), deals: [
    { id: saleId, properties: { dealname: `Moving Deal ${id}`, amount: "1000", closedate: "2027-03-01T00:00:00.000Z", pipeline: "default", dealstage: "qualifiedtobuy" } },
    { id: wonId, properties: { dealname: `Other Deal ${id}`, amount: "10", closedate: "2027-03-01T00:00:00.000Z", pipeline: "default", dealstage: "contractsent" } },
  ] } });
  if ((await canon.salesforce.connection())?.isActive) await canon.salesforce.disconnect();
  const connectedAt = Date.now();
  await canon.hubspot.connectWithToken(`twin:${id}`);
  await canon.syncsSettled("hubspot", connectedAt);
  const streamId = (await canon.eventually("the deal", async () => (await canon.crm.dealWithPeople(`Moving Deal ${id}`))?.id, 90_000)) as string;
  const edit = async (values: Record<string, unknown>) => assert.equal((await canon.client.action(api.objects.writeScoped, { object: "deal", streamId, values })).status, "applied");
  const status = () => canon.client.query(api.crmDeals.status, { streamId });
  const settled = (state: string) => canon.eventually(`the deal ${state}`, async () => { const s = await status(); return s?.state === state && s; }, 150_000);
  const there = async () => (await canon.twins.state("hubspot")).deals.find((d: { id: string }) => d.id === saleId).properties;
  const here = async () => (await canon.client.query(api.objects.get, { streamId })).values;
  const writes = async () => (await canon.twins.calls("hubspot")).filter((c) => c.method === "PATCH").length;

  assert.equal((await canon.client.query(api.crmDeals.staysHere, { streamId }))?.crm, "hubspot");
  await canon.client.action(api.crmEntryActions.save, { kinds: ["deal"] });
  try {
    assert.equal(await canon.client.query(api.crmDeals.staysHere, { streamId }), null);
    await edit({ stage: "contractsent", amount: 250_050 });
    await settled("in");
    assert.deepEqual([(await there()).dealstage, (await there()).amount, await writes()], ["contractsent", "2500.5", 1]);
    await canon.hubspot.syncAll();
    assert.deepEqual([(await status())?.state, await writes()], ["in", 1], "a sync brings nothing back and sends nothing");

    await canon.twins.hubspotUpsert("deals", [{ id: saleId, properties: { dealstage: "presentationscheduled" } }]);
    await canon.hubspot.syncAll();
    await canon.eventually("the colleague's stage", async () => (await here()).stage === "presentationscheduled");

    // Both at once: nothing is overwritten until someone chooses.
    await canon.twins.hubspotUpsert("deals", [{ id: saleId, properties: { amount: "3000" } }]);
    await edit({ amount: 400_000 });
    const out = await settled("out");
    assert.deepEqual([(await there()).amount, (await here()).amount, out.apart], ["3000", 400_000, [{ field: "amount", value: 300_000 }]]);
    await canon.client.mutation(api.crmDeals.send, { streamId, over: [{ field: "amount", seen: 300_000 }] });
    await settled("in");
    assert.equal((await there()).amount, "4000");
    assert.deepEqual(await canon.client.query(api.fieldClaims.forRecord, { streamId }), []);
  } finally {
    await canon.client.mutation(api.crmEntries.turnOff, {});
    // Nobody owns these. Left open, they are what Home lists for this person in the tests that follow, before other people's deals.
    await canon.twins.hubspotUpsert("deals", [saleId, wonId].map((deal) => ({ id: deal, properties: { dealstage: "closedlost" } })));
    await canon.hubspot.syncAll();
  }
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
