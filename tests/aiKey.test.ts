import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const key = "sk-ant-api03-" + "aB_23-".repeat(12);
const userId = "a".repeat(32);
const otherId = "b".repeat(32);

test("an own AI key answers only its signed-in owner's press, and never takes over from a plan by itself", async () => {
  const env = {
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString("base64"),
    RECORD_SERVICE_URL: "https://records.example.test",
    RECORD_SERVICE_TOKEN: "test-service-secret",
    CANON_SERVICE_JWT_ISSUER: "https://cli.example.test",
  };
  const replies: Response[] = [];
  const sent: string[] = [];
  const modules = loadConvex(["aiKey.ts", "aiKeyActions.ts", "chatgptAuth.ts", "claudeAuth.ts", "lib/llmResolver.ts"], {
    "lib.ts": (real) => ({
      ...real,
      getCurrentUser: (ctx: { member: unknown }) => ctx.member,
      requireUser: (ctx: { member: unknown }) => {
        if (!ctx.member) throw new Error("Not authenticated");
        return ctx.member;
      },
    }),
    "lib/twins.ts": (real) => ({ ...real, twinFetch: async (_url: string, init: RequestInit) => (sent.push(String(new Headers(init.headers).get("x-api-key"))), replies.shift()) }),
  }, { process: { env } });
  const aiKey = modules["aiKey.ts"];
  const clickLlm = modules["lib/llmResolver.ts"].clickLlm as unknown as (ctx: unknown, userId: string, press: object) => Promise<{ apiKey: string; provider: string } | null>;
  const db = memoryDb({});
  const context = (owner: string | null, issuer?: string) => {
    const ctx = {
      db,
      member: owner ? { _id: owner } : null,
      auth: { getUserIdentity: async () => issuer ? { issuer } : null },
      runQuery: async (ref: unknown, args: unknown) => {
        const [, file, name] = String(ref).split(".");
        return modules[`${file}.ts`][name].handler(ctx, args);
      },
      runMutation: async (ref: unknown, args: unknown) => ctx.runQuery(ref, args),
    };
    return ctx;
  };
  const human = context(userId, "https://clerk.example.test");
  const machine = context(userId, env.CANON_SERVICE_JWT_ISSUER);
  const save = modules["aiKeyActions.ts"].save.handler;

  // A key that fails its try is not kept, and neither is a plan's token or anything an agent sends.
  replies.push(Response.json({ error: { type: "authentication_error" } }, { status: 401 }));
  await assert.rejects(save(human, { key }), /refused your key.*Nothing was saved/);
  await assert.rejects(save(human, { key: "sk-ant-oat01-" + "A".repeat(72) }), /plan's token/);
  await assert.rejects(save(machine, { key }), /Only a person/);
  assert.equal(db.rows("aiKeys").length, 0);
  assert.deepEqual(sent, [key]);

  replies.push(Response.json({ content: [{ type: "tool_use", input: { ok: true } }] }));
  await save(human, { key: ` ${key}\n` });
  const status = await aiKey.status.handler(human, {});
  assert.deepEqual([status.saved.last4, status.behind], [key.slice(-4), null]);
  assert.equal(JSON.stringify([status, db.rows("aiKeys")]).includes(key), false);

  const press = { useKey: "anthropic" };
  assert.equal((await clickLlm(human, userId, press))?.apiKey, key);
  assert.equal(await clickLlm(human, userId, {}), null, "nothing uses it unless the press named it");
  await assert.rejects(clickLlm(human, userId, { useKey: "openai" }), /was replaced/, "the press named another provider");
  assert.equal(await clickLlm(human, otherId, press), null);
  assert.equal(await clickLlm(context(otherId, "https://clerk.example.test"), userId, press), null);
  assert.equal(await clickLlm(context(userId), userId, press), null, "a background job has no session");
  assert.equal(await clickLlm(machine, userId, press), null);
  assert.equal(await aiKey.status.handler(machine, {}), null);

  // A plan that stopped still comes first: the page offers the key, and the person decides.
  const plan = await db.insert("chatgptAuth", { userId, status: "error", error: "Sign in again." });
  assert.equal((await aiKey.status.handler(human, {})).behind, "chatgpt");
  await db.delete(plan);
  await modules["claudeAuth.ts"].save.handler(human, { token: "sk-ant-oat01-" + "aB_23-".repeat(12) });
  assert.equal((await aiKey.status.handler(human, {})).behind, "claude");

  await assert.rejects(aiKey.remove.handler(machine, {}), /Only a person/);
  await aiKey.remove.handler(human, {});
  assert.equal(await clickLlm(human, userId, press), null);
});
