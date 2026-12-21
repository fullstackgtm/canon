/**
 * The recipe runtime (docs/recipes.md, R3): runs a recipe's play code in a Dynamic Worker isolate with no network,
 * no env and a CPU limit. Convex calls it from actions (convex/lib/recipeRuntime.ts) and keeps all state: recipe
 * code only returns data. The wire is in protocol.ts.
 */
import { ISOLATE_SCOPE, MODULE_BODY_MAX, MODULE_CPU_MS, RUN_ISOLATE_SCOPE, SIGNATURE_HEADER, TIMESTAMP_HEADER, bundleHash, signatureHeadersValid, verify, type ModuleBody, type ModuleResult, type RunBody } from "./protocol.ts";

import { extract, EXTRACT_BODY_MAX, type ExtractionAI } from "./extraction.ts";

type Entrypoint = { run(settings: unknown, calls: unknown[]): Promise<unknown[]>; call?(name: string, ctx: unknown, reads: unknown): Promise<ModuleResult> };
type WorkerCode = { compatibilityDate: string; mainModule: string; modules: Record<string, string>; globalOutbound: null; env: Record<string, never>; limits?: { cpuMs?: number } };
export type Loader = { get(id: string, code: () => WorkerCode | Promise<WorkerCode>): { getEntrypoint(name?: string | null, options?: { limits?: { cpuMs?: number } }): Entrypoint } };
export type Env = { moduleWallMs?: number; LOADER: Loader; AI?: ExtractionAI; RECIPE_RUNTIME_SECRET?: string };

/** A deal page's batch takes well under 10 ms of CPU; this stops a loop without cutting off a real batch. */
const CPU_MS = 200;
const BODY_MAX = 2_000_000;
/** A /run answer's ceiling: the results Convex reads back. */
const RUN_RESULT_MAX = 4_000_000;
const CODES_KEPT = 16;
/** Bundle code kept for restarts, in UTF-16 code units (about 2 bytes each): 8M units is about 16 MB. */
const CODES_UNITS_MAX = 8_000_000;
/** A shorter shared secret is refused: HMAC over a guessable key proves nothing. */
// Not exported: workerd refuses to start a Worker whose entry module exports anything but a handler.
const SECRET_MIN_LENGTH = 16;
const COMPATIBILITY_DATE = "2026-09-01";

/** The isolate's main module: an RPC entrypoint over the bundle's `run`. Trusted; the bundle is the recipe. */
const MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
import { run } from "./recipe.js";
export default class extends WorkerEntrypoint {
  run(settings, calls) { return run(settings, calls); }
}
`;

/**
 * A module isolate's main module. Before the module's code is loaded it freezes the clock and the sources of
 * randomness, so a call is a function of its context and reads: Date reads the call's `ctx.now` (with `new Date()`,
 * `Date()` and `Date.now()`, and no prototype leads back to the real Date), and Math.random, crypto's random
 * functions and performance's clock are stubbed, all non-configurable. JSON is captured first, so module code can't
 * replace how results leave the isolate. The module is imported dynamically on the first call: a static import
 * would run its top level before this code. The clock's setter is a local here, never exported to module code.
 */
const MODULE_MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
const clock = { now: 0 };
const stringify = JSON.stringify, parse = JSON.parse, hasOwn = Object.hasOwn, freeze = Object.freeze;
const lock = (o, k, v) => { try { Object.defineProperty(o, k, { value: v, configurable: false, writable: false, enumerable: false }); } catch {} };
const RealDate = Date;
const realToString = RealDate.prototype.toString;
function FrozenDate(...a) {
  if (new.target === undefined) return realToString.call(new RealDate(clock.now));
  return a.length ? new RealDate(...a) : new RealDate(clock.now);
}
lock(FrozenDate, "prototype", RealDate.prototype);
lock(FrozenDate, "now", () => clock.now);
lock(FrozenDate, "parse", RealDate.parse);
lock(FrozenDate, "UTC", RealDate.UTC);
lock(RealDate.prototype, "constructor", FrozenDate);
lock(globalThis, "Date", FrozenDate);
const refuse = (what) => () => { throw new Error(what + " isn't available to module code: a call is pure, and ctx.now is its clock"); };
lock(Math, "random", refuse("Math.random"));
const c = globalThis.crypto;
for (const o of [c, c && Object.getPrototypeOf(c)]) if (o) { lock(o, "getRandomValues", refuse("crypto.getRandomValues")); lock(o, "randomUUID", refuse("crypto.randomUUID")); }
const p = globalThis.performance;
for (const o of [p, p && Object.getPrototypeOf(p)]) if (o) { lock(o, "now", () => 0); lock(o, "timeOrigin", 0); }
const fail = (kind, message) => ({ ok: false, error: { kind, message: String(message).slice(0, 500) } });
// Calls share clock.now across awaits. Keep the entire call, including serialization, exclusive.
let queue = Promise.resolve();
let loaded;
export default class extends WorkerEntrypoint {
  async call(name, ctx, reads) {
    const result = queue.then(() => invoke(name, ctx, reads));
    queue = result.catch(() => {});
    return result;
  }
}
async function invoke(name, ctx, reads) {
  // Top-level code captures cold-start time. Read time inside calls for per-call timestamps.
  clock.now = ctx.now;
  let mod;
  try {
    loaded ??= import("./module.js");
    mod = await loaded;
  } catch (error) {
    // ESM can cache evaluation failures for this isolate, even after clearing the promise.
    loaded = undefined;
    return fail("threw", "Module import failed: " + String(error));
  }
  const calls = mod.calls && typeof mod.calls === "object" ? mod.calls : {};
  const fn = hasOwn(calls, name) ? calls[name] : undefined;
  if (typeof fn !== "function") return fail("unknown_call", "the module's code has no call " + name);
  try { return { ok: true, value: parse(stringify((await fn(freeze(ctx), reads)) ?? {})) }; }
  catch (e) { return fail("threw", e instanceof Error ? e.message : e); }
}
`;

/**
 * Bundles this Worker has been sent, by hash, so the loader can start an isolate again after evicting one without
 * Convex resending the code. A miss here answers 409 and Convex resends.
 */
const codes = new Map<string, string>();
let codeUnits = 0;
function remember(hash: string, code: string) {
  const prior = codes.get(hash);
  if (prior !== undefined) {
    codes.delete(hash);
    codeUnits -= prior.length;
  }
  codes.set(hash, code);
  codeUnits += code.length;
  // Oldest first, by count and by total size; the newest bundle always stays.
  while (codes.size > 1 && (codes.size > CODES_KEPT || codeUnits > CODES_UNITS_MAX)) {
    const [oldest, dropped] = codes.entries().next().value!;
    codes.delete(oldest);
    codeUnits -= dropped.length;
  }
}

/**
 * The request body as UTF-8 text, read only up to `max` bytes: a declared
 * Content-Length over it is refused before reading, and the stream is cancelled
 * the moment it passes it. Invalid UTF-8 is refused too.
 */
async function readBody(req: Request, max: number): Promise<string | Response> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d{1,16}$/.test(declared) || Number(declared) > max)) return json(413, { error: "body too large" });
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return json(413, { error: "body too large" });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return json(400, { error: "body is not UTF-8" });
  }
}

const json = (status: number, body: unknown) => Response.json(body, { status });

function parse(text: string): RunBody | null {
  try {
    const b = JSON.parse(text) as RunBody;
    const ok = b && typeof b.bundle?.hash === "string" && /^[0-9a-f]{32}$/.test(b.bundle.hash) && (b.bundle.code === undefined || typeof b.bundle.code === "string")
      && typeof b.isolate === "string" && RUN_ISOLATE_SCOPE.test(b.isolate)
      && b.settings && typeof b.settings === "object" && !Array.isArray(b.settings) && Array.isArray(b.calls);
    return ok ? b : null;
  } catch {
    return null;
  }
}

function parseModule(text: string): ModuleBody | null {
  try {
    const b = JSON.parse(text) as ModuleBody;
    const ok = b && typeof b.bundle?.hash === "string" && /^[0-9a-f]{32}$/.test(b.bundle.hash) && (b.bundle.code === undefined || typeof b.bundle.code === "string")
      && typeof b.isolate === "string" && ISOLATE_SCOPE.test(b.isolate) && typeof b.call === "string" && b.call.length <= 60
      && b.ctx && typeof b.ctx.now === "number" && typeof b.ctx.caller?.userId === "string" && b.ctx.args && typeof b.ctx.args === "object"
      && b.reads && typeof b.reads === "object" && !Array.isArray(b.reads);
    return ok ? b : null;
  } catch {
    return null;
  }
}

/** The bundle's code: from the request, checked against its hash, or remembered from an earlier one. A Response refuses. */
async function codeFor(bundle: { hash: string; code?: string }): Promise<string | Response> {
  if (bundle.code !== undefined) {
    if ((await bundleHash(bundle.code)) !== bundle.hash) return json(400, { error: "code doesn't match its hash" });
    remember(bundle.hash, bundle.code);
    return bundle.code;
  }
  const code = codes.get(bundle.hash);
  if (code === undefined) return json(409, { need: "code" });
  codes.delete(bundle.hash);
  codes.set(bundle.hash, code);
  return code;
}

const MODULE_WALL_MS = 10_000;
const isolateEpoch = new Map<string, number>();
let nextEpoch = 0;
let fallbackEpoch = 0;

function moduleEpoch(key: string) {
  const epoch = isolateEpoch.get(key);
  if (epoch === undefined) return fallbackEpoch;
  isolateEpoch.delete(key);
  isolateEpoch.set(key, epoch);
  return epoch;
}

function retire(key: string, used: number) {
  if (moduleEpoch(key) !== used) return;
  isolateEpoch.set(key, ++nextEpoch);
  if (isolateEpoch.size > 1024) {
    isolateEpoch.delete(isolateEpoch.keys().next().value!);
    // After eviction an unknown key may already have stalled at epoch zero.
    fallbackEpoch = ++nextEpoch;
  }
}

/** A module call: the module's code in an isolate of its own for the bundle, the workspace and the principal. */
async function runModule(text: string, env: Env): Promise<Response> {
  const body = parseModule(text);
  if (!body) return json(400, { error: "body must be { bundle: { hash, code? }, isolate, call, ctx: { now, caller, args }, reads }" });
  const code = await codeFor(body.bundle);
  if (code instanceof Response) return code;
  const key = `module:${body.bundle.hash}:${body.isolate}`;
  const used = moduleEpoch(key);
  const worker = env.LOADER.get(used ? `${key}:${used}` : key, () => ({
    compatibilityDate: COMPATIBILITY_DATE, mainModule: "main.js", modules: { "main.js": MODULE_MAIN, "module.js": code },
    globalOutbound: null, env: {}, limits: { cpuMs: MODULE_CPU_MS },
  }));
  try {
    // This includes time queued behind another MODULE_MAIN call. /run has a separate execution path.
    const ms = env.moduleWallMs ?? MODULE_WALL_MS;
    const entrypoint = worker.getEntrypoint(null, { limits: { cpuMs: MODULE_CPU_MS } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: ModuleResult;
    try {
      result = await Promise.race([
        entrypoint.call!(body.call, body.ctx, body.reads),
        new Promise<ModuleResult>((resolve) => {
          timer = setTimeout(() => {
            retire(key, used);
            resolve({ ok: false, error: { kind: "timeout", message: `Module call exceeded ${ms} ms` } });
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const out = JSON.stringify({ result });
    if (out.length > MODULE_BODY_MAX) return json(413, { error: `the call returned ${out.length} bytes, more than ${MODULE_BODY_MAX}` });
    return new Response(out, { status: 200, headers: { "content-type": "application/json" } });
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    console.error(`module ${body.bundle.hash} ${body.call}: ${message}`);
    return json(500, { error: `the module isolate failed: ${message}` });
  }
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname !== "/run" && url.pathname !== "/module" && url.pathname !== "/extract") return json(404, { error: "not found" });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  if (!env.RECIPE_RUNTIME_SECRET) return json(500, { error: "RECIPE_RUNTIME_SECRET is not set" });
  if (env.RECIPE_RUNTIME_SECRET.length < SECRET_MIN_LENGTH) return json(500, { error: `RECIPE_RUNTIME_SECRET must be at least ${SECRET_MIN_LENGTH} characters` });
  // Refuse a missing, malformed or stale signature before reading any body.
  const timestamp = req.headers.get(TIMESTAMP_HEADER), signature = req.headers.get(SIGNATURE_HEADER), now = Date.now();
  if (!signatureHeadersValid(timestamp, signature, now)) return json(401, { error: "bad or stale signature" });
  const text = await readBody(req, url.pathname === "/extract" ? EXTRACT_BODY_MAX : url.pathname === "/module" ? MODULE_BODY_MAX : BODY_MAX);
  if (text instanceof Response) return text;
  if (!(await verify(env.RECIPE_RUNTIME_SECRET, timestamp, signature, text, now))) {
    return json(401, { error: "bad or stale signature" });
  }
  if (url.pathname === "/extract") return extract(text, env.AI);
  if (url.pathname === "/module") return runModule(text, env);
  const body = parse(text);
  if (!body) return json(400, { error: "body must be { bundle: { hash, code? }, isolate, settings, calls: [] }" });
  const known = await codeFor(body.bundle);
  if (known instanceof Response) return known;
  const hash = body.bundle.hash;
  const worker = env.LOADER.get(`run:${hash}:${body.isolate}`, () => ({
    compatibilityDate: COMPATIBILITY_DATE, mainModule: "main.js", modules: { "main.js": MAIN, "recipe.js": known },
    globalOutbound: null, env: {}, limits: { cpuMs: CPU_MS },
  }));
  try {
    const results = await worker.getEntrypoint(null, { limits: { cpuMs: CPU_MS } }).run(body.settings, body.calls);
    const out = JSON.stringify({ results });
    if (out.length > RUN_RESULT_MAX) return json(413, { error: `the recipe returned ${out.length} bytes, more than ${RUN_RESULT_MAX}` });
    return new Response(out, { status: 200, headers: { "content-type": "application/json" } });
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    console.error(`recipe ${hash}: ${message}`);
    return json(500, { error: `the recipe isolate failed: ${message}` });
  }
}

export default { fetch: handle };
