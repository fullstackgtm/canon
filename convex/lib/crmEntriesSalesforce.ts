/**
 * What a logged call, note or meeting is in Salesforce, and what Salesforce's answers mean (docs/crm-salesforce-writeback.md).
 * Pure. The admin's example (src/components/crm/crm-writing.tsx) and the real request are made by the same `salesforceRequest`.
 */
import { v, type Infer } from "convex/values";
import type { EntryKind, EntryReason, EntryTarget } from "./crmEntries.ts";
import { normalizeSfId } from "../../engine/src/sync/salesforceImport/mapping.ts";

export const SALESFORCE_ENTRY: Record<EntryKind, "Task" | "Event"> = { call: "Task", note: "Task", meeting: "Event" };
export const SALESFORCE_TARGET: Record<EntryTarget, "Account" | "Contact" | "Opportunity"> = { account: "Account", contact: "Contact", deal: "Opportunity" };
/** Salesforce refuses a longer description. */
export const DESCRIPTION_MAX = 32_000;
const STRING_MAX = 255;

export type Written = "Task" | "Event" | "Opportunity";
/** What the user Canon connects as has to be allowed to set. Not an opportunity's amount: many orgs lock it because products make it, and a deal says so where it is changed. */
const NEEDED: Record<Written, readonly string[]> = {
  Task: ["Subject", "Description", "Status", "ActivityDate", "TaskSubtype", "OwnerId", "WhoId", "WhatId"],
  Event: ["Subject", "Description", "StartDateTime", "EndDateTime", "Location", "OwnerId", "WhoId", "WhatId"],
  Opportunity: ["StageName", "CloseDate"],
};
/** An org without a phone system connected has no use for these, and can refuse them: then the description says it. */
const CALL_FIELDS = ["CallType", "CallDurationInSeconds", "CallDisposition"] as const;

type Described = { createable?: boolean; updateable?: boolean; fields?: Array<{ name: string; label?: string; createable?: boolean; updateable?: boolean; picklistValues?: Array<{ value: string; active?: boolean }> }> };

/** What an org takes, as its own description of the object says for the connected user. */
export const salesforceTakes = v.object({
  /** The status that says a task is done. */
  status: v.string(),
  /** Those of `CALL_FIELDS` it takes. */
  callFields: v.array(v.string()),
  /** Whether customers can be shown an activity in a portal, so that this one has to say no. */
  portal: v.boolean(),
  /** The entry's owner's time zone, for the day of a task. */
  timeZone: v.string(),
});
export type SalesforceTakes = Infer<typeof salesforceTakes>;

/** The fields of `object` the connected user may not set, or null when they may not make (change, for an opportunity) one at all. */
export function missingIn(object: Written, described: Described): string[] | null {
  const verb = object === "Opportunity" ? "updateable" : "createable";
  if (!described[verb]) return null;
  const may = new Set(described.fields?.filter((f) => f[verb]).map((f) => f.name));
  return NEEDED[object].filter((f) => !may.has(f));
}

export function takesOf(object: "Task" | "Event", described: Described, closed: readonly string[], timeZone: string): SalesforceTakes | null {
  // An event has no status.
  const status = closed.find((s) => s === "Completed") ?? closed[0] ?? (object === "Event" ? USUAL.status : undefined);
  if (!status) return null;
  const field = new Map(described.fields?.filter((f) => f.createable).map((f) => [f.name, f]));
  const directions = field.get("CallType")?.picklistValues?.filter((p) => p.active !== false).map((p) => p.value) ?? [];
  return {
    status, timeZone, portal: field.has("IsVisibleInSelfService"),
    callFields: CALL_FIELDS.filter((f) => field.has(f) && (f !== "CallType" || (directions.includes("Inbound") && directions.includes("Outbound")))),
  };
}

/** Everything as most orgs take it, for the admin's example. */
export const USUAL: SalesforceTakes = { status: "Completed", callFields: [...CALL_FIELDS], portal: false, timeZone: "UTC" };

// Where it goes ------------------------------------------------------------------

/** A record in Salesforce, with the account it is on. */
export type SalesforcePlace = { object: EntryTarget; id: string; accountId?: string };
/**
 * The one person and the one other record an activity can be on: the opportunity, else the account. `shows` says whether the entry is then on a record too.
 */
export function placeOf(on: readonly SalesforcePlace[]): { who?: string; what?: string; shows: (id: string) => boolean } {
  const first = (object: EntryTarget) => on.find((t) => t.object === object);
  const what = first("deal") ?? first("account");
  const who = first("contact");
  const shown = [who?.id, what?.id, what ? (what.object === "deal" ? what.accountId : undefined) : who?.accountId];
  return { ...(who ? { who: who.id } : {}), ...(what ? { what: what.id } : {}), shows: (id) => shown.includes(id) };
}

// What is written ----------------------------------------------------------------

export type SalesforceRequest = { object: "Task" | "Event"; properties: Record<string, string | number | boolean>; on: [] };

const OUTCOME: Record<string, string> = {
  connected: "Connected", no_answer: "No answer", left_voicemail: "Left voicemail", busy: "Busy", wrong_number: "Wrong number",
  scheduled: "Scheduled", completed: "Completed", rescheduled: "Rescheduled", no_show: "No show", canceled: "Canceled",
};
const said = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const cut = (text: string, max = STRING_MAX) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);
/** The day it is there at that moment, as Salesforce writes a date. */
function dayIn(at: number, timeZone: string): string {
  const parts = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  try { return parts(timeZone); } catch { return parts("UTC"); }
}

export function salesforceRequest(e: {
  kind: EntryKind; values: Record<string, unknown>; createdAt: number; by: string; ref: string; ownerId?: string; on: readonly SalesforcePlace[]; takes: SalesforceTakes;
}): SalesforceRequest {
  const { kind, values, takes } = e;
  const text = said(kind === "note" ? values.body : values.notes);
  const title = kind === "note" ? cut(`Note: ${text?.split(/\r?\n/)[0].trim() ?? ""}`, 80) : said(kind === "call" ? values.subject : values.title) ?? (kind === "call" ? "Call" : "Meeting");
  const outcome = OUTCOME[String(values.outcome)] ?? null;
  const seconds = number(values.durationSeconds);
  const direction = values.direction === "inbound" ? "Inbound" : values.direction === "outbound" ? "Outbound" : null;
  const place = said(values.location);
  const has = (field: (typeof CALL_FIELDS)[number]) => takes.callFields.includes(field);

  const own: SalesforceRequest["properties"] = {};
  /** What has no field of its own there goes above the text. */
  const lines: string[] = title.length > STRING_MAX ? [title] : [];
  if (kind === "meeting") {
    const start = number(values.startAt) ?? e.createdAt;
    own.StartDateTime = new Date(start).toISOString();
    own.EndDateTime = new Date(Math.max(start, number(values.endAt) ?? start)).toISOString();
    if (place) own.Location = cut(place);
    if (outcome) lines.push(`Outcome: ${outcome}`);
  } else {
    Object.assign(own, { TaskSubtype: kind === "call" ? "Call" : "Task", Status: takes.status, ActivityDate: dayIn((kind === "call" ? number(values.callAt) : null) ?? e.createdAt, takes.timeZone) });
  }
  if (kind === "call") {
    if (direction && has("CallType")) own.CallType = direction;
    else if (direction) lines.push(`Direction: ${direction}`);
    if (seconds !== null && has("CallDurationInSeconds")) own.CallDurationInSeconds = Math.round(seconds);
    else if (seconds !== null) lines.push(`Length: ${Math.max(1, Math.round(seconds / 60))} min`);
    if (outcome && has("CallDisposition")) own.CallDisposition = outcome;
    else if (outcome) lines.push(`Result: ${outcome}`);
  }
  const { who, what } = placeOf(e.on);
  return {
    object: SALESFORCE_ENTRY[kind], on: [],
    properties: {
      Subject: cut(title), ...own,
      Description: [lines.join("\n"), text, `Logged in Canon by ${e.by}. Ref ${e.ref}`].filter(Boolean).join("\n\n"),
      ...(who ? { WhoId: who } : {}), ...(what ? { WhatId: what } : {}), ...(e.ownerId ? { OwnerId: e.ownerId } : {}),
      ...(takes.portal ? { IsVisibleInSelfService: false } : {}),
    },
  };
}

// What Salesforce answered -------------------------------------------------------

export type SalesforceAnswer = { answer: "written"; id: string } | { answer: "later" | "unknown" } | { answer: "refused"; reason: EntryReason; said?: string; fields?: string[] };

const SAID_MAX = 200;
/** Those whose message names the fields when their list is empty. */
const NAMES_FIELDS = new Set(["REQUIRED_FIELD_MISSING", "INVALID_FIELD_FOR_INSERT_UPDATE"]);
const LATER = new Set(["INVALID_SESSION_ID", "REQUEST_LIMIT_EXCEEDED", "UNABLE_TO_LOCK_ROW"]);
const REASONS: Record<string, EntryReason> = {
  REQUIRED_FIELD_MISSING: "required", STRING_TOO_LONG: "too_long",
  INACTIVE_OWNER_OR_USER: "owner", OPERATION_WITH_INVALID_USER_TYPE_EXCEPTION: "owner", TRANSFER_REQUIRES_READ: "owner",
  INSUFFICIENT_ACCESS: "no_access", INSUFFICIENT_ACCESS_OR_READONLY: "no_access", INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY: "no_access", INVALID_CROSS_REFERENCE_KEY: "no_access",
  ENTITY_IS_DELETED: "no_match", INVALID_FIELD: "not_allowed", INVALID_FIELD_FOR_INSERT_UPDATE: "not_allowed", CANNOT_INSERT_UPDATE_ACTIVATE_ENTITY: "rule", INVALID_TYPE: "not_allowed",
  API_DISABLED_FOR_ORG: "not_allowed", FIELD_CUSTOM_VALIDATION_EXCEPTION: "rule", CANNOT_EXECUTE_FLOW_TRIGGER: "rule",
};
type SalesforceError = { answer: "later" | "unknown" } | { answer: "refused"; code: string; message: string; fields: string[] };
/** What an answer that is no success says. Only a 4xx that carries Salesforce's own error list says that nothing was written. */
export function errorOf(status: number | null, body: unknown): SalesforceError {
  const error = Array.isArray(body) ? body[0] as { errorCode?: unknown; message?: unknown; fields?: unknown } | undefined : undefined;
  const code = error?.errorCode;
  if (status === null || status < 400 || status >= 500 || status === 408 || typeof code !== "string" || code === "UNKNOWN_EXCEPTION") return { answer: "unknown" };
  if (LATER.has(code)) return { answer: "later" };
  const message = typeof error?.message === "string" ? error.message.replace(/\s+/g, " ").trim() : "";
  const fields = Array.isArray(error?.fields) ? error.fields.filter((f): f is string => typeof f === "string") : [];
  // Some of them name the fields in the message only.
  return { answer: "refused", code, message, fields: fields.length || !NAMES_FIELDS.has(code) ? fields : /(?:\[|fields?: )([\w, ]+)/.exec(message)?.[1].split(/,\s*/) ?? [] };
}
/**
 * What the answer to the one request says. A server error, a proxy's page, an answer without an id or none at all (null)
 * says nothing, and the entry is never sent again after it.
 */
export function salesforceAnswer(status: number | null, body: unknown): SalesforceAnswer {
  if (status === 200 || status === 201) {
    const made = body as { id?: unknown; success?: unknown } | null;
    const id = typeof made?.id === "string" && made.success !== false ? normalizeSfId(made.id) : undefined;
    return id ? { answer: "written", id } : { answer: "unknown" };
  }
  const error = errorOf(status, body);
  if (error.answer !== "refused") return error;
  const reason = REASONS[error.code] ?? "refused";
  return {
    answer: "refused", reason,
    ...((reason === "rule" || reason === "refused") && error.message ? { said: cut(error.message, SAID_MAX) } : {}),
    ...(reason === "required" ? { fields: error.fields } : {}),
  };
}

const DEAL_REASONS: Record<string, EntryReason> = {
  ...REASONS, REQUIRED_FIELD_MISSING: "needs", NOT_FOUND: "gone", ENTITY_IS_DELETED: "gone", ENTITY_IS_LOCKED: "locked", INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST: "no_stage",
};
/**
 * What the answer to a deal's PATCH says. Its own words are shown only where someone in the org wrote them for this: other
 * messages can carry another record's data, so their code stands for them. 412: the record changed since it was read.
 */
export function salesforceDealAnswer(status: number | null, body: unknown): { answer: "written" | "later" | "unknown" } | { answer: EntryReason; said?: string; fields: string[] } {
  if (status === 200 || status === 204) return { answer: "written" };
  if (status === 412) return { answer: "later" };
  const error = errorOf(status, body);
  if (error.answer !== "refused") return error;
  const reason = DEAL_REASONS[error.code] ?? "refused";
  return {
    answer: reason, fields: error.fields,
    ...(reason === "rule" ? (error.code === "FIELD_CUSTOM_VALIDATION_EXCEPTION" && error.message ? { said: cut(error.message, SAID_MAX) } : {}) : reason === "refused" ? { said: cut(error.code, SAID_MAX) } : {}),
  };
}

/** Salesforce's own names of fields its description leaves out when the user may not see them. */
const FIELD_NAME: Record<string, string> = {
  Description: "Comments", ActivityDate: "Due Date", TaskSubtype: "Task Subtype", OwnerId: "Assigned To", WhoId: "Name", WhatId: "Related To", StartDateTime: "Start", EndDateTime: "End", StageName: "Stage", CloseDate: "Close Date",
};
/** What the org calls these fields. */
export const labelsOf = (described: Described, fields: readonly string[]): string =>
  cut(fields.map((name) => described.fields?.find((f) => f.name === name)?.label ?? FIELD_NAME[name] ?? name).join(", "), SAID_MAX);
