/**
 * How much code each Convex function file really runs while it loads, npm packages included.
 *
 *   node scripts/convex/load-cost.mjs            the files that run most at load, and any helper that changes state as it loads
 *   node scripts/convex/load-cost.mjs --update   rewrites tests/convexLoadBudget.json: commit it, so each increase shows in review
 *
 * Convex loads a file's bundle again for every uncached run, so code that runs at load is paid on every query.
 * scripts/convex/lazy-imports.mjs makes the heavy files run a module only on first use; one new top-level import
 * can undo that without failing anything else. This builds the functions bundle exactly as the Convex CLI does
 * under that hook, loads each file in a fresh context in child processes, and counts with V8's coverage the bytes of
 * every function that ran. tests/convexLoadBudget.test.ts compares the result with tests/convexLoadBudget.json.
 * docs/dev-loop.md, "What a Convex query loads", has the numbers.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SELF = fileURLToPath(import.meta.url);
export const BUDGET = join(ROOT, "tests", "convexLoadBudget.json");
/** Packages whose code should never run while a file loads: each is hundreds of KB of setup for one feature. */
export const NEVER_AT_LOAD = /^node_modules\/(zod|stripe)\//;
/**
 * Room above today's figure: the larger of a tenth and 75 KB. 75, not 50: the usual permission check (`getCurrentUser`
 * from convex/lib.ts) adds about 60 KB to a small file, and at 50 one of the last 30 merged PRs failed on it.
 */
export const ceilingOf = (kb) => Math.ceil(kb + Math.max(kb * 0.1, 75));
export const UPDATE = "node scripts/convex/load-cost.mjs --update";

/**
 * The budget file's text: one line a file, so a review sees each change on its own line. A file that moved less than
 * 5 KB keeps its line, so two branches that both rewrite the file touch only what each of them changed.
 */
export function budgetText(rows, heavy, previous = {}) {
  const line = (r) => ({
    kb: r.kb, ceiling: ceilingOf(r.kb), ...(heavy.has(`${r.file}.js`) ? {} : { light: true }), ...r.never,
    top: r.top.filter(([, kb]) => kb >= 5).slice(0, 4).map(([s, kb]) => `${s} ${kb}`),
  });
  const about = `KB of code each convex/ file runs while it loads (scripts/convex/load-cost.mjs). ceiling = kb + the larger of 10% and 75 KB. Rewrite with: ${UPDATE}`;
  const same = (r, was) => was && !was.light === heavy.has(`${r.file}.js`) && Math.abs(was.kb - r.kb) < 5 && ["zod", "stripe"].every((k) => Math.abs((was[k] ?? 0) - (r.never[k] ?? 0)) < 5);
  const body = [...rows].sort((a, b) => (a.file < b.file ? -1 : 1)).map((r) => `    ${JSON.stringify(r.file)}: ${JSON.stringify(same(r, previous[r.file]) ? previous[r.file] : line(r))}`).join(",\n");
  return `{\n  "about": ${JSON.stringify(about)},\n  "files": {\n${body}\n  }\n}\n`;
}

/** The Convex CLI's bundler (convex/src/bundler), calling the esbuild given. Packages only the CLI carries are stubbed. */
export async function cliBundle(esbuild, build, { dir = "convex" } = {}) {
  const nodeRequire = createRequire(join(ROOT, "package.json"));
  const { outputFiles: [code] } = await esbuild.build({
    entryPoints: [join(ROOT, "node_modules/convex/src/bundler/index.ts")], bundle: true, write: false, platform: "node", format: "cjs", external: ["esbuild"], logLevel: "error",
    plugins: [{ name: "stub", setup(b) {
      b.onResolve({ filter: /^(chalk|@sentry\/node|ora|find-up|.*\/utils\/utils\.js)$/ }, (a) => ({ path: a.path, namespace: "stub" }));
      b.onLoad({ filter: /./, namespace: "stub" }, () => ({ contents: "const any = new Proxy(function () {}, { get: () => any, apply: (t, s, [x]) => x }); module.exports = { default: any, chalkStderr: any, findUp: any, findParentConfigs: any };" }));
    } }],
  });
  const loaded = { exports: {} };
  new Function("require", "module", "exports", code.text)((name) => (name === "esbuild" ? { ...esbuild, build } : nodeRequire(name)), loaded, loaded.exports);
  const crash = (error) => { throw new Error(`the Convex CLI's bundler gave up: ${JSON.stringify(error)}`); };
  const ctx = { fs: loaded.exports.nodeFs, crash, registerCleanup() {} };
  const { isolate } = await loaded.exports.entryPointsByEnvironment(ctx, dir);
  const { modules } = await loaded.exports.bundle({ ctx, dir, entryPoints: isolate, generateSourceMaps: false, platform: "browser" });
  return modules;
}

/** The pushed modules under the hook, and which files it rewrote. Run from the repo root. */
export async function lazyModules() {
  const esbuild = createRequire(join(ROOT, "package.json"))("esbuild");
  const { wrap } = await import(pathToFileURL(join(ROOT, "scripts/convex/lazy-imports.mjs")).href);
  const hooked = wrap(esbuild);
  let heavy = [], inputs = [];
  const modules = await cliBundle(esbuild, async (o) => { const r = await hooked.build(o); heavy = r.heavy.map((f) => resolve(f)); inputs = Object.keys(r.metafile.inputs); return r; });
  const entries = new Set(modules.filter((m) => !m.path.startsWith("_deps/")).map((m) => "convex/" + m.path.replace(/\.js$/, "")));
  // our own files that only help entry files: the ones a rewrite can make run later than they do now
  const helpers = inputs.map((f) => relative(ROOT, resolve(f))).filter((f) => /\.tsx?$/.test(f) && !/(^|\/)(node_modules|_generated)\//.test(f) && !entries.has(f.replace(/\.tsx?$/, "")));
  return { modules, helpers, heavy: new Set(heavy.map((f) => f.slice(resolve(ROOT, "convex").length + 1).replace(/\.tsx?$/, ".js"))) };
}

/**
 * Loads each entry in a fresh context and returns one row per entry: KB that ran, the files that ran most, and an
 * error if loading threw. Work is split over child processes, which need --experimental-vm-modules.
 */
export async function measure(modules, entries = modules.filter((m) => !m.path.startsWith("_deps/")).map((m) => m.path)) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "convex-load-")));
  try {
    for (const { path, source } of modules) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), source); }
    const n = Math.max(1, Math.min(availableParallelism(), 8, Math.ceil(entries.length / 8)));
    const parts = Array.from({ length: n }, (_, i) => entries.filter((_, j) => j % n === i));
    const rows = (await Promise.all(parts.map((part) => child(dir, part)))).flat();
    return rows.sort((a, b) => b.kb - a.kb || (a.file < b.file ? -1 : 1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function child(dir, entries) {
  return new Promise((ok, fail) => {
    const p = spawn(process.execPath, ["--experimental-vm-modules", "--no-warnings", SELF, "--child", dir], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", fail);
    p.on("close", (code, signal) => {
      if (code !== 0) return fail(new Error(`the load measurement stopped (${signal ?? `exit ${code}`})`));
      try { ok(JSON.parse(out)); } catch (e) { fail(new Error(`the load measurement printed something other than its result: ${e.message}`)); }
    });
    p.stdin.end(JSON.stringify(entries));
  });
}

/** What Convex's runtime gives a module while it loads. A name missing here would look like a module that throws. */
const quiet = Object.fromEntries(Object.keys(console).map((k) => [k, () => {}]));
/** No network and no timers at load: what they would run depends on timing, and Convex allows neither there. */
const atLoad = (name) => () => { throw new Error(`${name}() called while the file loads`); };
const GLOBALS = () => ({
  // a file that logs as it loads must not write into the child's stdout, which carries the result
  console: quiet, URL, URLSearchParams, TextEncoder, TextDecoder, fetch: atLoad("fetch"), Request, Response, Headers, Blob, File, FormData, AbortController, AbortSignal, ReadableStream, WritableStream, TransformStream,
  crypto: globalThis.crypto, atob, btoa, structuredClone, setTimeout: atLoad("setTimeout"), clearTimeout() {}, setInterval: atLoad("setInterval"), clearInterval() {}, queueMicrotask, performance, Event, EventTarget, DOMException, CompressionStream, DecompressionStream,
  process: { env: {} },
});

/** Where each source file starts in a chunk, from esbuild's `// path` comments, which it writes also before a rewritten module's closure. */
function marks(text) {
  const at = [];
  const name = (p) => p.replace(/^canon-(module|package):/, "").replace(/[?#].*$/, "").replace(/^(\.\.\/)+/, "").replace(/^.*(node_modules\/)/, "$1");
  // with a folder: a bundled text can hold a comment line of its own, such as `// canon-builtins.entry.ts`
  // the comment's own bytes are not counted: its length is the path's, which depends on where the checkout lives
  for (const m of text.matchAll(/^[ \t]*\/\/ ((?:canon-[a-z]+:)?[^\s/]+\/[^\s]+\.(?:ts|tsx|js|mjs|cjs|json)(?:[?#][^\s]*)?)$/gm)) at.push([m.index, name(m[1]), m.index + m[0].length]);
  return at.sort((a, b) => a[0] - b[0]);
}

/** The index of the last mark at or before `at`, searching on from `from`; -1 when the chunk has none yet. */
function after(mk, at, from = -1) {
  let i = Math.max(from, -1);
  if (i >= 0 && mk[i][0] > at) i = -1;
  while (i + 1 < mk.length && mk[i + 1][0] <= at) i++;
  return i;
}

/** An error from loading, with the source file the throwing line came from. */
function described(e, tag, text, marked) {
  const stack = String(e?.stack ?? e), at = new RegExp(`${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^:]+):(\\d+):`).exec(stack);
  let where = "";
  if (at) {
    const lines = text(at[1]).split("\n"), offset = lines.slice(0, +at[2] - 1).reduce((n, l) => n + l.length + 1, 0);
    let mk = marked.get(at[1]);
    if (!mk) marked.set(at[1], (mk = marks(text(at[1]))));
    where = ` (in ${mk[after(mk, offset)]?.[1] ?? at[1]})`;
  }
  return `${stack.split("\n")[0]}${where}`;
}

async function runChild(dir) {
  const vm = await import("node:vm");
  const { Session } = await import("node:inspector/promises");
  const entries = JSON.parse(readFileSync(0, "utf8"));
  // V8's code cache: a chunk that every file shares is parsed once per process, not once per file
  const texts = new Map(), marked = new Map(), compiled = new Map();
  const text = (p) => { let t = texts.get(p); if (t === undefined) texts.set(p, (t = readFileSync(join(dir, p), "utf8"))); return t; };
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  const rows = [], BATCH = 8;
  await session.post("Profiler.takePreciseCoverage");
  for (let first = 0; first < entries.length; first += BATCH) {
    // one coverage report a batch: each report lists every script still alive, so one per file would grow with the square
    const batch = [];
    for (const [k, entry] of entries.slice(first, first + BATCH).entries()) {
      const context = vm.createContext(GLOBALS());
      vm.runInContext("globalThis.self = globalThis; globalThis.global = globalThis; globalThis.Convex = { syscall() {}, asyncSyscall() {}, jsSyscall() {}, op() {}, asyncOp() {} };", context);
      const tag = `load${first + k}:`, mods = new Map();
      const load = (p) => {
        let m = mods.get(p);
        if (m) return m;
        mods.set(p, (m = new vm.SourceTextModule(text(p), { identifier: tag + p, context, cachedData: compiled.get(p) })));
        if (!compiled.has(p)) compiled.set(p, m.createCachedData());
        return m;
      };
      let error = null;
      try {
        const m = load(entry);
        await m.link((spec, ref) => load(join(dirname(ref.identifier.slice(tag.length)), spec)));
        await m.evaluate();
      } catch (e) { error = described(e, tag, text, marked); }
      batch.push({ entry, tag, error, by: new Map(), total: 0 });
    }
    const { result } = await session.post("Profiler.takePreciseCoverage");
    for (const script of result) {
      const row = batch.find((b) => script.url.startsWith(b.tag));
      if (!row) continue;
      const p = script.url.slice(row.tag.length);
      let mk = marked.get(p);
      if (!mk) marked.set(p, (mk = marks(text(p))));
      // a function's own bytes: its range less the functions inside it
      const fns = script.functions.map((f) => ({ ...f.ranges[0] })).sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
      const open = [];
      for (const f of fns) {
        f.inner = [];
        while (open.length && open.at(-1).endOffset <= f.startOffset) open.pop();
        open.at(-1)?.inner.push(f);
        open.push(f);
      }
      // the bytes a function ran that are its own, split at the places one source file ends and the next begins
      for (const f of fns) {
        if (!f.count) continue;
        let at = f.startOffset, i = after(mk, at);
        for (const [stop, resume] of [...f.inner.map((c) => [c.startOffset, c.endOffset]), [f.endOffset, f.endOffset]]) {
          while (at < stop) {
            if (i >= 0 && at < mk[i][2]) { at = Math.min(mk[i][2], stop); continue; }
            const next = i + 1 < mk.length ? Math.min(mk[i + 1][0], stop) : stop, source = mk[i]?.[1] ?? "(esbuild glue)";
            row.total += next - at;
            row.by.set(source, (row.by.get(source) ?? 0) + next - at);
            at = next;
            if (i + 1 < mk.length && at >= mk[i + 1][0]) i++;
          }
          at = Math.max(at, resume);
          i = after(mk, at, i);
        }
      }
    }
    for (const { entry, error, by, total } of batch) {
      const never = {};
      for (const [source, bytes] of by) { const m = NEVER_AT_LOAD.exec(source); if (m) never[m[1]] = (never[m[1]] ?? 0) + bytes; }
      for (const k of Object.keys(never)) never[k] = Math.round(never[k] / 1024);
      rows.push({ file: entry.replace(/\.js$/, ""), kb: Math.round(total / 1024), never, top: [...by].sort((a, b) => b[1] - a[1]).map(([s, b]) => [s, Math.round(b / 1024)]).filter(([, kb]) => kb > 0).slice(0, 12), error });
    }
  }
  process.stdout.write(JSON.stringify(rows));
}

const MUTATES = /^(push|unshift|splice|pop|shift|sort|reverse|fill|copyWithin|set|add|delete|clear)$/;
const OBJECT_WRITES = /^(assign|defineProperty|defineProperties|setPrototypeOf)$/;
const GLOBALS_ROOT = /^(globalThis|global|self|window)$/;

/**
 * Lines where a file that only helps entry files changes state while it loads: it writes to what it imports or to a
 * global, or calls a function that changes another file's state, a global or an import. The hook's own scan
 * (`acts` in lazy-imports.mjs) stops a statement that uses an import directly; this follows the call into a local
 * function or another of our files, and catches a kept result (`const ok = register(x)`). Once the hook rewrites a
 * heavy file such a line runs on first use instead of at load, so whatever counted on it would quietly change.
 * A function that only fills its own file's cache (`cached ??= build()`) changes nothing another file can see.
 *
 * It is a tripwire for those shapes, not a proof: no static scan sees every way code changes state. It does not
 * follow a callback in a top-level initializer (`rules.map((r) => register(r))`), a write through a parameter
 * (`register(registry, r)` where register changes `registry`), a namespace call or a class method. It reads a
 * callback passed to a call inside a function as running now, so a wrapper that defers it can draw a false alarm,
 * which names the line.
 */
export function actsAtLoad(root, files) {
  const require = createRequire(join(root, "package.json"));
  const { parse } = require("@babel/parser"), { VISITOR_KEYS } = require("@babel/types");
  const parsed = new Map();
  const info = (file) => {
    if (parsed.has(file)) return parsed.get(file);
    parsed.set(file, null);
    let src;
    try { src = readFileSync(join(root, file), "utf8"); } catch { return null; }
    let ast;
    // a file Babel cannot read is left out of the scan; the build itself reports it
    try { ast = parse(src, { sourceType: "module", plugins: ["typescript", ...(file.endsWith("x") ? ["jsx"] : [])] }); } catch { return null; }
    const imports = new Map(), fns = new Map(), exported = new Map(), top = new Set();
    for (const n of ast.program.body) {
      if (n.type === "ImportDeclaration" && n.importKind !== "type") for (const s of n.specifiers) imports.set(s.local.name, { from: n.source.value, name: s.type === "ImportSpecifier" ? (s.imported.name ?? s.imported.value) : s.type === "ImportDefaultSpecifier" ? "default" : "*" });
      const d = /^Export(Named|Default)Declaration$/.test(n.type) ? n.declaration : n;
      if (d?.type === "FunctionDeclaration" && d.id) { fns.set(d.id.name, d); top.add(d.id.name); }
      if (d?.type === "ClassDeclaration" && d.id) top.add(d.id.name);
      if (d?.type === "VariableDeclaration") for (const v of d.declarations) for (const name of names(v.id)) { top.add(name); if (/^(Arrow)?Function(Expression)?$/.test(v.init?.type ?? "")) fns.set(name, v.init); }
      if (n.type === "ExportNamedDeclaration") {
        if (d) for (const name of d.declarations?.flatMap((v) => names(v.id)) ?? (d.id ? [d.id.name] : [])) exported.set(name, { local: name });
        // `export * as ns from` has no local name: calls through a namespace are not followed
        for (const s of n.specifiers ?? []) if (s.local) exported.set(s.exported.name ?? s.exported.value, n.source ? { from: n.source.value, name: s.local.name } : { local: s.local.name });
      }
      if (n.type === "ExportDefaultDeclaration" && n.declaration.id) exported.set("default", { local: n.declaration.id.name });
    }
    const it = { file, src, ast, imports, fns, exported, top, effects: new Map() };
    parsed.set(file, it);
    return it;
  };
  const resolveOwn = (from, spec) => {
    if (!spec.startsWith(".")) return null;
    const base = join(dirname(from), spec);
    for (const p of [base, base + ".ts", base + ".tsx", base.replace(/\.js$/, ".ts"), join(base, "index.ts")]) { try { if (statSync(join(root, p)).isFile() && /\.tsx?$/.test(p)) return p; } catch {} }
    return null;
  };
  /** The file and function an imported or exported name stands for. */
  const target = (it, name, seen = 0) => {
    if (!it || seen > 8) return null;
    if (it.fns.has(name)) return { it, fn: name };
    const imp = it.imports.get(name);
    if (imp) { const to = resolveOwn(it.file, imp.from); return to && imp.name !== "*" ? exportOf(info(to), imp.name, seen + 1) : null; }
    return null;
  };
  const exportOf = (it, name, seen) => {
    const e = it?.exported.get(name);
    if (!e) return null;
    if (e.from) { const to = resolveOwn(it.file, e.from); return to ? exportOf(info(to), e.name, seen + 1) : null; }
    return target(it, e.local, seen);
  };
  /** What calling a function changes that its caller's file can see: "import", "module" (its own file's state), "global". */
  const effectOf = (it, fn, stack = new Set()) => {
    const key = it.file + "#" + fn;
    if (it.effects.has(fn)) return it.effects.get(fn);
    if (stack.has(key)) return new Set();
    stack.add(key);
    const node = it.fns.get(fn), local = declaredIn(node), found = new Set();
    // a function made here and handed back runs later; one passed to a call, like forEach's, runs now
    walkCode(node.body, VISITOR_KEYS, (n) => {
      const write = writeRoot(n);
      if (write && !local.has(write.root)) {
        const k = GLOBALS_ROOT.test(write.root) ? "global" : it.imports.has(write.root) ? "import" : it.top.has(write.root) ? "module" : null;
        if (k && !(k === "module" && write.memo)) found.add(k);
      }
      const callee = calleeName(n);
      if (callee && !local.has(callee)) {
        const t = target(it, callee);
        if (t) for (const k of effectOf(t.it, t.fn, stack)) found.add(t.it === it ? k : k === "module" || k === "import" ? "import" : k);
      }
    }, "later");
    it.effects.set(fn, found);
    return found;
  };
  const hits = [];
  for (const file of files) {
    let it;
    try { it = info(file); } catch { continue; }
    if (!it) continue;
    const say = (n, why) => hits.push({ file, line: n.loc.start.line, why, code: it.src.split("\n")[n.loc.start.line - 1].trim().slice(0, 120) });
    // only code outside functions runs while the file loads
    walkCode(it.ast.program, VISITOR_KEYS, (n) => {
      const write = writeRoot(n);
      if (write && (GLOBALS_ROOT.test(write.root) || it.imports.has(write.root))) return say(n, GLOBALS_ROOT.test(write.root) ? "writes to a global" : `changes ${write.root}, which it imports`);
      const callee = calleeName(n);
      if (/^(Optional)?CallExpression$/.test(n.type) && /Function/.test(n.callee.type)) {
        const local = declaredIn(n.callee), effects = new Set();
        walkCode(n.callee.body, VISITOR_KEYS, (m) => { const w = writeRoot(m); if (w && !local.has(w.root) && (GLOBALS_ROOT.test(w.root) || it.imports.has(w.root))) effects.add(w.root); });
        if (effects.size) say(n, `runs a function that changes ${[...effects].join(", ")}`);
        return;
      }
      if (!callee) return;
      const t = target(it, callee);
      if (!t) return;
      const effects = [...effectOf(t.it, t.fn)].filter((k) => k !== "module" || t.it !== it);
      if (effects.length) say(n, `calls ${callee}${t.it === it ? "" : ` (${t.it.file})`}, which changes ${effects.map((k) => (k === "module" ? "its own file's state" : k === "import" ? "what it imports" : "a global")).join(" and ")}`);
    }, "all");
  }
  return hits;
}

const names = (p) => !p ? [] : p.type === "Identifier" ? [p.name] : p.type === "ObjectPattern" ? p.properties.flatMap((x) => names(x.value ?? x.argument))
  : p.type === "ArrayPattern" ? p.elements.flatMap(names) : p.type === "AssignmentPattern" ? names(p.left) : p.type === "RestElement" ? names(p.argument) : p.type === "TSParameterProperty" ? names(p.parameter) : [];
/** Every name a function declares for itself: its parameters and anything declared inside it. */
function declaredIn(fn) {
  const out = new Set(fn.params.flatMap(names));
  if (fn.id) out.add(fn.id.name);
  const visit = (n) => {
    if (!n || typeof n.type !== "string") return;
    if (n.type === "VariableDeclaration") for (const v of n.declarations) for (const x of names(v.id)) out.add(x);
    if (/^(Function|Class)Declaration$/.test(n.type) && n.id) out.add(n.id.name);
    if (n.type === "CatchClause" && n.param) for (const x of names(n.param)) out.add(x);
    if (n.params && n !== fn) for (const x of n.params.flatMap(names)) out.add(x);
    for (const k of Object.keys(n)) { const v = n[k]; if (k === "loc" || k === "leadingComments") continue; if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v.type === "string") visit(v); }
  };
  visit(fn.body);
  return out;
}
const rootOf = (n) => { while (n && (/^(Optional)?MemberExpression$/.test(n.type) || n.type === "TSNonNullExpression" || n.type === "TSAsExpression")) n = n.object ?? n.expression; return n?.type === "Identifier" ? n.name : null; };
/** The name whose value a node changes, if it changes one. */
function writeRoot(n) {
  if (n.type === "AssignmentExpression") { const root = rootOf(n.left); return root && { root, memo: n.left.type === "Identifier" && /^(\?\?|\|\||&&)=$/.test(n.operator) }; }
  if (n.type === "UpdateExpression") { const root = rootOf(n.argument); return root && { root }; }
  if (n.type === "UnaryExpression" && n.operator === "delete") { const root = rootOf(n.argument); return root && { root }; }
  if (/^(Optional)?CallExpression$/.test(n.type) && /^(Optional)?MemberExpression$/.test(n.callee.type) && !n.callee.computed) {
    const method = n.callee.property.name;
    if (MUTATES.test(method)) { const root = rootOf(n.callee.object); return root && { root }; }
    if (n.callee.object.type === "Identifier" && n.callee.object.name === "Object" && OBJECT_WRITES.test(method)) { const root = rootOf(n.arguments[0]); return root && { root }; }
  }
  return null;
}
const calleeName = (n) => (/^(Optional)?CallExpression$|^NewExpression$/.test(n.type) && n.callee.type === "Identifier" ? n.callee.name : null);
const LATER = /Function|ObjectMethod|ClassMethod|ClassPrivateMethod|ClassProperty|ClassPrivateProperty|StaticBlock/;
/**
 * Visits code, leaving out types. `skip` "all" also leaves out the bodies of functions and classes: what runs at load.
 * "later" leaves out those that are not passed straight to a call: what runs when the function it is in runs.
 */
function walkCode(node, keys, see, skip = null) {
  const visit = (n, parent) => {
    if (!n || typeof n.type !== "string") return;
    if (n.type.startsWith("TS") && !/^TS(As|Satisfies|NonNull)Expression$|^TSTypeAssertion$/.test(n.type)) return;
    if (n.type === "ImportDeclaration") return;
    see(n);
    if (skip && n !== node && LATER.test(n.type) && (skip === "all" || !/^(Call|New)Expression$/.test(parent?.type ?? "") || !parent.arguments.includes(n))) {
      // a static field's value and a static block run when the class is defined
      if (skip === "all" && n.type === "ClassProperty" && n.static) visit(n.value, n);
      if (skip === "all" && n.type === "StaticBlock") n.body.forEach((c) => visit(c, n));
      return;
    }
    for (const k of keys[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach((c) => visit(c, n)); else visit(v, n); }
  };
  visit(node, null);
}

if (process.argv[1] === SELF) {
  if (process.argv[2] === "--child") await runChild(process.argv[3]);
  else {
    process.chdir(ROOT);
    const t = performance.now();
    const { modules, heavy, helpers } = await lazyModules();
    const rows = await measure(modules);
    console.error(`built and loaded ${rows.length} files in ${((performance.now() - t) / 1000).toFixed(1)} s`);
    for (const r of rows.slice(0, 30)) console.log(`${r.file.padEnd(36)} ${String(r.kb).padStart(5)} KB ${heavy.has(r.file + ".js") ? "heavy" : "light"} | ${r.error ?? r.top.slice(0, 4).map(([s, kb]) => `${s} ${kb}`).join(", ")}`);
    const acts = actsAtLoad(ROOT, helpers), broken = rows.filter((r) => r.error);
    for (const a of acts) console.log(`${a.file}:${a.line} ${a.why} | ${a.code}`);
    for (const r of broken) console.log(`convex/${r.file}.ts throws while it loads: ${r.error}`);
    if (process.argv.includes("--update")) {
      if (acts.length || broken.length) { console.error("Not rewriting tests/convexLoadBudget.json: fix the lines above first."); process.exit(1); }
      let previous = {};
      try { previous = JSON.parse(readFileSync(BUDGET, "utf8")).files; } catch {}
      writeFileSync(BUDGET, budgetText(rows, heavy, previous));
      console.error(`Rewrote tests/convexLoadBudget.json (${rows.length} files).`);
    }
  }
}
