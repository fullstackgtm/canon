/**
 * Who a pencil request changes things for, in three tiers (docs/object-contract.md):
 *
 * - `page`: this page, only you. The pencil's own personal layout edits (pageCustomize.edit and .workflow).
 * - `record`: this record. A record method (setRole, findEmail, logActivity…) that Ask Canon runs with canon_call,
 *   which admits the method and the record again and holds a dangerous call for approval.
 * - `workspace`: everyone. Shared pages, navigation, new fields and automations, which Ask Canon proposes and an admin
 *   approves.
 *
 * Pure, so the composer and its test read one rule. A suggestion never locks a tier in: the person can always pick
 * another tier or narrow back to the page.
 */

export type ScopeTier = "page" | "record" | "workspace";
export const SCOPE_TIERS: readonly ScopeTier[] = ["page", "record", "workspace"];

/** The record a page shows, as the pencil names it. */
export type ScopeRecord = { object: string; id: string; title?: string; label?: string };

// Requests that only make sense across the workspace: rules that fire on their own, the data model, shared pages and nav.
const WORKSPACE: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:when(?:ever)?|each time|every time|any time)\s+(?:a|an|the|any|one|someone|somebody)?\s*(?:new\s+)?(?:deal|account|compan(?:y|ies)|contact|person|people|lead|opportunit(?:y|ies)|record|task|stage)s?\b/i, "Runs on its own when records change: an automation for the workspace"],
  // "a"/"an"/"new" only: "make the rule section bigger" is a layout edit.
  [/\b(?:add|create|make|set up|build)\s+(?:a|an)\s+(?:new\s+)?(?:\w+\s+)?(?:automation|workflow rule|rule)s?\b|\bnew (?:automation|rule)s?\b/i, "Automations are shared by the workspace"],
  // Not "add the industry field": showing a field that exists is a layout edit.
  [/\b(?:create|make|add)\s+(?:a|an)\s+new\s+(?:custom\s+)?(?:\w+\s+)?(?:field|picklist|property)\b|\b(?:create|make)\s+(?:a|an)\s+(?:custom\s+)?(?:\w+\s+)?(?:field|picklist|property)\b|\bnew (?:custom )?(?:field|picklist|property)\b/i, "Fields belong to the workspace's data model"],
  [/\b(?:for|to) (?:everyone|everybody|the (?:whole )?(?:team|workspace|org(?:anization)?)|all (?:reps|users|members))\b/i, "Asked for everyone"],
  [/\b(?:workspace|shared|team)(?:'s)?\s+(?:nav(?:igation)?|sidebar|menu|page)s?\b|\b(?:nav(?:igation)?|sidebar)\b.*\b(?:everyone|workspace)\b/i, "Shared pages and navigation are workspace-wide"],
  [/\bevery (?:deal|account|contact|lead|record)s?\b.*\b(?:should|must|always|automatically)\b|\bautomatically\b/i, "Applies to every record automatically"],
];

// Requests that do something to the record on screen rather than change how the page looks.
const RECORD: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:set|mark|make|add)\b.+\bas (?:the |a |an |our )?(?:champion|economic buyer|decision maker|blocker|influencer|evaluator|coach|user|signer|approver|role)\b/i, "Sets a person's role on this record"],
  [/\b(?:remove|drop|take)\b.+\b(?:from|off) (?:the |this )?(?:deal|committee|opportunity|account)\b/i, "Changes who is on this record"],
  [/\bfind (?:(?:the|their|his|her|a|an) )?(?:work )?(?:email|e-mail|phone|mobile|number)s?\b/i, "Looks up contact details for this record"],
  [/\bfind (?:more )?(?:people|contacts|buyers|stakeholders)\b/i, "Finds people for this record"],
  [/\blog (?:a |an |the )?(?:call|note|meeting|email|task|activity)\b/i, "Logs activity on this record"],
  // Not "merge these two sections": that is the page's layout.
  [/\bmerge\b(?!.*\b(?:sections?|columns?|cards?|panels?|tabs?|blocks?|fields?)\b)/i, "Merges this record"],
  [/\b(?:regenerate|refresh|recompute|rebuild)\s+(?:the\s+|its\s+)?(?:deal\s+)?state\b|\bdeal state\b.*\b(?:again|now)\b/i, "Reworks this deal's state"],
  [/\b(?:archive|restore|convert)\s+(?:this|the)\s+(?:deal|account|contact|lead|record|company|person)\b/i, "Acts on this record"],
];

/**
 * The tier a request most likely means, with why, or null when nothing in it reaches past the page (an ordinary layout
 * edit). A workspace intent wins over a record one: "when a deal closes, set the champion" is a rule, not one record.
 */
export function suggestScopeTier(text: string, hasRecord: boolean): { tier: ScopeTier; reason: string } | null {
  const request = text.replace(/\s+/g, " ").trim();
  if (!request) return null;
  for (const [pattern, reason] of WORKSPACE) if (pattern.test(request)) return { tier: "workspace", reason };
  if (hasRecord) for (const [pattern, reason] of RECORD) if (pattern.test(request)) return { tier: "record", reason };
  return null;
}

/** The chip's words for a tier. */
export function scopeTierLabel(tier: ScopeTier, ctx: { record?: ScopeRecord | null; admin?: boolean }): string {
  if (tier === "page") return "This page · only you";
  if (tier === "record") {
    const name = ctx.record?.title?.trim() || ctx.record?.label || ctx.record?.object;
    return name ? `This record · ${name}` : "This record";
  }
  return ctx.admin ? "Workspace" : "Workspace · needs admin";
}

/** Whether a tier can be picked here: a record tier needs a record on the page. */
export const scopeTierAvailable = (tier: ScopeTier, hasRecord: boolean) => tier !== "record" || hasRecord;

/**
 * The question Ask Canon gets for a record or workspace request: the person's words, after a line saying which record
 * or that the change is for the whole workspace, so the agent picks canon_call on that record or a proposal an admin
 * approves.
 */
export function scopedAskQuestion(tier: Exclude<ScopeTier, "page">, request: string, ctx: { record?: ScopeRecord | null; admin?: boolean }): string {
  const text = request.trim();
  if (tier === "record" && ctx.record) {
    const { object, id, title } = ctx.record;
    const name = title?.trim() ? `"${title.trim()}" ` : "";
    return `On this ${ctx.record.label?.toLowerCase() || object} ${name}(object ${object}, id ${id}), using its methods (canon_describe_object, then canon_call): ${text}`;
  }
  return `For the whole workspace${ctx.admin ? "" : " (I'm not an admin, so propose it for an admin to approve)"}: ${text}`;
}
