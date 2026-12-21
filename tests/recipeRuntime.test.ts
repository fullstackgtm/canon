import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ConvexError } from "convex/values";
import { BUNDLES_FILE, generate } from "../scripts/build-recipes.ts";
import { dealPageBatch } from "../scripts/recipe-check.ts";
import { RECIPE_BUNDLES } from "../recipes/_bundles.generated.ts";
import { runModuleCall, runPlays, runSettled } from "../convex/lib/recipeRuntime.ts";
import { handle, type Loader } from "../services/recipe-runtime/src/index.ts";
import * as runtimeEntry from "../services/recipe-runtime/src/index.ts";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, bundleHash, sign } from "../services/recipe-runtime/src/protocol.ts";

const importCode = (code: string) => import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as Promise<{ run: (s: unknown, c: unknown) => unknown }>;
const ctx = {} as never;

test("the generated bundles are current, and the bundle returns what the recipe returns in-process", async () => {
  assert.equal(readFileSync(BUNDLES_FILE, "utf8"), (await generate()).bundles, "recipes/_bundles.generated.ts is stale: run scripts/build-recipes.ts");
  assert.doesNotMatch(RECIPE_BUNDLES["fsgtm-enterprise-deal"]!.code, /node_modules\/zod\//, "editor validation schemas stay out of play-runtime bundles");
  const bundle = await importCode(RECIPE_BUNDLES["fsgtm-enterprise-deal"]!.code);
  delete process.env.RECIPE_RUNTIME_URL;
  for (const seed of [1, 2, 3]) {
    const { ref, calls } = dealPageBatch(seed);
    const isolated = JSON.parse(JSON.stringify(bundle.run(ref.settings, JSON.parse(JSON.stringify(calls))))) as Array<{ ok: boolean; value: unknown }>;
    assert.deepEqual(isolated.map((r) => r.value), await runPlays(ctx, ref, calls, "org1"), `seed ${seed}`);
  }
});

test("runPlays signs each request, sends the code once the runtime asks, and fails loudly", async (t) => {
  const loader: Loader = {
    get: (_id, code) => ({ getEntrypoint: () => ({ run: async (settings, calls) => (await importCode((await code()).modules["recipe.js"])).run(settings, calls) as unknown[] }) }),
  };
  const sent: Array<{ code: boolean; status: number }> = [];
  let secret = "test-secret-0123456789";
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const res = await handle(new Request(url, init), { LOADER: loader, RECIPE_RUNTIME_SECRET: secret });
    sent.push({ code: "code" in JSON.parse(init.body as string).bundle, status: res.status });
    return res;
  });
  process.env.RECIPE_RUNTIME_URL = "https://runtime.test";
  process.env.RECIPE_RUNTIME_SECRET = "test-secret-0123456789";
  t.after(() => { delete process.env.RECIPE_RUNTIME_URL; delete process.env.RECIPE_RUNTIME_SECRET; });

  const { ref, calls } = dealPageBatch(4);
  const remote = await runPlays(ctx, ref, calls, "org1");
  delete process.env.RECIPE_RUNTIME_URL;
  assert.deepEqual(remote, await runPlays(ctx, ref, calls, "org1"));
  assert.deepEqual(sent, [{ code: false, status: 409 }, { code: true, status: 200 }]);

  process.env.RECIPE_RUNTIME_URL = "https://runtime.test";
  await runPlays(ctx, ref, calls, "org1");
  assert.deepEqual(sent.at(-1), { code: false, status: 200 }, "a bundle the runtime has seen isn't sent again");
  await assert.rejects(runPlays(ctx, ref, [{ fn: "nope" } as never], "org1"), (e) => e instanceof ConvexError && /nope/.test(String(e.data)));
  secret = "another-secret-0123456789";
  await assert.rejects(runPlays(ctx, ref, calls, "org1"), (e) => e instanceof ConvexError && /401/.test(String(e.data)));
});

test("/run requires a tenant isolate scope and keys LOADER isolates per tenant", async (t) => {
  // Stateful bundle simulating module-level state inside a V8 isolate.
  const code = `let seen = [];
export function run(_settings, calls) {
  return calls.map((c) => {
    if (c.fn === "put") seen.push(c.input[0]);
    return { ok: true, value: [...seen] };
  });
}`;
  const hash = await bundleHash(code);
  const instances = new Map<string, Promise<{ run: (s: unknown, c: unknown) => unknown }>>();
  const seenIds: string[] = [];
  const loader: Loader = {
    get: (id, load) => {
      seenIds.push(id);
      return {
        getEntrypoint: () => ({
          run: async (settings, calls) => {
            let mod = instances.get(id);
            if (!mod) {
              // Each distinct loader id gets its own fresh module instance (distinct URL fragment).
              const src = (await load()).modules["recipe.js"];
              mod = import(`data:text/javascript;base64,${Buffer.from(`${src}\n// ${id}`).toString("base64")}`) as Promise<{ run: (s: unknown, c: unknown) => unknown }>;
              instances.set(id, mod);
            }
            return (await mod).run(settings, calls) as unknown[];
          },
        }),
      };
    },
  };
  const secret = "test-secret-0123456789";
  const signedRun = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const ts = String(Date.now());
    return handle(
      new Request("https://runtime.test/run", {
        method: "POST",
        body,
        headers: { "content-type": "application/json", [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: await sign(secret, ts, body) },
      }),
      { LOADER: loader, RECIPE_RUNTIME_SECRET: secret },
    );
  };

  // Missing, empty, or malformed isolate keys are refused with 400 before touching LOADER.
  for (const bad of [{ bundle: { hash, code }, settings: {}, calls: [] }, { bundle: { hash, code }, isolate: "", settings: {}, calls: [] }, { bundle: { hash, code }, isolate: "org a", settings: {}, calls: [] }]) {
    const res = await signedRun(bad);
    assert.equal(res.status, 400);
  }
  assert.deepEqual(seenIds, []);

  // Client side fails closed on blank/invalid isolate keys too.
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => handle(new Request(url, init), { LOADER: loader, RECIPE_RUNTIME_SECRET: secret }));
  process.env.RECIPE_RUNTIME_URL = "https://runtime.test";
  process.env.RECIPE_RUNTIME_SECRET = secret;
  t.after(() => { delete process.env.RECIPE_RUNTIME_URL; delete process.env.RECIPE_RUNTIME_SECRET; });

  await assert.rejects(
    runSettled({ id: "@acme/custom", isolate: "   ", settings: {}, installed: { hash, code: async () => code } }, [{ fn: "get", input: [] } as never]),
    (e) => e instanceof ConvexError,
  );

  // Two tenants running the exact same bundle hash get distinct isolate IDs and cannot observe each other's state.
  const a1 = await runSettled({ id: "@acme/custom", isolate: "orgA:@acme/custom", settings: {}, installed: { hash, code: async () => code } }, [{ fn: "put", input: ["tenant-a-secret"] } as never]);
  const b1 = await runSettled({ id: "@acme/custom", isolate: "orgB:@acme/custom", settings: {}, installed: { hash, code: async () => code } }, [{ fn: "get", input: [] } as never]);
  assert.deepEqual(a1, [{ ok: true, value: ["tenant-a-secret"] }]);
  assert.deepEqual(b1, [{ ok: true, value: [] }]);
  assert.deepEqual(seenIds, [`run:${hash}:orgA:@acme/custom`, `run:${hash}:orgB:@acme/custom`]);

  // Verify services/recipe-runtime declares zod explicitly in dependencies.
  const pkg = JSON.parse(readFileSync("services/recipe-runtime/package.json", "utf8")) as { dependencies?: Record<string, string> };
  assert.equal(typeof pkg.dependencies?.zod, "string");
});

test("the runtime refuses unsigned, oversized and short-secret requests before reading the body", async () => {
  const secret = "test-secret-0123456789";
  const loader: Loader = { get: () => { throw new Error("no isolate expected"); } };
  let pulled = 0;
  const stream = (bytes: number) => new ReadableStream<Uint8Array>({
    pull(c) { pulled++; if (bytes <= 0) return c.close(); const n = Math.min(bytes, 65536); bytes -= n; c.enqueue(new Uint8Array(n).fill(32)); },
  }, { highWaterMark: 0 });
  const post = (headers: Record<string, string>, body: BodyInit, env = { LOADER: loader, RECIPE_RUNTIME_SECRET: secret }) =>
    handle(new Request("https://runtime.test/run", { method: "POST", body, headers, duplex: "half" } as RequestInit), env);
  assert.equal((await post({}, stream(10_000_000))).status, 401, "no signature headers");
  assert.equal((await post({ [TIMESTAMP_HEADER]: "1", [SIGNATURE_HEADER]: "a".repeat(64) }, stream(10_000_000))).status, 401, "stale timestamp");
  assert.equal(pulled, 0, "an unsigned body is never read");
  const ts = String(Date.now());
  const headers = { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: "a".repeat(64) };
  assert.equal((await post({ ...headers, "content-length": "99999999" }, "{}")).status, 413, "declared length over the limit");
  assert.equal((await post(headers, stream(3_000_000))).status, 413, "streamed body over the limit");
  assert.ok(pulled < 3_000_000 / 65536, "the stream is cut off at the limit");
  assert.equal((await post(headers, "{}", { LOADER: loader, RECIPE_RUNTIME_SECRET: "short" })).status, 500);
  const body = "{}";
  assert.equal((await post({ [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: await sign(secret, ts, body) }, body)).status, 400, "a signed bad body still reaches validation");
});

test("a module isolate keeps the clock setter and the module's code apart", async () => {
  let loaderKey = "";
  let modules: Record<string, string> = {};
  const loader: Loader = {
    get: (_id, code) => ({ getEntrypoint: () => ({ run: async () => [], call: async () => { loaderKey = _id; modules = (await code()).modules; return { ok: true, value: {} }; } }) }),
  };
  const secret = "test-secret-0123456789";
  const code = "export const calls = { get: () => ({}) };";
  const body = JSON.stringify({ bundle: { hash: await bundleHash(code), code }, isolate: "org1:system", call: "get", ctx: { now: 1, caller: { userId: "u1", role: "admin" }, args: {} }, reads: {} });
  const ts = String(Date.now());
  const res = await handle(new Request("https://runtime.test/module", { method: "POST", body, headers: { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: await sign(secret, ts, body) } }), { LOADER: loader, RECIPE_RUNTIME_SECRET: secret });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(modules).sort(), ["main.js", "module.js"], "no importable freeze module");
  assert.doesNotMatch(modules["main.js"], /export (const|function|let) /, "main.js exports only its entrypoint class");
  assert.match(modules["main.js"], /import\("\.\/module\.js"\)/, "the module loads after the freeze, not by a static import");
  assert.equal(loaderKey, `module:${await bundleHash(code)}:org1:system`);
  const { runInNewContext } = await import("node:vm");
  const source = modules["main.js"]
    .replace('import { WorkerEntrypoint } from "cloudflare:workers";', "class WorkerEntrypoint {}")
    .replace("export default class", "class Entry")
    .replace('import("./module.js")', 'Promise.resolve({ calls: { get: makeCall(Date.now()) } })');
  const entry = runInNewContext(source + `
    function makeCall(cold) {
      return async () => { const before = Date.now(); await Promise.resolve(); return [cold, before, Date.now()]; };
    }
    new Entry();
  `);
  const results = await Promise.all([11, 22].map((now) => entry.call("get", { now }, {})));
  assert.deepEqual(JSON.parse(JSON.stringify(results)), [{ ok: true, value: [11, 11, 11] }, { ok: true, value: [11, 22, 22] }]);
});

test("the runtime's entry module exports only handlers, because workerd refuses to start one that exports a value", () => {
  const values = Object.entries(runtimeEntry).filter(([, value]) => typeof value !== "function" && (typeof value !== "object" || value === null)).map(([name]) => name);
  assert.deepEqual(values, [], "keep constants unexported: self-hosted Canon runs this Worker in workerd, which exits on a non-handler export");
});

test("a cold module retry counts UTF-8 bundle bytes before sending", async (t) => {
  process.env.RECIPE_RUNTIME_URL = "https://runtime.test";
  process.env.RECIPE_RUNTIME_SECRET = "test-secret-0123456789";
  t.after(() => { delete process.env.RECIPE_RUNTIME_URL; delete process.env.RECIPE_RUNTIME_SECRET; });
  const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 409 }));
  const code = "é".repeat(100_000);
  const action = { storage: { get: async () => new Blob([code]) } } as never;
  await assert.rejects(runModuleCall(action, { hash: await bundleHash(code), storageId: "s" }, {
    isolate: "org:system", call: "get", ctx: { now: 1, caller: { userId: "u", role: "admin" }, args: {} },
    reads: { text: "a".repeat(3_850_000) },
  }), /exceeds 4 MB/);
  assert.equal(post.mock.callCount(), 1);
});

test("queued module timeouts retire their shared isolate once and leave its replacement usable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const keys: string[] = [];
  const queued = Promise.withResolvers<void>();
  const loader: Loader = {
    get: (key) => ({ getEntrypoint: () => ({ run: async () => [], call: async () => {
      keys.push(key);
      if (keys.length === 2) queued.resolve();
      if (key === keys[0]) return new Promise<never>(() => {});
      return { ok: true, value: "fresh" };
    } }) }),
  };
  const secret = "test-secret-0123456789";
  const code = "export const calls = {};";
  const hash = await bundleHash(code);
  const body = JSON.stringify({ bundle: { hash, code }, isolate: "stall:system", call: "get", ctx: { now: 1, caller: { userId: "u1", role: "admin" }, args: {} }, reads: {} });
  const ts = String(Date.now());
  const headers = { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: await sign(secret, ts, body) };
  const call = (moduleWallMs: number) => handle(new Request("https://runtime.test/module", { method: "POST", body, headers }), { LOADER: loader, RECIPE_RUNTIME_SECRET: secret, moduleWallMs });
  const first = call(10);
  const second = call(20);
  await queued.promise;
  t.mock.timers.tick(10);
  const timeout = async (response: Response) => {
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "timeout");
  };
  await timeout(await first);
  assert.deepEqual(await (await call(10)).json(), { result: { ok: true, value: "fresh" } });
  t.mock.timers.tick(10);
  await timeout(await second);
  await call(10);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[2], keys[0]);
  assert.equal(keys[3], keys[2]);
});
