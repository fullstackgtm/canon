import type { ServerContext } from "@modelcontextprotocol/server";
/**
 * Canon tools for the hosted MCP endpoint (and the canon CLI, which is an MCP
 * client of it).
 *
 * Every tool runs as the authenticated user through the normal Convex
 * functions, so their role and org checks apply: a connection can do what
 * its user can do in the dashboard, no more (docs/remote-mcp.md). Writes go
 * through the same mutations the pages use, so the ledger, version checks and
 * dedupe apply exactly as they do there.
 */
import type { ConvexHttpClient } from "convex/browser";
import { z } from "zod/v4";
import { api } from "../../../convex/_generated/api.js";
import type { Id } from "../../../convex/_generated/dataModel.js";
import { canonConversationTools } from "./_canonConversationTools.ts";
import { canonLinkedinTools } from "./_canonLinkedinTools.ts";
import { canonSchemaTools } from "./_canonSchemaTools.ts";
import { canonJobTools } from "./_canonJobTools.ts";
import { canonModuleTools } from "./_canonModuleTools.ts";
import { canonRelationTools } from "./_canonRelationTools.ts";
import { canonCreditTools } from "./_canonCreditTools.ts";
import { canonHomeTool } from "./_canonHomeTool.ts";
import { canonReportTools } from "./_canonReportTools.ts";
import { canonCallTool, canonJobTool } from "./_canonCallTool.ts";
import { explainConvexError } from "../../lib/convexErrorText.ts";
import { setRecordLifecycle } from "./_recordLifecycle.ts";
import { ToolArgumentError, allRejected, ran, refusedValue, saved, type Why } from "./_outcome.ts";
import { editParty } from "./_partyEdit.ts";
import { SEARCH_LIMIT_DEFAULT } from "../../../convex/lib/objects/listSpec.ts";
import { namedOnly } from "../../../convex/lib/objects/textSearch.ts";
import { CHANGES_MAX } from "../../../convex/lib/recordChanges.ts";
import { RECORD_EVENTS } from "../../../convex/lib/recordWebhooks.ts";
import { FILTER_OPS, type FilterOp } from "../../../modules/kernel/reportLanguage.ts";
import { MODULE_OBJECT } from "../../../modules/kernel/objects.ts";

export type ToolRisk = "read" | "write" | "dangerous";

type ToolBase = {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  openWorldHint?: boolean;
  riskFor?: (args: Record<string, unknown>) => ToolRisk;
  /** A write with an existing approval policy to enforce regardless of its risk label. */
  requiresApproval?: (args: Record<string, unknown>) => boolean;
  summary?: string;
  actionDescriptions?: Readonly<Record<string, string>>;
  actionRisks?: Readonly<Record<string, ToolRisk>>;
  /** The action an approval key and error text name, for a tool whose action is not an `action` field. */
  actionFor?: (args: Record<string, unknown>) => string;
  outputSchema?: z.ZodRawShape | z.ZodObject;
  run: (convex: Pick<ConvexHttpClient, "query" | "mutation" | "action">, args: Record<string, unknown>, request?: Request, context?: ServerContext) => Promise<unknown>;
};
/** A tool that can write says how to read its answer (_outcome.ts): why it did nothing, or null when it did what it was asked. */
export type CanonTool = ToolBase & ({ risk: "read"; refused?: undefined } | { risk: ToolRisk; refused: (answer: never, args: Record<string, unknown>) => Why });

export function toolRequiresApproval(tool: CanonTool, args: Record<string, unknown>): boolean {
  return (tool.riskFor?.(args) ?? tool.risk) === "dangerous" || tool.requiresApproval?.(args) === true;
}

/** The action a call names: its approval key is `<tool>.<action>`. */
export function actionOf(tool: Pick<CanonTool, "actionFor">, args: Record<string, unknown>): string | undefined {
  return tool.actionFor?.(args) ?? (typeof args.action === "string" ? args.action : undefined);
}

/** What an agent reads when a tool call fails. Grouped tools take { action, args }, so their argument errors name args.<field>. */
export function toolErrorMessage(tool: Pick<CanonTool, "name" | "inputSchema" | "actionFor">, args: Record<string, unknown>, error: unknown): string {
  const explained = explainConvexError(error);
  if (explained.kind === "invalid_argument" && explained.field && "args" in tool.inputSchema) {
    return `${tool.name} ${String(actionOf(tool, args))}: args.${explained.message}`;
  }
  return explained.message;
}

const READ_ACTION = /^(get|read|status|session|thread|view|describe|for_[a-z_]+|list[a-z_]*|history|runs|answers|contact_answers)$/;

/** Preserve lookup misses and successful void writes in both MCP representations. */
export function toolResultValue(tool: Pick<CanonTool, "name" | "risk" | "riskFor">, args: Record<string, unknown>, result: unknown): unknown {
  if (result === null || result === undefined) {
    return (tool.riskFor?.(args) ?? tool.risk) === "read" || (typeof args.action === "string" && READ_ACTION.test(args.action))
      ? { found: false, note: `${tool.name} found nothing for ${JSON.stringify(args)}. Check the ids against a list or find call.` }
      : { ok: true };
  }
  return result;
}

/** What a call came to: its answer as the caller reads it, and why it was refused if it was. */
export type Outcome = { value: unknown; refused: string | null };

/** Shared by /mcp and Ask Canon. */
export function answerOf(tool: CanonTool, args: Record<string, unknown>, answer: unknown): Outcome {
  const why = (tool.riskFor?.(args) ?? tool.risk) === "read" ? null : tool.refused?.(answer as never, args) ?? null;
  return why === null ? { value: toolResultValue(tool, args, answer), refused: null } : { value: refusedValue(answer, why), refused: why };
}

export function toolResultText(tool: Pick<CanonTool, "name" | "risk" | "riskFor">, args: Record<string, unknown>, result: unknown): string {
  return JSON.stringify(toolResultValue(tool, args, result));
}

export function structuredResult(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : { result: value ?? null };
}

const AGENT_SOURCES = ["agent_run", "enrichment", "call", "pipeline"] as const;
const DEAL_FIELDS = ["name", "amount", "currency", "closeDate", "stage", "forecastCategory", "probability", "isClosed", "isWon", "crmOwnerId", "dealType", "nextStep", "lossReason"] as const;

const ENTITY_TYPES = ["opportunity", "account", "contact"] as const;
/** Objects with list views (convex/objects.ts `list`). Accounts and contacts list from the register. */
const LISTED_OBJECTS = ["account", "contact", "deal", "lead", "task", "note", "call", "meeting", "offering", "product", "lineItem"] as const;
/** Objects created, deleted and restored by stream id (convex/lib/objects/write.ts LEDGER_OBJECTS). */
const LEDGER_OBJECTS = ["lead", "task", "note", "call", "meeting", "offering", "product", "lineItem"] as const;
/** An org's own object (CP7d): `custom_<slug>`, defined in Recipes, Data model; the workspace's registry says whether it exists. */
const CUSTOM_OBJECT = z.string().regex(/^custom_[a-z][a-z0-9_]{0,39}$/).describe("A custom object's id, custom_<slug> (canon_describe_object lists its fields)");
const listedObject = z.union([z.enum(LISTED_OBJECTS), CUSTOM_OBJECT]);
/** A module's collection as an object (modules/kernel/objects.ts): described, listed, read by id, and called with canon_call. */
const describedObject = z.union([z.enum(LISTED_OBJECTS), CUSTOM_OBJECT, z.string().regex(MODULE_OBJECT).describe("A module's collection, module.<slug>.<collection> (canon_module describe names each)")]);
const isModuleObject = (object: unknown): object is string => typeof object === "string" && MODULE_OBJECT.test(object);
const ledgerObject = z.union([z.enum(LEDGER_OBJECTS), CUSTOM_OBJECT]);
const fieldValues = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string()), z.array(z.object({ userId: z.string(), percentage: z.number(), kind: z.enum(["revenue", "overlay"]) }).strict()).max(100)]))
  .describe("Field values keyed by field apiName (see canon_describe_object)");
const filterScalar = z.union([z.string(), z.number(), z.boolean()]);
const newKey = () => globalThis.crypto.randomUUID();

const factSchema = z.object({
  entityType: z.enum(ENTITY_TYPES).optional().describe("What the fact is about (default opportunity, i.e. a deal)"),
  dealId: z.string().optional().describe("Deal: Canon deal id (from canon_list_deals)"),
  accountId: z.string().optional().describe("Account: a synced CRM account row id"),
  contactId: z.string().optional().describe("Contact: a synced CRM contact row id"),
  crmProvider: z.enum(["salesforce", "hubspot"]).optional(),
  crmId: z.string().optional().describe("CRM record id of the deal, account or contact, with crmProvider"),
  entityId: z.string().optional().describe("Account/contact: Canon entity id (from canon_find_entity)"),
  recordId: z.string().optional().describe("Account/contact: record-service (TAM) id of a promoted row"),
  domain: z.string().optional().describe("Account: website domain of a company already in Canon"),
  email: z.string().optional().describe("Contact: email of a person already in Canon"),
  attribute: z.string().min(1).max(80).describe(
    `Deals: ${DEAL_FIELDS.join(", ")}. Accounts: name, domain, industry, employees, annualRevenue, country, linkedinUrl, ownerId, or custom.<slug>. ` +
    "Contacts: fullName, title, email, phone, linkedinUrl, ownerId, or custom.<slug>.",
  ),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  evidence: z.string().max(4000).optional().describe("Quote, call segment or URL that supports the value"),
  confidence: z.number().min(0).max(1).optional(),
  validFrom: z.number().int().optional().describe("When the value became true (ms since epoch)"),
}).strict();

function compactDeal(d: Record<string, unknown>) {
  const keep = ["_id", "name", "companyId", "amount", "currency", "stage", "closeDate", "forecastCategory", "probability", "isClosed", "isWon", "crmProvider", "crmId", "crmOwnerId", "nextStep", "lossReason", "updatedAt"];
  return Object.fromEntries(keep.filter((k) => d[k] !== undefined).map((k) => [k, d[k]]));
}

export const canonRecordTools: CanonTool[] = [
  {
    name: "canon_feedback", title: "Report feedback",
    description: "Report a blocker to a person at Canon after a tool error you cannot resolve, unclear docs, a wrong result, or a missing capability. Never include credentials or customer personal data in message or context. Limited to 50 reports per user per UTC day.",
    inputSchema: {
      message: z.string().min(1).max(4000),
      category: z.enum(["bug", "confusing_docs", "missing_tool", "wrong_result", "other"]),
      toolName: z.string().max(100).optional(),
      context: z.string().max(4000).optional().describe("What you were trying to do and the arguments you used. Never include credentials or customer personal data."),
    },
    risk: "write",
    refused: ran,
    run: (convex, args) => convex.mutation(api.agentFeedback.submit, args as never),
  },
  {
    name: "canon_whoami", title: "Current user",
    description: "The member, role, workspace and agent for this connection. workspaces lists active memberships by id. access and approvalMode reflect this connection. expiresAt is the pairing expiry in milliseconds. Only automatic runs without waiting, and individual tools can have overrides.",
    inputSchema: {},
    outputSchema: z.looseObject({
      _id: z.string().optional(), _creationTime: z.number().optional(),
      clerkUserId: z.string().optional(), orgId: z.string().optional(), activeOrgId: z.string().optional(),
      email: z.string().optional(), name: z.string().optional(), role: z.string().optional(),
      isActive: z.boolean().optional(), createdAt: z.number().optional(),
      capabilities: z.array(z.string()).optional(),
      workspaceName: z.string().nullable().optional(), agentName: z.string().nullable().optional(),
      workspaces: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
      access: z.enum(["readOnly", "readWrite"]).optional(), expiresAt: z.number().nullable().optional(), renews: z.boolean().optional(),
      approvalMode: z.enum(["automatic", "agent", "elicitation", "browser"]).optional(),
      found: z.literal(false).optional(), note: z.string().optional(),
    }),
    risk: "read",
    run: (convex) => convex.query(api.agentIdentityData.whoami, {}),
  },
  {
    name: "canon_list_deals", title: "List deals",
    description: "List the organization's deals (most recent first, up to 200) with their canonical field values. Optional case-insensitive name filter.",
    inputSchema: { nameContains: z.string().max(200).optional(), limit: z.number().int().min(1).max(200).optional() },
    outputSchema: { result: z.array(z.object({
      _id: z.string(), name: z.string().optional(), companyId: z.string().optional(),
      amount: z.number().optional(), currency: z.string().optional(), stage: z.string().optional(),
      closeDate: z.string().optional(), forecastCategory: z.string().optional(), probability: z.number().optional(),
      isClosed: z.boolean().optional(), isWon: z.boolean().optional(), crmProvider: z.string().optional(),
      crmId: z.string().optional(), crmOwnerId: z.string().optional(), nextStep: z.string().optional(), lossReason: z.string().optional(), updatedAt: z.number().optional(),
    })) },
    risk: "read",
    run: async (convex, args) => {
      const deals = (await convex.query(api.deals.list, {})) as Array<Record<string, unknown>>;
      const needle = typeof args.nameContains === "string" ? args.nameContains.toLowerCase() : null;
      return deals
        .filter((d) => !needle || String(d.name ?? "").toLowerCase().includes(needle))
        .slice(0, typeof args.limit === "number" ? args.limit : 50)
        .map(compactDeal);
    },
  },
  {
    name: "canon_get_deal", title: "Get deal",
    description: "One deal by deal row id (from canon_list_deals). Includes current role-visible custom fields in record.values; built-in fields optionally as of a past time: knownAt (what Canon knew then) and/or validAt (what was true then), both ms since epoch.",
    inputSchema: { dealId: z.string(), knownAt: z.number().int().optional(), validAt: z.number().int().optional() },
    risk: "read",
    run: async (convex, args) => {
      const dealId = args.dealId as Id<"deals">;
      const deal = await convex.query(api.deals.get, { dealId });
      if (!deal) return null;
      const fields = await convex.query(api.canon.dealAsOf, {
        dealId,
        ...(typeof args.knownAt === "number" ? { knownAt: args.knownAt } : {}),
        ...(typeof args.validAt === "number" ? { validAt: args.validAt } : {}),
      });
      const record = await convex.action(api.objects.read, { id: String(args.dealId) });
      return { deal: compactDeal(deal as Record<string, unknown>), fields, record };
    },
  },
  {
    name: "canon_field_receipts", title: "Field receipts",
    description: "Built-in deal fields only, by deal row id; read current custom fields with canon_get_deal or canon_get_record. Every fact, newest first: value, status, source, actor, evidence, confidence, verification and who decided it.",
    inputSchema: { dealId: z.string(), attribute: z.enum(DEAL_FIELDS) },
    risk: "read",
    run: (convex, args) => convex.query(api.canonGate.fieldReceipts, { dealId: args.dealId as Id<"deals">, attribute: String(args.attribute) }),
  },
  {
    name: "canon_find_entity", title: "Find entity",
    description: "Find a company or person by Canon entity id, register record id, domain or email, worked or not. Returns recordId for record tools and lookup fields; entityId/streamId are null until anchored. Use recordId for canon_propose_facts (it promotes on write), entityId for canon_entity_receipts. Null means missing or not visible.",
    inputSchema: {
      entityType: z.enum(["account", "contact"]),
      entityId: z.string().optional(), recordId: z.string().optional(), domain: z.string().optional(), email: z.string().optional(),
    },
    risk: "read",
    run: (convex, args) => convex.action(api.canonEntities.findScoped, args as never),
  },
  {
    name: "canon_entity_receipts", title: "Entity receipts",
    description: "Every fact behind one field of an account, contact or deal (by Canon entity id), newest first, with evidence and decisions.",
    inputSchema: { entityId: z.string(), attribute: z.string().min(1).max(80) },
    risk: "read",
    run: (convex, args) => convex.action(api.canonGate.entityReceiptsScoped, { entityId: args.entityId as Id<"canonEntities">, attribute: String(args.attribute) }),
  },
  {
    name: "canon_propose_facts", title: "Propose facts",
    description:
      "Propose a batch of facts about deals, accounts or contacts for review (the write gate). An account or contact named by its recordId that isn't in Canon yet is put on the ledger first, as promoting it in the app does, when it is one you see and your role may edit. Proposals change no canonical value until a person accepts them in Canon, or an org auto-accept rule accepts them after an independent check of the value against its evidence. Fields the source does not own are rejected: by default a deal's owner, amount, stage, forecast, probability, closed/won, name, currency and type, an account's name, domain and owner, and a contact's owner. Always include evidence.",
    inputSchema: {
      agentId: z.string().min(1).max(200).describe("Stable name of the tool or workflow proposing, such as claude-code. Labels the batch; the facts are attributed to you. May not start with research: or agent:"),
      sourceKind: z.enum(AGENT_SOURCES),
      title: z.string().min(1).max(200),
      reason: z.string().max(2000).optional(),
      facts: z.array(factSchema).min(1).max(500),
    },
    risk: "write",
    refused: allRejected,
    run: (convex, args) => convex.action(api.canonGate.proposeScoped, args as never),
  },
  {
    name: "canon_fact_batch_status", title: "Fact batch status",
    description: "A proposal batch's review status: counts of proposed, accepted and rejected facts, and each fact's decision.",
    inputSchema: { batchId: z.string() },
    risk: "read",
    run: (convex, args) => convex.action(api.canonGate.myBatchStatusScoped, { patchPlanId: String(args.batchId) }),
  },
  {
    name: "canon_review_queue", title: "Review queue",
    description: "Facts awaiting review and contested fields (where peer sources disagree). Read-only: decisions are made by a person in Canon.",
    inputSchema: {},
    risk: "read",
    run: (convex) => convex.action(api.canonGate.reviewQueueScoped, {}),
  },
  {
    name: "canon_data_health", title: "Data health",
    description: "Read workspace import outcomes, job checks and duplicates. Work emails counts people with a verified address out of everyone whose primary company is in an active ICP. Restricted roles get an access notice instead of counts. A null section is unavailable. Times are in milliseconds since epoch.",
    inputSchema: {},
    risk: "read",
    run: async convex => (await convex.action(api.dataHealth.read, {})) ?? { note: "You need access to all workspace records to see data health." },
  },
  {
    name: "canon_hygiene_audit", title: "Hygiene audit",
    description: "Audit the synced workspace without writing. Returns totals by rule, coverage, skipped checks and up to 20 sample findings with dry-run operations. Set rule to focus the sample.",
    inputSchema: { rule: z.string().optional(), staleDealDays: z.number().int().positive().optional() },
    risk: "read",
    run: (convex, args) => convex.action(api.hygiene.auditWorkspace, {
      format: "json",
      ...(typeof args.rule === "string" ? { rule: args.rule } : {}),
      ...(typeof args.staleDealDays === "number" ? { staleDealDays: args.staleDealDays } : {}),
    }),
  },
  {
    name: "canon_patch_plans", title: "Patch plans",
    description: "List patch plans (CRM change sets and proposal batches) with their approval status, or get one plan with its operations by id.",
    inputSchema: {
      patchPlanId: z.string().optional(),
      status: z.enum(["draft", "pending_approval", "approved", "applied", "rejected", "cancelled", "failed"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    risk: "read",
    run: (convex, args) => typeof args.patchPlanId === "string"
      ? convex.query(api.patchPlans.get, { patchPlanId: args.patchPlanId as Id<"patchPlans"> })
      : convex.query(api.patchPlans.list, {
        ...(typeof args.status === "string" ? { status: args.status as never } : {}),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
      }),
  },
  {
    name: "canon_describe_object", title: "Describe object",
    description: "An object's fields (apiName, type, picklist values) and what the caller may do with its records. Call before writing to an object. Add fields with canon_data_model. A module's object answers its fields as a JSON schema, with its ops and transitions as methods for canon_call.",
    inputSchema: { object: describedObject },
    risk: "read",
    run: (convex, args) => isModuleObject(args.object) ? convex.query(api.moduleObjects.describe, { object: args.object }) : convex.query(api.objects.describe, { object: String(args.object) }),
  },
  {
    name: "canon_list_records", title: "List records",
    description:
      "One page of an object's records with filters, sort and a keyset cursor; `total` counts all matches. Accounts and contacts list the whole register, worked or not, by record id; other objects by stream id. Field apiNames come from canon_describe_object. A module's object lists by id: it takes only parent, limit (up to 100) and cursor, answers no total, and a page can be short or empty while nextCursor goes on; its views (canon_module view) filter and sort.",
    inputSchema: {
      object: describedObject,
      parent: z.string().optional().describe("A module's set records only: the id of the record they belong to"),
      filter: z.array(z.object({ field: z.string(), op: z.enum(FILTER_OPS as [FilterOp, ...FilterOp[]]), value: z.union([filterScalar, z.array(filterScalar)]).optional() })).optional(),
      sort: z.object({ field: z.string(), dir: z.enum(["asc", "desc"]) }).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().optional(),
      deleted: z.boolean().optional().describe("List archived records instead"),
    },
    risk: "read",
    // `registerVersion` tells the dashboard's record page that the register trails a write it just read ahead of
    // (objects.ts registerRowAsOf); it is no part of a record, and its value follows the projector's timing.
    run: async (convex, args) => {
      if (isModuleObject(args.object)) {
        const { object, parent, limit, cursor, ...other } = args;
        const extra = Object.keys(other).filter((k) => other[k] !== undefined);
        if (extra.length) throw new ToolArgumentError(extra[0]!, `A module's records take no ${extra.join(", ")}; use one of the module's views (canon_module view)`);
        return convex.query(api.moduleObjects.list, { object, ...(typeof parent === "string" ? { parent } : {}), ...(typeof limit === "number" ? { limit } : {}), ...(typeof cursor === "string" ? { cursor } : {}) });
      }
      if (args.parent !== undefined) throw new ToolArgumentError("parent", "parent is for a module's set records; filter other objects by their fields");
      const page = await convex.action(api.objects.list, args as never) as { rows?: unknown };
      return Array.isArray(page?.rows) ? { ...page, rows: (page.rows as Array<Record<string, unknown>>).map(({ registerVersion: _register, ...row }) => row) } : page;
    },
  },
  {
    name: "canon_search_records", title: "Search records",
    description: "Records whose title contains the text, across objects: titles that start with it first, then the most recently updated. Companies and people match on name, domain or email too, worked or not, and come back with their register record ids. After those come records found by the words written about them: in a deal's description, next step or own text fields, or in a logged note, call, meeting or task, or in the transcript or notes of a call on a meeting. Each has a match with the entry's object, id, field, date (at) and the words around the hit; detail names the person and company. A deal's own text is dated by the deal's last change. textSearched is false when only titles could be read, with textSearchFailed: true when trying again may help. The text of emails is not searched. objects keeps the records of those objects, and the text found in entries of them.",
    inputSchema: { q: z.string().min(1).max(200), objects: z.array(listedObject).optional(), limit: z.number().int().min(1).max(50).optional() },
    risk: "read",
    run: async (convex, args) => {
      const { q, objects, limit = SEARCH_LIMIT_DEFAULT } = args as { q: string; objects?: string[]; limit?: number };
      // Names answer alone when the text can't be read; a failure is told apart from a record service too old to search it.
      const [named, text] = await Promise.all([
        convex.action(api.objects.search, args as never), convex.action(api.objects.searchText, { q, limit, ...(objects?.length ? { objects } : {}) }).catch(() => null),
      ]);
      if (!Array.isArray(named?.hits)) return named;
      if (!Array.isArray(text?.hits)) return { ...named, textSearched: false, textSearchFailed: true };
      return { ...named, hits: [...namedOnly(named.hits, text.hits), ...text.hits].slice(0, limit), textSearched: text.available };
    },
  },
  {
    name: "canon_changes", title: "Record changes",
    description: "What changed in the workspace's records since a cursor: created, updated, deleted and restored records with their changed fields and who made each change (mine: true for your own). Call once without a cursor to start from now, or with from \"start\" for the whole history; pass the answer's cursor next time, and call again at once while hasMore is true. A page can be empty while hasMore is true. One record's changes come in order; different records' may not. Merges and changes waiting for review are not included.",
    inputSchema: {
      cursor: z.string().optional().describe("The cursor of the previous answer, unchanged"),
      from: z.literal("start").optional().describe("Without a cursor: read the whole history"),
      limit: z.number().int().min(1).max(CHANGES_MAX).optional(),
      objects: z.array(z.string()).min(1).optional().describe("Only these objects, by apiName"),
      events: z.array(z.enum(RECORD_EVENTS)).min(1).optional(),
    },
    risk: "read",
    run: (convex, args) => convex.action(api.recordChanges.list, args as never),
  },
  {
    name: "canon_get_record", title: "Get record",
    description: "Current role-visible values, including custom fields, and version. ids reads up to 25 records in one call -> { records: [{ id, record }] }, record null when missing or not visible. id is an alias of streamId. streamId accepts a Canon entity/stream id or company/person register record id; accountRecordId accepts a company register id and preserves contacts, adding the ledger view as record. Worked records return values keyed by field id, including custom.<slug>; unworked records return register details. A person includes employment when checked. Use canon_records decide_job_change for a suggested move. Use register ids for company/person edits and lookups, stream ids for other edits.",
    inputSchema: { ids: z.array(z.string()).min(1).max(25).optional().describe("Several records of any objects except a module's, instead of id"), id: z.string().optional(), streamId: z.string().optional(), accountRecordId: z.string().optional(), object: describedObject.optional().describe("Needed only for a module's record, with its id: module.<slug>.<collection>. Other ids say what they are") },
    risk: "read",
    run: async (convex, args) => {
      const id = args.streamId ?? args.id;
      if (Array.isArray(args.ids)) {
        if (id !== undefined || args.accountRecordId !== undefined || isModuleObject(args.object)) throw new ToolArgumentError("ids", "Pass ids alone, without id, streamId, accountRecordId or a module's object");
        return convex.action(api.objects.readMany, { ids: args.ids as string[] });
      }
      if (isModuleObject(args.object)) {
        if (typeof args.id !== "string") throw new ToolArgumentError("id", "Pass the module record's id");
        return convex.query(api.moduleObjects.read, { object: args.object, id: args.id });
      }
      if (typeof id === "string") return convex.action(api.objects.read, { id });
      if (typeof args.accountRecordId === "string") {
        const account = await convex.action(api.records.get, { id: args.accountRecordId });
        if (!account) return null;
        const record = await convex.action(api.objects.read, { id: args.accountRecordId });
        return { ...account, record };
      }
      throw new ToolArgumentError("id", "Pass id, ids, streamId or accountRecordId");
    },
  },
  {
    name: "canon_upsert_accounts", title: "Upsert accounts",
    description:
      "Add up to 100 companies to the CRM, keyed by domain. A company already present keeps its values and only gains the fields it lacks; change existing values with canon_update_record. For a company a canon_tam search found, blanks are filled from what the search knew. Returns register record ids for canon_get_record, canon_update_record and lookup fields. Pass the same idempotencyKey to retry a batch safely.",
    inputSchema: {
      accounts: z.array(z.object({
        domain: z.string().min(1), name: z.string().min(1), industry: z.string().optional(),
        employees: z.number().int().nonnegative().optional(), country: z.string().optional(), linkedinUrl: z.string().optional(),
      }).strict()).min(1).max(100),
      idempotencyKey: z.string().max(200).optional(),
    },
    risk: "write",
    refused: allRejected,
    run: (convex, args) => convex.action(api.records.upsert, { object: "account", accounts: args.accounts as never, idempotencyKey: String(args.idempotencyKey ?? newKey()) }),
  },
  {
    name: "canon_upsert_contacts", title: "Upsert contacts",
    description:
      "Add up to 100 people to the CRM, attached to a company by accountDomain (add the company first) or accountId. accountId is a company register id; returns person register ids for canon_get_record, canon_update_record and lookup fields. Duplicates are merged; an existing person only gains the fields they lack. A phone goes on afterwards with canon_records update_rows; one person with a phone, or without a company, goes in with canon_records add_person. Pass the same idempotencyKey to retry a batch safely.",
    inputSchema: {
      contacts: z.array(z.object({
        fullName: z.string().min(1), accountDomain: z.string().optional(), accountId: z.string().optional(),
        title: z.string().optional(), email: z.string().optional(), linkedinUrl: z.string().optional(),
      }).strict()).min(1).max(100),
      idempotencyKey: z.string().max(200).optional(),
    },
    risk: "write",
    refused: allRejected,
    run: (convex, args) => convex.action(api.records.upsert, { object: "contact", contacts: args.contacts as never, idempotencyKey: String(args.idempotencyKey ?? newKey()) }),
  },
  {
    name: "canon_create_record", title: "Create record",
    description: "Money is in cents; dates are YYYY-MM-DD; picklist values are option values from canon_describe_object, not labels. Create a lead, task, note, call, meeting, offering (what the workspace sells), product, deal line item or a record of a custom object. Line items require dealId and productId stream ids, positive integer quantity and an explicit totalPrice in integer hundredths; name is derived from the product. Link an activity with accountId/contactId (company/person register record ids from canon_find_entity.recordId) or dealId (a deal stream id). Returns its stream id and version. Pass an idempotencyKey to retry a create safely: the same key and values return the first answer.",
    inputSchema: { object: ledgerObject, values: fieldValues, idempotencyKey: z.string().min(1).max(200).optional() },
    risk: "write",
    refused: saved,
    run: (convex, args) => convex.action(api.objects.writeScoped, { object: args.object as never, values: args.values as never, ...(args.idempotencyKey ? { idempotencyKey: String(args.idempotencyKey) } : {}) }),
  },
  {
    name: "canon_create_deal", title: "Create deal",
    description: "Create a deal (admins and managers). stage is one of the deal stage options (canon_describe_object deal) and puts the deal in that stage's pipeline. amount is in cents; closeDate is YYYY-MM-DD. primaryRepId is a Canon user id (see canon_whoami) and defaults to you. companyId is the company's record id (acc_…, from canon_search_records). Pass an idempotencyKey to retry safely: the same key and arguments return the first deal.",
    inputSchema: {
      name: z.string().min(1).max(200), amount: z.number().int().nonnegative().optional(), currency: z.string().length(3).optional(), closeDate: z.string(),
      stage: z.string(),
      dealType: z.enum(["new_business", "expansion", "renewal", "one_time"]).optional(), revenueType: z.enum(["one_time", "recurring"]).optional(),
      primaryRepId: z.string().optional(), companyId: z.string().optional(), idempotencyKey: z.string().min(1).max(200).optional(),
    },
    risk: "write",
    refused: (answer: { result: { status: string } }) => saved(answer.result),
    run: (convex, args) => convex.action(api.deals.createScoped, args as never),
  },
  {
    name: "canon_update_record", title: "Update record",
    description:
      "Money is in cents; dates are YYYY-MM-DD; picklist values are option values from canon_describe_object, not labels. Change fields of one record. Accounts and contacts: pass the register record id as `id` (a first edit moves the record onto the ledger). Other objects: pass the stream id. Pass expectedVersion, the version a read or the last write answered (0 for an account or contact not yet edited), to fail on a concurrent change (status conflict) instead of overwriting it. Line-item changes and deal splitAllocations require expectedVersion. Credit splits are [{userId,percentage,kind:revenue|overlay}], with revenue totaling 100%; null clears splits. A line item's dealId cannot change. A null value clears an optional field. Moving a deal to a won or lost stage sets closeDate to today unless you send one; give lossReason, a short text, with a loss; moving it back to an open stage restores the expected closeDate. For several records, canon_records update_rows.",
    inputSchema: {
      object: z.union([z.enum(["account", "contact", "deal", ...LEDGER_OBJECTS]), CUSTOM_OBJECT]),
      id: z.string(),
      values: fieldValues,
      expectedVersion: z.number().int().nonnegative().optional(),
    },
    risk: "write",
    refused: saved,
    run: (convex, args) => {
      if (args.object === "account" || args.object === "contact") {
        return editParty(convex, {
          object: args.object, id: String(args.id), values: args.values as never, idempotencyKey: newKey(),
          ...(typeof args.expectedVersion === "number" ? { expectedVersion: args.expectedVersion } : {}),
        });
      }
      return convex.action(api.objects.writeScoped, {
        object: args.object as never, streamId: args.id as Id<"canonEntities">, values: args.values as never,
        ...(typeof args.expectedVersion === "number" ? { expectedVersion: args.expectedVersion } : {}),
      }).catch((error: unknown) => {
        // objects.write calls the record streamId; this tool calls it id.
        if (explainConvexError(error).field === "streamId") throw new ToolArgumentError("id", `No ${String(args.object)} with id ${String(args.id)}; canon_list_records returns ids`);
        throw error;
      });
    },
  },
  {
    name: "canon_delete_record", title: "Delete record",
    description: "Archive a company, person, deal, lead, task, note, call, meeting, offering, product or custom object record (restore: true brings it back). An archived record leaves lists, search, reports and agents; nothing is erased. Only admins and managers archive companies, people and deals. expectedVersion fails a stale archive (status conflict); 0 for a company or person not yet edited.",
    inputSchema: {
      object: z.union([ledgerObject, z.enum(["deal", "account", "contact"])]),
      streamId: z.string().describe("The record's id: a company's or person's register id (acc_…, con_…), else its stream id"),
      restore: z.boolean().optional(),
      expectedVersion: z.number().int().nonnegative().optional().describe("Required for a lineItem archive or restore. Use the version you read."),
    },
    risk: "dangerous",
    refused: saved,
    run: (convex, args) => setRecordLifecycle(convex, {
      object: String(args.object), id: String(args.streamId), op: args.restore === true ? "restore" : "delete",
      ...(typeof args.expectedVersion === "number" ? { expectedVersion: args.expectedVersion } : {}),
    }),
  },
];

export const canonTools: CanonTool[] = [canonHomeTool, ...canonRecordTools, canonCallTool, canonJobTool, ...canonJobTools, ...canonSchemaTools, ...canonRelationTools, ...canonReportTools, ...canonCreditTools, ...canonModuleTools, ...canonConversationTools, ...canonLinkedinTools];
