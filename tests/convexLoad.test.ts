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

// What each dashboard page's first download may hold. One wrong-file import brings a whole feature along: `tomorrow`, a
// line of date code, put the record timeline on Home. Next counts what is imported statically; a part loaded when it
// opens (src/lib/lazy-part.tsx) is not in it.
const SEARCHABLE_SELECT = /^@ui-sdk\/react\/combobox$/;
const RECORD_TIMELINE = /^src\/components\/crm\/signals-ui\.tsx$/;
const CHARTS = /^src\/components\/reports\/report-chart\.tsx$/;
const MODULE_PAGES = /^src\/components\/modules\/module-page\.tsx$/;
const DEAL_PLAY = /^src\/components\/crm\/deal-play\.tsx$/;
const SETTINGS_FORMS = /^src\/app\/dashboard\/settings\/workspace-form\.tsx$/;

const PAGE_LIMITS: Record<string, readonly RegExp[]> = {
  "layout": [SEARCHABLE_SELECT, RECORD_TIMELINE, CHARTS, SETTINGS_FORMS],
  "home/page": [SEARCHABLE_SELECT, RECORD_TIMELINE],
  "accounts/page": [SEARCHABLE_SELECT, RECORD_TIMELINE],
  "contacts/page": [SEARCHABLE_SELECT, RECORD_TIMELINE],
  "deals/page": [SEARCHABLE_SELECT, RECORD_TIMELINE],
  "tasks/page": [SEARCHABLE_SELECT, RECORD_TIMELINE],
  "settings/page": [SEARCHABLE_SELECT, RECORD_TIMELINE, CHARTS, SETTINGS_FORMS],
  "accounts/[id]/layout": [SEARCHABLE_SELECT, MODULE_PAGES, DEAL_PLAY],
  "records/[object]/[id]/layout": [SEARCHABLE_SELECT, MODULE_PAGES, DEAL_PLAY],
  "m/[module]/[[...path]]/page": [SEARCHABLE_SELECT],
};

test("dashboard pages don't download features they never draw", async () => {
  const file = (page: string) => `src/app/dashboard/${page}.tsx`;
  const { metafile } = await build({ entryPoints: Object.keys(PAGE_LIMITS).map(file), bundle: true, write: false, metafile: true, format: "esm", packages: "external", outdir: "unused", logLevel: "silent" });
  for (const [page, limits] of Object.entries(PAGE_LIMITS)) {
    const from = new Map([[file(page), ""]]);
    for (const at of from.keys()) {
      for (const { path, kind } of metafile.inputs[at]?.imports ?? []) if (kind !== "dynamic-import" && !from.has(path)) from.set(path, at);
    }
    const heavy = [...from].filter(([at]) => limits.some((limit) => limit.test(at))).map(([at, by]) => `${at}, imported by ${by}`);
    assert.deepEqual(heavy, [], `${page} downloads these on every visit`);
  }
});
