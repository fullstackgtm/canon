// Salesforce end-to-end: Client Credentials connect against https://twin.my.salesforce.com (backed by
// packages/sf-sim), full sync + external Salesforce edit resync, plus OAuth 2.0 + PKCE connect flow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { SALES_PROCESSES } from "../../packages/sf-sim/src/schema.ts";
import { createDriver } from "./driver.ts";
import { api, runId } from "./harness.ts";

test("Salesforce client-credentials connect, sync, and external edit resync through sf-sim twin", { timeout: 180_000 }, async () => {
  const canon = createDriver();
  const id = runId();

  await canon.twins.reset({
    salesforce: {
      seed: 11,
      accounts: 3,
      contacts: 4,
      leads: 0,
      opportunities: 2,
      users: 2,
      domain: "https://twin.my.salesforce.com",
      clientId: "twin_sf_key",
      clientSecret: "twin_sf_secret",
    },
  });

  // Invalid credentials are refused cleanly.
  await assert.rejects(
    canon.salesforce.connectWithCredentials({
      domainUrl: "https://twin.my.salesforce.com",
      clientId: "wrong_id",
      clientSecret: "wrong_secret",
    }),
    /consumer key or secret|refused/i,
  );

  // Valid client credentials connect and verify /sobjects/ + /userinfo against the Salesforce twin.
  const connected = await canon.salesforce.connectWithCredentials({
    domainUrl: "https://twin.my.salesforce.com",
    clientId: "twin_sf_key",
    clientSecret: "twin_sf_secret",
  });
  assert.equal(connected.ok, true);
  assert.equal(connected.instanceUrl, "https://twin.my.salesforce.com");

  const sfState = await canon.twins.state("salesforce");
  assert.ok(sfState.accounts.length >= 3, "Salesforce twin seeded accounts");
  const targetAcc = sfState.accounts[0] as { Id: string; Name: string };

  // storeTokens automatically triggers the initial background sync; wait for the account to arrive.
  const imported = await canon.eventually(
    `Salesforce account ${targetAcc.Name} synced`,
    async () => (await canon.crm.findAccounts(targetAcc.Name)).find((r) => r.name === targetAcc.Name),
    90_000,
  );
  assert.ok(imported);

  /** A full sync, once no other is running. It returns when the sync has finished. */
  const resync = () => canon.eventually(
    "Salesforce resync starts once the running sync finishes",
    async () => {
      try {
        await canon.salesforce.syncAll();
        return true;
      } catch (err) {
        if (/already running/i.test(String(err))) return false;
        throw err;
      }
    },
    60_000,
    500,
  );

  // Edit the account directly inside Salesforce; next sync carries the rename without writing to Salesforce.
  const newName = `SF Renamed ${id}`;
  await canon.twins.salesforceEdit("Account", targetAcc.Id, { Name: newName, Type: "Customer - Direct", BillingCountry: "Portugal" });
  await resync();

  const updated = await canon.eventually(
    `Salesforce rename ${newName} synced`,
    async () => (await canon.crm.findAccounts(newName)).find((r) => r.name === newName),
    90_000,
  );
  assert.equal(updated.id, imported.id, "external Salesforce rename updates the same Canon account");
  await canon.eventually("its billing country arrives", async () => (await canon.client.action(api.records.get, { id: imported.id })).account.country === "Portugal", 60_000);

  // The account's Type says who is a customer, and takes back only what it said: a person's own answer stays.
  const saidOf = async () => {
    const { account } = await canon.client.action(api.records.get, { id: imported.id });
    return `${account.customerStatus ?? null} ${account.isCustomer}`;
  };
  const says = (want: string) => canon.eventually(`the account reads ${want}`, async () => await saidOf() === want, 60_000);
  const typed = async (Type: string) => { await canon.twins.salesforceEdit("Account", targetAcc.Id, { Type }); await resync(); };
  await says("customer true");
  await typed("Former customer");
  await says("not_customer false");
  await canon.client.action(api.objects.writeScoped, { object: "account", id: imported.id, values: { customerStatus: "customer" } });
  await says("customer true");
  await canon.twins.salesforceEdit("Account", targetAcc.Id, { Type: "Past client", Industry: `Proof ${id}` });
  await resync();
  await canon.eventually("the same sync's industry arrives", async () => (await canon.client.action(api.records.get, { id: imported.id })).account.industry === `Proof ${id}`, 60_000);
  assert.equal(await saidOf(), "customer true", "a person's answer holds against Salesforce");

  // Everyone changes name, email and company in Salesforce, and stays one person in Canon: someone archived does not come
  // back as a new one, and someone whose email a person set in Canon keeps it. Names and emails are this run's own.
  const [first, second] = await Promise.all((sfState.accounts as { Id: string; Name: string }[]).slice(0, 2).map(async (a) => {
    const name = a.Id === targetAcc.Id ? newName : a.Name;
    return { Id: a.Id, canonId: (await canon.crm.findAccounts(name)).find((r) => r.name === name)?.id };
  }));
  assert.ok(first?.canonId && second?.canonId, "both companies are in Canon");
  const inSalesforce = sfState.contacts as { Id: string }[];
  const rename = async (when: string, company: { Id: string }) => {
    for (const [i, c] of inSalesforce.entries()) {
      await canon.twins.salesforceEdit("Contact", c.Id, { FirstName: `${when}${i}`, LastName: `Moved${id}`, Name: `${when}${i} Moved${id}`, Email: `${when}${i}.${id}@moved.example.com`, AccountId: company.Id });
    }
    await resync();
  };
  type Person = { id: string; who: string; company?: string };
  const people = async (): Promise<Person[]> => (await canon.crm.findContacts(`Moved${id}`, 50))
    .map((r) => ({ id: r.id, who: String(r.email).split(".")[0]!, company: r.accountId })).sort((a, b) => a.who.localeCompare(b.who));
  /** The list settles on exactly these people: a second row for someone lands a moment after the first. */
  const settlesOn = async (want: Person[]) => {
    await canon.eventually("the list shows everyone's change", async () => {
      const shown = await people();
      return want.every((p) => shown.some((s) => isDeepStrictEqual(s, p)));
    }, 60_000);
    await new Promise((r) => setTimeout(r, 3_000));
    assert.deepEqual(await people(), want);
  };
  await rename("before", first);
  const before = await canon.eventually("the renamed people show at their company", async () => {
    const all = await people();
    return all.length === inSalesforce.length && all.every((p) => p.company === first.canonId) && all;
  }, 60_000);
  const [gone, held, ...rest] = before;
  await canon.client.action(api.records.bulkRegister, { object: "contact", op: "delete", ids: [gone.id], batchKey: `delete-${id}` });
  await canon.client.action(api.objects.writeScoped, { object: "contact", id: held.id, values: { email: `aheld.${id}@moved.example.com` } });
  await rename("after", second);
  const live = [{ id: held.id, who: "aheld", company: second.canonId }, ...rest.map((p) => ({ id: p.id, who: p.who.replace("before", "after"), company: second.canonId }))]
    .sort((a, b) => a.who.localeCompare(b.who));
  await settlesOn(live);
  // Restored, they are the person they were, with the email Canon kept, and take the CRM's company on the next sync.
  await canon.client.action(api.records.bulkRegister, { object: "contact", op: "restore", ids: [gone.id], batchKey: `restore-${id}` });
  await resync();
  await settlesOn([...live, { ...gone, company: second.canonId }].sort((a, b) => a.who.localeCompare(b.who)));

  const afterState = await canon.twins.state("salesforce");
  assert.equal(afterState.writeCount, 0, "read-only Salesforce sync sends zero writes");

  await canon.salesforce.disconnect();
});

test("A first Salesforce import that fails, then brings in opportunities a rep can call on", { timeout: 300_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const name = (n: string) => `SF ${n} ${id}`;
  const cred = { domainUrl: "https://twin.my.salesforce.com", clientId: "twin_sf_key", clientSecret: "twin_sf_secret" };
  await canon.twins.reset({ salesforce: { seed: 13, accounts: 2, contacts: 2, leads: 0, opportunities: 2, users: 2, domain: cred.domainUrl, clientId: cred.clientId, clientSecret: cred.clientSecret } });

  // One company has a website; the other has none, and its person has no email, so only the Salesforce ids tie them together.
  const seeded = await canon.twins.state("salesforce");
  const ids = (rows: unknown[]) => (rows as { Id: string }[]).map((r) => r.Id);
  const [withSite, noSite] = ids(seeded.accounts);
  const [reachable, noEmail] = ids(seeded.contacts);
  const [sale, renewal] = ids(seeded.opportunities);
  const [owner, otherOwner] = seeded.users as { Id: string; Name: string }[];
  await canon.twins.salesforceEdit("Account", withSite, { Name: name("Site"), Website: `https://site-${id}.example` });
  await canon.twins.salesforceEdit("Account", noSite, { Name: name("No Site"), Website: null });
  await canon.twins.salesforceEdit("Contact", reachable, { FirstName: "Rae", LastName: `Caller${id}`, Name: `Rae Caller${id}`, Email: `rae@site-${id}.example`, Phone: "+14155550134", AccountId: withSite });
  await canon.twins.salesforceEdit("Contact", noEmail, { FirstName: "Noor", LastName: `Caller${id}`, Name: `Noor Caller${id}`, Email: null, Phone: "+14155550135", AccountId: noSite });
  // Large enough to head Home's list, whatever else this workspace holds.
  await canon.twins.salesforceEdit("Opportunity", sale, { Name: name("Sale"), AccountId: withSite, Amount: 987654321.55, CurrencyIsoCode: "EUR", CloseDate: "2027-03-01", StageName: "Proposal", IsClosed: false, IsWon: false, OwnerId: owner.Id });
  await canon.twins.salesforceEdit("Opportunity", renewal, { Name: name("Renewal"), AccountId: noSite, Amount: 987654320, CurrencyIsoCode: "USD", CloseDate: "2027-04-15", StageName: "Qualification", IsClosed: false, IsWon: false, OwnerId: otherOwner.Id });

  // The day's API calls are used up: connecting works, and the import says what stopped it.
  await canon.twins.injectFault({ service: "salesforce", path: "/services/data/v59.0/query*", status: 403, body: [{ errorCode: "REQUEST_LIMIT_EXCEEDED", message: "TotalRequests Limit exceeded." }] });
  try {
    const startedAt = Date.now();
    assert.equal((await canon.salesforce.connectWithCredentials(cred)).ok, true);
    const runs = await canon.syncsSettled("salesforce", startedAt);
    const failed = runs.find((r) => r.trigger !== "scheduled");
    assert.equal(failed?.status, "error");
    assert.match(failed.error ?? "", /API calls/);
  } finally {
    await canon.twins.clearFaults();
  }

  const retriedAt = Date.now();
  await canon.salesforce.syncAll();
  const [retried] = await canon.syncsSettled("salesforce", retriedAt);
  assert.equal(retried.status, "success", JSON.stringify(retried));
  assert.deepEqual([retried.counts?.accounts, retried.counts?.contacts, retried.counts?.deals], [2, 2, 2], "the counts are what Salesforce holds");

  /** Waits for the register to settle: an account whose website changed can show under two ids for a moment. */
  const imported = (saleAt = "Site") => canon.eventually("both opportunities and people at their companies", async () => {
    const [accounts, people, deals] = await Promise.all([canon.crm.findAccounts("SF "), canon.crm.findContacts(`Caller${id}`), canon.client.query(api.deals.list, {})]);
    const company = (n: string) => accounts.find((r) => r.name === name(n))?.id;
    const mine = (deals as { _id: string; name: string; companyId?: string; accountId?: string; amount?: number; currency?: string; closeDate?: string; stage?: string; primaryRepName?: string }[]).filter((d) => [name("Sale"), name("Renewal")].includes(d.name));
    const at = (n: string, id?: string) => id !== undefined && id === company(n);
    const linked = mine.length === 2 && mine.every((d) => at(d.name === name("Sale") ? saleAt : "No Site", d.companyId))
      && people.length === 2 && people.every((p) => at(p.fullName.startsWith("Rae") ? "Site" : "No Site", p.accountId));
    return linked && { accounts, people, mine, site: company("Site"), noSite: company("No Site") };
  }, 120_000);
  const first = await imported();
  assert.equal(first.accounts.filter((r) => [name("Site"), name("No Site")].includes(r.name)).length, 2, "each company once, though the import ran twice");
  const shown = (n: string) => {
    const deal = first.mine.find((d) => d.name === name(n));
    return { companyId: deal?.companyId, amount: deal?.amount, currency: deal?.currency, closeDate: deal?.closeDate, owner: deal?.primaryRepName };
  };
  assert.deepEqual(shown("Sale"), { companyId: first.site, amount: 98765432155, currency: "EUR", closeDate: "2027-03-01", owner: owner.Name });
  assert.deepEqual(shown("Renewal"), { companyId: first.noSite, amount: 98765432000, currency: "USD", closeDate: "2027-04-15", owner: otherOwner.Name });

  await canon.eventually("the stage reads as Salesforce names it in search", async () => {
    const deal = await canon.client.query(api.objects.describe, { object: "deal", includeMethods: false });
    const stages = deal.fields.find((field: { apiName: string }) => field.apiName === "stage")?.options;
    const result = await canon.client.action(api.objects.search, { q: name("Sale"), limit: 30, perObject: 5 });
    const hit = result.hits.find((row: { title: string }) => row.title === name("Sale"));
    return stages?.some((o: { value: string; label: string }) => o.value === hit?.detail?.stage && o.label === "Proposal");
  });
  await canon.eventually("Home says who to call about each opportunity", async () => {
    const list = await canon.client.action(api.callList.forHome, { today: new Date().toISOString().slice(0, 10) });
    const text = JSON.stringify(list?.rows ?? []);
    return [name("Sale"), name("Renewal"), "+14155550134", "+14155550135"].every((part) => text.includes(part));
  }, 90_000);

  // Salesforce moves the opportunity to the other account, and Canon's company follows on the next sync.
  await canon.twins.salesforceEdit("Opportunity", sale, { AccountId: noSite });
  await canon.salesforce.syncAll();
  const moved = await imported("No Site");
  assert.deepEqual(moved.mine.map((d) => d._id).sort(), first.mine.map((d) => d._id).sort(), "still the same two opportunities");

  assert.equal((await canon.twins.state("salesforce")).writeCount, 0, "nothing is written to Salesforce");
  await canon.salesforce.disconnect();
});

test("Connecting Salesforce brings in who was already spoken to, once, and each sync what changed", { timeout: 420_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  // An org of its own, so that the first read is of everything.
  const cred = { domainUrl: `https://twin-${id}.my.salesforce.com`, clientId: "twin_sf_key", clientSecret: "twin_sf_secret" };
  await canon.twins.reset({ salesforce: { seed: 17, accounts: 2, contacts: 6, leads: 0, opportunities: 12, users: 2, domain: cred.domainUrl, clientId: cred.clientId, clientSecret: cred.clientSecret } });
  const seeded = await canon.twins.state("salesforce");
  const [account] = seeded.accounts as { Id: string }[];
  const [person] = seeded.contacts as { Id: string }[];
  await canon.twins.salesforceEdit("Account", account.Id, { Name: `History Co ${id}`, Website: `https://history-${id}.example` });
  await canon.twins.salesforceEdit("Contact", person.Id, { FirstName: "Hana", LastName: `History${id}`, Name: `Hana History${id}`, Email: `hana@history-${id}.example`, Phone: "+14155550177", AccountId: account.Id });
  // The first task's opportunity: the seeded org gives those people.
  const opportunity = { Id: (seeded.tasks as { WhatId: string }[])[0]!.WhatId };
  await canon.twins.salesforceEdit("Opportunity", opportunity.Id, { Name: `History Deal ${id}`, AccountId: account.Id });
  const tasks = (seeded.tasks as { Id: string }[]).map((t) => t.Id);
  assert.ok(tasks.length >= 3, "the seeded org has tasks");
  const [planned, emailed, made] = tasks;
  const on = { WhoId: person.Id, WhatId: opportunity.Id };
  await canon.twins.salesforceEdit("Task", planned, { ...on, Subject: `Call Hana ${id}`, TaskSubtype: "Call", Status: "Not Started", IsClosed: false, ActivityDate: "2026-12-20" });
  await canon.twins.salesforceEdit("Task", emailed, { ...on, Subject: `Email: Quote ${id}`, TaskSubtype: "Email", Status: "Completed", IsClosed: true, ActivityDate: "2026-11-05" });
  await canon.twins.salesforceEdit("Task", made, { ...on, Subject: `Pricing call ${id}`, TaskSubtype: "Call", Status: "Completed", IsClosed: true, ActivityDate: "2026-11-02", CallDisposition: "Connected" });

  const connectedAt = Date.now();
  assert.equal((await canon.salesforce.connectWithCredentials(cred)).ok, true);
  const first = await canon.historyIn("salesforce", connectedAt);
  assert.deepEqual([first.skipped, first.keeps, first.error], [[], true, undefined]);
  const hana = await canon.eventually("Hana", async () => (await canon.crm.findContacts(`History${id}`)).find((p) => p.fullName === `Hana History${id}`));
  const tasksAndCalls = async () => (await canon.crm.timeline("contact", hana.id)).filter((a) => String(a.subject).endsWith(id));
  const shown = () => canon.eventually("Hana's planned and made calls", async () => {
    const rows = await tasksAndCalls();
    return rows.length >= 2 && rows;
  });
  const before = await shown();
  assert.deepEqual(before.map((a) => [a.kind, a.subject]).sort(), [["call", `Pricing call ${id}`], ["task", `Call Hana ${id}`]], "a call someone plans is still to do");
  const call = await canon.client.query(api.objects.get, { streamId: before.find((a) => a.kind === "call")!.id });
  assert.equal(new Date(call.values.callAt).toISOString().slice(0, 10), "2026-11-02");
  const quotes = async () => (await canon.crm.emails(hana.id)).filter((e) => e.subject?.endsWith(id));
  const quote = [{ at: Date.parse("2026-11-05T12:00:00Z"), direction: "outbound", subject: `Quote ${id}` }];
  assert.deepEqual(await quotes(), quote, "an email Salesforce logged as a task is an email here");
  await canon.eventually("the opportunity with its people and activities", async () => {
    const found = await canon.crm.dealWithPeople(`History Deal ${id}`);
    return found?.people.length && (await canon.crm.timeline("deal", found.id)).filter((a) => String(a.subject).endsWith(id)).length === 2 && found;
  });

  // The planned call is made in Salesforce. The next sync turns it into a call, once, and one more changes nothing.
  await canon.twins.salesforceEdit("Task", planned, { Status: "Completed", IsClosed: true, CallDisposition: "Connected" });
  let after: string[] | undefined;
  for (const round of [1, 2]) {
    const since = Date.now();
    await canon.salesforce.syncAll();
    assert.equal((await canon.historyIn("salesforce", since)).error, undefined, `sync ${round}`);
    const rows = await canon.eventually("both calls", async () => {
      const found = await tasksAndCalls();
      return found.length === 2 && found.every((a) => a.kind === "call") && found;
    });
    after ??= rows.map((a) => a.id).sort();
    assert.deepEqual(rows.map((a) => a.id).sort(), after, "nothing is added twice");
    assert.deepEqual(await quotes(), quote);
  }
  assert.equal((await canon.twins.state("salesforce")).writeCount, 0, "nothing is written to Salesforce");
  await canon.salesforce.disconnect();
});

test("A call, a note and a meeting logged in Canon are in Salesforce once when an admin allowed it, also after a lost answer and a sync", { timeout: 420_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const cred = { domainUrl: `https://twin-${id}.my.salesforce.com`, clientId: "twin_sf_key", clientSecret: "twin_sf_secret" };
  await canon.twins.reset({ salesforce: {
    seed: 19, accounts: 1, contacts: 1, leads: 0, opportunities: 0, users: 2, userEmails: [`api-${id}@example.com`, "founder@fullstackgtm.demo"], organizationId: `00D${id.slice(-12).padStart(12, "0")}AAA`,
    domain: cred.domainUrl, clientId: cred.clientId, clientSecret: cred.clientSecret,
  } });
  const seeded = await canon.twins.state("salesforce");
  const [account, person] = [seeded.accounts[0], seeded.contacts[0]] as { Id: string }[];
  await canon.twins.salesforceEdit("Account", account.Id, { Name: `SF Entry Co ${id}`, Website: `https://sf-entry-${id}.example` });
  await canon.twins.salesforceEdit("Contact", person.Id, { FirstName: "Erin", LastName: `SfEntry${id}`, Name: `Erin SfEntry${id}`, Email: `erin@sf-entry-${id}.example`, AccountId: account.Id });
  if ((await canon.hubspot.connection())?.isActive) await canon.hubspot.disconnect();
  const connectedAt = Date.now();
  await canon.salesforce.connectWithCredentials(cred);
  await canon.historyIn("salesforce", connectedAt);
  const erin = await canon.eventually("Erin", async () => (await canon.crm.findContacts(`SfEntry${id}`))[0], 90_000);
  const company = await canon.eventually("her company", async () => (await canon.crm.findAccounts(`SF Entry Co ${id}`))[0], 90_000);
  const log = async (object: string, values: Record<string, unknown>) => (await canon.client.action(api.activityTargets.logScoped, { object, values, targets: [{ object: "contact", id: erin.id }, { object: "account", id: company.id }] })).streamId as string;
  const status = async (entry: string) => (await canon.client.query(api.crmEntries.statuses, { ids: [entry] }))[0];
  const written = (entry: string) => canon.eventually("the entry in Salesforce", async () => (await status(entry))?.state === "written", 150_000);
  const there = async () => {
    const { tasks, events } = await canon.twins.state("salesforce");
    return ([...tasks, ...events] as Record<string, unknown>[]).filter((x) => /Logged in Canon/.test(String(x.Description)));
  };

  const before = await log("note", { body: "Logged before" });
  await canon.client.action(api.crmEntryActions.save, { provider: "salesforce", kinds: ["call", "note", "meeting"] });
  try {
    const call = await log("call", { subject: "Pricing", direction: "outbound", outcome: "connected", durationSeconds: 540, callAt: Date.now() });
    const meeting = await log("meeting", { title: "Demo", startAt: Date.now() - 3_600_000 });
    await written(call);
    await written(meeting);
    await canon.twins.injectFault({ service: "salesforce", method: "POST", path: "/services/data/v60.0/sobjects/Task", status: 502, after: true, remaining: 1 });
    const lost = await log("note", { body: "Its answer is lost" });
    await written(lost);
    const owner = (seeded.users as { Id: string }[])[1].Id;
    // Signing in again to the same organization keeps the approval, also when the identity service says nothing.
    await canon.twins.injectFault({ service: "salesforce", path: "/services/oauth2/userinfo", status: 403 });
    await canon.salesforce.connectWithCredentials(cred);
    const again = await log("note", { body: "Signed in again" });
    await written(again);
    assert.deepEqual((await there()).map((x) => [x.Subject, x.WhoId, x.WhatId, x.OwnerId]).sort(), [["Demo"], ["Note: Its answer is lost"], ["Note: Signed in again"], ["Pricing"]].map((x) => [...x, person.Id, account.Id, owner]));

    // The stand-in gives the people of every run the same ids, so hers may be a timeline an earlier test wrote on.
    const timeline = async () => (await canon.crm.timeline("contact", erin.id)).map((a) => a.id).sort();
    const had = await timeline();
    for (const entry of [before, call, meeting, lost, again]) assert.ok(had.includes(entry));
    for (const _ of [1, 2]) {
      const since = Date.now();
      await canon.salesforce.syncAll();
      assert.equal((await canon.historyIn("salesforce", since)).error, undefined);
      assert.deepEqual(await timeline(), had, "reading them back adds nothing");
    }
    assert.equal(await status(before), undefined);
  } finally {
    await canon.twins.clearFaults();
    await canon.client.mutation(api.crmEntries.turnOff, { provider: "salesforce" });
  }
  await log("note", { body: "After it was turned off" });
  assert.equal((await there()).length, 4);
  await canon.salesforce.disconnect();
});

test("Salesforce's open leads are people to call, stay current, and become the contact they convert to", { timeout: 420_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const cred = { domainUrl: `https://twin-${id}.my.salesforce.com`, clientId: "twin_sf_key", clientSecret: "twin_sf_secret" };
  await canon.twins.reset({ salesforce: { seed: 23, accounts: 1, contacts: 0, leads: 0, opportunities: 0, users: 1, userEmails: ["founder@fullstackgtm.demo"], domain: cred.domainUrl, clientId: cred.clientId, clientSecret: cred.clientSecret } });
  const [{ Id: OwnerId }] = (await canon.twins.state("salesforce")).users as { Id: string }[];
  const lead = (first: string, fields: Record<string, unknown>) => canon.twins.salesforceMake("Lead", { FirstName: first, LastName: `Lead${id}`, Name: `${first} Lead${id}`, OwnerId, Status: "Open - Not Contacted", LeadSource: "Web", IsConverted: false, ...fields });
  const site = `lead-${id}.example`;
  const ada = await lead("Ada", { Company: `Lead Co ${id}`, Email: `ada@${site}`, Phone: "+14155550161", Title: "CFO" });
  const bo = await lead("Bo", { Company: `No Site ${id}`, Phone: "+14155550162" });
  // Someone already here, with a number a person typed.
  const { ids: [fileCo] } = await canon.crm.upsertAccount({ name: `File Co ${id}`, domain: `file-${id}.example` }, `file-co-${id}`);
  const { ids: [known] } = await canon.crm.upsertContact({ fullName: `Cyrus File${id}`, email: `cyrus@file-${id}.example`, accountId: fileCo }, `cyrus-${id}`);
  await canon.client.action(api.objects.writeScoped, { object: "contact", id: known, values: { phone: "+14155550163" } });
  await lead("Cyrus", { LastName: `File${id}`, Name: `Cyrus File${id}`, Email: `cyrus@file-${id}.example`, Phone: "+14155550199", Title: "Buyer" });
  await canon.twins.salesforceMake("Task", { WhoId: ada.Id, Subject: `Intro ${id}`, TaskSubtype: "Call", Status: "Completed", IsClosed: true, ActivityDate: "2026-11-02", OwnerId });

  const people = async () => ((await canon.client.action(api.objects.list, { object: "contact", limit: 50, filter: [{ field: "fullName", op: "contains", value: `Lead${id}` }] })).rows as { id: string; values: Record<string, unknown> }[])
    .sort((a, b) => String(a.values.fullName).localeCompare(String(b.values.fullName)));
  const intro = async (person: string) => (await canon.crm.timeline("contact", person)).filter((a) => a.subject === `Intro ${id}`).length;
  const synced = async (since: number) => {
    const read = await canon.historyIn("salesforce", since);
    assert.equal(read.error, undefined);
    return read;
  };
  const resync = async () => { const since = Date.now(); await canon.salesforce.syncAll(); return synced(since); };

  // A user who may not read leads: everything else comes in and the missing part is named.
  await canon.twins.salesforceAllow("Lead", false);
  const connectedAt = Date.now();
  await canon.salesforce.connectWithCredentials(cred);
  assert.deepEqual((await synced(connectedAt)).skipped, ["Lead"]);
  assert.deepEqual(await people(), []);

  await canon.twins.salesforceAllow("Lead", true);
  assert.deepEqual((await resync()).skipped, []);
  const [a, b] = await canon.eventually("both leads", async () => { const rows = await people(); return rows.length === 2 && rows; });
  assert.deepEqual([a.values.lifecycleStage, a.values.phone, a.values.title, a.values["custom.sf_lead_status"], a.values["custom.sf_lead_source"]], ["lead", "+14155550161", "CFO", "Open - Not Contacted", "Web"]);
  assert.deepEqual([b.values.phone, b.values["custom.sf_lead_company"]], ["+14155550162", `No Site ${id}`]);
  const cyrus = await canon.eventually("the lead who was already here", async () => { const { rows } = await canon.client.action(api.objects.list, { object: "contact", limit: 5, filter: [{ field: "fullName", op: "contains", value: `File${id}` }] }) as { rows: { id: string; values: Record<string, unknown> }[] }; return rows[0]?.values.title === "Buyer" && rows; });
  assert.deepEqual(cyrus.map((c) => [c.id, c.values.phone]), [[known, "+14155550163"]], "one person, whose number stays");
  assert.deepEqual(await canon.crm.findAccounts(`No Site ${id}`), [], "no company is made from a name");
  await canon.eventually("the call logged on the lead", async () => await intro(a.id) === 1);
  const called = (await canon.client.action(api.callList.forHome, { today: new Date().toISOString().slice(0, 10) })) as { people: unknown[] };
  assert.ok(JSON.stringify(called).includes(b.id), "Home lists the lead nobody has called");

  // Both convert: Ada into a contact Canon has not seen, Bo into one it already has as someone else.
  await canon.client.action(api.objects.writeScoped, { object: "contact", id: b.id, values: { title: "Glazier", leadStatus: "unqualified" } });
  const account = await canon.twins.salesforceMake("Account", { Name: `Lead Co ${id}`, Website: `https://${site}`, OwnerId });
  const contact = (first: string) => canon.twins.salesforceMake("Contact", { FirstName: first, LastName: `Lead${id}`, Name: `${first} Lead${id}`, Email: `${first.toLowerCase()}@${site}`, AccountId: account.Id, OwnerId });
  const boContact = await contact("Bo");
  await resync();
  await canon.eventually("Bo's contact beside the lead", async () => (await people()).length === 3);
  const adaContact = await contact("Ada");
  for (const [from, to] of [[ada, adaContact], [bo, boContact]]) await canon.twins.salesforceEdit("Lead", from.Id, { IsConverted: true, Status: "Closed - Converted", ConvertedContactId: to.Id, ConvertedAccountId: account.Id });
  for (const round of [1, 2]) {
    await resync();
    const rows = await canon.eventually(`one row each after sync ${round}`, async () => { const found = await people(); return found.length === 2 && found; });
    assert.equal(rows[0].id, a.id);
    assert.deepEqual(rows.map((r) => [r.values.email, r.values.lifecycleStage === "lead"]), [[`ada@${site}`, false], [`bo@${site}`, false]]);
    assert.deepEqual([rows[1].values.title, rows[1].values.leadStatus], ["Glazier", "unqualified"], "what a person said about the lead stays");
    assert.equal(await intro(a.id), 1);
  }
  assert.equal((await canon.twins.state("salesforce")).writeCount, 0, "nothing is written to Salesforce");
  await canon.salesforce.disconnect();
});

test("A deal moved in Canon is moved in Salesforce once an admin allowed it, and a stage its process lacks isn't", { timeout: 420_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const cred = { domainUrl: "https://twin.my.salesforce.com", clientId: "twin_sf_key", clientSecret: "twin_sf_secret" };
  await canon.twins.reset({ salesforce: { seed: 17, accounts: 1, contacts: 1, leads: 0, opportunities: 2, users: 1, domain: cred.domainUrl, clientId: cred.clientId, clientSecret: cred.clientSecret } });
  if ((await canon.hubspot.connection())?.isActive) await canon.hubspot.disconnect();
  const [{ Id }, other] = (await canon.twins.state("salesforce")).opportunities as { Id: string }[];
  const name = `Moving Opportunity ${id}`;
  await canon.twins.salesforceEdit("Opportunity", Id, { Name: name, RecordTypeId: SALES_PROCESSES[0].recordTypeId, StageName: "Prospecting", Amount: 1000, CurrencyIsoCode: "USD", CloseDate: "2027-03-01" });
  await canon.twins.salesforceEdit("Opportunity", other.Id, { Name: `Other ${id}`, RecordTypeId: SALES_PROCESSES[1].recordTypeId, StageName: "Renewal Review" });
  const connectedAt = Date.now();
  assert.equal((await canon.salesforce.connectWithCredentials(cred)).ok, true);
  await canon.syncsSettled("salesforce", connectedAt);
  const streamId = (await canon.eventually("the deal", async () => (await canon.crm.dealWithPeople(name))?.id, 90_000)) as string;
  const edit = async (values: Record<string, unknown>) => assert.equal((await canon.client.action(api.objects.writeScoped, { object: "deal", streamId, values })).status, "applied");
  const settled = (state: string) => canon.eventually(`the deal ${state}`, async () => { const s = await canon.client.query(api.crmDeals.status, { streamId }); return s?.state === state && s; }, 150_000);
  const there = async () => ((await canon.twins.state("salesforce")).opportunities as Record<string, unknown>[]).find((o) => o.Id === Id)!;
  const writes = async () => (await canon.twins.calls("salesforce")).filter((c) => c.method === "PATCH").length;

  assert.equal((await canon.client.query(api.crmDeals.staysHere, { streamId }))?.crm, "salesforce");
  await canon.client.action(api.crmEntryActions.save, { provider: "salesforce", kinds: ["deal"] });
  try {
    await edit({ stage: "negotiation", amount: 250_050 });
    await settled("in");
    assert.deepEqual([(await there()).StageName, (await there()).Amount, await writes()], ["Negotiation", 2500.5, 1]);
    await canon.salesforce.syncAll();
    assert.deepEqual([(await canon.client.query(api.crmDeals.status, { streamId }))?.state, await writes()], ["in", 1], "a sync brings nothing back and sends nothing");

    // Both at once: nothing is overwritten until someone chooses.
    await canon.twins.salesforceEdit("Opportunity", Id, { Amount: 3000 });
    await edit({ amount: 400_000 });
    const out = await settled("out");
    assert.deepEqual([(await there()).Amount, out.apart], [3000, [{ field: "amount", value: 300_000 }]]);
    await canon.client.mutation(api.crmDeals.send, { streamId, over: [{ field: "amount", seen: 300_000 }] });
    await settled("in");
    assert.equal((await there()).Amount, 4000);

    const renewal = (await canon.crm.dealWithPeople(`Other ${id}`))!.id as string;
    await edit({ stage: (await canon.client.query(api.objects.get, { streamId: renewal })).values.stage });
    assert.match((await settled("out")).reason ?? "", /can’t take the stage/);
    assert.equal((await there()).StageName, "Negotiation");
    await edit({ stage: "closed_lost" });
    await settled("in");
    const { StageName, CloseDate, IsClosed } = await there();
    assert.deepEqual([StageName, CloseDate, IsClosed], ["Closed Lost", (await canon.client.query(api.objects.get, { streamId })).values.closeDate, true]);
  } finally {
    await canon.client.mutation(api.crmEntries.turnOff, { provider: "salesforce" });
    await canon.salesforce.disconnect();
  }
});

test("Salesforce OAuth 2.0 + PKCE connect flow exchanges code against twin", { timeout: 90_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const code = `twin-sf-code-${id}`;

  await canon.twins.reset({
    salesforce: {
      seed: 12,
      accounts: 2,
      contacts: 2,
      leads: 0,
      opportunities: 1,
      users: 1,
      domain: "https://twin.my.salesforce.com",
      validAuthCodes: [code],
    },
  });

  const { authUrl } = await canon.salesforce.getAuthUrl();
  const state = new URL(authUrl).searchParams.get("state");
  assert.ok(state && /^[a-f0-9]{64}$/.test(state), "getAuthUrl generates 64-hex state");

  const done = await canon.salesforce.completeOAuth(code, state);
  assert.equal(done.success, true, "Salesforce OAuth exchange succeeds");

  const conn = await canon.salesforce.connection();
  assert.equal(conn?.isActive, true);
  assert.equal(conn?.externalOrgDomain, "twin.my.salesforce.com");
  assert.equal(conn?.authMethod, "oauth");

  await canon.salesforce.disconnect();
});
