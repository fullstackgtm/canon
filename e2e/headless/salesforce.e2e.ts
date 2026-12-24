// Salesforce end-to-end: Client Credentials connect against https://twin.my.salesforce.com (backed by
// packages/sf-sim), full sync + external Salesforce edit resync, plus OAuth 2.0 + PKCE connect flow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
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
  await canon.twins.salesforceEdit("Account", targetAcc.Id, { Name: newName });
  await resync();

  const updated = await canon.eventually(
    `Salesforce rename ${newName} synced`,
    async () => (await canon.crm.findAccounts(newName)).find((r) => r.name === newName),
    90_000,
  );
  assert.equal(updated.id, imported.id, "external Salesforce rename updates the same Canon account");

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
