/**
 * Makes the Convex bundle run a module only when a function first uses it.
 *
 *   node --import ./scripts/convex/lazy-imports.mjs node_modules/convex/bin/main.js dev ...
 *
 * Convex loads an entry file's whole import graph again for every uncached query, mutation and action. A static import
 * whose names are read only inside functions does not need to run at load, so for the heavy files this rewrites it to a
 * require() on first use and lets esbuild wrap each of our modules in one closure. The source stays ordinary imports:
 * tests, tsc and the editor never see this. It wraps esbuild.build inside the CLI's process and changes no source file.
 *
 * CANON_LAZY_IMPORTS=off runs Convex's own build instead. Anything else fails the push, naming the file and that
 * switch, when a file cannot be rewritten or the CLI never handed over its functions bundle: never a silent fallback.
 * docs/dev-loop.md, "What a Convex query loads", has the numbers.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SELF = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);
const SWITCH = "CANON_LAZY_IMPORTS";
/** A file loading more than this is rewritten; a lighter one is pushed exactly as the CLI builds it. */
export const HEAVY_KB = 3000;
/** A text literal this long gets its own closure, so reading its siblings does not parse it. Manifests are always read together. */
const TEXT_MIN = 16 * 1024;

const babel = (() => { let b; return () => (b ??= { parse: require("@babel/parser").parse, types: require("@babel/types"), MagicString: require("magic-string") }); })();

/** TypeScript syntax that still holds code once the types are gone. */
const HOLDS_CODE = /^TS(AsExpression|SatisfiesExpression|NonNullExpression|TypeAssertion|InstantiationExpression|EnumDeclaration|EnumBody|EnumMember|ModuleDeclaration|ModuleBlock|ParameterProperty|ExportAssignment)$/;
const IN_CLASS_OR_OBJECT = /^(ObjectMethod|ClassMethod|ClassPrivateMethod)$/;
const notOurs = (from) => /\.(json|css|txt|md|wasm)$/.test(from) || from.includes("_generated/");
const nameOf = (node) => node.name ?? node.value;
/** The names a declared pattern binds: `a`, `{ a, b: c }`, `[a, ...b]`. */
const bound = (p) => p.type === "Identifier" ? [p.name] : p.type === "ObjectPattern" ? p.properties.flatMap((x) => bound(x.value ?? x.argument))
  : p.type === "ArrayPattern" ? p.elements.flatMap((x) => (x ? bound(x) : [])) : bound(p.left ?? p.argument);
/**
 * A package import goes through a small ES module, so the package keeps its "import" build and its tree shaking.
 * `names` are export names, "*" for the namespace object, "**" for `export *`.
 */
const packageRef = (from, names) => `canon-package:${from}?${names.join(",")}`;

/**
 * Rewrites one source file. Keeps every line break, so source-map lines stay right.
 * Returns the code, the long texts moved out of it, the value names it exports (null with `export *`), and the lines
 * that act on an import while the file loads: moving when such a file runs would change what it does.
 */
export function rewrite(file, src) {
  const { parse, types, MagicString } = babel();
  const ast = parse(src, { sourceType: "module", plugins: ["typescript", ...(file.endsWith("x") ? ["jsx"] : [])] });
  const out = new MagicString(src);
  const imports = ast.program.body.filter((n) => n.type === "ImportDeclaration"), texts = [], acts = new Set();
  let names = [];
  const used = new Map(imports.flatMap((n) => n.specifiers).map((s) => [s.local.name, []]));
  walk(ast.program, used, types, {
    use(node, around, inFunction) {
      used.get(node.name).push({ node, around, inFunction });
      if (around[1]?.type === "ExpressionStatement") acts.add(around[1].loc.start.line);
    },
    // import() works only in actions, and would name a second copy of the module; require() is the same module and works everywhere
    dynamicImport(call) {
      const [a] = call.arguments;
      if (a?.type === "StringLiteral" && a.value.startsWith(".") && !notOurs(a.value)) out.overwrite(call.start, call.end, `Promise.resolve().then(() => require(${JSON.stringify(a.value)}))`);
    },
    property(n) { if (n.value.type === "StringLiteral" && n.end - n.start > TEXT_MIN && !n.computed && n.key.name !== "manifest") texts.push(n); },
  });
  for (const n of ast.program.body) {
    if (n.type === "ImportDeclaration" && !n.specifiers.length) acts.add(n.loc.start.line);
    if (n.type === "ExportAllDeclaration" && n.exportKind !== "type") names = null;
    if (n.type === "ExportDefaultDeclaration") names?.push("default");
    if (n.type !== "ExportNamedDeclaration" || n.exportKind === "type") {
      if (n.type === "ExportAllDeclaration" && n.exportKind !== "type" && !n.source.value.startsWith(".")) out.overwrite(n.source.start, n.source.end, JSON.stringify(packageRef(n.source.value, ["**"])));
      continue;
    }
    const specs = n.specifiers.filter((s) => s.exportKind !== "type"), d = n.declaration;
    names?.push(...specs.map((s) => nameOf(s.exported)));
    if (specs.length && n.source && !n.source.value.startsWith(".")) {
      if (specs.some((s) => s.type !== "ExportSpecifier")) throw at(n, `"export * as" from a package`);
      out.overwrite(n.source.start, n.source.end, JSON.stringify(packageRef(n.source.value, specs.map((s) => nameOf(s.local)))));
    }
    if (d?.type === "VariableDeclaration") { if (!d.declare) names?.push(...d.declarations.flatMap((v) => bound(v.id))); }
    else if (d && /^(Function|Class|TSEnum)Declaration$/.test(d.type)) { if (!d.declare) names?.push(d.id.name); }
    else if (d && !/^(TSInterface|TSTypeAlias)Declaration$|^TSDeclareFunction$/.test(d.type)) throw at(d, `an exported ${d.type}`);
  }
  const helpers = [];
  texts.forEach((n, i) => out.overwrite(n.start, n.end, `get ${src.slice(n.key.start, n.key.end)}() { return require("canon-text:${file}#${i}"); }`));
  let count = 0;
  for (const d of imports) {
    const from = d.source.value, own = from.startsWith(".");
    if (d.importKind === "type" || (own && notOurs(from))) continue;
    // a name used only as a type is not imported at all
    const specs = d.specifiers.filter((s) => s.importKind !== "type" && used.get(s.local.name).length);
    if (!specs.length) continue;
    const imported = (s) => s.type === "ImportNamespaceSpecifier" ? "*" : s.type === "ImportDefaultSpecifier" ? "default" : nameOf(s.imported);
    const ref = own ? from : packageRef(from, specs.map(imported));
    const edits = from === "convex" || from.startsWith("convex/") ? null : replacements(specs, used);
    if (!edits) { // runs at load, as today
      if (own) continue;
      const list = specs.map((s) => `${imported(s) === "*" ? "$ns" : JSON.stringify(imported(s))} as ${s.local.name}`);
      out.overwrite(d.start, d.end, `import { ${list.join(", ")} } from ${JSON.stringify(ref)};` + breaks(src, d));
      continue;
    }
    for (const [n, text] of edits) out.overwrite(n.start, n.end, text);
    out.overwrite(d.start, d.end, breaks(src, d) || ";");
    const k = count++, member = (s) => imported(s) !== "*" ? `[${JSON.stringify(imported(s))}]` : own ? "" : ".$ns";
    helpers.push(`var $m${k}; function $r${k}() { return $m${k} ??= require(${JSON.stringify(ref)}); }`,
      ...specs.map((s) => `function $l_${s.local.name}() { return $r${k}()${member(s)}; }`));
  }
  // In front and without a line break: Convex names the place of an error by the next line of the bundle, so nothing of ours may follow the last statement.
  if (helpers.length) out.prepend(helpers.join(" ") + " ");
  return { code: out.toString(), texts: texts.map((n) => n.value.value), names, acts: [...acts] };
}
const at = (node, message) => Object.assign(new Error(`cannot rewrite ${message}`), { loc: node.loc.start });
const breaks = (src, n) => src.slice(n.start, n.end).replace(/[^\n]/g, "");

/** Each use of the imported names with its replacement, or null when one of them is read while the module loads. */
function replacements(specs, used) {
  const edits = [];
  for (const { local: { name } } of specs) {
    const get = `$l_${name}()`;
    for (const { node, around, inFunction } of used.get(name)) {
      const parent = around.at(-1);
      if (node.type !== "Identifier" || !inFunction || parent.type === "ExportSpecifier") return null;
      if (parent.type === "ObjectProperty" && parent.shorthand) edits.push([node, `${name}: ${get}`]);
      else if (parent.type === "NewExpression" && parent.callee === node) edits.push([node, `(${get})`]);
      else if (parent.type === "MemberExpression" && parent.object === node && around.findLast((n) => n.type !== "MemberExpression").type === "NewExpression") return null; // new name.x()
      else edits.push([node, get]);
    }
  }
  return edits;
}

/**
 * Walks the code, leaving out types, and reports each use of the imported `names` that no inner declaration hides.
 * @babel/traverse does this too, but took three quarters of the time of a first build.
 */
function walk(program, names, { VISITOR_KEYS, isReferenced }, see) {
  const around = [];
  const hide = (hidden, declared) => { const own = declared.filter((n) => names.has(n)); return own.length ? new Set([...hidden, ...own]) : hidden; };
  /** What the statements of one block declare for that block. */
  const declared = (body) => body.flatMap((n) => {
    if (n.type === "VariableDeclaration") return n.declarations.flatMap((v) => bound(v.id));
    return /^(FunctionDeclaration|ClassDeclaration|TSEnumDeclaration)$/.test(n.type) ? [n.id.name] : [];
  });
  const visit = (node, hidden, inFunction) => {
    const { type } = node, parent = around.at(-1);
    if (type.startsWith("TS") && !HOLDS_CODE.test(type)) return;
    if ((type === "ExportNamedDeclaration" || type === "ExportSpecifier") && node.exportKind === "type") return;
    if (type === "Identifier" || type === "JSXIdentifier") {
      if (names.has(node.name) && !hidden.has(node.name) && isReferenced(node, parent, around.at(-2))) see.use(node, [...around], inFunction);
      return;
    }
    if (type === "ImportDeclaration") return;
    if (type === "CallExpression" && node.callee.type === "Import") see.dynamicImport(node);
    if (type === "ObjectProperty" && !inFunction) see.property(node);
    if (type === "VariableDeclaration" && node.kind === "var") for (const n of node.declarations.flatMap((v) => bound(v.id))) if (names.has(n)) throw at(node, `a var named like the import "${n}"`);
    const outer = hidden, isFunction = node.params && node.body && type !== "ClassBody";
    if (isFunction) hidden = hide(hidden, [...node.params.flatMap((p) => bound(p.parameter ?? p)), ...(type === "FunctionExpression" && node.id ? [node.id.name] : [])]);
    else if (type === "BlockStatement" || type === "StaticBlock" || type === "TSModuleBlock") hidden = hide(hidden, declared(node.body));
    else if (type === "SwitchStatement") hidden = hide(hidden, declared(node.cases.flatMap((c) => c.consequent)));
    else if (type === "ForStatement") hidden = hide(hidden, declared(node.init ? [node.init] : []));
    else if (type === "ForInStatement" || type === "ForOfStatement") hidden = hide(hidden, declared([node.left]));
    else if (type === "CatchClause" && node.param) hidden = hide(hidden, bound(node.param));
    else if (type === "ClassExpression" && node.id) hidden = hide(hidden, [node.id.name]);
    around.push(node);
    for (const key of VISITOR_KEYS[type]) {
      const child = node[key];
      if (!child) continue;
      // the name of a method is read where the class or object is made, not when the method runs
      const outside = key === "key" && IN_CLASS_OR_OBJECT.test(type), h = outside ? outer : hidden, f = outside ? inFunction : inFunction || !!isFunction;
      if (Array.isArray(child)) { for (const c of child) if (c) visit(c, h, f); } else visit(child, h, f);
    }
    around.pop();
  };
  visit(program, new Set(), false);
}

/** Our own TypeScript file, as opposed to a package, a generated file or anything else esbuild loads by itself. */
const isOwn = (root, p) => p.startsWith(root + "/") && !/\/(node_modules|_generated)\//.test(p) && /\.tsx?$/.test(p);
/** Our file a relative import names, or null. */
function resolveOwn(root, dir, spec) {
  const base = resolve(dir, spec);
  for (const p of [base, base + ".ts", base + ".tsx", base.replace(/\.js$/, ".ts"), join(base, "index.ts")]) if (isOwn(root, p) && existsSync(p)) return p;
  return null;
}

/** The closest folder above `dir` that has the package installed, or the root. */
function packageHome(root, dir, from) {
  const name = from.split("/").slice(0, from.startsWith("@") ? 2 : 1).join("/");
  for (let d = dir; d.startsWith(root + "/"); d = dirname(d)) if (existsSync(join(d, "node_modules", name))) return d;
  return root;
}

/** The heavy files of the last build of a folder, so the next one can rewrite while the plain build is still running. */
const last = new Map();
/** Rewritten files by path. `convex dev` rebuilds in one process, so a rebuild redoes only what was edited. */
const memory = new Map();
const digest = (...parts) => { const h = createHash("sha256"); for (const p of parts) h.update(p).update("\0"); return h.digest("hex"); };

const DAY = 86_400_000;
const swept = new Set();
/**
 * Rewritten files on disk, named by what went into them, so worktrees can share one folder (the local stack sets
 * CANON_LAZY_CACHE). Optional: a folder that cannot be written costs time, nothing else.
 */
function diskCache(dir) {
  if (!dir) return { read: () => null, write() {} };
  const attempt = (f) => { try { return f(); } catch { return null; } };
  attempt(() => mkdirSync(dir, { recursive: true }));
  if (!swept.has(dir)) attempt(() => { swept.add(dir); for (const f of readdirSync(dir)) attempt(() => { if (Date.now() - statSync(join(dir, f)).mtimeMs > 14 * DAY) unlinkSync(join(dir, f)); }); });
  return {
    read: (name) => attempt(() => {
      const at = join(dir, name + ".json"), value = JSON.parse(readFileSync(at, "utf8"));
      if (Date.now() - statSync(at).mtimeMs > DAY) utimesSync(at, new Date(), new Date());
      return value;
    }),
    write: (name, value) => attempt(() => { const at = join(dir, name + ".json"); writeFileSync(at + process.pid, JSON.stringify(value)); renameSync(at + process.pid, at); }),
  };
}
const cacheOf = (root) => process.env.CANON_LAZY_CACHE || join(root, "node_modules", ".cache", "convex-lazy");

/** Threads for a process's first build, which may have to parse about 900 files. A rebuild has one or two and stays here. */
let threads = null;
function startThreads() {
  const all = [], idle = [], waiting = [], running = new Set();
  const next = () => {
    if (!waiting.length || (!idle.length && all.length >= Math.min(4, availableParallelism()))) return;
    const thread = idle.pop() ?? new Worker(SELF, { workerData: "canon-rewrite", execArgv: [] }), job = waiting.shift();
    if (!all.includes(thread)) all.push(thread);
    running.add(job);
    const done = ({ error, result }) => {
      running.delete(job);
      thread.off("error", broke).off("exit", broke);
      idle.push(thread);
      if (error) job.reject(Object.assign(new Error(error.message), { loc: error.loc })); else job.resolve(result);
      next();
    };
    const broke = (why) => {
      thread.off("message", done).off("error", broke).off("exit", broke);
      running.delete(job);
      all.splice(all.indexOf(thread), 1);
      job.reject(why instanceof Error ? why : new Error(`the rewriting thread stopped (${why})`));
      next();
    };
    thread.once("message", done).once("error", broke).once("exit", broke);
    thread.postMessage(job.args);
  };
  return {
    run: (...args) => new Promise((resolve, reject) => { waiting.push({ args, resolve, reject }); next(); }),
    async close() {
      for (const job of [...running, ...waiting.splice(0)]) job.reject(new Error("the build ended first"));
      await Promise.all(all.map((t) => t.terminate()));
    },
  };
}

const stopThreads = async () => { await threads?.close(); threads = null; };

if (!isMainThread && workerData === "canon-rewrite") {
  parentPort.on("message", (args) => {
    try { parentPort.postMessage({ result: rewrite(...args) }); } catch (e) { parentPort.postMessage({ error: { message: e.message, loc: e.loc } }); }
  });
}

/** Rewrites our files one by one, keeping each in memory and on disk. `load(name)` gives what rewrite() returns, as CommonJS. */
function rewriter(esbuild, root, cacheDir) {
  const version = digest(readFileSync(SELF), esbuild.version, ...["@babel/parser", "@babel/types", "magic-string"].map((p) => require(`${p}/package.json`).version)), cache = diskCache(cacheDir);
  /** The file as one CommonJS module: esbuild then emits a single closure for it, which V8 skips until it is called. */
  const build = async (file) => {
    const name = relative(root, file), src = readFileSync(file, "utf8"), hash = digest(version, name, src), saved = cache.read(hash);
    if (saved) return saved;
    const { code, ...r } = last.size ? rewrite(name, src) : await (threads ??= startThreads()).run(name, src);
    const common = { sourcefile: SOURCE + name, sourcemap: "inline", sourcesContent: false, target: "esnext" };
    const esm = await esbuild.transform(code, { ...common, loader: file.endsWith("x") ? "tsx" : "ts", format: "esm", jsx: "automatic" });
    const cjs = await esbuild.transform(esm.code, { ...common, loader: "js", format: "cjs" });
    // esbuild reads `default` of a CommonJS module as the whole module here, so an entry's default export gets a second name
    const map = cjs.code.lastIndexOf("\n//# sourceMappingURL=");
    const b = { ...r, code: r.names?.includes("default") ? `${cjs.code.slice(0, map)}\nmodule.exports.$default = module.exports.default;${cjs.code.slice(map)}` : cjs.code };
    cache.write(hash, b);
    return b;
  };
  const load = async (name) => {
    const file = join(root, name), s = statSync(file), stamp = [version, s.ino, s.size, s.mtimeMs, s.ctimeMs].join();
    let m = memory.get(file);
    if (m?.stamp !== stamp) memory.set(file, m = { stamp, body: build(file) });
    try { return await m.body; } catch (error) {
      if (memory.get(file) === m) memory.delete(file);
      throw error;
    }
  };
  return { load, heavy: (list) => (list ? cache.write(`heavy-${version}`, list.map((f) => relative(root, f))) : cache.read(`heavy-${version}`)?.map((f) => join(root, f)).filter(existsSync)) };
}

export function lazyPlugin(esbuild, { root = ROOT, entries, cacheDir = cacheOf(root) }) {
  const entry = new Set(entries.map((p) => resolve(p))), { load } = rewriter(esbuild, root, cacheDir);
  const built = async (name) => {
    const b = await load(name);
    if (b.acts.length && !entry.has(join(root, name))) throw Object.assign(new Error("acts on an import while it loads, and only a file with functions of its own may do that"), { loc: { line: b.acts[0], column: 0 } });
    return b;
  };
  const answer = (name, contents) => built(name).then((b) => ({ contents: contents(b), loader: "js", resolveDir: dirname(join(root, name)) }))
    .catch((e) => ({ errors: [{ text: e.errors?.[0]?.text ?? e.message, location: { file: name, line: e.loc?.line ?? 1, column: e.loc?.column ?? 0 } }] }));
  return {
    name: "canon-lazy-imports",
    setup(b) {
      b.onResolve({ filter: /^canon-(module|text):/ }, (a) => { const i = a.path.indexOf(":"); return { path: a.path.slice(i + 1), namespace: a.path.slice(0, i) }; });
      // services/record-service has its own copy of some packages, so the same import there is another module
      b.onResolve({ filter: /^canon-package:/ }, (a) => {
        const path = a.path.slice(a.path.indexOf(":") + 1), home = packageHome(root, a.resolveDir, path.slice(0, path.lastIndexOf("?")));
        return { path: home === root ? path : `${path}#${relative(root, home)}`, namespace: "canon-package", pluginData: home };
      });
      b.onResolve({ filter: /^\./, namespace: "canon-module" }, (a) => {
        const path = resolveOwn(root, a.resolveDir, a.path);
        if (path) return { path: relative(root, path), namespace: "canon-module" };
      });
      b.onLoad({ filter: /./, namespace: "canon-package" }, (a) => {
        const i = a.path.lastIndexOf("?"), from = JSON.stringify(a.path.slice(0, i)), names = a.path.slice(i + 1).split("#")[0].split(",");
        if (names[0] === "**") return { contents: `export * from ${from};`, resolveDir: a.pluginData };
        const list = [...new Set(names)].filter((n) => n !== "*").map((n) => JSON.stringify(n));
        return { contents: (list.length ? `export { ${list.join(", ")} } from ${from};` : "") + (names.includes("*") ? `import * as $ns from ${from}; export { $ns };` : ""), resolveDir: a.pluginData };
      });
      b.onLoad({ filter: /./, namespace: "canon-text" }, async (a) => { const i = a.path.lastIndexOf("#"); return { contents: `module.exports = ${JSON.stringify((await built(a.path.slice(0, i))).texts[+a.path.slice(i + 1)])};` }; });
      b.onLoad({ filter: /./, namespace: "canon-module" }, (a) => answer(a.path, (m) => m.code));
      b.onLoad({ filter: /\.tsx?$/ }, (a) => {
        if (!isOwn(root, a.path)) return;
        const name = relative(root, a.path);
        return answer(name, ({ names }) => {
          if (!entry.has(a.path)) throw new Error("would be in the bundle twice: import it by its relative path");
          if (!names) throw new Error('a file with functions cannot use "export *"');
          return names.length ? `export { ${names.map((n) => n === "default" ? "$default as default" : n).join(", ")} } from ${JSON.stringify("canon-module:" + name)};` : "";
        });
      });
    },
  };
}
/** Stands for the repo root in a rewritten file's source map until the output's place is known. */
const SOURCE = "canon-source:";
const REGISTRARS = /^import\s+(?!type\b)[^;]*?(?:\b(?:query|mutation|action|internalQuery|internalMutation|internalAction|\w+Generic)\b|\*\s*as\b)[^;]*?from\s*["'](?:[^"']*_generated\/server(?:\.js)?|convex\/server)["']/m;
/**
 * Whether a file could register a Convex function: it imports a constructor for one. A helper under convex/lib does not,
 * so nothing calls it by name and it need not be pushed as a file of its own. An httpAction is only reached through
 * convex/http.ts. tests/convexLazyBuild.test.ts compares the functions of both builds.
 */
export const registers = (file) => REGISTRARS.test(readFileSync(file, "utf8"));

/** Every output a file loads, itself included. With `later`, also what its import() calls can load. */
export function loads(outputs, out, later = false) {
  const seen = new Set([out]);
  for (const o of seen) for (const i of outputs[o].imports) if (!i.external && (later || i.kind !== "dynamic-import")) seen.add(i.path);
  return seen;
}

/**
 * esbuild.build as the CLI calls it, for the functions bundle only. The result has `heavy`, the files it rewrote.
 * Light files keep the CLI's own output byte for byte.
 */
export async function lazyBuild(esbuild, options, { root = ROOT, ...extra } = {}) {
  for (let left = 10; ; left--) {
    const started = Date.now(), { result, error } = await buildBoth(esbuild, options, { root, ...extra });
    if (left && savedSince(started, resolve(options.outbase), error)) continue;
    if (error) throw error;
    return result;
  }
}

/** The files the last build of a folder read, ours only. */
const known = new Map();
/**
 * Whether a file was saved while a build ran, however that build ended. The CLI notes each file's state when a build
 * is over, so it takes such a save as already seen and, for a file outside convex/, waits for the next one. Every
 * result and every error passes through here before the CLI sees it. File times lag by a few ms.
 */
function savedSince(started, dir, error) {
  const failed = (error?.errors ?? []).flatMap((e) => (e.location ? [e.location.file.replace(/^canon-module:/, "")] : []));
  return [...(known.get(dir) ?? []), ...failed].some((f) => (statSync(f, { throwIfNoEntry: false })?.ctimeMs ?? (error ? 0 : Infinity)) > started - 20);
}

/** Convex's own build and the rewritten one. Returns { result } or { error }. */
async function buildBoth(esbuild, options, { root, heavyKb = HEAVY_KB, ...extra }) {
  const dir = resolve(options.outbase), saved = rewriter(esbuild, root, extra.cacheDir === undefined ? cacheOf(root) : extra.cacheDir).heavy;
  const rewriteAll = (heavy) => esbuild.build({ ...options, entryPoints: heavy, logLevel: "silent", plugins: [lazyPlugin(esbuild, { ...extra, root, entries: heavy }), ...(options.plugins ?? [])] })
    .then((result) => ({ result, heavy }), (error) => ({ error, heavy }));
  const guess = last.get(dir) ?? saved();
  const early = guess && rewriteAll(guess);
  let result;
  try { result = await esbuild.build(options); } catch (error) { await early; await stopThreads(); return { error: Object.assign(error, { plain: true }) }; }
  const { outputs, inputs: read } = result.metafile;
  const entries = new Set(options.entryPoints.map((f) => resolve(f))); // esbuild also calls the target of an import() an entry point
  const files = Object.entries(outputs).filter(([, o]) => o.entryPoint && entries.has(resolve(o.entryPoint))).map(([out, o]) => ({ out, file: resolve(o.entryPoint), chunks: [...loads(outputs, out)] }))
    .filter(({ file }) => !relative(dir, file).startsWith("lib/") || registers(file));
  const isHeavy = ({ chunks }) => chunks.reduce((sum, o) => sum + outputs[o].bytes, 0) > heavyKb * 1024;
  const heavy = files.filter(isHeavy).map(({ file }) => file).sort();
  let lazy = await early;
  if (!lazy || lazy.heavy.join() !== heavy.join()) lazy = await rewriteAll(heavy);
  if (last.get(dir)?.join() !== heavy.join()) saved(heavy);
  last.set(dir, heavy);
  await stopThreads();
  known.set(dir, Object.keys(read).filter((name) => !/(^|\/)(node_modules|_generated)\/|^[\w-]+:/.test(name)));
  if (lazy.error) return { error: lazy.error };
  const keep = new Set(files.filter((f) => !isHeavy(f)).flatMap(({ out }) => [...loads(outputs, out, true)])), pushed = new Set([...keep].flatMap((o) => [resolve(o), resolve(o) + ".map"]));
  const kept = result.outputFiles.filter((f) => pushed.has(f.path)), have = new Set(kept.map((f) => f.path));
  const placed = new Map(Object.entries(outputs).flatMap(([out, o]) => Object.keys(o.inputs).map((name) => [relative(root, resolve(name)), out])));
  // A chunk is named after its content, so one both builds made is the same chunk.
  result.outputFiles = [...kept, ...lazy.result.outputFiles.filter((f) => !have.has(f.path)).map((f) => (f.path.endsWith(".map") ? withSources(f, root, placed) : f))];
  // The CLI checks each input's size on disk and watches it, so name the real files.
  const inputs = {};
  for (const [name, input] of [...Object.entries(read), ...Object.entries(lazy.result.metafile.inputs)]) {
    if (/^canon-(package|text):/.test(name)) continue;
    const file = name.startsWith("canon-module:") ? relative(process.cwd(), join(root, name.slice(13))) : name;
    inputs[file] ??= name === file ? input : { ...input, bytes: statSync(file, { throwIfNoEntry: false })?.size ?? -1 };
  }
  result.metafile = { inputs, outputs: { ...Object.fromEntries([...keep].map((o) => [o, outputs[o]])), ...lazy.result.metafile.outputs } };
  return { result: Object.assign(result, { heavy }) };
}

/** The source map with our files named as the CLI's build names them, so a stack trace reads ../../convex/lib/access.ts as before. */
function withSources(file, root, placed) {
  const { text } = file, end = text.indexOf('"mappings"');
  const up = (name) => relative(dirname(resolve(placed.get(name) ?? file.path)), join(root, name));
  const fixed = text.slice(0, end).replace(/"canon-source:([^"]*)"/g, (_, name) => JSON.stringify(up(name))) + text.slice(end);
  return { path: file.path, hash: file.hash, text: fixed, get contents() { return new TextEncoder().encode(fixed); } };
}

const HINT = `To build without the rewrite, set ${SWITCH}=off (docs/dev-loop.md, "What a Convex query loads").`;
let rewritten = false;
export function wrap(esbuild, extra) {
  const build = async (options) => {
    if (options.platform !== "browser" || options.format !== "esm" || options.splitting === false || !Array.isArray(options.entryPoints) || options.entryPoints.length < 2) return esbuild.build(options);
    try {
      const result = await lazyBuild(esbuild, options, extra);
      rewritten = true;
      console.error(`[lazy-imports] rewrote ${result.heavy.length} heavy files; ${result.outputFiles.filter((f) => f.path.endsWith(".js")).length} modules in all`);
      return result;
    } catch (error) {
      if (error?.plain) throw error; // a mistake in the source, which esbuild has already printed
      const errors = (error?.errors ?? [{ text: String(error?.stack ?? error), location: null }]).map((e) => ({ ...e, notes: e.notes ?? [], location: e.location && { ...e.location, file: e.location.file.replace(/^canon-module:/, "") } }));
      for (const e of errors.slice(0, 5)) console.error(`✖ [lazy-imports] cannot rewrite ${e.location ? `${e.location.file}:${e.location.line}` : "the functions bundle"}: ${e.text}`);
      console.error(HINT);
      // The CLI watches the files these name, so the next save of one starts a new push.
      throw Object.assign(new Error("lazy-imports"), { errors: errors.map((e) => (e.location && existsSync(e.location.file) ? e : { ...e, location: null })), warnings: [] });
    }
  };
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(esbuild), build: { value: build, enumerable: true } });
}

if (isMainThread && process.env[SWITCH] !== "off" && [...process.execArgv, process.env.NODE_OPTIONS ?? ""].some((a) => a.includes("lazy-imports.mjs"))) {
  const load = Module._load, fetch = globalThis.fetch;
  let wrapped;
  Module._load = function (request, ...rest) {
    const m = load.call(this, request, ...rest);
    return request === "esbuild" ? (wrapped ??= wrap(m)) : m;
  };
  // A CLI that builds its functions some other way would push them unrewritten without a word. Stop before it does.
  const missed = () => console.error(`✖ [lazy-imports] the Convex CLI never handed over its functions bundle, so nothing was rewritten. ${HINT}`);
  globalThis.fetch = function (input, ...rest) {
    if (!rewritten && /\/api\/deploy2\/(start|evaluate)_push/.test(String(input?.url ?? input))) { missed(); process.exit(1); }
    return fetch.call(this, input, ...rest);
  };
  process.on("exit", (code) => { if (!code && !rewritten && process.argv.includes("deploy") && !process.argv.includes("--help")) { missed(); process.exitCode = 1; } });
}
