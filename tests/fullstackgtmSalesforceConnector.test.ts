import assert from "node:assert/strict";
import test from "node:test";
import { createSalesforceConnector } from "../engine/src/index.ts";

type StubCall = { url: string; init?: RequestInit };

function stubFetch() {
  const calls: StubCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });

    if (init?.method === "PATCH") {
      // Salesforce PATCH returns 204 No Content on success.
      return new Response(null, { status: 204 });
    }
    if (init?.method === "POST") {
      // sobject create returns the new id.
      return new Response(JSON.stringify({ id: "00T000000000001", success: true }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (init?.method === "DELETE") {
      return new Response(null, { status: 204 });
    }

    const soql = decodeURIComponent(new URL(url).searchParams.get("q") ?? "");
    const respond = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/query/next-page")) {
      return respond({
        records: [
          {
            Id: "006B",
            Name: "Globex Renewal",
            StageName: "Closed Won",
            Amount: 90000,
            CloseDate: "2026-04-01",
            Probability: 100,
            IsClosed: true,
            IsWon: true,
            ForecastCategory: "Closed",
            LastActivityDate: "2026-03-15",
            OwnerId: "005A",
            AccountId: "001A",
          },
          {
            Id: "006C",
            Name: "Globex Lost",
            StageName: "Closed Lost",
            Amount: 40000,
            CloseDate: "2026-03-01",
            Probability: 0,
            IsClosed: true,
            IsWon: false,
            ForecastCategory: "Omitted",
            LastActivityDate: "2026-02-10",
            OwnerId: "005A",
            AccountId: "001A",
          },
        ],
      });
    }
    if (soql.includes("FROM User")) {
      return respond({
        records: [
          { Id: "005A", Name: "Rae Park", Email: "rae@example.com", Title: "AE", IsActive: true },
          { Id: "005B", Name: "Departed Rep", Email: null, IsActive: false },
        ],
      });
    }
    if (soql.includes("FROM Task")) {
      // create_task idempotency pre-check: no existing task by default.
      return respond({ records: [] });
    }
    if (soql.includes("FROM Account")) {
      return respond({
        records: [
          {
            Id: "001A",
            Name: "Globex",
            Website: "globex.com",
            ParentId: "001P",
            Industry: "Manufacturing",
            NumberOfEmployees: 1200,
            AnnualRevenue: 25000000,
            OwnerId: "005A",
          },
        ],
      });
    }
    if (soql.includes("FROM Contact")) {
      return respond({
        records: [
          {
            Id: "003A",
            FirstName: "Hank",
            LastName: "Scorpio",
            Email: "hank@globex.com",
            AccountId: "001A",
            OwnerId: "005A",
          },
        ],
      });
    }
    if (soql.includes("FROM Opportunity")) {
      return respond({
        records: [
          {
            Id: "006A",
            Name: "Globex Expansion",
            StageName: "Negotiation",
            // Ownerless, amountless: must be kept so audits can flag it.
            Amount: null,
            CloseDate: "2026-08-15",
            Probability: 60,
            IsClosed: false,
            IsWon: false,
            ForecastCategory: "BestCase",
            LastActivityDate: "2026-06-01",
            OwnerId: null,
            AccountId: "001A",
          },
        ],
        nextRecordsUrl: "/query/next-page",
      });
    }
    return new Response("no stub", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("salesforce connector maps a canonical snapshot with cursor pagination", async () => {
  const { fetchImpl, calls } = stubFetch();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "sf-token", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl,
  });

  const snapshot = await connector.fetchSnapshot();

  assert.equal(snapshot.provider, "salesforce");
  assert.equal(snapshot.users.length, 2);
  assert.equal(snapshot.users[0].email, "rae@example.com");
  assert.equal(snapshot.users[1].active, false);
  assert.equal(snapshot.users[1].email, undefined);

  assert.equal(snapshot.accounts[0].annualRevenue, 25_000_000);
  assert.equal(snapshot.accounts[0].ownerId, "005A");
  assert.equal(snapshot.contacts[0].accountId, "001A");

  // Pagination followed nextRecordsUrl; all opportunities present.
  assert.equal(snapshot.deals.length, 3);
  const [ownerless, closedWon, closedLost] = snapshot.deals;
  assert.equal(ownerless.ownerId, undefined);
  assert.equal(ownerless.amount, undefined);
  assert.equal(ownerless.probability, 0.6); // normalized 0..1
  // Open opportunity: ForecastCategory "BestCase" -> "best_case", real activity date.
  assert.equal(ownerless.forecastCategory, "best_case");
  assert.equal(ownerless.lastActivityAt, "2026-06-01");
  assert.equal(closedWon.isWon, true);
  assert.equal(closedWon.amount, 90_000);
  // Won/lost short-circuit the ForecastCategory value.
  assert.equal(closedWon.forecastCategory, "closed_won");
  assert.equal(closedWon.lastActivityAt, "2026-03-15");
  assert.equal(closedLost.forecastCategory, "closed_lost");
  assert.equal(closedLost.isWon, false);
  assert.equal(closedLost.isClosed, true);

  assert.equal(
    calls.every(
      (call) =>
        (call.init?.headers as Record<string, string>).Authorization === "Bearer sf-token" &&
        call.url.startsWith("https://org.my.salesforce.com/"),
    ),
    true,
  );

  // The Opportunity SELECT pulls the native forecast + activity fields.
  const oppCall = calls.find((call) =>
    decodeURIComponent(new URL(call.url).searchParams.get("q") ?? "").includes("FROM Opportunity"),
  );
  assert.ok(oppCall);
  const oppSoql = decodeURIComponent(new URL(oppCall.url).searchParams.get("q") ?? "");
  assert.match(oppSoql, /CreatedDate/);
  assert.match(oppSoql, /ForecastCategory/);
  assert.match(oppSoql, /LastActivityDate/);
});

test("salesforce connector applies set_field via PATCH and handles 204 No Content", async () => {
  const { fetchImpl, calls } = stubFetch();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "sf-token", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl,
  });

  const result = await connector.applyOperation({
    id: "op_1",
    objectType: "deal",
    objectId: "006A",
    operation: "set_field",
    field: "nextStep",
    beforeValue: null,
    afterValue: "Security review with IT",
    reason: "test",
    riskLevel: "low",
    approvalRequired: true,
  });

  assert.equal(result.status, "applied");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sobjects\/Opportunity\/006A$/);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    NextStep: "Security review with IT",
  });
});

test("salesforce connector maps and applies account parent relationships", async () => {
  const { fetchImpl, calls } = stubFetch();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "sf-token", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl,
  });
  const snapshot = await connector.fetchSnapshot();
  assert.equal(snapshot.accounts[0].parentAccountId, "001P");
  const accountQuery = calls.find((call) => decodeURIComponent(new URL(call.url).searchParams.get("q") ?? "").includes("FROM Account"));
  assert.match(decodeURIComponent(new URL(accountQuery!.url).searchParams.get("q") ?? ""), /ParentId/);

  calls.length = 0;
  const result = await connector.applyOperation!({
    id: "op_parent", objectType: "account", objectId: "001C", operation: "link_record",
    field: "parentAccountId", beforeValue: null, afterValue: "001P",
    reason: "Confirmed corporate parent", riskLevel: "medium", approvalRequired: true,
  });
  assert.equal(result.status, "applied");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { ParentId: "001P" });
});

test("salesforce connector links a deal to an account by setting AccountId", async () => {
  const { fetchImpl, calls } = stubFetch();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "sf-token", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl,
  });

  const result = await connector.applyOperation({
    id: "op_link",
    objectType: "deal",
    objectId: "006A",
    operation: "link_record",
    field: "accountId",
    beforeValue: null,
    afterValue: "001Z",
    reason: "Deal not linked to an account",
    riskLevel: "medium",
    approvalRequired: true,
  });

  assert.equal(result.status, "applied");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init?.method, "PATCH");
  assert.match(calls[0].url, /sobjects\/Opportunity\/006A$/);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { AccountId: "001Z" });
});

test("salesforce connector creates a Task related to the record", async () => {
  const { fetchImpl, calls } = stubFetch();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "sf-token", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl,
  });

  const result = await connector.applyOperation({
    id: "op_task",
    objectType: "account",
    objectId: "001A",
    operation: "create_task",
    field: "follow_up_task",
    beforeValue: null,
    afterValue: "Research account fit",
    reason: "Orphan account",
    riskLevel: "low",
    approvalRequired: true,
  });

  assert.equal(result.status, "applied");
  // Idempotency pre-check (SOQL) then the create.
  assert.equal(calls.length, 2);
  assert.match(decodeURIComponent(calls[0].url), /FROM Task WHERE Description LIKE/);
  assert.match(calls[1].url, /sobjects\/Task$/);
  const body = JSON.parse(String(calls[1].init?.body));
  assert.equal(body.Subject, "Follow Up");
  assert.match(body.Description, /^Research account fit/);
  assert.match(body.Description, /fsgtm:op_task/);
  assert.equal(body.WhatId, "001A");
  assert.equal(body.Status, "Not Started");
});

test("salesforce connector skips operations it cannot represent", async () => {
  const { fetchImpl, calls } = stubFetch();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "sf-token", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl,
  });

  // A field write on a user has no Salesforce sobject mapping here.
  const result = await connector.applyOperation({
    id: "op_2",
    objectType: "user",
    objectId: "005A",
    operation: "set_field",
    field: "title",
    beforeValue: null,
    afterValue: "VP",
    reason: "test",
    riskLevel: "low",
    approvalRequired: true,
  });

  assert.equal(result.status, "skipped");
  assert.equal(calls.length, 0);
});

function soapStub(opts: { fault?: boolean; reject?: boolean } = {}) {
  const soapCalls: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/services/Soap/")) {
      soapCalls.push({ url, body: String(init?.body ?? "") });
      if (opts.fault) {
        return new Response("<soapenv:Envelope><soapenv:Body><soapenv:Fault><faultstring>INVALID_SESSION_ID</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>", { status: 500 });
      }
      const success = opts.reject ? "false" : "true";
      const extra = opts.reject ? "<errors><message>entity is locked</message></errors>" : "";
      return new Response(`<soapenv:Envelope><soapenv:Body><mergeResponse><result><id>001SURV</id><success>${success}</success>${extra}</result></mergeResponse></soapenv:Body></soapenv:Envelope>`, { status: 200, headers: { "Content-Type": "text/xml" } });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, soapCalls };
}

function mergeOp(objectType: "account" | "contact" | "deal", group: string[]) {
  return {
    id: "op_m", objectType, objectId: group[0], operation: "merge_records" as const, field: "merge",
    beforeValue: group, afterValue: group[0], reason: "merge dups", riskLevel: "high" as const, approvalRequired: true,
  };
}

test("salesforce SOAP merge: account group merges in batches of 2 (master + 2 per call)", async () => {
  const { fetchImpl, soapCalls } = soapStub();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "tok", instanceUrl: "https://x.my.salesforce.com" }),
    fetchImpl,
  });
  const result = await connector.applyOperation!(mergeOp("account", ["001SURV", "001L1", "001L2", "001L3"]) as never);
  assert.equal(result.status, "applied");
  assert.deepEqual((result.providerData as { mergedRecordIds: string[] }).mergedRecordIds, ["001L1", "001L2", "001L3"]);
  assert.equal(soapCalls.length, 2);
  assert.match(soapCalls[0].body, /<urn1:type>Account<\/urn1:type>/);
  assert.match(soapCalls[0].body, /<urn1:Id>001SURV<\/urn1:Id>/);
  assert.match(soapCalls[0].body, /<urn:sessionId>tok<\/urn:sessionId>/);
  assert.match(soapCalls[0].body, /<urn:recordToMergeIds>001L1<\/urn:recordToMergeIds>/);
  assert.match(soapCalls[0].url, /\/services\/Soap\/u\/59\.0$/);
});

test("salesforce merge refuses opportunities honestly (no SF opportunity merge exists)", async () => {
  const { fetchImpl, soapCalls } = soapStub();
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "t", instanceUrl: "https://x.my.salesforce.com" }),
    fetchImpl,
  });
  const result = await connector.applyOperation!(mergeOp("deal", ["006A", "006B"]) as never);
  assert.equal(result.status, "skipped");
  assert.match(result.detail!, /opportunit/i);
  assert.equal(soapCalls.length, 0);
});

test("salesforce merge surfaces a SOAP fault / rejection as failed (not a silent half-merge)", async () => {
  const fault = soapStub({ fault: true });
  const c1 = createSalesforceConnector({ getConnection: () => ({ accessToken: "t", instanceUrl: "https://x.my.salesforce.com" }), fetchImpl: fault.fetchImpl });
  const r1 = await c1.applyOperation!(mergeOp("contact", ["003A", "003B"]) as never);
  assert.equal(r1.status, "failed");
  assert.match(r1.detail!, /INVALID_SESSION_ID/);

  const reject = soapStub({ reject: true });
  const c2 = createSalesforceConnector({ getConnection: () => ({ accessToken: "t", instanceUrl: "https://x.my.salesforce.com" }), fetchImpl: reject.fetchImpl });
  const r2 = await c2.applyOperation!(mergeOp("contact", ["003A", "003B"]) as never);
  assert.equal(r2.status, "failed");
  assert.match(r2.detail!, /entity is locked/);
});

test("salesforce create_record creates a net-new contact on a confirmed miss (resolve-first + owner stamp)", async () => {
  const calls: { url: string; method?: string; body?: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method, body: init?.body as string | undefined });
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ id: "003NEW", success: true }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    // SOQL search → no existing contact, so the create proceeds.
    return new Response(JSON.stringify({ totalSize: 0, done: true, records: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "t", instanceUrl: "https://x.my.salesforce.com" }),
    fetchImpl,
  });
  const result = await connector.applyOperation!({
    id: "op_acq",
    objectType: "contact",
    operation: "create_record",
    objectId: "create:a@b.com",
    beforeValue: null,
    afterValue: {
      properties: { FirstName: "A", LastName: "B", Email: "a@b.com" },
      matchKey: "email",
      matchValue: "a@b.com",
      source: "test",
      ownerId: "005OWNER",
    },
  } as never);

  assert.equal(result.status, "applied");
  assert.equal((result.providerData as { id: string }).id, "003NEW");
  // resolve-first searched Contact by the mapped Email field before creating.
  const search = calls.find((c) => /query\?q=/.test(c.url));
  assert.match(decodeURIComponent(search!.url), /FROM Contact WHERE Email = 'a@b\.com'/);
  // created with the configured fields + a stamped owner (lead never born ownerless).
  const post = calls.find((c) => c.method === "POST" && /sobjects\/Contact/.test(c.url));
  const body = JSON.parse(post!.body as string);
  assert.equal(body.Email, "a@b.com");
  assert.equal(body.OwnerId, "005OWNER");
});

test("salesforce create_record declines to create when a contact already matches (resolve-first)", async () => {
  const calls: { method?: string }[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method });
    // SOQL search → an existing contact matches, so resolve-first must decline.
    return new Response(JSON.stringify({ totalSize: 1, done: true, records: [{ Id: "003EXIST" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "t", instanceUrl: "https://x.my.salesforce.com" }),
    fetchImpl,
  });
  const result = await connector.applyOperation!({
    id: "op_acq",
    objectType: "contact",
    operation: "create_record",
    objectId: "create:a@b.com",
    beforeValue: null,
    afterValue: { properties: { Email: "a@b.com" }, matchKey: "email", matchValue: "a@b.com", source: "test" },
  } as never);

  assert.equal(result.status, "skipped");
  assert.match(result.detail!, /already exists/);
  assert.equal((result.providerData as { id: string }).id, "003EXIST");
  assert.equal(calls.some((c) => c.method === "POST"), false); // never created
});

test("salesforce connector reads a sync's pages in Id order from a resumable cursor", async () => {
  const soql: string[] = [];
  const ids = Array.from({ length: 2000 }, (_, i) => `001${String(i).padStart(15, "0")}`);
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const q = url.searchParams.get("q") ?? "";
    if (url.pathname.endsWith("/describe")) return Response.json({ fields: [] });
    if (q.includes("FROM Organization")) return Response.json({ records: [] });
    soql.push(q);
    if (q.startsWith("SELECT COUNT()")) return new Response(JSON.stringify({ totalSize: 2001, records: [] }));
    const records = q.includes("Id > '") ? [{ Id: "001000000000002000", Name: "Last" }] : ids.map((Id) => ({ Id, Name: `Account ${Id}` }));
    return new Response(JSON.stringify({ done: true, totalSize: records.length, records }));
  }) as typeof fetch;
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "sf-token", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl,
  });

  const first = await connector.readPage("accounts", null);
  assert.equal(first.rows.length, 2000);
  assert.equal(first.rows[0].name, `Account ${ids[0]}`);
  assert.equal(first.next, ids[1999], "a full page names its last Id");
  assert.match(soql[0], /FROM Account ORDER BY Id LIMIT 2000$/);

  const last = await connector.readPage("accounts", first.next);
  assert.equal(last.rows.length, 1);
  assert.equal(last.next, null, "a short page is the last");
  assert.match(soql[1], new RegExp(`FROM Account WHERE Id > '${ids[1999]}' ORDER BY Id LIMIT 2000$`));

  const window = { since: Date.UTC(2026, 10, 1), until: Date.UTC(2026, 10, 2) };
  await connector.readPage("deals", null, window);
  assert.match(soql[2], /FROM Opportunity WHERE SystemModstamp >= 2026-11-01T00:00:00.000Z AND SystemModstamp < 2026-11-02T00:00:00.000Z ORDER BY Id/);
  assert.equal(await connector.countRecords("contacts", window), 2001);
  assert.match(soql[3], /^SELECT COUNT\(\) FROM Contact WHERE SystemModstamp >= /);

  await assert.rejects(connector.readPage("accounts", "x' OR Name != '"), /Invalid Salesforce Id cursor/);

  // The accounts a page's people name that the window missed are read by Id; an Id that is not one is dropped.
  const named = await connector.readAccountsByIds(["001000000000000001", "001000000000000001", "x') OR ('1'='1"]);
  assert.match(soql[4], /FROM Account WHERE Id IN \('001000000000000001'\)$/);
  assert.equal(named.length, 2000);
});

test("a sync asks for an account's billing country only where the user may read it, and tells a blank from one it can't read", async () => {
  const read = async (readable: string[] | null, field = "BillingCountry") => {
    const connector = createSalesforceConnector({
      getConnection: () => ({ accessToken: "t", instanceUrl: "https://org.my.salesforce.com" }),
      ...(field !== "BillingCountry" ? { fieldMappings: { accounts: { country: field } } } : {}),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/describe")) return readable ? Response.json({ fields: readable.map((name) => ({ name })) }) : new Response(null, { status: 403 });
        const asked = url.searchParams.get("q")!.includes(field);
        if (asked && !readable?.includes(field)) return Response.json([{ errorCode: "INVALID_FIELD" }], { status: 400 });
        return Response.json({ records: ["USA", null].map((country, i) => ({ Id: `00100000000000${i}`, Name: "A", ...(asked ? { [field]: country } : {}) })) });
      }) as typeof fetch,
    });
    return (await connector.readPage("accounts", null)).rows.map((r) => r.country ?? (r.countryBlank ? "blank" : "unread"));
  };
  assert.deepEqual(await read(["BillingCountry"]), ["USA", "blank"]);
  assert.deepEqual(await read(["Name"]), ["unread", "unread"]);
  assert.deepEqual(await read(null), ["unread", "unread"]);
  assert.deepEqual(await read(["Country__c"], "Country__c"), ["USA", "blank"]);
  assert.deepEqual(await read(["BillingCountry"], "Country__c"), ["unread", "unread"]);
});

test("Salesforce reads back off with jitter, Retry-After seconds and dates", async () => {
  let now = Date.UTC(2026, 0, 1);
  const delays: number[] = [];
  let calls = 0;
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "test", instanceUrl: "https://org.my.salesforce.com" }),
    now: () => now, random: () => 0,
    sleep: async (ms) => { delays.push(ms); now += ms; },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return new Response(null, { status: 500 });
      if (calls === 2) return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
      if (calls === 3) return new Response(null, { status: 503, headers: { "Retry-After": new Date(now + 5000).toUTCString() } });
      return Response.json({ records: [{ Id: "005A", Name: "Rep", IsActive: true }] });
    },
  });
  assert.equal((await connector.fetchUsers()).length, 1);
  assert.deepEqual(delays, [500, 2000, 4500]);
  assert.equal(calls, 4);
});

test("Salesforce bounds attempts and shares its wait budget across reads", async () => {
  let calls = 0;
  let waited = 0;
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "test", instanceUrl: "https://org.my.salesforce.com" }),
    now: () => waited, random: () => 0,
    sleep: async (ms) => { waited += ms; },
    fetchImpl: async () => { calls++; return new Response(null, { status: 503, headers: { "Retry-After": "10" } }); },
  });
  await assert.rejects(connector.fetchUsers());
  assert.equal(calls, 4);
  assert.equal(waited, 30_000);
  await assert.rejects(connector.fetchUsers());
  assert.equal(calls, 5);
  assert.equal(waited, 30_000);
});

test("Salesforce refuses over-budget Retry-After, other 4xx, network failures and write replay", async () => {
  for (const status of [400, 401, 403, 429, 503]) {
    let calls = 0;
    const connector = createSalesforceConnector({
      getConnection: () => ({ accessToken: "test", instanceUrl: "https://org.my.salesforce.com" }),
      sleep: async () => { assert.fail("unexpected sleep"); },
      fetchImpl: async () => { calls++; return new Response(null, { status, headers: { "Retry-After": "60" } }); },
    });
    await assert.rejects(connector.fetchUsers());
    assert.equal(calls, 1);
    assert.equal((await connector.applyOperation({ id: "op", objectType: "deal", objectId: "006A", operation: "set_field", field: "nextStep", beforeValue: null, afterValue: "Call", reason: "test", riskLevel: "low", approvalRequired: true })).status, "failed");
    assert.equal(calls, 2);
  }
  for (const status of [429, 500, 503]) {
    let calls = 0;
    const connector = createSalesforceConnector({
      getConnection: () => ({ accessToken: "test", instanceUrl: "https://org.my.salesforce.com" }),
      sleep: async () => { assert.fail("write replay"); },
      fetchImpl: async () => { calls++; return new Response(null, { status }); },
    });
    const result = await connector.applyOperation({ id: "op", objectType: "deal", objectId: "006A", operation: "set_field", field: "nextStep", beforeValue: null, afterValue: "Call", reason: "test", riskLevel: "low", approvalRequired: true });
    assert.equal(result.status, "failed");
    assert.equal(calls, 1);
  }
  let calls = 0;
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "test", instanceUrl: "https://org.my.salesforce.com" }),
    fetchImpl: async () => { calls++; throw new TypeError("offline"); },
  });
  await assert.rejects(connector.fetchUsers());
  assert.equal(calls, 1);
});


test("late Salesforce pages can retry, with a timeout only on retry attempts", async () => {
  let now = 0;
  let calls = 0;
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "test", instanceUrl: "https://org.my.salesforce.com" }),
    now: () => now, random: () => 0,
    sleep: async (ms) => { now += ms; },
    fetchImpl: async (_input, init) => {
      calls++;
      if (calls === 1) {
        assert.equal(init?.signal, undefined);
        return new Response(null, { status: 503 });
      }
      assert.ok(init?.signal);
      throw new DOMException("test timeout", "TimeoutError");
    },
  });
  now += 120_000;
  await assert.rejects(connector.fetchUsers());
  assert.equal(calls, 2);
});

test("an org with several currencies is in its corporate one", async () => {
  const connector = createSalesforceConnector({
    getConnection: () => ({ accessToken: "fake", instanceUrl: "https://fake.salesforce.com" }),
    fetchImpl: async (input) => (new URL(String(input)).searchParams.get("q")!.includes("FROM CurrencyType")
      ? Response.json({ records: [{ IsoCode: "eur" }] }) : Response.json([{ errorCode: "INVALID_FIELD" }], { status: 400 })),
  });
  assert.equal(await connector.organizationCurrency(), "EUR");
});

test("deal pages read per-opportunity currency or the single-currency org default", async () => {
  for (const multi of [true, false, undefined]) {
    let describes = 0;
    const connector = createSalesforceConnector({
      getConnection: () => ({ accessToken: "fake", instanceUrl: "https://fake.salesforce.com" }),
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/describe")) {
          describes++;
          return multi === undefined ? new Response(null, { status: 403 }) : Response.json({ fields: multi ? [{ name: "CurrencyIsoCode" }] : [] });
        }
        const q = url.searchParams.get("q") ?? "";
        if (q.includes("FROM Organization")) return Response.json({ records: [{ DefaultCurrencyIsoCode: "GBP" }] });
        assert.equal(q.includes("CurrencyIsoCode"), multi === true, "absent fields must never be selected");
        return Response.json({ records: [{ Id: "006A", Name: "Deal", ...(multi ? { CurrencyIsoCode: "EUR" } : {}) }] });
      },
    });
    for (const after of [null, "006000000000001"]) {
      const row = (await connector.readPage("deals", after, { since: 0, until: 1000 })).rows[0];
      assert.equal(row.currency, multi === undefined ? undefined : multi ? "EUR" : "GBP");
      assert.equal((row.raw as Record<string, unknown>).CurrencyIsoCode, multi ? "EUR" : undefined);
    }
    assert.equal(describes, 1);
  }
});
