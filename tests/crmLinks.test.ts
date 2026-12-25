import assert from "node:assert/strict";
import { test } from "node:test";
import { crmContactLinks, crmStreams, linkCrmContacts } from "../convex/lib/crmLinks.ts";
import { createMemoryRecordStore, recordClient } from "../convex/lib/recordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("a CRM sync links each emailed contact to its company in the register, making sure of the company first", async () => {
  const links = crmContactLinks(
    [{ crmId: "a1", domain: "acme.example", name: "Acme" }, { crmId: "a2", name: "No Domain Inc" }, { crmId: "a3", domain: "idle.example" }],
    [
      { crmId: "c1", email: "ann@gmail.com", firstName: "Ann", lastName: "Lee", accountCrmId: "a1" },
      { crmId: "c2", email: "bo@nodomain.example", accountCrmId: "a2" },
      { crmId: "c3", firstName: "No", lastName: "Email", accountCrmId: "a1" },
      { crmId: "c4", email: "cy@acme.example" },
    ],
    [{ crmId: "c1", stream: "s1" }, { crmId: "c2", stream: "s2" }, { crmId: "c3", stream: "s3" }, { crmId: "c4", stream: "s4" }],
  );
  assert.deepEqual(links, { accounts: [{ domain: "acme.example", name: "Acme" }], links: [{ accountDomain: "acme.example", email: "ann@gmail.com", fullName: "Ann Lee", stream: "s1" }],
    // A company with no website and a person with no email are linked by the register's own ids.
    byId: [{ crmId: "c2", accountCrmId: "a2", stream: "s2", fullName: "bo@nodomain.example", email: "bo@nodomain.example" }, { crmId: "c3", accountCrmId: "a1", stream: "s3", fullName: "No Email" }] });

  const client = recordClient({ store: createMemoryRecordStore(), env: {} });
  assert.equal(await linkCrmContacts(client, "ws", "hubspot", "run1", links), 1);
  const [contact] = (await client.listContacts("ws", { limit: 10 })).rows;
  assert.equal(contact.email, "ann@gmail.com");
  assert.equal(contact.accountId, (await client.list("ws", { limit: 10 })).rows[0].id);

  // Without a record service too: a new email in the CRM is the same person, and their old one names nobody else.
  const next = (stream: string, email: string) => crmContactLinks([{ crmId: "a1", domain: "acme.example" }], [{ crmId: "c", email, accountCrmId: "a1" }], [{ crmId: "c", stream }]);
  await linkCrmContacts(client, "ws", "hubspot", "run2", next("s1", "ann@new.example"));
  assert.equal(await linkCrmContacts(client, "ws", "hubspot", "run3", next("s2", "ann@gmail.com")), 0);
  assert.deepEqual((await client.listContacts("ws", { limit: 10 })).rows.map((r) => r.id), [contact.id]);
});

test("a contact merged into someone with their own contact in the CRM does not move them; one that is all the CRM has does", async () => {
  const named = (crmId: string, entityId: string) => ({ _id: `canonExternalIds:${crmId}`, orgId: "o", provider: "salesforce:contact", externalId: crmId, entityId });
  const db = memoryDb({
    canonEntities: [{ _id: "keeper" }, { _id: "folded", mergedInto: "keeper" }, { _id: "canonOnly" }, { _id: "folded2", mergedInto: "canonOnly" }],
    canonExternalIds: [named("own", "keeper"), named("dup", "folded"), named("only", "folded2")],
  });
  const read = loadConvex(["canon.ts"])["canon.ts"].crmContactStreams.handler;
  const contacts = ["own", "dup", "only", "new"].map((crmId) => ({ crmId, email: `${crmId}@x.example`, accountCrmId: "a" }));
  const streams = await crmStreams(contacts, (crmIds) => read({ db }, { orgId: "o", provider: "salesforce", crmIds }) as Promise<{ crmId: string; stream: string | null }[]>);
  assert.deepEqual(crmContactLinks([{ crmId: "a", domain: "x.example" }], contacts, streams).links.map((l) => [l.email, l.stream]),
    [["own@x.example", "keeper"], ["only@x.example", "canonOnly"], ["new@x.example", undefined]]);
});
