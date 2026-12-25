/** A treg key saved in the app: checked before it is kept, sealed, its admin's alone, and never another workspace's or the hosted app's. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const KEY = "treg_live_secret_1";
const OWN = { APP_ENVIRONMENT: "selfhost", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64") };

function install(env: Record<string, string>, answer: () => Response = () => Response.json({ data: [], meta: {} }), role = "admin") {
  const calls: string[] = [];
  const signedIn = { issuer: "canon", subject: "u1", azp: "", role };
  const settings: Record<string, string> = { ...env };
  const M = loadConvex(["dataKey.ts", "lib/providers/key.ts", "lib/providers/treg.ts", "populateActions.ts"], {
    "records.ts": (real) => ({ ...real, callerOf: async () => ({ orgId: "org1", userId: "u1", role: signedIn.role, access: {} }) }),
  }, {
    process: { env: settings },
    fetch: async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push(`${headers["X-Treg-Token"]} ${headers["X-Treg-Meta"]} ${headers["X-Treg-Route-Max-Cost"]}`);
      return answer();
    },
  });
  const db = memoryDb({ organizations: [{ _id: "org1" }, { _id: "org2" }], integrations: [], providerPacing: [] });
  const functions: Record<string, (args: any) => unknown> = {
    "internal.dataKey.sealed": (a) => M["dataKey.ts"]!.sealed!.handler({ db }, a),
    "internal.dataKey.store": (a) => M["dataKey.ts"]!.store!.handler({ db }, a),
    "internal.records.callerContext": () => ({ orgId: "org1", userId: "u1", role: signedIn.role, access: {} }),
    "internal.populateActions.canCall": (a) => M["populateActions.ts"]!.canCall!.handler({ db }, a),
    "internal.populateActions.pause": (a) => M["populateActions.ts"]!.pause!.handler({ db }, a),
  };
  const run = async (ref: unknown, args: unknown) => functions[String(ref)]!(args);
    const auth = { getUserIdentity: async () => signedIn };
  const ctx = { runQuery: run, runMutation: run, auth };
  const { tregToken, tregSet } = M["lib/providers/key.ts"] as unknown as Record<string, (ctx: unknown, orgId: string) => Promise<unknown>>;
  const { peoplePage } = M["lib/providers/treg.ts"] as unknown as { peoplePage: (ctx: unknown, opts: unknown) => Promise<unknown> };
  return {
    calls, db, settings, signedIn,
    save: (key = KEY) => M["dataKey.ts"]!.save!.handler(ctx, { key }),
    remove: () => M["dataKey.ts"]!.remove!.handler({ db, auth }, {}),
    token: (orgId: string) => tregToken(ctx, orgId),
    set: (orgId: string) => tregSet({ db }, orgId),
    search: (orgId: string) => peoplePage(ctx, { query: {}, meta: { customer: orgId, feature: "test" }, countryName: () => undefined }),
  };
}

test("a saved key is tried at a $0 ceiling, sealed, and serves only the workspace that saved it", async () => {
  const own = install(OWN);
  assert.equal(await own.set("org1"), false);
  await own.save(` ${KEY}\n`);
  assert.deepEqual(own.calls, [`${KEY} customer=org1, feature=check_key 0`]);
  assert.ok(!JSON.stringify(own.db.rows("integrations")).includes(KEY));
  assert.deepEqual([await own.set("org1"), await own.token("org1")], [true, KEY]);
  // A signup search has no workspace, so it has no saved key either.
  for (const other of ["org2", "anonymous"]) {
    assert.deepEqual([await own.set(other), await own.token(other)], [false, null], other);
    await assert.rejects(own.search(other), { name: "ProviderUnavailable" }, other);
  }
  await own.search("org1");
  assert.deepEqual(own.calls.slice(1), [`${KEY} customer=org1, feature=test 0`]);

  await own.remove();
  assert.equal(await own.token("org1"), null);
  assert.ok(own.db.rows("integrations").every((row) => row.accessToken === ""));
});

test("a charge on one workspace's key stops its searches and no other's, and the same workspace's next key starts clean", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  let answer = () => Response.json({ data: [], meta: {} });
  const own = install(OWN, () => answer());
  await own.save();
  await own.db.insert("integrations", { ...own.db.rows("integrations")[0], _id: "other", orgId: "org2" });
  const ok = answer;
  answer = () => Response.json({ data: [], meta: {} }, { headers: { "X-Treg-Cost-Micro": "5000" } });
  await assert.rejects(own.search("org1"), /paused/);
  answer = ok;
  await assert.rejects(own.search("org1"), /paused/);
  await own.search("org2");
  t.mock.timers.setTime(2);
  await own.save("treg_live_secret_2");
  await own.search("org1");
});

test("someone who stops being an admin while the key is checked saves nothing", async () => {
  const own = install(OWN, () => { own.signedIn.role = "rep"; return Response.json({ data: [], meta: {} }); });
  await assert.rejects(own.save(), /Only an admin/);
  assert.deepEqual(own.db.rows("integrations"), []);
});

test("the hosted app neither saves a key nor reads one, and an install's own key comes first", async () => {
  const own = install(OWN);
  await own.save();
  own.settings.TREG_TOKEN = "from-the-server";
  assert.equal(await own.token("org1"), "from-the-server");
  await assert.rejects(own.save(), /already set/);
  delete own.settings.TREG_TOKEN;
  own.settings.APP_ENVIRONMENT = "production";
  assert.deepEqual([await own.set("org1"), await own.token("org1")], [false, null]);
  await assert.rejects(own.save(), /Only an admin/);
});

test("a key treg turns down, a key from anyone but an admin, and an agent's are not kept", async () => {
  const refusal = (status: number, error: string) => () => Response.json({ detail: { error, message: "m" } }, { status, headers: { "X-Treg-Error": "1" } });
  for (const [answer, says] of [
    [refusal(401, "http_401"), /didn't accept this key/],
    [refusal(402, "insufficient_balance"), /no credit/],
    [refusal(403, "funds_required"), /no credit/],
    [refusal(402, "route_max_cost"), /wants to charge/],
    [() => new Response("down", { status: 502 }), /proper answer/],
    [() => { throw new TypeError("fetch failed"); }, /couldn't reach treg/],
  ] as const) {
    const own = install(OWN, answer);
    await assert.rejects(own.save(), says);
    assert.deepEqual(own.db.rows("integrations"), []);
  }
  // Busy is not wrong: treg knew the key.
  assert.deepEqual({ ...(await install(OWN, refusal(429, "rate_limited")).save()) }, { busy: true });
  const manager = install(OWN, undefined, "manager");
  await assert.rejects(manager.save(), /Only an admin/);
  await assert.rejects(manager.remove(), /Only an admin/);
  assert.deepEqual(manager.calls, []);
  // An agent calls as its admin, and still may not.
  const agent = install({ ...OWN, CANON_SERVICE_JWT_ISSUER: "canon" });
  agent.signedIn.azp = "agent";
  await assert.rejects(agent.save(), /Only a person/);
  await assert.rejects(agent.remove(), /Only a person/);
  assert.deepEqual(agent.calls, []);
});
