/**
 * convex/_generated/api.d.ts lists every Convex file. When a PR adds a file and leaves it out, nothing else fails, but
 * a push writes the full list, the next sync to a Boat machine puts the short one back, and that starts another push,
 * on every sync in every worktree. It reached main three times on 2026-12-25 (#2235, #2228, #2248).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const CONVEX = join(import.meta.dirname, "../convex");

test("api.d.ts imports and lists every Convex file, and no others", () => {
  // Convex's own rule (its bundler's entryPoints): not schema.ts, nothing generated, no second dot (auth.config.ts).
  const files = readdirSync(CONVEX, { recursive: true, encoding: "utf8" })
    .filter((path) => /^[^.]+\.ts$/.test(path) && !path.startsWith("_generated/") && !/(^|\/)schema\.ts$/.test(path))
    .map((path) => path.slice(0, -3)).sort();
  const api = readFileSync(join(CONVEX, "_generated/api.d.ts"), "utf8");
  const imported = [...api.matchAll(/^import type \* as \w+ from "\.\.\/(.+)\.js";$/gm)].map((m) => m[1]).sort();
  const listed = [...api.matchAll(/^ {2}"?([\w/]+)"?: typeof \w+;$/gm)].map((m) => m[1]).sort();
  const stale = "convex/_generated/api.d.ts is out of date. Commit the copy your running local stack wrote (from Boat: npm run dev:boat -- generated)";
  assert.deepEqual(imported, files, stale);
  assert.deepEqual(listed, files, stale);
});

/** Written as Convex's own mapped type, this one line makes every type check take nearly twice as long. */
test("dataModel.d.ts declares the database as an interface, as the stack's Convex CLI writes it", {
  // The public tree has no stack, and Convex's own form is right there too, only slower.
  skip: !existsSync(join(CONVEX, "../scripts/dev/dev-isolated.sh")),
}, () => {
  const upgrade = "Convex changed how it writes dataModel.d.ts: update scripts/convex/fast-types.mjs";
  const cli = join(CONVEX, "../node_modules/convex");
  assert.ok(readFileSync(join(cli, "dist/cli.bundle.cjs"), "utf8").includes('__toESM(require("prettier"), 1)'), upgrade);
  // The CLI's template, through the prettier the CLI loads.
  const written = execFileSync(process.execPath, ["--import", "./scripts/convex/fast-types.mjs", "-e", `
    const { readFileSync } = require("node:fs");
    const template = readFileSync("node_modules/convex/src/cli/codegen_templates/dataModel.ts", "utf8");
    const line = /^ *export (type|interface) DataModel\\b.*DataModelFrom.*$/m.exec(template)?.[0] ?? "";
    require("node:module").createRequire(require.resolve("convex/package.json"))("prettier")
      .format(line, { parser: "typescript" }).then((s) => process.stdout.write(s));
  `], { cwd: join(CONVEX, ".."), encoding: "utf8" });
  assert.match(written, /^export interface DataModel extends /, upgrade);
  assert.ok(readFileSync(join(CONVEX, "_generated/dataModel.d.ts"), "utf8").includes(written),
    "Run `node scripts/convex/fast-types.mjs` and commit the file. If your stack put the slow line back, merge main, then stop and start the stack");
});
