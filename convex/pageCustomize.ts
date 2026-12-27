"use node";

/**
 * Customize mode's instruction step (prototype; src/components/customize/customize-mode.tsx). One instruction about one part of the
 * record page becomes layout edits (`LayoutOp`, recipes/md/edit.ts), which the browser applies to its draft recipe.md
 * with the same pure `apply` the recipe editor uses. Nothing is stored.
 *
 * Two models, fastest first:
 * - Jev (TypeSafe System One) routes. For a comment pinned to a section, it picks what kind of edit the instruction is
 *   and its arguments from choices Canon lists (stages, sections, buttons). A confident pick becomes an op directly.
 * - Luna, on the person's own ChatGPT plan, writes the ops when Jev isn't sure or the edit needs words of its own. It
 *   answers with a few ops, not a whole recipe.md, so it takes seconds rather than a minute.
 */
import { connectRequired } from "./lib/connectRequired";
import { CANON_LAYOUT_SKILL } from "../recipes/skills/canon-layout/skill.generated.ts";
import { turnMeter } from "./lib/agents/webhook";
import { customizeModel, NO_PLAN, PROPOSAL_BUDGET, REQUEST_MAX } from "./lib/recipeAgent";
import { proposeWorkflow, recordActionMethods, WORKFLOW_TOOL, WORKFLOW_SCHEMA, type WorkflowObject, type WorkflowPage, type WorkflowProposal } from "./lib/workflowAgent";
import { customizationSuggestionContext, readSuggestions, standInSuggestions, suggestionPrompt, SUGGESTION_SCHEMA, SUGGESTION_TOOL } from "./lib/customizeSuggestions";
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall, type LlmCallOptions } from "../engine/src/llm.ts";
import { DEFAULT_IMAGE_REQUEST, IMAGE_REFERENCE_INSTRUCTIONS, referenceImageError } from "../recipes/imageReferences.ts";
import { pageStyle, PAGE_STYLE_GUIDE } from "../recipes/layout.ts";
import { z } from "zod";
import { DEAL_STAGES, type DealStage } from "./lib/plays/model";
import { KERNEL_ACTIONS, type ActionId } from "../recipes/actions.ts";
import { targetFor } from "./lib/pageLayers";
import { promotionArgs, runPromotion } from "./workspaceRecipes";
import { pageKind, componentsOf } from "../recipes/blocks.ts";
import { pageOf, PARTS, type PageComponent } from "../recipes/kernel.ts";
import { RECIPE_BUNDLES } from "../recipes/_bundles.generated.ts";
import { builtInDataView } from "../recipes/md/dataView.ts";
import { apply, describeLayout, type Layout, type LayoutOp, type SectionRef } from "../recipes/md/edit.ts";
import { parseRecipe } from "../recipes/md/parse.ts";
import { DRAWN, drawnText, refuseSectionRename } from "../recipes/md/pointed.ts";
import { isWorkspaceId, lineDiff } from "../recipes/workspace.ts";
import { jevSystemOne, type SystemOneQuestion } from "./lib/segments/jev";
import { resolveLlm } from "./lib/llmResolver";
import { recipeAgentStandIn, standInWorkflow, standInColumns, standInReferenceLayout, standInImageNote, STAND_IN_MODEL } from "./lib/recipeAgentStandIn";
import type { ActionCaller } from "./records";
import { PAGE_EDITS_SCHEMA, PAGE_EDITS_TOOL, PAGE_IMAGE_INSTRUCTIONS, pagePrompt, readEdits, standInEdits } from "./lib/modules/pageAsk";
import { editAll, type PartEdit } from "../modules/kernel/pageVersion.ts";

const STAGE_NAMES: Record<DealStage, string> = { in: "Get in (first stage, finding the way in)", case: "Build the case (middle stage)", close: "Close (final stage)" };
const JEV_CONFIDENCE = 0.7;
const pageObject = v.optional(v.string());
const imageReferences = v.optional(v.array(v.string()));

function checkedImages(images: string[] = []) {
  const error = referenceImageError(images);
  if (error) throw new ConvexError(error);
  return images;
}

async function callCustomizeModel(prompt: string, tool: string, schema: object, llm: LlmCallOptions, images: string[]) {
  const reply = await forcedToolCall(prompt, tool, schema, customizeModel(llm, DEFAULT_MODELS), { ...llm, imageUrls: images });
  if (images.length && /data:image\/[^;,]+;base64,/i.test(JSON.stringify(reply))) {
    throw new ConvexError("The model included image data in the proposed changes. Try the request again.");
  }
  return reply;
}

type Result = { markdown: string; summary: string; by: string; ms: number; route: string; diff: string; kind: "layout" | "behavior"; refusedBy?: string };

const refKey = (r: SectionRef) => `${r.component}#${r.nth ?? 0}`;
const sameRef = (a: SectionRef, b: SectionRef) => a.component === b.component && (a.nth ?? 0) === (b.nth ?? 0);

/** Ops that apply cleanly, one after another, to `markdown`. */
function check(markdown: string, ops: LayoutOp[]): { ok: LayoutOp[]; errors: string[]; text: string } {
  const ok: LayoutOp[] = [], errors: string[] = [];
  let text = markdown;
  for (const op of ops) {
    const r = apply(text, op);
    if ("error" in r) errors.push(`${op.op}: ${r.error}`);
    else { ok.push(op); text = r.markdown; }
  }
  return { ok, errors, text };
}

type TextEdit = { find: string; replace: string };

/**
 * Text edits for what layout ops can't reach: settings defaults, tables, stage exits, check rules, prompts. Each
 * `find` must be in the text exactly once. The result must still parse, and in a recipe whose plays run from its own
 * TypeScript bundle the prompts and logic must stay as they were (recipes/workspace.ts, workspaceProblems).
 */
function patch(markdown: string, edits: TextEdit[], kept: boolean): { text: string; errors: string[] } {
  let text = markdown;
  const errors: string[] = [];
  for (const e of edits) {
    if (!e.find) { errors.push("an edit has an empty find"); continue; }
    const at = text.indexOf(e.find);
    if (at < 0) { errors.push(`not found in the customization: ${JSON.stringify(e.find.slice(0, 80))}`); continue; }
    if (text.indexOf(e.find, at + 1) >= 0) { errors.push(`found more than once, so it's ambiguous: ${JSON.stringify(e.find.slice(0, 80))}`); continue; }
    text = text.slice(0, at) + e.replace + text.slice(at + e.find.length);
  }
  if (errors.length || text === markdown) return { text, errors };
  const before = parseRecipe(markdown).recipe, after = parseRecipe(text);
  const broken = after.problems.filter((p) => p.level === "error");
  if (broken.length) errors.push(`the edit would break the customization: ${broken.slice(0, 3).map((p) => `line ${p.line}: ${p.message}`).join("; ")}`);
  if (after.recipe.code.length > before.code.length) errors.push("```ts blocks can't be added here");
  if (kept) {
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const strip = (r: typeof before) => ({ prompts: r.prompts, logic: Object.fromEntries(Object.entries(r.logic).map(([k, ls]) => [k, (ls ?? []).map(({ line: _, ...rest }) => rest)])) });
    const a = strip(before), b = strip(after.recipe);
    for (const id of new Set([...Object.keys(a.prompts), ...Object.keys(b.prompts)])) if (!same(a.prompts[id], b.prompts[id])) errors.push(`the ${id} prompt runs from this customization's TypeScript bundle and can't change here; change a setting instead`);
    for (const k of new Set([...Object.keys(a.logic), ...Object.keys(b.logic)])) if (!same(a.logic[k], b.logic[k])) errors.push(`the ${k} logic runs from this customization's TypeScript bundle and can't change here`);
  }
  return { text, errors };
}

/** Whether the recipe's plays run from its own TypeScript bundle, which freezes its prompts and logic. */
async function keptBundle(ctx: ActionCtx, recipeId: string) {
  if (!isWorkspaceId(recipeId)) return Boolean((RECIPE_BUNDLES as Record<string, unknown>)[recipeId]);
  return (await ctx.runQuery(internal.workspaceRecipes.editBase, { recipeId })).bundle === "kept";
}

const short = (d: string) => (d.length > 2_500 ? `${d.slice(0, 2_500)}\n…` : d);

/** Jev's route: the edit's kind and arguments as choices, or null when it isn't sure. */
async function jevRoute(key: string, layout: Layout, target: SectionRef, request: string, pointed: string): Promise<{ ops: LayoutOp[]; summary: string; refused?: boolean } | null> {
  const section = layout.sections.find((s) => sameRef(s.ref, target));
  if (!section) return null;
  const view = builtInDataView(layout, target, request);
  if (view) return view;
  const others = layout.sections.filter((s) => !sameRef(s.ref, target));
  const questions: Record<string, SystemOneQuestion> = {
    kind: {
      type: "choice",
      instructions: `A person customizing a CRM ${layout.object} page pointed at the "${section.title}" section and wrote an instruction about it. Which single edit does the instruction ask for?`,
      criteria: {
        move: "Move this section above or below another section.",
        fold: "Make this section start folded (collapsed).",
        unfold: "Make this section start open (expanded).",
        ...(layout.object === "deal" ? {
          only_stages: "Show this section only in some deal stages.",
          hide_stages: "Hide this section in some deal stages.",
          every_stage: "Show this section in every stage.",
        } : {}),
        remove_section: "Remove this whole section from the page.",
        remove_button: "Remove one button or action from this section.",
        add_button: "Add a button or action to this section.",
        drawn: "Rename, restyle, hide or remove the very thing pointed at, when pointedAt calls it a control or text the section's component draws (a search box, filter, count, label): not a button, the section's title or a part.",
        behavior: `Change how something works rather than where it sits: a number, a limit, a rule, a check, a prompt, a question, ${layout.object === "deal" ? "a stage's exit, " : ""}when something runs.`,
        other: "Anything else: renaming the section or a button, more than one change, or unclear.",
      },
    },
    ...Object.fromEntries((layout.object === "deal" ? DEAL_STAGES : []).map((s) => [`stage_${s}`, { type: "noul", instructions: `Does the instruction name the stage ${STAGE_NAMES[s]}?` } as SystemOneQuestion])),
  };
  if (others.length) {
    // The pointed-at section is the one that moves unless the instruction names another.
    const all = layout.sections.map((s) => [refKey(s.ref), sameRef(s.ref, target) ? `${s.title} (the section pointed at, "this")` : s.title]);
    questions.mover = { type: "choice", instructions: "If the instruction moves a section, which section moves?", criteria: Object.fromEntries(all) };
    questions.anchor = { type: "choice", instructions: "If the instruction moves a section relative to another section, which section is it placed relative to?", criteria: Object.fromEntries([...all, ["none", "No other section is named."]]) };
    questions.side = { type: "choice", instructions: "Does it go above or below that section?", criteria: { above: "above, before, over", below: "below, after, under" } };
  }
  if (section.actions.length) questions.button = { type: "choice", instructions: "Which of this section's buttons does the instruction name?", criteria: Object.fromEntries(section.actions.map((a) => [a.id, a.label.replace(/<n>/g, "N")])) };
  if (section.addable.length) questions.addable = { type: "choice", instructions: "Which action should be added?", criteria: Object.fromEntries(section.addable.map((a) => [a.runs, `${a.runs.split(".")[1]}: ${KERNEL_ACTIONS[a.runs as ActionId].gate}`])) };

  const out = await jevSystemOne(key, { section: section.title, pointedAt: pointed, buttons: section.actions.map((a) => a.label), instruction: request }, questions, { feature: "page_customize", fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(8_000) }) });
  const kind = out.answers.kind;
  // A control the component draws itself (the browser says so) has nothing in the recipe to change: say so, and don't
  // let a model change the section in its place.
  if (kind?.type === "choice" && kind.choice === "drawn" && kind.confidence >= JEV_CONFIDENCE && pointed.startsWith(DRAWN)) {
    const what = drawnText(pointed);
    return { ops: [], refused: true, summary: `Canon draws ${what ? `"${what}"` : "that"} itself, so it can't change here yet. A section's title, its buttons and its parts can.` };
  }
  if (kind?.type !== "choice" || kind.confidence < JEV_CONFIDENCE || kind.choice === "other" || kind.choice === "behavior" || kind.choice === "drawn") return null;
  const choice = (k: string) => { const a = out.answers[k]; return a?.type === "choice" && a.confidence >= 0.5 ? a.choice : null; };
  const stages = DEAL_STAGES.filter((s) => { const a = out.answers[`stage_${s}`]; return a?.type === "noul" && a.noul >= 0.6; });
  const name = section.title;
  switch (kind.choice) {
    case "fold": case "unfold":
      return { ops: [{ op: "setCollapsed", object: layout.object, section: target, collapsed: kind.choice === "fold" }], summary: `${name} starts ${kind.choice === "fold" ? "folded" : "open"}.` };
    case "every_stage":
      if (layout.object !== "deal") return null;
      return { ops: [{ op: "setWhen", object: layout.object, section: target, when: null }], summary: `${name} shows in every stage.` };
    case "only_stages": case "hide_stages":
      if (layout.object !== "deal") return null;
      if (!stages.length) return null;
      return { ops: [{ op: "setWhen", object: layout.object, section: target, when: kind.choice === "only_stages" ? { stage: stages } : { notStage: stages } }], summary: `${name} ${kind.choice === "only_stages" ? "shows only" : "is hidden"} in ${stages.join(", ")}.` };
    case "remove_section":
      return { ops: [{ op: "removeSection", object: layout.object, section: target }], summary: `Removed ${name}.` };
    case "move": {
      const anchor = choice("anchor"), side = choice("side"), mover = choice("mover");
      const moving = layout.sections.find((s) => refKey(s.ref) === mover) ?? section;
      const to = anchor && anchor !== "none" ? layout.sections.findIndex((s) => refKey(s.ref) === anchor) : -1;
      if (to < 0 || !side || sameRef(layout.sections[to].ref, moving.ref)) return null;
      const before = side === "above" ? layout.sections[to].ref : layout.sections[to + 1]?.ref ?? null;
      return { ops: [{ op: "moveSection", object: layout.object, section: moving.ref, before: before && sameRef(before, moving.ref) ? layout.sections[to + 2]?.ref ?? null : before }], summary: `Moved ${moving.title} ${side} ${layout.sections[to].title}.` };
    }
    case "remove_button": {
      const id = choice("button");
      return id ? { ops: [{ op: "removeAction", object: layout.object, section: target, action: id }], summary: `${name} no longer offers ${section.actions.find((a) => a.id === id)?.label}.` } : null;
    }
    case "add_button": {
      const runs = choice("addable");
      const panel = section.addable.find((a) => a.runs === runs)?.panel;
      return runs ? { ops: [{ op: "addAction", object: layout.object, section: target, runs: runs as ActionId, ...(panel ? { panel } : {}) }], summary: `${name} offers ${runs.split(".")[1]}.` } : null;
    }
  }
  return null;
}

const OPS_TOOL = "page_edits";
const opsSchema = (object: string) => ({
  type: "object",
  properties: {
    ops: {
      type: "array",
      description: "Layout edits, applied in order. Use only ops, section refs, action ids and component names listed in the layout.",
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["addPage", "removePage", "moveSection", "setCollapsed", ...(object === "deal" ? ["setWhen"] : []), "renameSection", "removeSection", "addSection", "setProps", "setQuery", "moveAction", "setActionLabel", "removeAction", "addAction", "setActionCondition", "wrapSections", "unwrap", "moveIntoContainer", "setContainerProps", "setPageStyle"] },
          slug: { type: "string" }, icon: { type: "string" }, object: { type: "string" },
          section: { type: "object", properties: { component: { type: "string" }, nth: { type: "number" } }, description: "The section the op is about, as its ref in the layout." },
          before: { description: "moveSection/addSection: the ref of the section it goes before, or null for the end. moveAction: the action id it goes before, or null." },
          sections: { type: "array", items: { type: "object", properties: { component: { type: "string" }, nth: { type: "number" } }, required: ["component"] } },
          kind: { type: "string", enum: ["stack", "columns", "tabs", "card"] },
          id: { type: "string" },
          container: { type: "string" },
          collapsed: { type: "boolean" },
          ...(object === "deal" ? { when: { description: "setWhen: {stage:[...]} to show only in those stages, {notStage:[...]} to hide in them, or null for every stage. Stages: in, case, close." } } : {}),
          title: { type: "string", description: "renameSection/addSection: the section's title." },
          component: { type: "string", description: "addSection: one of the layout's addable components." },
          style: z.toJSONSchema(pageStyle()),
          props: { type: "object", description: "Container props for wrapSections/setContainerProps, or record block settings for addSection/setProps. Use the schema and available fields and relationships." },
          query: { type: "object", description: "addSection/setQuery: declarative data query; object, filter (ListFilter[]), sort {field,dir}, columns for table/list, limit 1–200; aggregate {fn:count} or {fn:sum|avg,field} for metric/chart; chart groupBy {field,bucket?:day|week|month|quarter|year}. Filter values may be {record:id} or {record:fieldId}." },
          action: { type: "string", description: "The action's id, for action ops." },
          label: { type: "string", description: "setActionLabel/addAction: the button's label." },
          runs: { type: "string", description: "addAction: one of the section's addable action ids." },
          shows: { type: ["string", "null"] },
          enabled: { type: ["string", "null"] },
        },
        required: ["op"],
      },
    },
    edits: {
      type: "array",
      description: "Text edits to customization.md for what layout ops can't do: a setting's Default in the Settings table, a table row, a check's rule, a prompt's wording. `find` is exact text from the customization that occurs once (include enough of the line to be unique); `replace` is what it becomes.",
      items: { type: "object", properties: { find: { type: "string" }, replace: { type: "string" } }, required: ["find", "replace"] },
    },
    summary: { type: "string", description: "One short sentence for the person: what changed (name settings and their new values), or why nothing could." },
  },
  required: ["ops", "edits", "summary"],
});

/** What Canon draws itself on a deal page, whatever the recipe says. */
const FIXED = "Every section of the deal page is the customization's, the header (section=header: the deal's name, Archive and Restore), Products, Credit splits and the apps panel included. Some components draw parts a section's heading picks with show=\"…\": the layout lists them as a section's `parts`, and `show` is what it draws now (absent means all). To hide or bring back a part, edit that heading's show= to list the parts to keep (add show= if the heading has none); never remove a part by removing the section. Inside a section, the controls a component draws itself (search boxes, filters, select/clear buttons, counts) aren't in the customization; only its actions and parts are.";

function lunaPrompt(layout: Layout, target: SectionRef | null, request: string, markdown: string, kept: boolean, pointed: string | null, methods: ReturnType<typeof recordActionMethods> = []) {
  const page = pageOf(parseRecipe(markdown).recipe, layout.object);
  return [
    `You change a CRM ${layout.object} page by editing its customization.md, the file that defines what the page shows and how it works. Two kinds of change:`,
    `1. Layout \`ops\`, for where things sit: sections (by ref {component, nth}), their titles,${layout.object === "deal" ? " the stages they show in (`when`)," : ""} whether they start folded, their buttons (by action id).`,
    "2. Text `edits`, for what a section draws and how things work: a section heading's show= parts; else prefer changing a setting's Default in the `## Settings` table (respect its Limits); else a table row, a check's rule, or a button's `shows:`/`enabled:` condition." + (kept ? " This customization's prompts and ```logic lines run from its own TypeScript bundle, so never edit prompt prose or logic lines: express the change through settings and tables." : " You may also edit a prompt's prose."),
    'Data blocks: table, list, metric and chart are read-only sections; form, board and detail are write-capable sections on every record page. addSection takes query; setQuery replaces an existing data section query. Example on account: {op:"addSection",component:"table",title:"Open deals",before:null,query:{object:"deal",filter:[{field:"companyId",op:"eq",value:{record:"id"}},{field:"isClosed",op:"eq",value:false}],columns:["recordTitle","amount"],limit:10}}. Metric query uses aggregate:{fn:"count"} instead of columns. Chart also needs groupBy:{field:"stage"}. Form query uses fields and defaults (values may be {record:"id"}); submit uses kernel.createRecord or kernel.logActivity. Board uses columns and groupBy:{field:"stage"}; detail uses columns and limit:1, optionally record:"companyId". Both edit through kernel.editField. Every write must be offered in actions. Example "let me add a deal from this account": addSection form query:{object:"deal",fields:["name","closeDate","stage"],defaults:{companyId:{record:"id"}}}. Never invent writes.',
    "Standalone pages use addPage {slug,title,icon?}, then addSection with object:slug. removePage {slug} removes one. Slugs must be lowercase kebab, distinct from dashboard routes. Only table/list/metric/chart/form/board are allowed; never use record references. Declare workspace.pages. On standalone pages add a metric with object: the current slug.",
    'Built-in sections with asQuery can become table, list, metric or chart data sections. Use their asQuery, retaining from, filters and record references. from:"companyDeals" is a read-only relation allowed only on the account page with object:"deal"; it reads the same deals as the built-in Deals section, including CRM mirrors. Filters, sorting, columns, limits and aggregates then apply to those rows. Table/list keep columns; metric/chart replace columns with aggregate:{fn:"count"}; chart also needs groupBy:{field:"stage"} for deals or a suitable picklist. "Make this into X" replaces the section using removeSection and addSection at the same position (before the next section); "add/also show X" adds beside it. This is supported even though Canon draws the original component. If replacing a section with actions, explain in the summary which buttons go away, that a form block can bring record creation back, and that Undo restores the original. Without asQuery, do not invent a query or promise to change a built-in display.',
    "Tree ops: wrapSections {sections:[refs], kind:columns|tabs|card, id:uniqueName, props:{widths?:[2,1], labels?:[one label per tab], title?:card title}} groups siblings; unwrap {container:id} removes a container; moveIntoContainer {section,container,before:ref|null} moves a leaf; setContainerProps {container,props} changes props. Columns need 2–3 children. Tabs need labels. Cards need a title. Existing moveSection moves within its container.",
    PAGE_STYLE_GUIDE,
    "Return the fewest changes that do what the person asked. Never invent settings, components, actions or data the customization doesn't have. If the request can't be done in this customization, return nothing and say why in the summary.",
    "For record-page references use highlights, path, quickLinks, relatedList, fieldSection, relatedRecord, actionBar and richText for the matching regions. Use activity for a composer and filtered timeline, with group upcomingOverdue for Salesforce-style layouts and email drafts on contacts only. Configure these blocks with props in addSection or setProps.",
    methods.length
      ? `highlights and actionBar props.actions list record buttons in order: kernel actions, or these methods of the ${layout.object} by id. To pin, reorder or hide one, setProps the block's actions. Never invent a method id. Methods: ${JSON.stringify(methods)}`
      : "",
    layout.object === "deal" ? FIXED : "The layout lists the sections and actions this page can customize. Controls drawn inside a component are not recipe actions.",
    pointed ? `The person pointed at ${pointed}.` : "",
    target ? `That is inside the section with ref ${JSON.stringify(target)}. "this", "it" or an unnamed subject means what they pointed at: a button is that action; the section's title means the section, so a request that only gives new words ("change to X", "call it X") renames it; "title", "heading" or "section" in the request always means the section's title, even when they pointed at a field or control inside it, so "change title to X" renames the section; a part is that part of the section's show=. Pointing is only a hint at where: judge by what the request asks for. A request about how the section works (how many, how long, which, when) is a customization change wherever they pointed. Only when the request changes the wording, look or presence of "a control or text the section's component draws" itself, return nothing and say plainly that Canon draws it and it can't change here yet; never rename or change the section in its place.` : "What they pointed at is outside every customization section, so it's one of the parts the customization doesn't control unless the request names a section. Never apply the request to some other section as a guess: if it is about what they pointed at, return nothing and say plainly that Canon draws that part and it can't change here yet.",
    ...(layout.object === "deal" ? ["Stages: in = Get in, case = Build the case, close = Close."] : []),
    `Instruction: ${request}`,
    `Layout: ${JSON.stringify({ tree: layout.tree, sections: layout.sections.map((s, i) => ({ ref: s.ref, title: s.title, when: s.when, collapsed: s.collapsed, ...(s.asQuery ? { asQuery: s.asQuery } : {}), ...(s.props ? { props: s.props } : {}), ...(PARTS[s.component] ? { parts: PARTS[s.component], show: page[i]?.show ?? PARTS[s.component] } : {}), actions: s.actions.map((a) => ({ id: a.id, label: a.label, ...(a.panel ? { panel: a.panel } : {}) })), addableActions: s.addable })), addableComponents: layout.addable })}`,
    `customization.md:\n<<<\n${markdown}\n>>>`,
  ].join("\n\n");
}

function asOps(raw: unknown, object: string): LayoutOp[] {
  const items = (raw as { ops?: unknown })?.ops;
  if (!Array.isArray(items)) return [];
  return items.flatMap((o) => (o && typeof o === "object" && typeof (o as { op?: unknown }).op === "string" ? [{ object, ...(o as object) } as LayoutOp] : []))
    .map((o) => ("component" in o && o.op === "addSection" && !componentsOf(pageKind(o.object)).includes(o.component) ? { ...o, component: "fields" as PageComponent } : o));
}

export const edit = action({
  args: {
    object: pageObject,
    recipeId: v.string(),
    markdown: v.string(),
    request: v.string(),
    images: imageReferences,
    target: v.optional(v.object({ component: v.string(), nth: v.optional(v.number()) })),
    pointed: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<Result> => {
    const started = Date.now();
    const caller: ActionCaller | null = await ctx.runQuery(internal.records.callerContext, {});
    if (!caller) throw new ConvexError("Not authenticated");
    const { images: attachedImages, ...editArgs } = args;
    const images = checkedImages(attachedImages);
    const request = args.request.trim().slice(0, 1_000) || (images.length ? DEFAULT_IMAGE_REQUEST : "");
    const trace = { route: "", by: "" };
    // The model can echo image inputs in the result or error. Image turns bypass the edit audit.
    if (images.length) return runEdit(ctx, caller, editArgs, request, started, trace, images);
    const log = (outcome: "changed" | "unchanged" | "refused" | "error", summary: string, refusedBy?: string) =>
      ctx.runMutation(internal.pageEditAttempts.record, {
        orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, recipeId: args.recipeId, request,
        ...(args.pointed ? { pointed: args.pointed } : {}), ...(args.target ? { target: args.target } : {}),
        outcome, ...(refusedBy ? { refusedBy } : {}), by: trace.by, route: trace.route, summary, ms: Date.now() - started,
      }).catch((e) => console.error("pageEditAttempts.record failed", e));
    try {
      const r = await runEdit(ctx, caller, editArgs, request, started, trace, images);
      await log(r.refusedBy ? "refused" : r.markdown === args.markdown ? "unchanged" : "changed", r.summary, r.refusedBy);
      if (r.refusedBy) console.warn(`pageCustomize.edit refused (${r.refusedBy}): ${JSON.stringify(request)} | ${trace.route}`);
      return r;
    } catch (e) {
      const message = e instanceof ConvexError ? String(e.data) : e instanceof Error ? e.message : String(e);
      console.error(`pageCustomize.edit failed: ${JSON.stringify(request)} | ${trace.route} | ${message}`);
      await log("error", message.slice(0, 1_000));
      throw e;
    }
  },
});

async function runEdit(
  ctx: ActionCtx, caller: ActionCaller,
  args: { object?: string; recipeId: string; markdown: string; target?: { component: string; nth?: number }; pointed?: string },
  request: string, started: number, trace: { route: string; by: string }, images: string[],
): Promise<Result> {
  const object = args.object ?? "deal";
  const layout = describeLayout(args.markdown, object);
  if ("error" in layout) throw new ConvexError(layout.error);
  const target = args.target as SectionRef | undefined;
  const done = (text: string, summary: string, by: string, kind: Result["kind"]): Result => { trace.by = by; return { markdown: text, summary, by, ms: Date.now() - started, route: trace.route, diff: short(lineDiff(args.markdown, text).text), kind }; };
  const refuse = (summary: string, by: string, refusedBy: string): Result => ({ ...done(args.markdown, `Couldn't make that change: ${summary}`, by, "layout"), refusedBy });

  if (recipeAgentStandIn()) {
    const section = target && layout.sections.find((s) => sameRef(s.ref, target));
    const view = builtInDataView(layout, target, request);
    let ops: LayoutOp[] = standInReferenceLayout(layout, request) ?? standInColumns(layout, target, request);
    if (section && /^(?:fold|collapse)\b/i.test(request)) ops = [{ op: "setCollapsed", object, section: section.ref, collapsed: true }];
    else if (section && /^move (?:this|it) to the top[.!]?$/i.test(request)) ops = [{ op: "moveSection", object, section: section.ref, before: layout.sections[0]?.ref ?? null }];
    const checked = check(args.markdown, ops);
    trace.route = "local stand-in; ";
    const summary = checked.errors.length ? checked.errors.join("; ") : ops.length ? view?.summary ?? "Updated the section. (Local stand-in model.)" : "Local stand-in supports folding a section or moving it to the top.";
    return done(checked.errors.length ? args.markdown : checked.text, summary + standInImageNote(images.length), STAND_IN_MODEL, "layout");
  }

  const key = integrationEnabled("jev") ? process.env.JEV_API_KEY : undefined;
  if (key && target && !images.length) {
    const t = Date.now();
    const routed = await jevRoute(key, layout, target, request, args.pointed ?? "").catch((e) => { trace.route += `jev failed (${e instanceof Error ? e.message.slice(0, 80) : e}); `; return null; });
    trace.route += `jev ${Date.now() - t}ms${routed ? "" : " → model"}; `;
    if (routed?.refused) return refuse(routed.summary, "Jev", "jev:drawn");
    if (routed) {
      const { ok, errors, text } = check(args.markdown, routed.ops);
      if (ok.length && !errors.length) return done(text, routed.summary, "Jev", "layout");
      trace.route += `jev ops refused (${errors.join("; ")}); `;
    }
  }

  const llm = await resolveLlm(ctx, caller.userId as Id<"users">);
  if (!llm) throw new ConvexError("Connect ChatGPT in Integrations: changes that need words run on your own ChatGPT plan.");
  const model = customizeModel(llm, DEFAULT_MODELS);
  const kept = await keptBundle(ctx, args.recipeId);
  const methods = layout.addable.includes("highlights") || layout.addable.includes("actionBar") || layout.sections.some((s) => s.ref.component === "highlights" || s.ref.component === "actionBar")
    ? recordActionMethods(await ctx.runQuery(api.objects.describe, { object }).catch(() => null) as WorkflowObject | null ?? undefined)
    : [];
  let prompt = lunaPrompt(layout, target ?? null, request, args.markdown, kept, args.pointed?.slice(0, 300) ?? null, methods);
  if (images.length) prompt += `\n\n${IMAGE_REFERENCE_INSTRUCTIONS}`;
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = Date.now();
    const raw = await callCustomizeModel(prompt, OPS_TOOL, opsSchema(object), llm, images);
    trace.route += `${model} ${Date.now() - t}ms; `;
    const summary = String((raw as { summary?: unknown })?.summary ?? "");
    const laid = check(args.markdown, asOps(raw, object));
    const edits = Array.isArray((raw as { edits?: unknown })?.edits) ? ((raw as { edits: TextEdit[] }).edits).filter((e) => typeof e?.find === "string" && typeof e?.replace === "string") : [];
    const patched = patch(laid.text, edits, kept);
    const errors = [...laid.errors, ...patched.errors];
    // Pointed at a control the component draws and asked to rename "this": that's the control, not the section. A
    // request that says title, heading or section, or names the section, still renames the section.
    if (target && laid.ok.some((o) => o.op === "renameSection" && sameRef(o.section, target))) {
      const titled = layout.sections.find((s) => sameRef(s.ref, target))?.title ?? "";
      const what = refuseSectionRename(request, args.pointed, titled);
      if (what !== null) {
        trace.route += `renamed the section, but they pointed at ${JSON.stringify(what.slice(0, 60))}; `;
        return refuse(`Canon draws ${what ? `"${what}"` : "that"} itself, so it can't change here yet. To rename the section, point at its title or say "section".`, model, "guard:drawnRename");
      }
    }
    last = `${summary ? `${summary} ` : ""}${errors.length ? `Refused: ${errors.join("; ")}` : ""}`.trim();
    if (!errors.length) {
      if (patched.text === args.markdown) return refuse(summary || "Nothing to change.", model, "model");
      return done(patched.text, summary || "Done.", model, edits.length ? "behavior" : "layout");
    }
    trace.route += `refused (${errors.join("; ").slice(0, 200)}); `;
    prompt += `\n\nYour last answer was refused: ${errors.join("; ")}. Answer again.`;
  }
  return refuse(last.slice(0, 400), model, "ops");
}

/**
 * Save the draft to the viewer's personal layer by default. An explicit workspace save uses the decider and eval
 * gates below. A workspace recipe saves a new revision on the revision the draft was
 * made from (`baseRevision`), so a teammate's save in between is refused, never overwritten. A first-party recipe
 * can't be edited in place: it is customized into a workspace copy (or the copy a blocked save already made, `into`),
 * the draft goes into the copy with the copy's id, title and author, and the copy is switched on for the selected page
 * only once its save went through. Saving runs the recipe's evals.
 */
export const save = action({
  args: {
    object: pageObject,
    scope: v.optional(v.union(v.literal("personal"), v.literal("workspace"))), layerRevision: v.optional(v.number()), baseMarkdown: v.optional(v.string()),
    recipeId: v.string(), markdown: v.string(), baseRevision: v.optional(v.number()), into: v.optional(v.string()),
    note: v.optional(v.string()), acceptFailingEvals: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ recipeId: string; revision: number; copied: boolean; blocked: boolean; failing: string[]; evalsNotRun: string | null }> => {
    const object = args.object ?? "deal";
    if (args.scope !== "workspace") {
      const out = await ctx.runMutation(api.workspaceRecipes.savePersonal, { object, recipeId: args.recipeId, markdown: args.markdown,
        layerRevision: args.layerRevision ?? 0, baseMarkdown: args.baseMarkdown ?? (await ctx.runQuery(api.workspaceRecipes.markdown, { recipeId: args.recipeId }))!.markdown });
      return { recipeId: args.recipeId, revision: out.revision, copied: false, blocked: false, failing: [], evalsNotRun: null };
    }
    const summary = args.note?.trim();
    const note = summary?.startsWith("Promoted from ") ? summary : `Pencil: ${summary || `Customized on the ${object} page`}`;
    if (isWorkspaceId(args.recipeId)) {
      if (args.baseRevision === undefined) throw new ConvexError("Saving a workspace customization needs the revision the draft was made from.");
      const out = await ctx.runAction(api.workspaceRecipes.save, { recipeId: args.recipeId, markdown: args.markdown, baseRevision: args.baseRevision, note, acceptFailingEvals: args.acceptFailingEvals });
      return { recipeId: args.recipeId, revision: out.revision, copied: false, blocked: out.blocked, failing: out.evals.filter((e) => !e.ok).map((e) => e.name), evalsNotRun: out.evalsNotRun };
    }
    if (args.into !== undefined && !isWorkspaceId(args.into)) throw new ConvexError(`${args.into} isn't a workspace copy.`);
    const recipeId = args.into ?? (await ctx.runAction(api.workspaceRecipes.customize, { recipeId: args.recipeId })).recipeId;
    const copy = await ctx.runQuery(api.workspaceRecipes.markdown, { recipeId });
    if (!copy) throw new ConvexError("Not authenticated");
    // The draft keeps everything but who it is: the copy's id, title and author.
    const frontmatterEnd = (t: string) => t.split("\n").indexOf("---", 1);
    const head = (t: string) => Object.fromEntries(t.split("\n").slice(1, frontmatterEnd(t)).flatMap((l) => { const m = /^(id|title|author):/.exec(l); return m ? [[m[1], l]] : []; }));
    const theirs = head(copy.markdown);
    const end = frontmatterEnd(args.markdown);
    const markdown = args.markdown.split("\n").map((l, i) => { const m = i > 0 && i < end ? /^(id|title|author):/.exec(l) : null; return m && theirs[m[1]] ? theirs[m[1]] : l; }).join("\n");
    const base = await ctx.runQuery(internal.workspaceRecipes.editBase, { recipeId });
    const out = await ctx.runAction(api.workspaceRecipes.save, { recipeId, markdown, baseRevision: base.revision, note, acceptFailingEvals: args.acceptFailingEvals });
    if (!out.blocked) {
      if (targetFor(object).point === "workspace.pages") await ctx.runMutation(internal.recipes.activateWorkspacePageCopy, { recipeId, sourceId: args.recipeId, slug: object });
      else await ctx.runMutation(api.recipes.enableContribution, { point: `${object}.page`, recipeId, key: "page" });
    }
    return { recipeId, revision: out.revision, copied: true, blocked: out.blocked, failing: out.evals.filter((e) => !e.ok).map((e) => e.name), evalsNotRun: out.evalsNotRun };
  },
});


/**
 * A change to a module's page, asked for in words (docs/module-page-versions.md). It answers with the pencil's own
 * edits, already tried on the person's page as they have it, and stores nothing: they see it first, then save.
 */
export const modulePage = action({
  args: { module: v.string(), page: v.string(), text: v.string(), request: v.string(), part: v.optional(v.string()), images: imageReferences },
  handler: async (ctx, args): Promise<{ edits: PartEdit[]; summary: string; by: string; ms: number }> => {
    const start = Date.now(), images = checkedImages(args.images);
    const request = args.request.trim() || (images.length ? DEFAULT_IMAGE_REQUEST : "");
    if (!request || request.length > REQUEST_MAX) throw new ConvexError(`Describe the change in 1–${REQUEST_MAX} characters.`);
    const base = await ctx.runQuery(internal.modulePages.askBase, { module: args.module, page: args.page, text: args.text });
    if (!base) throw new ConvexError("This page isn't on for you.");
    const pointed = base.says.parts.find((p) => p.id === args.part)?.id ?? null;
    const done = (edits: PartEdit[], summary: string, by: string) => ({ edits, summary, by, ms: Date.now() - start });
    if (recipeAgentStandIn()) {
      const { edits, summary } = standInEdits(base.says.parts, request, pointed), tried = editAll(base.body, base.lines, base.offered, edits);
      return "error" in tried ? done([], tried.error, STAND_IN_MODEL) : done(edits, summary + standInImageNote(images.length), STAND_IN_MODEL);
    }
    const llm = await resolveLlm(ctx, base.userId);
    if (!llm) connectRequired("chatgpt", "/dashboard/integrations/chatgpt", NO_PLAN);
    const by = customizeModel(llm, DEFAULT_MODELS);
    let prompt = pagePrompt(base.says, request, pointed);
    if (images.length) prompt += `\n\n${PAGE_IMAGE_INSTRUCTIONS}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { edits, problems, summary } = readEdits(await callCustomizeModel(prompt, PAGE_EDITS_TOOL, PAGE_EDITS_SCHEMA, llm, images));
      const tried = editAll(base.body, base.lines, base.offered, edits);
      if (!problems.length && !("error" in tried)) return done(edits, summary || (edits.length ? "Done." : "Nothing to change."), by);
      const wrong = problems[0] ?? ("error" in tried ? tried.error : "");
      prompt += `\n\nYour last answer was refused: ${wrong} ${"error" in tried ? JSON.stringify(tried.edit) : ""}. Answer again.`;
    }
    return done([], "That change couldn't be made here. Say it another way, or click the part to change it yourself.", by);
  },
});

export const promote = action({ args: promotionArgs, handler: runPromotion });

async function visibleWorkflowObjects(ctx: ActionCtx): Promise<WorkflowObject[]> {
  const catalog = await ctx.runQuery(api.dataModel.objects, {});
  const defs = await Promise.all((catalog ?? []).filter((object) => !object.archived)
    .map((object) => ctx.runQuery(api.objects.describe, { object: object.apiName })));
  return defs.flatMap((def) => def?.readable ? [def as unknown as WorkflowObject] : []);
}

async function workflowPagesForRecord(ctx: ActionCtx, pages: WorkflowPage[], dealId?: Id<"canonEntities">): Promise<WorkflowPage[]> {
  const deal = pages.find((page) => page.target === "deal");
  if (!dealId || !deal?.dealPlay?.available) return pages;
  const record = await ctx.runQuery(api.objects.get, { streamId: dealId });
  const active = record?.object === "deal" && record.lifecycle.status === "active";
  const stage = active ? (await ctx.runAction(api.dealPlays.get, { streamId: dealId }).catch(() => null))?.stage : undefined;
  return pages.map((page) => page === deal ? { ...page, dealPlay: stage ? { available: true, stage } :
    { available: false, reason: "The deal play is unavailable on this record." } } : page);
}

export const suggest = action({
  args: {
    scope: v.union(
      v.object({ target: v.union(v.string(), v.null()) }),
      v.object({ target: v.string(), sectionId: v.string() }),
    ),
    dealId: v.optional(v.id("canonEntities")),
  },
  returns: v.object({ suggestions: v.array(v.string()) }),
  handler: async (ctx, { scope, dealId }): Promise<{ suggestions: string[] }> => {
    const { userId, pages } = await ctx.runQuery(internal.workspaceRecipes.workflowBases, {});
    const standIn = recipeAgentStandIn();
    const llm = standIn ? null : await resolveLlm(ctx, userId, { refresh: false });
    if (!standIn && !llm) connectRequired("chatgpt", "/dashboard/integrations/chatgpt", NO_PLAN);
    if (scope.target !== null && !pages.some((page) => page.target === scope.target)) return { suggestions: [] };

    const [availablePages, objects] = await Promise.all([
      workflowPagesForRecord(ctx, pages, scope.target === "deal" ? dealId : undefined), visibleWorkflowObjects(ctx),
    ]);
    const input = customizationSuggestionContext({ pages: availablePages, objects }, scope);
    if (!input.pages.length || ("sectionId" in scope && !input.selected)) return { suggestions: [] };
    if (!llm) return { suggestions: standInSuggestions(input) };

    const raw = await forcedToolCall(suggestionPrompt(input.context, scope), SUGGESTION_TOOL, SUGGESTION_SCHEMA, llm.model ?? DEFAULT_MODELS[llm.provider], {
      ...llm,
      chatgptReasoningEffort: "low",
      chatgptSignal: AbortSignal.timeout(8_000),
    });
    return { suggestions: readSuggestions(raw) };
  },
});

export const workflow = action({
  args: { request: v.string(), dealId: v.optional(v.id("canonEntities")), images: imageReferences, currentTarget: v.optional(v.string()) },
  handler: async (ctx, args): Promise<WorkflowProposal & { model: string; ms: number }> => {
    const start = Date.now();
    const bases = await ctx.runQuery(internal.workspaceRecipes.workflowBases, {});
    const images = checkedImages(args.images);
    const request = args.request.trim() || (images.length ? DEFAULT_IMAGE_REQUEST : "");
    if (!request || request.length > REQUEST_MAX) throw new ConvexError(`Describe your workflow in 1–${REQUEST_MAX} characters.`);
    const standIn = recipeAgentStandIn();
    const llm = standIn ? null : await resolveLlm(ctx, bases.userId);
    if (!standIn && !llm) connectRequired("chatgpt", "/dashboard/integrations/chatgpt", NO_PLAN);
    const [pages, objects] = await Promise.all([workflowPagesForRecord(ctx, bases.pages, args.dealId), visibleWorkflowObjects(ctx)]);
    const currentTarget = pages.find((page) => page.target === args.currentTarget)?.target;
    const input = { pages, objects, request, ...(images.length ? { imageReference: { currentTarget } } : {}) };
    const meter = turnMeter(PROPOSAL_BUDGET, start);
    const proposal = await proposeWorkflow(input, {
      skill: CANON_LAYOUT_SKILL, charge: (prompt) => meter.charge(prompt),
      call: (prompt) => llm ? callCustomizeModel(prompt, WORKFLOW_TOOL, { ...WORKFLOW_SCHEMA, properties: { ...WORKFLOW_SCHEMA.properties, ops: { type: "object", additionalProperties: opsSchema("deal").properties.ops } } }, llm, images) : Promise.resolve(standInWorkflow(input)),
    });
    const summary = proposal.summary + (standIn ? standInImageNote(images.length) : "");
    return { ...proposal, summary, model: llm ? `${llm.provider}:${customizeModel(llm, DEFAULT_MODELS)}` : STAND_IN_MODEL, ms: Date.now() - start };
  },
});
