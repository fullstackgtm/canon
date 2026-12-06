/**
 * M6 (docs/object-contract.md): the MCP tools that methods replaced are named only by the retirement table and the
 * page that maps them to methods. A doc, prompt, recipe, manifest or source file that names one sends an agent to a
 * tool that answers with its mapping and runs nothing.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { RETIRED_TOOLS } from "../convex/lib/objects/retiredTools.ts";

/** Where a retired name belongs: the table, the mapping page and the plan that retired them. Tests, which prove the retirement, and .claude (agent worktrees, old checkouts) are not read. */
const ALLOWED = new Set(["convex/lib/objects/retiredTools.ts", "docs/remote-mcp.md", "docs/object-contract.md"]);
const SKIPPED_DIRS = new Set([".git", "node_modules", ".next", ".devstack", "dist", "build", "coverage", ".turbo", "tests", ".claude"]);
const TEXT = /\.(ts|tsx|mts|mjs|js|cjs|json|md|mdx|txt|ya?ml|toml|sh|html)$/;

function* files(dir: string, prefix = ""): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (SKIPPED_DIRS.has(name)) continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) yield* files(full, path);
    else if (TEXT.test(name) && stat.size < 2_000_000) yield path;
  }
}

test("no file outside the retirement table and its mapping page names a retired tool", () => {
  const names = new RegExp(`\\b(${Object.keys(RETIRED_TOOLS).join("|")})\\b`);
  const found: string[] = [];
  let read = 0;
  for (const path of files(".")) {
    if (ALLOWED.has(path)) continue;
    read++;
    const hit = readFileSync(path, "utf8").match(names);
    if (hit) found.push(`${path}: ${hit[1]}`);
  }
  assert.ok(read > 500, `read ${read} files`);
  assert.deepEqual(found, []);
});
