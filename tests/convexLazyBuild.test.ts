/**
 * scripts/convex/lazy-imports.mjs changes how the Convex bundle is built, so it must not change what is in it: a
 * function that disappears or turns public would pass every other check. Both builds run here through the Convex CLI's
 * own bundler, over the real convex/ folder and over a small one with the import forms the rewrite has to get right.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { lazyBuild, loads, registers, wrap } from "../scripts/convex/lazy-imports.mjs";

type Module = { path: string; source: string; sourceMap?: string };
type Output = Record<string, { entryPoint?: string; bytes: number; imports: { path: string; kind: string; external?: boolean }[] }>;
type Exported = Record<string, unknown> & { exportArgs?: () => string; exportReturns?: () => string; getRoutes?: () => unknown[][] };

const HOOK = "scripts/convex/lazy-imports.mjs";
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "convex-lazy-")));
after(() => rmSync(scratch, { recursive: true, force: true }));
const nodeRequire = createRequire(import.meta.url);

/** The CLI's bundler (convex/src/bundler), given the esbuild it will call. Packages only the CLI carries are stubbed. */
async function cliBundler(build: typeof esbuild.build) {
  const { outputFiles: [code] } = await esbuild.build({
    entryPoints: ["node_modules/convex/src/bundler/index.ts"], bundle: true, write: false, platform: "node", format: "cjs", external: ["esbuild"], logLevel: "error",
    plugins: [{ name: "stub", setup(b) {
      b.onResolve({ filter: /^(chalk|@sentry\/node|ora|find-up|.*\/utils\/utils\.js)$/ }, (a) => ({ path: a.path, namespace: "stub" }));
      b.onLoad({ filter: /./, namespace: "stub" }, () => ({ contents: "const any = new Proxy(function () {}, { get: () => any, apply: (t, s, [x]) => x }); module.exports = { default: any, chalkStderr: any, findUp: any, findParentConfigs: any };" }));
    } }],
  });
  const loaded = { exports: {} as Record<string, (...args: unknown[]) => Promise<unknown>> & { nodeFs: unknown } };
  new Function("require", "module", "exports", code.text)((name: string) => (name === "esbuild" ? { ...esbuild, build } : nodeRequire(name)), loaded, loaded.exports);
  const crash = (error: unknown) => { throw new Error(`the CLI gave up: ${JSON.stringify(error)}`); };
  const ctx = { fs: loaded.exports.nodeFs, crash, registerCleanup() {} };
  const { isolate } = await loaded.exports.entryPointsByEnvironment(ctx, "convex") as { isolate: string[] };
  const { modules } = await loaded.exports.bundle({ ctx, dir: "convex", entryPoints: isolate, generateSourceMaps: true, platform: "browser" }) as { modules: Module[] };
  return modules;
}

/** Loads the pushed files and lists what each entry exports, with everything Convex reads off a function. */
async function exportsOf(modules: Module[], name: string) {
  const dir = join(scratch, name), list = new Map<string, string>();
  for (const { path, source } of [...modules, { path: "package.json", source: '{"type":"module"}' }]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), source);
  }
  for (const { path } of modules.filter((m) => !m.path.startsWith("_deps/"))) {
    for (const [key, value] of Object.entries(await import(pathToFileURL(join(dir, path)).href) as Record<string, Exported>)) {
      const kind = ["isQuery", "isMutation", "isAction", "isHttp", "isPublic", "isInternal"].filter((flag) => value?.[flag] === true);
      // a helper file is not pushed on its own: only what it registers counts
      if (kind.length || !path.startsWith("lib/")) list.set(`${path}:${key}`, [typeof value, ...kind, value?.exportArgs?.(), value?.exportReturns?.(), JSON.stringify(value?.getRoutes?.().map((r) => r.slice(0, 2)))].join(" "));
    }
  }
  return list;
}

test("the rewritten bundle has the same functions, arguments and visibility, and light files are untouched", async () => {
  let outputs: Output = {}, rewritten: Output = {}, heavy: string[] = [];
  const plain = await cliBundler((async (o: esbuild.BuildOptions) => { const r = await esbuild.build(o); outputs = r.metafile!.outputs as Output; return r; }) as typeof esbuild.build);
  const hooked = wrap(esbuild) as typeof esbuild;
  const lazy = await cliBundler((async (o: esbuild.BuildOptions) => { const r = await hooked.build(o); heavy = (r as unknown as { heavy: string[] }).heavy; rewritten = r.metafile!.outputs as Output; return r; }) as typeof esbuild.build);

  const before = await exportsOf(plain, "plain"), now = await exportsOf(lazy, "lazy");
  assert.ok([...before.values()].filter((v) => /is(Query|Mutation|Action)/.test(v)).length > 2000, "the plain build lists the functions");
  assert.deepEqual([...now].sort(), [...before].sort());

  assert.ok(heavy.length > 100, `${heavy.length} heavy files were rewritten`);
  const pushed = new Map(lazy.map((m) => [m.path, m])), built = new Map(plain.map((m) => [m.path, m]));
  for (const [out, { imports }] of Object.entries(rewritten)) for (const i of imports) if (!i.external) assert.ok(pushed.has(relative("out", i.path)), `${out} loads ${i.path}, which is not pushed`);
  const light = Object.entries(outputs).filter(([, o]) => /^convex\/(?!lib\/)/.test(o.entryPoint ?? "") && !heavy.includes(resolve(o.entryPoint!)));
  assert.ok(light.length > 50);
  for (const out of new Set(light.flatMap(([out]) => [...loads(outputs, out) as Set<string>]))) assert.deepEqual(pushed.get(relative("out", out)), built.get(relative("out", out)), out);
});

/** A small convex folder with its own root. Every file counts as heavy. */
function project(name: string, files: Record<string, string>) {
  const root = join(scratch, name);
  mkdirSync(join(root, "convex/_generated"), { recursive: true });
  mkdirSync(join(root, "convex/lib"));
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "convex/_generated/server.js"), 'import * as s from "convex/server"; export const query = s.queryGeneric, internalMutation = s.internalMutationGeneric;');
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, "convex", file), text);
  const options: esbuild.BuildOptions = {
    entryPoints: Object.keys(files).map((f) => join(root, "convex", f)), outbase: join(root, "convex"), outdir: "out", bundle: true, write: false, metafile: true, format: "esm", platform: "browser",
    target: "esnext", splitting: true, chunkNames: "_deps/[hash]", sourcemap: true, sourcesContent: false, minifySyntax: true, minifyIdentifiers: true, keepNames: true, conditions: ["convex", "module"], logLevel: "silent",
  };
  return { options, extra: { root, heavyKb: 0, cacheDir: null } };
}
const modulesOf = (r: esbuild.BuildResult): Module[] => r.outputFiles!.filter((f) => f.path.endsWith(".js")).map((f) => ({ path: relative(resolve("out"), f.path), source: f.text, sourceMap: r.outputFiles!.find((m) => m.path === f.path + ".map")?.text }));

const FORMS = {
  "lib/dep.ts": `export type Shape = { a: number };
export default function main() { return "default"; }
export class Box { constructor(public v: number) {} }
export const { a, b: [c, ...d], ...rest } = { a: 1, b: [2, 3, 4], e: 5 };
export function boom() {
  throw new Error("it broke");
}
`,
  "lib/data.json": '{ "n": 7 }',
  "lib/again.ts": 'export * from "./dep";\nexport { z as zed } from "zod";\n',
  "lib/registered.ts": 'import { internalMutation } from "../_generated/server";\nexport const kept = internalMutation({ args: {}, handler: async () => null });\n',
  "main.ts": `import { query } from "./_generated/server";
import main, { Box, a, type Shape, boom } from "./lib/dep";
import * as dep from "./lib/dep";
import * as ns from "zod";
import { z, type ZodType } from "zod";
import data from "./lib/data.json";
import { zed, c as see } from "./lib/again";
const eager = a + 1;
const text = \`
import { z } from "zod";
\`;
export default query({ args: {}, handler: async () => null });
export const { one, two = 2 } = { one: eager } as { one: number; two?: number };
export async function all(a: Shape = { a: 9 }, schema?: ZodType) {
  const later = await import("./lib/dep");
  return [main(), new Box(3).v, new dep.Box(4).v, { a, see, eager }, dep.rest, dep.d, data.n, text, zed === z, ns.z === z, "default" in ns, later.default(), schema, z.string().parse("ok"), hidden()];
}
export const fail = () => boom();
export function hidden({ a: { boom } } = { a: { boom: 1 } }) {
  const list = [boom];
  for (const dep of [2]) list.push(dep);
  { const Box = 3; list.push(Box); }
  try { throw 4; } catch (main) { list.push(main as number); }
  return [...list, a, class { [a]() { return a; } }.name];
}
`,
};

test("every import form keeps its value, and an error still names the source line", async () => {
  const { options, extra } = project("forms", FORMS);
  const entryPoints = (options.entryPoints as string[]).filter((f) => f.endsWith(".ts"));
  const plain = modulesOf(await esbuild.build({ ...options, entryPoints })), lazy = modulesOf(await lazyBuild(esbuild, { ...options, entryPoints }, extra));
  assert.deepEqual([...await exportsOf(lazy, "forms-lazy")].sort(), [...await exportsOf(plain, "forms-plain")].sort());
  const values = async (name: string) => (await import(pathToFileURL(join(scratch, name, "main.js")).href) as { all: () => Promise<unknown> }).all();
  assert.deepEqual(await values("forms-lazy"), await values("forms-plain"));

  const origin = (modules: Module[]) => {
    const { source, sourceMap } = modules.find((m) => m.source.includes('"it broke"'))!, before = source.slice(0, source.indexOf('"it broke"')).split("\n");
    const { originalSource, originalLine } = new SourceMap(JSON.parse(sourceMap!)).findEntry(before.length - 1, before.at(-1)!.length) as { originalSource: string; originalLine: number };
    return [originalSource, originalLine + 1];
  };
  assert.deepEqual(origin(lazy), origin(plain));
  assert.equal(origin(lazy)[1], 6);

  assert.ok(lazy.some((m) => m.path === "lib/registered.js"), "a function under convex/lib stays");
  assert.ok(!lazy.some((m) => m.path === "lib/dep.js"), "a helper is not pushed on its own");
  assert.equal(registers(join(extra.root, "convex/lib/registered.ts")), true);
});

test("a file saved while a build runs is in the result, also when that build failed", async () => {
  const good = "export const v = 1;\n", fixed = "export const v = 22;\n";
  for (const [name, first] of [["saved", good], ["mistake", "export const v = = 1;\n"], ["stopped", 'import { w } from "./w";\nexport const v = 1;\n[1].forEach(w);\n']] as const) {
    const { options, extra } = project(name, { "main.ts": 'import { v } from "./lib/v";\nexport const get = () => v;\n', "lib/v.ts": first, "lib/w.ts": "export const w = () => 0;\n" });
    const file = join(extra.root, "convex/lib/v.ts"), saves = [fixed];
    const saving = { ...esbuild, build: (o: esbuild.BuildOptions) => esbuild.build(o).finally(() => { if (saves.length) writeFileSync(file, saves.pop()!); }) };
    const result = await lazyBuild(saving, options, extra);
    assert.ok(modulesOf(result).some((m) => m.source.includes("22")), name);
    assert.equal(result.metafile.inputs[relative("", file)].bytes, statSync(file).size, "the size the CLI checks");
  }
});

test("a light file keeps what its import() loads", async () => {
  const { options, extra } = project("later", { "main.ts": 'export const get = () => import("./lib/late");\n', "lib/late.ts": "export const late = 5;\n" });
  const light = { ...extra, heavyKb: 1e6 }, modules = modulesOf(await lazyBuild(esbuild, options, light));
  await exportsOf(modules, "later-built");
  const { get } = await import(pathToFileURL(join(scratch, "later-built", "main.js")).href) as { get: () => Promise<{ late: number }> };
  assert.equal((await get()).late, 5);
});

test("what cannot be rewritten fails the push and names the file and the switch", async (t) => {
  const said: string[] = [];
  t.mock.method(console, "error", (line: string) => said.push(line));
  const { options, extra } = project("stuck", { "main.ts": 'import { go } from "./lib/effect";\nexport const run = () => go;\n', "other.ts": "export const x = 1;\n", "lib/effect.ts": 'import { list } from "./list";\nexport const go = 1;\nlist.push(go);\n', "lib/list.ts": "export const list: number[] = [];\n" });
  await assert.rejects((wrap(esbuild, extra) as typeof esbuild).build(options));
  assert.match(said.join("\n"), /convex\/lib\/effect\.ts:3: .*\n.*CANON_LAZY_IMPORTS=off/);

  // a CLI that never hands its bundle over: caught before the push, and at the end of a deploy
  for (const script of ["fetch('http://127.0.0.1:9/api/deploy2/start_push').catch(() => {})", "0"]) {
    const { status, stderr } = spawnSync(process.execPath, ["--import", `./${HOOK}`, "-e", script, "deploy"], { encoding: "utf8", env: { ...process.env, CANON_LAZY_IMPORTS: "require" } });
    assert.equal(status, 1, script);
    assert.match(stderr, /never handed over its functions bundle.*CANON_LAZY_IMPORTS=off/);
  }
});
