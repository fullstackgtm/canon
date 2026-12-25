import { DATA_QUERIES, type DataQuery } from "./data.ts";
/** The page block vocabulary shared by recipes, the editor and renderer coverage types. Pure: no Node imports. */
import { z } from "zod";
import { lazy, lazyObject } from "../modules/kernel/lazy.ts";
import { DEAL_STAGES, type DealStage } from "../convex/lib/plays/model.ts";
import { ACTIVITY_COMPOSER_KINDS } from "../convex/lib/activities.ts";
import { RECORD_MARKDOWN_MAX, safeRecordMarkdown } from "./recordText.ts";
import { ACTION_CATALOG, activityComposerKinds, isListPage, LIST_FILTERS, PANELS, type PageKind } from "./catalog.ts";
import { isMethodActionId, METHOD_ACTION_PATTERN, type MethodActionId } from "./methodActions.ts";
import type { PageSection } from "./kernel.ts";

export { activityComposerKinds, isListPage, KERNEL_ACTIONS, LIST_FILTERS, PAGE_OBJECTS, pageKind, PANELS, type ListPage, type PageKind, type PageObject } from "./catalog.ts";

/** `stage = in`, `stage != in`, `stage in [in, case]` or `stage not in [...]`. */
export function whenOf(text: string): PageSection["when"] | null {
  const m = /^stage\s*(=|!=|in|not in)\s*(\[[\w,\s]*\]|\w+)$/.exec(text.trim());
  const stages = m?.[2].replace(/[[\]]/g, "").split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  if (!m || !stages.length || !stages.every((s) => (DEAL_STAGES as readonly string[]).includes(s))) return null;
  return m[1] === "=" || m[1] === "in" ? { stage: stages as DealStage[] } : { notStage: stages as DealStage[] };
}

export const SECTION_ATTRIBUTES = ["section", "when", "collapsed", "show"] as const;

function headingSchema(id: string, parts?: readonly string[]) {
  return z.object({
    section: z.literal(id),
    title: z.string().min(1, "a section needs a title"),
    when: z.string().superRefine((s, ctx) => {
      if (!whenOf(s)) ctx.addIssue({ code: "custom", message: `when="${s}" must be stage = <${DEAL_STAGES.join("|")}>, stage != …, or stage in [ … ]` });
    }).optional(),
    collapsed: z.enum(["true", "false"], { error: "collapsed= is true or false" }).optional(),
    show: z.string().refine((s) => Boolean(parts) && s.split(",").map((x) => x.trim()).filter(Boolean).every((x) => parts!.includes(x)), {
      message: parts ? `show= names ${id}'s parts: ${parts.join(", ")}` : `show= picks a component's parts, and ${id} has none to pick`,
    }).optional(),
  });
}

/**
 * Pure call sites let play-runtime bundles omit the editor schemas and catalog metadata. `props` is built when first
 * read, not as the file loads (docs/dev-loop.md, "What a Convex query loads"); a spread of a block reads it.
 */
function block<const I extends string, const G extends string, const O extends Partial<Record<PageKind, number>>>(
  id: I, group: G, objects: O, title: string, purpose: string, parts?: readonly string[], asQuery?: Partial<Record<PageKind, DataQuery>>,
) {
  const actions = lazy(() => Object.entries(ACTION_CATALOG).flatMap(([action, spec]) => Object.entries(spec.hosts).flatMap(([object, hosts]) =>
    Object.keys(hosts).filter((host) => host === id || PANELS[host as keyof typeof PANELS] === id).map((host) => ({ id: action as keyof typeof ACTION_CATALOG, object: object as PageKind, host })),
  )));
  const props = lazy(() => headingSchema(id, parts));
  return { id, group, objects, title, purpose, parts, asQuery, get actions() { return actions(); }, get props() { return props(); } };
}

/** A block with its schema under `key`, read from `schemas` only when asked. */
function withSchema<B extends object, N extends string, S extends object, K extends keyof S>(target: B, id: K, key: N, schemas: S): B & { readonly [P in N]: S[K] } {
  return Object.defineProperty(target, key, { get: () => schemas[id], enumerable: true }) as B & { readonly [P in N]: S[K] };
}

function dataObjects(rank: number) { return { deal: rank, account: rank, contact: rank, workspace: rank }; }
function dataBlock<K extends keyof typeof DATA_QUERIES, const O extends Partial<Record<PageKind, number>>>(id: K, title: string, objects: O) {
  return withSchema(block(id, "data", objects, title, "Read records through a declarative query."), id, "query", DATA_QUERIES);
}

/** The kernel actions a highlights or actionBar block can list by id, beside `method.<name>` methods. */
export const HIGHLIGHT_KERNEL_ACTIONS = ["kernel.archive", "kernel.restore", "kernel.merge", "kernel.findEmail", "kernel.findPhone"] as const;
export type HighlightKernelAction = (typeof HIGHLIGHT_KERNEL_ACTIONS)[number];

export const RECORD_PROPS = /* @__PURE__ */ (() => {
  const fieldName = lazy(() => z.string().min(1).max(80));
  const relationshipName = lazy(() => z.string().regex(/^[a-zA-Z][\w.:-]{0,159}$/));
  // A kernel record action, or one of the object's declared methods by name (recipes/methodActions.ts); the page offers a
  // method only when objects.describe lists it as a record write the viewer's role is allowed.
  const highlightAction = lazy(() => z.union([
    z.enum(HIGHLIGHT_KERNEL_ACTIONS),
    z.string().regex(new RegExp(METHOD_ACTION_PATTERN), "a method action is method.<name>, a method objects.describe lists") as unknown as z.ZodType<MethodActionId>,
  ]));
  const fields = lazy(() => z.array(fieldName()).min(1).max(30));
  const title = lazy(() => z.string().trim().min(1).max(80));
  return lazyObject({
    listToolbar: () => z.strictObject({ filters: z.array(fieldName()).max(30).optional(), searchPlaceholder: title().optional() }),
    listChart: () => z.strictObject({ enabled: z.boolean().optional(), axis: z.enum(["auto", "size", "heat"]).optional() }),
    highlights: () => z.strictObject({ fields: z.array(fieldName()).max(7).optional(), actions: z.array(highlightAction()).max(5).optional() }),
    path: () => z.strictObject({ field: fieldName().optional(), change: z.boolean().optional() }),
    warmPaths: () => z.strictObject({}),
    quickLinks: () => z.strictObject({ relationships: z.array(relationshipName()).max(30).optional() }),
    relatedList: () => z.strictObject({
      relationship: relationshipName(),
      columns: z.array(fieldName()).min(1).max(30).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      sort: z.strictObject({ field: fieldName(), dir: z.enum(["asc", "desc"]) }).optional(),
      create: z.boolean().optional(),
    }),
    fieldSection: () => z.strictObject({ title: title(), fields: fields(), columns: z.union([z.literal(1), z.literal(2)]), collapsible: z.boolean().optional(), collapsed: z.boolean().optional() }),
    relatedRecord: () => z.strictObject({ relationship: relationshipName(), fields: fields(), title: title().optional() }),
    actionBar: () => z.strictObject({ actions: z.array(highlightAction()).max(30) }),
    richText: () => z.strictObject({
      markdown: z.string().min(1).max(RECORD_MARKDOWN_MAX).refine(safeRecordMarkdown, { message: "Use only http(s) links" }),
    }),
    activity: () => z.strictObject({
      composer: z.array(z.enum(ACTIVITY_COMPOSER_KINDS)).max(ACTIVITY_COMPOSER_KINDS.length).optional(),
      filter: z.strictObject({
        kinds: z.array(fieldName()).max(30).optional(),
        range: z.enum(["upcoming", "past", "all"]).optional(),
        mine: z.boolean().optional(),
      }).optional(),
      group: z.enum(["none", "day", "upcomingOverdue"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  });
})();
export type RecordBlock = keyof typeof RECORD_PROPS;
export type RecordProps<K extends RecordBlock = RecordBlock> = z.infer<typeof RECORD_PROPS[K]>;
export const isRecordBlock = (id: string): id is RecordBlock => Object.hasOwn(RECORD_PROPS, id);

function recordBlock<K extends RecordBlock, const O extends Partial<Record<PageKind, number>> = { deal: number; account: number; contact: number; custom: number }>(id: K, rank: number, title: string, purpose: string, objects?: O) {
  return withSchema(block(id, "record", (objects ?? { deal: rank, account: rank, contact: rank, custom: rank }) as O, title, purpose), id, "settings", RECORD_PROPS);
}

/** Object ranks preserve the existing add-menu and grammar order, independently of catalog order. */
const listPages = { accounts: 1, contacts: 1, deals: 1 } as const;
export const BLOCKS = {
  listToolbar: /* @__PURE__ */ recordBlock("listToolbar", 1, "Toolbar", "Search and choose which filters to show, in order.", listPages),
  listChart: /* @__PURE__ */ recordBlock("listChart", 2, "Chart", "A chart of the records in this list.", listPages),
  warmPaths: /* @__PURE__ */ recordBlock("warmPaths", 49, "Warm paths", "Shared employment introductions through your team.", { contact: 49 }),
  highlights: /* @__PURE__ */ recordBlock("highlights", 40, "Highlights", "Record title, key fields and permitted record actions."),
  path: /* @__PURE__ */ recordBlock("path", 41, "Path", "Ordered picklist steps and an optional Change stage control."),
  quickLinks: /* @__PURE__ */ recordBlock("quickLinks", 42, "Related links", "Jump to related lists, with viewer-scoped counts."),
  relatedList: /* @__PURE__ */ recordBlock("relatedList", 43, "Related list", "A compact table of related records with View all and optional New."),
  fieldSection: /* @__PURE__ */ recordBlock("fieldSection", 44, "Field section", "Selected record fields in one or two columns, with versioned inline editing where available."),
  relatedRecord: /* @__PURE__ */ recordBlock("relatedRecord", 45, "Related record", "Read-only fields and a link to one parent record."),
  actionBar: /* @__PURE__ */ recordBlock("actionBar", 46, "Action bar", "Record actions in the configured order, with an overflow menu."),
  richText: /* @__PURE__ */ recordBlock("richText", 47, "Rich text", "Markdown headings, paragraphs, lists, emphasis and http(s) links."),
  activity: /* @__PURE__ */ recordBlock("activity", 48, "Activity", "A gated activity composer and a viewer-scoped timeline with filters and grouping."),
  form: /* @__PURE__ */ dataBlock("form", "Form", /* @__PURE__ */ dataObjects(34)),
  board: /* @__PURE__ */ dataBlock("board", "Board", /* @__PURE__ */ dataObjects(35)),
  detail: /* @__PURE__ */ dataBlock("detail", "Detail", { deal: 36, account: 36, contact: 36 }),
  table: /* @__PURE__ */ dataBlock("table", "Table", /* @__PURE__ */ dataObjects(30)),
  list: /* @__PURE__ */ dataBlock("list", "List", /* @__PURE__ */ dataObjects(31)),
  metric: /* @__PURE__ */ dataBlock("metric", "Metric", /* @__PURE__ */ dataObjects(32)),
  chart: /* @__PURE__ */ dataBlock("chart", "Chart", /* @__PURE__ */ dataObjects(33)),
  queue: /* @__PURE__ */ block("queue", "play", { deal: 1 }, "Queue", "The rep's open deals, at risk and closing soon first, and why the next one needs them."),
  summary: /* @__PURE__ */ block("summary", "play", { deal: 2 }, "Summary", "The deal's health, amount, close date and owner, and the account research run with its status.", ["health", "amount", "closeDate", "owner", "research"]),
  stageRail: /* @__PURE__ */ block("stageRail", "record", { deal: 3 }, "Stage rail", "The deal's pipeline stages, with the current one marked. When a deal play is available, shows its three stages and the current stage's exit."),
  fanOut: /* @__PURE__ */ block("fanOut", "play", { deal: 4 }, "Fan out", "Everyone Canon could reach first, with their goal, systems and first touch. Search, the ICP buyer filter and picking people are the page's own controls."),
  prep: /* @__PURE__ */ block("prep", "play", { deal: 5 }, "Prep", "Where the deal stands and what it needs before it can move: the executive has heard from us, more than one person is engaged, the next call is booked within `nextCallDays`, and the signer is known."),
  plan: /* @__PURE__ */ block("plan", "play", { deal: 6 }, "Plan", "The first open step, soonest due first, with its draft."),
  keeper: /* @__PURE__ */ block("keeper", "play", { deal: 7 }, "Keeper", "The keeper's flags, most urgent first, each with the step that would fix it: the champion missing, a reply owed, quiet and untouched threads, overdue steps, the decision window and stale research."),
  brief: /* @__PURE__ */ block("brief", "play", { deal: 8 }, "Brief", "The decision window, why now, the alpha and its cited evidence."),
  accountMap: /* @__PURE__ */ block("accountMap", "play", { deal: 9 }, "Account map", "The deal's committee, sorted by role, as a table (role, person, reports to, persona, angle, confidence, thread) or an org chart from reports-to. Persona and angle are hypotheses and the page says so. Below: the people research suggests, and anyone else at the company."),
  touches: /* @__PURE__ */ block("touches", "play", { deal: 10 }, "Touches", "LinkedIn, email, calls and meetings with the people on this deal, newest first."),
  fieldGrid: /* @__PURE__ */ block("fieldGrid", "record", { deal: 11 }, "Field grid", "The deal's own fields, its timeline, history and related records, folded."),
  fields: /* @__PURE__ */ block("fields", "record", { deal: 12, account: 2, contact: 1, custom: 12 }, "Fields", "A section lists field api names, and rest."),
  timeline: /* @__PURE__ */ block("timeline", "record", { deal: 13, account: 5, contact: 6 }, "Timeline", "The record's activity timeline."),
  history: /* @__PURE__ */ block("history", "record", { deal: 14, account: 10, contact: 7 }, "History", "The record's history."),
  related: /* @__PURE__ */ block("related", "record", { deal: 15, account: 9, contact: 3 }, "Related", "The record's related people, companies and hierarchy."),
  products: /* @__PURE__ */ block("products", "record", { deal: 16 }, "Products", "The deal's line items: each product, its quantity and price, and the total, which can set the deal's amount."),
  splits: /* @__PURE__ */ block("splits", "record", { deal: 17 }, "Splits", "Who gets credit for the deal and their share, when the workspace splits credit."),
  apps: /* @__PURE__ */ block("apps", "record", { deal: 18 }, "Apps", "The panels the workspace's apps add to a deal."),
  header: /* @__PURE__ */ block("header", "party", { deal: 0, account: 0, contact: 0 }, "Header", "The record's name, status and owner, and whether it is archived."),
  fitBar: /* @__PURE__ */ block("fitBar", "party", { account: 1 }, "Fit bar", "The company's ICP fit beside its name."),
  whyFit: /* @__PURE__ */ block("whyFit", "party", { account: 3 }, "Why fit", "Why the company fits the ICP."),
  scoreHistory: /* @__PURE__ */ block("scoreHistory", "party", { account: 4 }, "Score history", "The company's fit score history."),
  topSignals: /* @__PURE__ */ block("topSignals", "party", { account: 6 }, "Top signals", "The company's latest signals and their status."),
  companyDeals: /* @__PURE__ */ block("companyDeals", "party", { account: 7 }, "Company deals", "The deals at this company.", undefined, { account: { object: "deal", from: "companyDeals", filter: [], columns: ["name", "amount", "stage", "closeDate"], limit: 200 } }),
  peopleAcrossDeals: /* @__PURE__ */ block("peopleAcrossDeals", "party", { account: 8 }, "People across deals", "People across the company's deals."),
  aiFields: /* @__PURE__ */ block("aiFields", "party", { contact: 2 }, "Ai fields", "The person's AI field answers and research."),
  callPanel: /* @__PURE__ */ block("callPanel", "party", { contact: 4 }, "Call panel", "Call the person and log the call's outcome."),
  composeEmail: /* @__PURE__ */ block("composeEmail", "party", { contact: 5 }, "Compose email", "Draft or send email to the person through linked Gmail."),
} as const;
export type PageComponent = keyof typeof BLOCKS;
type Block = (typeof BLOCKS)[PageComponent];
type InGroup<G extends Block["group"]> = Extract<Block, { group: G }>["id"];
export const PAGE_COMPONENTS = /* @__PURE__ */ Object.keys(BLOCKS) as readonly PageComponent[];
const inGroup = <G extends Block["group"]>(group: G) => PAGE_COMPONENTS.filter((id): id is InGroup<G> => BLOCKS[id].group === group);
export const PLAY_COMPONENTS = /* @__PURE__ */ inGroup("play");
export const RECORD_COMPONENTS = /* @__PURE__ */ inGroup("record");
export const PARTY_COMPONENTS = /* @__PURE__ */ inGroup("party");
export type PlayComponent = (typeof PLAY_COMPONENTS)[number];
export type RecordComponent = (typeof RECORD_COMPONENTS)[number];
export type PartyComponent = (typeof PARTY_COMPONENTS)[number];
export type ComponentOf<O extends PageKind> = { [K in PageComponent]: O extends keyof (typeof BLOCKS)[K]["objects"] ? K : never }[PageComponent];
export const componentsOf = <O extends PageKind>(object: O): ComponentOf<O>[] => Object.values(BLOCKS)
  .filter((b) => object in b.objects)
  .sort((a, b) => (a.objects as Partial<Record<PageKind, number>>)[object]! - (b.objects as Partial<Record<PageKind, number>>)[object]!)
  .map((b) => b.id) as ComponentOf<O>[];
export const WORKSPACE_COMPONENTS = /* @__PURE__ */ componentsOf("workspace");
export const COMPONENTS = { deal: /* @__PURE__ */ componentsOf("deal"), account: /* @__PURE__ */ componentsOf("account"), contact: /* @__PURE__ */ componentsOf("contact") };
/**
 * The parts a component draws that a section's `show=` can pick, in the order they draw. A section without `show=`
 * draws them all; with it, only those it names.
 */
export const PARTS: Partial<Record<PageComponent, readonly string[]>> = /* @__PURE__ */ (() => Object.fromEntries(Object.values(BLOCKS).filter((b) => b.parts).map((b) => [b.id, b.parts])))();

export function parseRecordProps<K extends RecordBlock>(component: K, input: unknown, object: PageKind): RecordProps<K> {
  const result = RECORD_PROPS[component].parse(input === undefined ? {} : input) as RecordProps<K>;
  if ("filters" in result && result.filters && isListPage(object)) {
    if (new Set(result.filters).size !== result.filters.length || result.filters.some((key) => !Object.hasOwn(LIST_FILTERS[object], key))) {
      throw new Error(`List filters must be distinct keys from: ${Object.keys(LIST_FILTERS[object]).join(", ")}`);
    }
  }
  if ("axis" in result && result.axis && object !== "accounts") throw new Error("The vertical axis is configurable on Accounts only");
  if ("actions" in result && result.actions) {
    const allowed = BLOCKS[component].actions.filter((action) => action.object === object);
    for (const id of result.actions) {
      // A method is checked against the object's methods where the page runs: the parser has no caller to ask.
      if (isMethodActionId(id) && (component === "highlights" || component === "actionBar")) continue;
      if (!allowed.some((action) => action.id === id)) throw new Error(`${id} cannot run in ${component} on ${object}`);
    }
  }
  if ("composer" in result && result.composer) {
    const allowed = activityComposerKinds(object);
    for (const kind of result.composer) if (!allowed.some((option) => option === kind)) throw new Error(`${kind} cannot be composed on ${object}`);
  }
  return result;
}
