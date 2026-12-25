/**
 * convex/_generated/api.d.ts lists every Convex file. When a PR adds a file and leaves it out, nothing else fails, but
 * a push writes the full list, the next sync to a Boat machine puts the short one back, and that starts another push,
 * on every sync in every worktree. It reached main three times on 2026-12-25 (#2235, #2228, #2248).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
