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

const ADD_RECORDS = /^src\/components\/crm\/add-records\/(box|market|buyers)\.tsx$/;
const CSV_WIZARD = /^src\/components\/records\/csv-(import\.tsx|operations\.ts)$/;
const CALENDAR = /^(react-day-picker|date-fns)(\/|$)/;
const RECIPES = /^recipes\/(md\/parse|_recipes\.generated)\.ts$|^zod(\/|$)/;
/** What reads a chosen file; module pages still carry it (module-csv-import.tsx). */
const SHEET_READER = /^src\/lib\/spreadsheet-file\.ts$/;
const REPLIES = /^src\/components\/crm\/buyer-replies\.tsx$/;
const MARKET_CHART = /^src\/components\/tam\/(tam-explorer|treemap)\.tsx$/;
const FIRST_ICP = /^src\/components\/icps\/suggested-icp\.tsx$/;
/** Every list prefetches the layout of the records it links to, so what a record's layout holds downloads with the list. */
const RECORD_PAGE = /^src\/components\/records\/(record|register)-page\.tsx$/;
const PRESSED_ON_A_RECORD = [ADD_RECORDS, CSV_WIZARD, CALENDAR, RECIPES];
/** What waits for a press on every page. */
const PRESSED = [...PRESSED_ON_A_RECORD, RECORD_PAGE];

const PAGE_LIMITS: Record<string, readonly RegExp[]> = {
  "layout": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE, CHARTS, SETTINGS_FORMS],
  "home/page": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE],
  "accounts/page": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE, REPLIES, MARKET_CHART, FIRST_ICP],
  "contacts/page": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE, REPLIES],
  "deals/page": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE],
  "tasks/page": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE],
  "settings/page": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE, CHARTS, SETTINGS_FORMS],
  "accounts/[id]/layout": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE, MODULE_PAGES, DEAL_PLAY],
  "records/[object]/[id]/layout": [...PRESSED, SHEET_READER, SEARCHABLE_SELECT, RECORD_TIMELINE, MODULE_PAGES, DEAL_PLAY],
  "src/components/records/record-page.tsx": [...PRESSED_ON_A_RECORD, SHEET_READER, SEARCHABLE_SELECT, MODULE_PAGES, DEAL_PLAY],
  "m/[module]/[[...path]]/page": [...PRESSED, SEARCHABLE_SELECT],
};

test("dashboard pages don't download features they never draw", async () => {
  const file = (page: string) => (page.startsWith("src/") ? page : `src/app/dashboard/${page}.tsx`);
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
