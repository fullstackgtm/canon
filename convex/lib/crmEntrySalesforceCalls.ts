"use node";
/**
 * The requests to Salesforce behind the entries and deals written there (docs/crm-salesforce-writeback.md, docs/crm-deal-writeback.md): who the connection is
 * for, what its user may do, the records and the owner, the one create, and the look for an entry whose answer was lost.
 * Used by crmEntryActions.ts and crmDealActions.ts, which say when. Everything here but the create and the deal's PATCH only reads.
 */
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { credentialsForOrg } from "../salesforceActions";
import { refIn, type EntryKind, type EntryReason, type EntryTarget, type GrantKind } from "./crmEntries";
import type { DealRequest } from "./crmDeals";
import { errorOf, labelsOf, missingIn, SALESFORCE_ENTRY, SALESFORCE_TARGET, salesforceAnswer, salesforceDealAnswer, takesOf, type SalesforceTakes, type Written } from "./crmEntriesSalesforce";
import { twinFetch } from "./twins";
import { normalizeSfId } from "../../engine/src/sync/salesforceImport/mapping.ts";

const DATA = "/services/data/v60.0";
const REQUEST_MS = 30_000;

type Asked = { status: number; body: unknown; /** Salesforce's own clock as it answered. */ at: number };
type Row = Record<string, unknown>;
type Described = Parameters<typeof missingIn>[1];
/** The connection's token, and the organization Salesforce says it is for. */
export type SalesforceSession = { accessToken: string; instanceUrl: string; portal: string; timeZone: string; key: boolean; connectedAt?: number };
type Session = Pick<SalesforceSession, "accessToken" | "instanceUrl">;

/** One request, never repeated here. Throws when there is no answer. */
async function ask(s: Session, path: string, body?: unknown, more: { method?: string; headers?: Record<string, string> } = {}): Promise<Asked> {
  const res = await twinFetch(`${s.instanceUrl.replace(/\/$/, "")}${path}`, {
    method: more.method ?? (body === undefined ? "GET" : "POST"), redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS),
    headers: { Authorization: `Bearer ${s.accessToken}`, "Content-Type": "application/json", ...more.headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const at = Date.parse(res.headers.get("date") ?? "");
  return { status: res.status, body: await res.json().catch(() => null), at: Number.isFinite(at) ? at : Date.now() };
}

const quoted = (text: string) => `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const ROWS_PAGES_MAX = 50;
/** All rows of a query, or null when Salesforce didn't give them. */
async function rows(s: Session, soql: string, from: "query" | "queryAll" = "query"): Promise<Row[] | null> {
  const out: Row[] = [];
  let path: string | undefined = `${DATA}/${from}?q=${encodeURIComponent(soql)}`;
  for (let page = 0; path && page < ROWS_PAGES_MAX; page++) {
    const { status, body } = await ask(s, path);
    const got = body as { records?: Row[]; nextRecordsUrl?: string } | null;
    if (status !== 200 || !Array.isArray(got?.records)) return null;
    out.push(...got.records);
    path = got.nextRecordsUrl?.startsWith("/services/data/") ? got.nextRecordsUrl : undefined;
  }
  return out;
}

/** The connection, once Salesforce has said which organization it is for. Renews a sign-in that has run out. */
export async function salesforceSession(ctx: ActionCtx, orgId: Id<"organizations">): Promise<SalesforceSession | null> {
  const own = await credentialsForOrg(ctx, orgId);
  let s: Session = { accessToken: own.accessToken, instanceUrl: own.instanceUrl };
  const path = `${DATA}/query?q=${encodeURIComponent("SELECT Id, TimeZoneSidKey FROM Organization")}`;
  let asked = await ask(s, path);
  if (asked.status === 401) {
    s = await ctx.runAction(internal.salesforceActions.refreshAccessToken, { orgId });
    asked = await ask(s, path);
  }
  const org = asked.status === 200 ? (asked.body as { records?: Row[] } | null)?.records?.[0] : undefined;
  const portal = typeof org?.Id === "string" ? normalizeSfId(org.Id) : undefined;
  return portal ? { ...s, portal, timeZone: typeof org?.TimeZoneSidKey === "string" ? org.TimeZoneSidKey : "UTC", key: own.key, connectedAt: own.connectedAt } : null;
}

async function describe(s: Session, object: Written): Promise<Described | null> {
  const { status, body } = await ask(s, `${DATA}/sobjects/${object}/describe`);
  // Salesforce answers "not found" for an object the user may not see.
  return status === 200 ? body as Described : status === 404 ? { createable: false } : null;
}

const PLURAL: Record<Written, string> = { Task: "tasks", Event: "events", Opportunity: "opportunities" };
/** What stands in the way of writing these kinds, in words for the admin, or null when nothing does. */
export async function salesforceMissing(s: Pick<SalesforceSession, keyof Session | "key">, kinds: readonly GrantKind[]): Promise<string | null> {
  for (const object of new Set(kinds.map((k) => (k === "deal" ? "Opportunity" as const : SALESFORCE_ENTRY[k])))) {
    const described = await describe(s, object);
    if (!described) return "Salesforce didn’t say what this connection may do, so nothing was turned on. Try again in a minute.";
    const missing = missingIn(object, described);
    if (missing && !missing.length) continue;
    return `In Salesforce, Canon is ${s.key ? "the “Run As” user of the app whose consumer key you entered" : "the user who signed in to connect it"}. That user may not ${missing ? `set ${labelsOf(described, missing)} on` : object === "Opportunity" ? "edit" : "add"} ${PLURAL[object]}. `
      + `A Salesforce admin can give them ${missing ? "edit access to those fields" : object === "Opportunity" ? "the “Edit” permission on opportunities" : `the “Edit ${object}s” permission`} in a permission set. Then try again here.`;
  }
  return null;
}

type Target = { object: EntryTarget; id: string; known: string[] | null };
const SELECT: Record<EntryTarget, { fields: string; of: (r: Row) => unknown[] }> = {
  account: { fields: "Id, Name", of: (r) => [r.Name] },
  contact: { fields: "Id, Name, Email, AccountId", of: (r) => [r.Email, r.Name] },
  deal: { fields: "Id, Name, AccountId", of: (r) => [r.Name] },
};
export type SalesforceRead = {
  found: Array<{ object: EntryTarget; id: string; now: string; accountId?: string }>; ownerId: string | null; takes?: SalesforceTakes; stop?: EntryReason;
};

/** What Salesforce says now of an entry's records, its owner, and how it takes the entry. Null when it didn't answer. */
export async function readSalesforce(s: SalesforceSession, e: { kind: EntryKind; targets: readonly Target[]; owner: { id: string | null; email: string } | null }): Promise<SalesforceRead | null> {
  const found: SalesforceRead["found"] = [];
  for (const object of ["account", "contact", "deal"] as const) {
    const asked = e.targets.flatMap((t) => { const now = t.object === object ? normalizeSfId(t.id) : undefined; return now ? [{ ...t, now }] : []; });
    if (!asked.length) continue;
    const there = await rows(s, `SELECT ${SELECT[object].fields} FROM ${SALESFORCE_TARGET[object]} WHERE Id IN (${asked.map((t) => quoted(t.now)).join(",")})`);
    if (!there) return null;
    for (const t of asked) {
      const row = there.find((r) => normalizeSfId(String(r.Id)) === t.now);
      const names = row && SELECT[object].of(row).map((n) => (typeof n === "string" ? n.trim().toLowerCase() : null));
      if (!row || (t.known && !t.known.some((n) => names!.includes(n)))) continue;
      const accountId = typeof row.AccountId === "string" ? normalizeSfId(row.AccountId) : undefined;
      found.push({ object, id: t.id, now: t.now, ...(accountId ? { accountId } : {}) });
    }
  }
  if (!found.length) return { found, ownerId: null };

  const object = SALESFORCE_ENTRY[e.kind];
  const users = e.owner ? await rows(s, `SELECT Id, IsActive, TimeZoneSidKey FROM User WHERE Email = ${quoted(e.owner.email)} AND UserType = 'Standard'`) : [];
  const described = await describe(s, object);
  const closed = object === "Event" ? [] : await rows(s, "SELECT ApiName FROM TaskStatus WHERE IsClosed = true ORDER BY SortOrder");
  if (!users || !described || !closed) return null;
  const active = users.filter((u) => u.IsActive === true);
  if (users.length && !active.length) return { found, ownerId: null, stop: "owner" };
  // Several can share an email: then the one the sync knows them as.
  const owner = active.length === 1 ? active[0] : active.find((u) => e.owner?.id && normalizeSfId(String(u.Id)) === normalizeSfId(e.owner.id));
  const takes = missingIn(object, described)?.length === 0 ? takesOf(object, described, closed.map((c) => String(c.ApiName)), typeof owner?.TimeZoneSidKey === "string" ? owner.TimeZoneSidKey : s.timeZone) : null;
  return { found, ownerId: owner ? normalizeSfId(String(owner.Id)) ?? null : null, ...(takes ? { takes } : { stop: "not_allowed" as const }) };
}

/** The one request for a claimed entry. */
export async function createInSalesforce(s: Session, request: { object: string; properties: Record<string, string | number | boolean> }) {
  const object = request.object === "Event" ? "Event" : "Task";
  const asked = await ask(s, `${DATA}/sobjects/${object}`, request.properties).catch(() => null);
  const answer = salesforceAnswer(asked?.status ?? null, asked?.body);
  if (answer.answer !== "refused") return answer.answer === "written" ? { answer: answer.answer, crmId: answer.id } : { answer: answer.answer };
  // By the names the people there know the fields by.
  const said = answer.fields ? labelsOf(await describe(s, object).catch(() => null) ?? {}, answer.fields) : answer.said;
  return { answer: answer.answer, reason: answer.reason, ...(said ? { said } : {}) };
}

/** Salesforce's clock and Canon's may differ, and a request can take minutes there. */
const BEFORE_MS = 5 * 60_000;
const AFTER_MS = 20 * 60_000;
/** The id of the task or event that carries `ref`. Descriptions can't be filtered on, so they are read. */
export async function findInSalesforce(s: Session, e: { kind: EntryKind; ref: string; sentAt: number }): Promise<string | null> {
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  // Anyone's, as somebody else may have signed in since. The first one: a colleague's copy of it carries the mark too, later.
  const made = await rows(s, `SELECT Id, Description FROM ${SALESFORCE_ENTRY[e.kind]} WHERE CreatedDate >= ${at(e.sentAt - BEFORE_MS)} AND CreatedDate <= ${at(e.sentAt + AFTER_MS)} ORDER BY CreatedDate`, "queryAll");
  const hit = made?.find((r) => refIn(r.Description) === e.ref);
  return hit ? normalizeSfId(String(hit.Id)) ?? null : null;
}

// A deal's stage, amount and close date (docs/crm-deal-writeback.md) ---------------

/** The record type of an opportunity that has none. */
const MASTER = "012000000000000AAA";
/** Salesforce dates a change by the second, so one is over only once the next has passed. */
const SECOND_MS = 2_000;
export type SalesforceDealRules = {
  /** When the record these were read from last changed. */
  stamp: string; stages: Array<{ id: string }> | null; process?: string; products: boolean;
};
/**
 * What a sync doesn't read of an opportunity: the stages its record type lets it take, its sales process and whether
 * products make its amount. "later" while a change in this very second could still look like the record read; null
 * when Salesforce didn't answer; "gone" without the record.
 */
export async function readDealRules(s: Session, id: string, withStages: boolean): Promise<SalesforceDealRules | "later" | "gone" | null> {
  const one = (fields: string) => ask(s, `${DATA}/query?q=${encodeURIComponent(`SELECT ${fields} FROM Opportunity WHERE Id = ${quoted(id)}`)}`);
  let asked = await one("SystemModstamp, HasOpportunityLineItem, RecordTypeId");
  // An org without record types doesn't have that field.
  if (asked.status === 400) asked = await one("SystemModstamp, HasOpportunityLineItem");
  const found = (asked.body as { records?: Row[] } | null)?.records;
  if (asked.status !== 200 || !Array.isArray(found)) return null;
  if (!found[0]) return "gone";
  const stamp = String(found[0].SystemModstamp);
  if (asked.at - Date.parse(stamp) < SECOND_MS) return "later";
  const type = typeof found[0].RecordTypeId === "string" ? normalizeSfId(found[0].RecordTypeId) : undefined;
  const rules = { stamp, stages: null, products: found[0].HasOpportunityLineItem === true };
  if (!withStages) return rules;
  const values = await ask(s, `${DATA}/ui-api/object-info/Opportunity/picklist-values/${type ?? MASTER}/StageName`);
  const list = (values.body as { values?: Array<{ value?: unknown }> } | null)?.values;
  // A user who may not use the record type isn't told. Any other answer, a used-up request limit (a 403 too) included, may be another one in a minute.
  if (values.status !== 200 || !Array.isArray(list)) return [400, 403, 404].includes(values.status) && errorOf(values.status, values.body).answer !== "later" ? rules : null;
  const kind = type ? (await rows(s, `SELECT BusinessProcessId FROM RecordType WHERE Id = ${quoted(type)}`))?.[0]?.BusinessProcessId : undefined;
  const process = typeof kind === "string" ? (await rows(s, `SELECT Name FROM BusinessProcess WHERE Id = ${quoted(kind)}`))?.[0]?.Name : undefined;
  return { ...rules, stages: list.flatMap((x) => (typeof x.value === "string" ? [{ id: x.value }] : [])), ...(typeof process === "string" ? { process } : {}) };
}

/** What the opportunity had before, newest first, by field: what a write replaced should its condition not have held. */
export async function dealPast(s: Session, id: string): Promise<Record<string, string[]>> {
  const before = await rows(s, `SELECT StageName, Amount, CloseDate FROM OpportunityHistory WHERE OpportunityId = ${quoted(id)} ORDER BY CreatedDate DESC LIMIT 10`).catch(() => null) ?? [];
  // Each row has all three, so one that didn't change repeats.
  return Object.fromEntries(["StageName", "Amount", "CloseDate"].map((f) => [f, before.map((r) => String(r[f] ?? "")).filter((x, i, all) => x !== all[i - 1])]));
}

/** The one PATCH for a claimed deal, on the condition that nothing changed since it was read. */
export async function patchDeal(s: Session, request: DealRequest) {
  const asked = await ask(s, request.path, request.properties, { method: "PATCH", ...(request.unmodifiedSince ? { headers: { "If-Unmodified-Since": request.unmodifiedSince } } : {}) }).catch(() => null);
  const answer = salesforceDealAnswer(asked?.status ?? null, asked?.body);
  if (!("fields" in answer) || !answer.fields.length || (answer.answer !== "needs" && answer.answer !== "not_allowed")) return { answer: answer.answer, asks: [], ..."said" in answer && answer.said ? { said: answer.said } : {} };
  // By the names the people there know the fields by.
  const labels = labelsOf(await describe(s, "Opportunity").catch(() => null) ?? {}, answer.fields);
  return answer.answer === "needs" ? { answer: answer.answer, asks: labels.split(", ") } : { answer: answer.answer, asks: [], said: labels };
}
