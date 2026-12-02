// Salesforce end-to-end: Client Credentials connect against https://twin.my.salesforce.com (backed by
// packages/sf-sim), full sync + external Salesforce edit resync, plus OAuth 2.0 + PKCE connect flow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId } from "./harness.ts";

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

  // Edit the account directly inside Salesforce; next sync carries the rename without writing to Salesforce.
  const newName = `SF Renamed ${id}`;
  await canon.twins.salesforceEdit("Account", targetAcc.Id, { Name: newName });
  await canon.eventually(
    "Salesforce resync starts once initial sync finishes",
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

  const updated = await canon.eventually(
    `Salesforce rename ${newName} synced`,
    async () => (await canon.crm.findAccounts(newName)).find((r) => r.name === newName),
    90_000,
  );
  assert.equal(updated.id, imported.id, "external Salesforce rename updates the same Canon account");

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
