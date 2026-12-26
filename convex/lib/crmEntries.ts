/**
 * The calls, notes and meetings a person logs in Canon, written to HubSpot or Salesforce under an admin's standing approval
 * (docs/crm-activity-writeback.md). Pure: whose roles keep an entry here, the approval's signature, and what HubSpot gets.
 * What Salesforce gets is lib/crmEntriesSalesforce.ts.
 * The admin's example (src/components/crm/crm-writing.tsx) and the real request are made by the same `entryRequest`.
 */
import { v, type Infer } from "convex/values";
import type { CrmProvider } from "./crmHistory.ts";
import { hmacHex } from "./agents/grants.ts";
import { permissionOf, accessOf, type ObjectRule } from "./access.ts";
import { CALL_OUTCOMES } from "./hubspotImport.ts";

export const ENTRY_KINDS = ["call", "note", "meeting"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
export const entryKind = v.union(v.literal("call"), v.literal("note"), v.literal("meeting"));
export const isEntryKind = (object: string): object is EntryKind => (ENTRY_KINDS as readonly string[]).includes(object);
export const KIND_PLURAL: Record<EntryKind, string> = { call: "calls", note: "notes", meeting: "meetings" };

/** What an admin can allow: those, and the stage, amount and close date of deals (docs/crm-deal-writeback.md). */
export const GRANT_KINDS = [...ENTRY_KINDS, "deal"] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];
export const grantKind = v.union(entryKind, v.literal("deal"));
/** Raise a CRM's whenever `entryRequest`, `dealRequest` or `salesforceRequest` writes something else than before: an admin then sees the new example and approves again. */
export const WORDING: Record<CrmProvider, number> = { hubspot: 1, salesforce: 1 };

// The approval -----------------------------------------------------------------

export type EntryGrantTerms = { grantId: string; orgId: string; provider: CrmProvider; portal: string; kinds: readonly GrantKind[]; wording: number; createdBy: string; createdAt: number };

export const signEntryGrant = (t: EntryGrantTerms, key: string) => hmacHex(key, JSON.stringify([
  "canon.crm_entry_grant.v1", t.grantId, t.orgId, t.provider, t.portal, [...t.kinds].sort(), t.wording, t.createdBy, t.createdAt,
]));

export async function entryGrantSigned(t: EntryGrantTerms, signature: string, key: string | null): Promise<boolean> {
  if (!key) return false;
  const expected = await signEntryGrant(t, key);
  let difference = expected.length ^ signature.length;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return difference === 0;
}

/** Binds one request, whole, to the approval it is sent under. */
export const requestDigest = (key: string, signature: string, portal: string, streamId: string, request: { object: string; properties: Record<string, string | number | boolean>; on: ReadonlyArray<{ id: string; typeId: number }> }) =>
  hmacHex(key, JSON.stringify(["canon.crm_entry.v1", signature, portal, streamId, request.object, Object.entries(request.properties).sort(([a], [b]) => (a < b ? -1 : 1)), request.on]));

// Why an entry is not in the CRM -----------------------------------------------

export const entryReason = v.union(
  v.literal("off"), v.literal("approver_left"), v.literal("reapprove"), v.literal("portal"), v.literal("salesforce"), v.literal("hubspot"),
  v.literal("role"), v.literal("agent"), v.literal("deleted"), v.literal("only_canon"), v.literal("no_match"), v.literal("too_long"),
  v.literal("not_allowed"), v.literal("refused"), v.literal("unreachable"),
  v.literal("required"), v.literal("rule"), v.literal("no_access"), v.literal("owner"),
  // A deal's.
  v.literal("changed_there"), v.literal("gone"), v.literal("no_stage"), v.literal("currency"), v.literal("mapped"), v.literal("needs"),
  v.literal("products"), v.literal("locked"), v.literal("stages"),
);
export type EntryReason = Infer<typeof entryReason>;

export const CRM_NAME: Record<CrmProvider, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };
/** The end of "Not in Salesforce: …" on the entry's row. `said` are the CRM's own words. */
export function reasonText(reason: EntryReason, provider: CrmProvider, said?: string): string {
  const crm = CRM_NAME[provider];
  const quoted = said ? `: “${said.replace(/\.$/, "")}”` : "";
  const texts: Record<EntryReason, string> = {
    off: "an admin turned this off before it was sent",
    approver_left: `the admin who allowed it is no longer an admin here. An admin can allow it again on the ${crm} page`,
    reapprove: `an admin has to allow it again on the ${crm} page`,
    portal: `${crm} was disconnected, or connected again, after an admin allowed it. An admin can allow it again on the ${crm} page`,
    salesforce: "Salesforce is connected too, and HubSpot may copy it there",
    hubspot: "HubSpot is connected too, and may copy it from there",
    role: "not everyone in Canon may see it, so it stays here",
    agent: "an agent, a rule or a note taker changed it before it was sent",
    deleted: "it was deleted before it was sent",
    only_canon: "it is about something that is only in Canon",
    no_match: provider === "hubspot" ? "the company, person or deal it is about isn’t in HubSpot" : "what it is about isn’t an account, contact or opportunity in Salesforce",
    too_long: `it is too long for ${crm}`,
    not_allowed: `${crm} doesn’t let this connection write ${said ? `the ${said.toLowerCase()}` : "it"}. An admin can check its permissions on the ${crm} page`,
    refused: `${crm} refused it${quoted}`,
    unreachable: `${crm} couldn’t be reached`,
    required: `${crm} wants ${said || "another field"} filled in, which Canon doesn’t send. An admin there can make it optional for the user Canon connects as`,
    rule: `a rule in ${crm} refused it${quoted}. Change it here if that settles it, or ask an admin there to let the user Canon connects as past the rule`,
    no_access: `the ${crm} user Canon connects as may not add to or change this record. An admin there can give them access`,
    owner: `its owner’s ${crm} user is inactive, or may not see what it is about there. Give the entry another owner here, or have an admin there change that`,
    changed_there: `someone changed it in ${crm} too`,
    gone: `${crm} has no such deal any more`,
    no_stage: provider === "hubspot" ? "HubSpot doesn’t have this stage. Pick one of its stages, or add it there"
      : `this opportunity can’t take the stage${said ? ` ${said}` : ""} in Salesforce. Pick a stage its sales process there has, or add this one there`,
    currency: `the deal is in another currency in ${crm}. Change the amount there`,
    mapped: `a field is read from another ${crm} ${provider === "hubspot" ? "property" : "field"} here, and Canon doesn’t write to that one`,
    needs: `${crm} wants ${said || "more"} filled in first. Fill it in there, then try again`,
    products: `${crm} adds this amount up from the opportunity’s products. Change them there`,
    locked: `the record is locked in ${crm}, for an approval for example. Have someone there approve or unlock it, then try again`,
    stages: `${crm} doesn’t tell this connection which stages this opportunity can take. An admin there can give the user Canon connects as its record type`,
  };
  return texts[reason];
}

/** Trying again changes nothing about these. */
export const FINAL: ReadonlySet<EntryReason> = new Set(["agent", "deleted"]);

// Who may see it ----------------------------------------------------------------

/** Everything of an entry that a CRM gets or can tell from what it gets. */
export const SENT_FIELDS: Record<GrantKind, readonly string[]> = {
  call: ["subject", "callAt", "direction", "durationSeconds", "outcome", "notes"],
  meeting: ["title", "startAt", "endAt", "location", "outcome", "notes"],
  note: ["body"],
  // A stage tells its outcome, and an amount its currency.
  deal: ["stage", "forecastCategory", "probability", "isClosed", "isWon", "amount", "currency", "closeDate"],
};
const LINKS = ["accountId", "contactId", "dealId", "ownerId"] as const;
export type RoleRules = { role: string; rules: readonly ObjectRule[] };

/**
 * The first role that may not see every entry of `kind` whole, or every record of an object the entry is about. A CRM
 * knows nothing of Canon's roles, so what one of them may not see is not written there. Null when all may.
 */
export function roleKeeping(roles: readonly RoleRules[], kind: GrantKind, about: readonly string[] = []): string | null {
  for (const { role, rules } of roles) {
    const access = accessOf({ userId: "", role, rules });
    const all = (object: string) => { const p = permissionOf(access, object); return p.read && p.visibility === "all"; };
    const { fields } = permissionOf(access, kind);
    if (!all(kind) || [...SENT_FIELDS[kind], ...(kind === "deal" ? [] : LINKS)].some((f) => fields[f] === "hidden") || !about.every(all)) return role;
  }
  return null;
}

// What is written ---------------------------------------------------------------

/** HubSpot's own association types from an activity to a record. */
const ASSOCIATION: Record<EntryKind, Record<EntryTarget, number>> = {
  call: { account: 182, contact: 194, deal: 206 },
  note: { account: 190, contact: 202, deal: 214 },
  meeting: { account: 188, contact: 200, deal: 212 },
};
export type EntryTarget = "account" | "contact" | "deal";
export const entryTarget = v.union(v.literal("account"), v.literal("contact"), v.literal("deal"));
export const HUBSPOT_TARGET: Record<EntryTarget, "companies" | "contacts" | "deals"> = { account: "companies", contact: "contacts", deal: "deals" };
export const HUBSPOT_ENTRY: Record<EntryKind, "calls" | "notes" | "meetings"> = { call: "calls", note: "notes", meeting: "meetings" };
/** Where each kind keeps its text, which ends with the ref. */
export const HUBSPOT_BODY: Record<EntryKind, string> = { call: "hs_call_body", note: "hs_note_body", meeting: "hs_meeting_body" };
/** HubSpot refuses a longer body. */
export const BODY_MAX = 65_536;

export type EntryRequest = {
  object: "calls" | "notes" | "meetings";
  properties: Record<string, string>;
  /** HubSpot record ids with the association type that puts the entry on each. */
  on: Array<{ id: string; typeId: number }>;
};
export type EntryInput = {
  kind: EntryKind;
  values: Record<string, unknown>;
  /** When it was logged. */
  createdAt: number;
  by: string;
  ref: string;
  /** The person's HubSpot user. */
  ownerId?: string;
  on: ReadonlyArray<{ object: EntryTarget; id: string }>;
};

const DISPOSITION = new Map(Object.entries(CALL_OUTCOMES).map(([id, outcome]) => [outcome, id] as const).reverse());
const CALL_STATUS: Record<string, string> = { no_answer: "NO_ANSWER", busy: "BUSY" };
const MEETING_OUTCOME: Record<string, string> = { scheduled: "SCHEDULED", completed: "COMPLETED", rescheduled: "RESCHEDULED", no_show: "NO_SHOW", canceled: "CANCELED" };
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r?\n/g, "<br>");
const said = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const when = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : null);

export function entryRequest({ kind, values, createdAt, by, ref, ownerId, on }: EntryInput): EntryRequest {
  const text = said(kind === "note" ? values.body : values.notes);
  const body = `${text ? `${escape(text)}<br><br>` : ""}Logged in Canon by ${escape(by)}. Ref ${ref}`;
  const own: Record<string, string | null> = kind === "call" ? {
    hs_timestamp: when(values.callAt) ?? when(createdAt),
    hs_call_title: said(values.subject),
    hs_call_direction: values.direction === "inbound" ? "INBOUND" : values.direction === "outbound" ? "OUTBOUND" : null,
    hs_call_duration: typeof values.durationSeconds === "number" ? String(Math.round(values.durationSeconds * 1000)) : null,
    hs_call_disposition: DISPOSITION.get(String(values.outcome)) ?? null,
    hs_call_status: CALL_STATUS[String(values.outcome)] ?? "COMPLETED",
  } : kind === "meeting" ? {
    hs_timestamp: when(values.startAt) ?? when(createdAt),
    hs_meeting_title: said(values.title),
    hs_meeting_start_time: when(values.startAt),
    hs_meeting_end_time: when(values.endAt),
    hs_meeting_location: said(values.location),
    hs_meeting_outcome: MEETING_OUTCOME[String(values.outcome)] ?? null,
  } : { hs_timestamp: when(createdAt) };
  const properties = Object.fromEntries(Object.entries({ ...own, [HUBSPOT_BODY[kind]]: body, hubspot_owner_id: ownerId ?? null }).filter((e): e is [string, string] => e[1] !== null));
  return { object: HUBSPOT_ENTRY[kind], properties, on: on.map((t) => ({ id: t.id, typeId: ASSOCIATION[kind][t.object] })) };
}

/** The mark an entry carries into HubSpot: how a request without an answer is found again, and how the entry is known when it is read back. The last one counts: the text above it may quote another. */
export function newRef(): string {
  return `cn${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
export const refIn = (text: unknown): string | null => (typeof text === "string" ? [...text.matchAll(/\bRef (cn[0-9a-f]{24})\b/g)].at(-1)?.[1] ?? null : null);

// What HubSpot answered ----------------------------------------------------------

export type Answer = "written" | "later" | "refused" | "not_allowed" | "unknown";
/**
 * What an answer to the one request says. Only a 4xx says that nothing was made; `later` are the ones HubSpot gives
 * before it looks at a request (rate limit, a token that ran out, a locked or migrating account). A timeout, a server
 * error or no answer (null) says nothing, so the entry is never sent again after it.
 */
export function answerOf(status: number | null): Answer {
  if (status === null) return "unknown";
  if (status === 200 || status === 201) return "written";
  if (status === 401 || status === 423 || status === 429 || status === 477) return "later";
  if (status === 403) return "not_allowed";
  return status >= 400 && status < 500 && status !== 408 && status !== 499 ? "refused" : "unknown";
}
