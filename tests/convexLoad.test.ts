/**
 * What the reads every dashboard page makes may load. Convex loads a query's whole import graph on each uncached run,
 * inside its one-second limit, so one import here can put error screens on every page of a busy backend
 * (docs/dev-loop.md, "What a Convex query loads").
 */
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const OBJECT_LAYER = /^convex\/(objects|modules|recipes|organizations)\.ts$/;
const RECORD_WRITES = /^convex\/lib\/objects\/write\.ts$/;
const SCHEMAS = /node_modules\/zod\/|^recipes\//;

const LIMITS: Record<string, readonly RegExp[]> = {
  "convex/shell.ts": [OBJECT_LAYER, RECORD_WRITES, SCHEMAS],
  "convex/permissions.ts": [OBJECT_LAYER, RECORD_WRITES, SCHEMAS],
  "convex/users.ts": [OBJECT_LAYER, RECORD_WRITES, SCHEMAS],
  "convex/recipeViews.ts": [OBJECT_LAYER, RECORD_WRITES],
  "convex/researchView.ts": [OBJECT_LAYER],
};

test("the reads on every dashboard page stay out of the object layer, the recipes and zod", async () => {
  for (const [entry, limits] of Object.entries(LIMITS)) {
    const { metafile } = await build({ entryPoints: [entry], bundle: true, write: false, metafile: true, format: "esm", external: ["node:*"], logLevel: "silent" });
    const heavy = Object.keys(metafile.inputs).filter((file) => limits.some((limit) => limit.test(file)));
    assert.deepEqual(heavy, [], `${entry} loads these on every run`);
  }
});
