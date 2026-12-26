"use node";
/**
 * The requests to Salesforce behind the entries written there (docs/crm-salesforce-writeback.md): who the connection is
 * for, what its user may do, the records and the owner, the one create, and the look for an entry whose answer was lost.
 * Used by crmEntryActions.ts, which says when. Everything here but `create` only reads.
 */
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { credentialsForOrg } from "../salesforceActions";
import { refIn, type EntryKind, type EntryReason, type EntryTarget } from "./crmEntries";
import { labelsOf, missingIn, SALESFORCE_ENTRY, SALESFORCE_TARGET, salesforceAnswer, takesOf, type SalesforceTakes } from "./crmEntriesSalesforce";
import { twinFetch } from "./twins";
import { normalizeSfId } from "../../engine/src/sync/salesforceImport/mapping.ts";

const DATA = "/services/data/v60.0";
const REQUEST_MS = 30_000;

type Asked = { status: number; body: unknown };
type Row = Record<string, unknown>;
type Described = Parameters<typeof missingIn>[1];
/** The connection's token, and the organization Salesforce says it is for. */
export type SalesforceSession = { accessToken: string; instanceUrl: string; portal: string; timeZone: string; key: boolean; connectedAt?: number };
type Session = Pick<SalesforceSession, "accessToken" | "instanceUrl">;

/** One request, never repeated here. Throws when there is no answer. */
async function ask(s: Session, path: string, body?: unknown): Promise<Asked> {
  const res = await twinFetch(`${s.instanceUrl.replace(/\/$/, "")}${path}`, {
    method: body === undefined ? "GET" : "POST", redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS),
    headers: { Authorization: `Bearer ${s.accessToken}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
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

async function describe(s: Session, object: "Task" | "Event"): Promise<Described | null> {
  const { status, body } = await ask(s, `${DATA}/sobjects/${object}/describe`);
  // Salesforce answers "not found" for an object the user may not see.
  return status === 200 ? body as Described : status === 404 ? { createable: false } : null;
}

const PLURAL = { Task: "tasks", Event: "events" } as const;
/** What stands in the way of writing these kinds, in words for the admin, or null when nothing does. */
export async function salesforceMissing(s: Pick<SalesforceSession, keyof Session | "key">, kinds: readonly EntryKind[]): Promise<string | null> {
  for (const object of new Set(kinds.map((k) => SALESFORCE_ENTRY[k]))) {
    const described = await describe(s, object);
    if (!described) return "Salesforce didn’t say what this connection may do, so nothing was turned on. Try again in a minute.";
    const missing = missingIn(object, described);
    if (missing && !missing.length) continue;
    return `In Salesforce, Canon is ${s.key ? "the “Run As” user of the app whose consumer key you entered" : "the user who signed in to connect it"}. That user may not ${missing ? `set ${labelsOf(described, missing)} on` : "add"} ${PLURAL[object]}. `
      + `A Salesforce admin can give them ${missing ? "edit access to those fields" : `the “Edit ${object}s” permission`} in a permission set. Then try again here.`;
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
