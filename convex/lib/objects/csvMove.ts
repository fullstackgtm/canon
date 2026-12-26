/**
 * Moving from another CRM with its exported files (docs/crm-move.md). A row of such a file carries the old CRM's id and
 * the ids of the records it is about. This file knows the headers those exports use, and rewrites each row into the
 * cells the ordinary CSV readers take (csvImport.ts, csvRecords.ts): references as the Canon records their ids lead to,
 * a won or lost status as the pipeline's stage, a call never made as a task. convex/csvImports.ts looks the ids up and
 * runs everything after that as it does for any CSV.
 *
 * Pure. No Node-only imports: Convex and the browser share it.
 */
import type { ActivityObject } from "../activities.ts";
import { fnv1a, fnv1a32 } from "../../../engine/src/portable/hash.ts";
import { normalizeDomain, normalizeEmail } from "../canon/identity.ts";
import { htmlToText } from "../emailLog/mime.ts";
import { stageOutcome, type Pipeline } from "../pipelines.ts";
import { allValuesOf } from "./registry.ts";
import { saysProspect } from "../customers.ts";
import { addressIn, customerCell, namesCustomers, norm, normalizeDay, plainRecords, unsettledCell, valueChoices, type CoerceError, type ImportMapping, type ReadRow, type RowPerson, type ValueMap } from "./csvImport.ts";
import { columnFormats, joinedCell, openFormats, unsettled, type ColumnFormat, type FormatColumn } from "./cellFormats.ts";
import { activityKind, parseDateCell, type Column, type RecordRead } from "./csvRecords.ts";

/** What a file of the move holds. Activities of several types share one file in some CRMs. */
export type MoveObject = "account" | "contact" | "deal" | "activity";
/** One file to bring in: the object it is imported as, the type of a row with no Type cell, and where the CRM exports it. */
export type MoveFile = { object: MoveObject; kind?: ActivityObject; label: string; where: string };
export type MoveCrm = { key: string; label: string; before: string; files: readonly MoveFile[]; cannot?: string };

const NOTES = { object: "activity", kind: "note", label: "Notes" } as const;

/** The CRMs whose export headers Canon knows, with what to export, in the order Canon wants the files. */
export const MOVE_CRMS: readonly MoveCrm[] = [
  {
    key: "pipedrive", label: "Pipedrive",
    before: "An admin exports each file from Tools and apps > Export data, as CSV. In a list's own export, first add the ID columns to the list: they tie the files together.",
    files: [
      { object: "account", label: "Organizations", where: "Export data > Organizations" },
      { object: "contact", label: "People", where: "Export data > People" },
      { object: "deal", label: "Deals", where: "Export data > Deals" },
      { object: "activity", kind: "task", label: "Activities", where: "Export data > Activities" },
      { ...NOTES, where: "Export data > Notes" },
    ],
  },
  {
    key: "zoho", label: "Zoho CRM",
    before: "An admin exports each module from Setup > Data Administration > Export. Zoho sends a zip: open it, and use the CSV files inside.",
    files: [
      { object: "account", label: "Accounts", where: "Export > Accounts" },
      { object: "contact", label: "Contacts", where: "Export > Contacts" },
      { object: "deal", label: "Deals", where: "Export > Deals" },
      { object: "activity", kind: "task", label: "Tasks", where: "Export > Tasks" },
      { object: "activity", kind: "call", label: "Calls", where: "Export > Calls" },
      { object: "activity", kind: "meeting", label: "Meetings", where: "Export > Meetings" },
      { ...NOTES, where: "Export > Notes" },
    ],
  },
  {
    key: "attio", label: "Attio",
    before: "An admin exports everything from Workspace settings > General > Export workspace data. Attio sends a zip: open it, and use the CSV files inside.",
    files: [
      { object: "account", label: "Companies", where: "The Companies file" },
      { object: "contact", label: "People", where: "The People file" },
      { object: "deal", label: "Deals", where: "The Deals file" },
      { object: "activity", kind: "task", label: "Tasks", where: "The Tasks file" },
      { ...NOTES, where: "The Notes file" },
    ],
    cannot: "Attio doesn't export emails or meetings.",
  },
  {
    key: "close", label: "Close",
    before: "Export each file from the Leads page > More > Export, as CSV with all fields.",
    files: [
      { object: "account", label: "Leads", where: "Export > Leads" },
      { object: "contact", label: "Contacts", where: "Export > Contacts" },
      { object: "deal", label: "Opportunities", where: "Export > Opportunities" },
    ],
    cannot: "Close exports notes, calls and tasks only as JSON, which Canon doesn't read.",
  },
];

/** The files of a CRM Canon has no layout for: the person matches the columns Canon can't. */
export const OTHER_CRM: Omit<MoveCrm, "key" | "label"> = {
  before: "Export each of these as a CSV file, with every column. Include the ID columns: they tie the files together.",
  files: [
    { object: "account", label: "Companies", where: "Often called accounts or organizations" },
    { object: "contact", label: "People", where: "Often called contacts" },
    { object: "deal", label: "Deals", where: "Often called opportunities" },
    { object: "activity", kind: "task", label: "Tasks and activities", where: "Calls, meetings and tasks" },
    { ...NOTES, where: "Notes on companies, people and deals" },
  ],
};

/** A move's key from the CRM's name: a known CRM's own, else the name's letters and digits. */
export function moveKey(name: string): string {
  const key = norm(name);
  return MOVE_CRMS.find((c) => norm(c.label) === key || c.key === key)?.key ?? key.slice(0, 40);
}

/** The external-id provider a file's own ids are claimed under. A CRM may number its notes and its activities each from 1, so the file they came in keeps them apart. */
export const moveProvider = (crm: string, object: MoveObject, kind?: string) => `move:${crm}:${object === "activity" ? kind ?? object : object}`;

const ID_COLUMN = { apiName: "sourceId", label: "ID in the old CRM" };
const COMPANY_ID = { apiName: "companyId", label: "Company ID in the old CRM" };
const PERSON_ID = { apiName: "personId", label: "Person ID in the old CRM" };
const CREATED = { apiName: "createdOn", label: "Created date" };
const OWNER = { apiName: "owner", label: "Owner (a member's email or name)" };

/** The columns only a move reads, beside the object's own. */
export const MOVE_COLUMNS: Readonly<Record<MoveObject, readonly Column[]>> = {
  account: [ID_COLUMN, OWNER],
  contact: [ID_COLUMN, COMPANY_ID, OWNER, { apiName: "firstName", label: "First name" }, { apiName: "lastName", label: "Last name" }],
  deal: [
    ID_COLUMN, COMPANY_ID, PERSON_ID, CREATED,
    { apiName: "status", label: "Status (open, won or lost)" }, { apiName: "wonOn", label: "Won date" }, { apiName: "lostOn", label: "Lost date" }, { apiName: "closedOn", label: "Closed date" },
  ],
  activity: [
    ID_COLUMN, COMPANY_ID, PERSON_ID, { apiName: "dealId", label: "Deal ID in the old CRM" }, { apiName: "relatedId", label: "Related record's ID in the old CRM" }, CREATED,
    { apiName: "done", label: "Done (yes or no)" }, { apiName: "doneOn", label: "Done date" },
    { apiName: "personName", label: "Person (name)" }, { apiName: "callLength", label: "Call duration (minutes:seconds)" },
  ],
};

/** `field: header, header`: the headers (normalized) that fill a field, the wanted one first. */
const headers = (by: Record<string, string>) => new Map(Object.entries(by).flatMap(([field, list]) => list.split(" ").map((h, rank) => [h, { field, rank }] as const)));

const COMPANY_IDS = "companyid accountnameid accountid organizationid leadid associatedcompanyid";
const COMPANY_NAMES = "company companyname accountname account organization organizationname leadname associatedcompany";
const PERSON_IDS = "personid contactid contactnameid contactpersonid associatedpersonid";
const OWNERS = "owner ownername username assignedto assignedtouser user";
const CREATED_ON = "createdtime createdat created createddate createdon datecreated addtime";

/** Headers by object, once an object's own prefix ("Deal - ") is off. */
const HEADERS: Readonly<Record<MoveObject, ReturnType<typeof headers>>> = {
  account: headers({
    sourceId: "id recordid organizationid accountid companyid leadid",
    name: "name organizationname accountname companyname displayname leadname", domain: "domain domains website url", phone: "phone primaryphone",
    industry: "industry", employees: "employees numberofemployees employeecount", annualRevenue: "annualrevenue", country: "country countryofaddress billingcountry addresscountry",
    city: "city billingcity cityofaddress addresscity billingaddresscity", linkedinUrl: "linkedin linkedinprofile linkedinurl", description: "description",
    // Every CRM has its own column that says who is a customer. Its other words say nothing of that (customerCell).
    customerStatus: "customerstatus lifecyclestage accounttype companytype type leadstatus statuslabel status label labels", renewalDate: "renewaldate renewal nextrenewaldate nextrenewal renewson contractenddate contractend contractrenewaldate subscriptionenddate", owner: `accountowner organizationowner companyowner leadowner ${OWNERS}`,
  }),
  contact: headers({
    sourceId: "id recordid personid contactid", fullName: "name fullname contactname personname", firstName: "firstname", lastName: "lastname", title: "jobtitle title",
    companyId: COMPANY_IDS, company: COMPANY_NAMES, owner: `contactowner personowner ${OWNERS}`, linkedinUrl: "linkedin linkedinprofile linkedinurl",
    email: "email emailwork primaryemail emailaddresses emailaddress", additionalEmails: "emailhome emailother secondaryemail otheremail",
    phone: "phone phonework primaryphone phonenumbers phonenumber mobile phonemobile", additionalPhones: "phonehome homephone phoneother otherphone",
    lastContactedOn: "lastcontacted lastcontactedon lastcontacteddate lastcontactdate lastcontact",
  }),
  deal: headers({
    sourceId: "id recordid dealid opportunityid", name: "title dealname opportunityname name dealtitle", amount: "value dealvalue amount", currency: "currencyofvalue currency valuecurrency",
    stage: "stage dealstage stagename statuslabel", status: "status dealstatus statustype", pipeline: "pipeline pipelinename", closeDate: "expectedclosedate closingdate closedate",
    wonOn: "wontime datewon wondate", lostOn: "losttime datelost lostdate", closedOn: "dealclosedon closedon closedtime", createdOn: `dealcreated ${CREATED_ON}`,
    companyId: COMPANY_IDS, company: COMPANY_NAMES, personId: PERSON_IDS, contactName: "contactname contactperson associatedpeople", contactEmail: "contactemail",
    owner: `dealowner opportunityowner ${OWNERS}`, dealType: "type dealtype", nextStep: "nextstep", lossReason: "lostreason lossreason reasonforloss closedlostreason", description: "description note notes",
    lastContactedOn: "lastcontacted lastcontactedon lastcontacteddate lastcontactdate lastcontact",
  }),
  activity: headers({
    sourceId: "id recordid activityid noteid taskid callid meetingid eventid", type: "type activitytype", subject: "subject title notetitle callsubject", body: "note content notecontent description body text",
    companyId: COMPANY_IDS, company: COMPANY_NAMES, personId: PERSON_IDS, personName: "personname contactname contactperson", dealId: "dealid opportunityid dealnameid", deal: "dealtitle dealname deal opportunityname",
    relatedId: "relatedtoid whatid parentidid parentid", owner: `noteowner taskowner callowner eventowner hostname host ${OWNERS}`,
    dueDate: "duedate due deadline", date: "callstarttime from starttime date", endAt: "to endtime", createdOn: CREATED_ON, done: "done iscompleted completed", doneOn: "markedasdonetime closedtime completedat",
    status: "status", priority: "priority", location: "location", direction: "calltype direction", durationSeconds: "calldurationinseconds durationseconds", callLength: "callduration duration", outcome: "outcome callresult",
  }),
};

/** An export that prefixes every header with its object ("Deal - Title") names other objects' columns the same way. */
const PREFIX = /^(organization|person|deal|activity|note|lead) - /i;
const OWN_PREFIX: Readonly<Record<MoveObject, readonly string[]>> = { account: ["organization"], contact: ["person"], deal: ["deal", "lead"], activity: ["activity", "note"] };
/** What another object's column is to this one: whose name it gives. Its other details belong to that object's own file. */
const REFERENCE = /^(id|name|title)$/;

/** A header as the tables above name it, or null for a detail of another object. */
function headerKey(object: MoveObject, header: string): string | null {
  const prefix = PREFIX.exec(header.trim())?.[1].toLowerCase();
  if (!prefix) return norm(header);
  const rest = norm(header.trim().slice(prefix.length + 3));
  if (OWN_PREFIX[object].includes(prefix)) return rest;
  return REFERENCE.test(rest) ? `${prefix}${rest}` : null;
}

/** Whether a column is a detail of another kind of record, which that record's own file brings. */
export const isAnothers = (object: MoveObject, header: string) => headerKey(object, header) === null;

/** A column's name without its own record's prefix: "Region" for a company file's "Organization - Region". */
export const plainHeader = (object: MoveObject, header: string) =>
  OWN_PREFIX[object].includes(PREFIX.exec(header.trim())?.[1].toLowerCase() ?? "") ? header.trim().replace(PREFIX, "") : header;

/** Fields that take every column that names them: a second phone is one more phone. */
const MANY: Readonly<Record<string, string>> = { email: "additionalEmails", phone: "additionalPhones", additionalEmails: "additionalEmails", additionalPhones: "additionalPhones" };

/** Match an export's headers. A field takes its most telling header; a first and last name together win over a whole name. `records`: the file, to tell which column says who is a customer. */
export function autoMapMove(object: MoveObject, columns: readonly Column[], header: readonly string[], records?: readonly string[][]): (string | null)[] {
  const allowed = new Set(columns.map((c) => c.apiName));
  const hits = header.map((h, i) => {
    const key = headerKey(object, h);
    const hit = key === null ? null : HEADERS[object].get(key) ?? null;
    return hit?.field === "customerStatus" && !namesCustomers(key!, records?.slice(1).map((r) => r[i] ?? "")) ? null : hit;
  });
  const best = new Map<string, number>();
  hits.forEach((hit, i) => {
    const held = hit && best.get(hit.field);
    if (hit && (held === undefined || held === null || hit.rank < hits[held]!.rank)) best.set(hit.field, i);
  });
  const parted = best.has("firstName") && best.has("lastName");
  return hits.map((hit, i) => {
    if (!hit) return null;
    if ((hit.field === "firstName" || hit.field === "lastName") && !parted && best.has("fullName")) return null;
    if (hit.field === "fullName" && parted) return null;
    const field = best.get(hit.field) === i ? hit.field : MANY[hit.field] ?? null;
    return field && allowed.has(field) ? field : null;
  });
}

/** Words other CRMs use for a value Canon has under another name. A person's own choice (the review step) comes after, and wins. */
export const MOVE_VALUES: ValueMap = [
  { field: "priority", from: "medium", to: "normal" }, { field: "priority", from: "highest", to: "high" }, { field: "priority", from: "lowest", to: "low" },
  { field: "status", from: "waiting for input", to: "waiting" }, { field: "status", from: "waiting on someone else", to: "waiting" }, { field: "status", from: "to do", to: "not_started" }, { field: "status", from: "open", to: "not_started" }, { field: "status", from: "done", to: "completed" },
  { field: "type", from: "lunch", to: "meeting" }, { field: "type", from: "deadline", to: "task" }, { field: "type", from: "email", to: "task" },
  { field: "dealType", from: "existing business", to: "expansion" }, { field: "dealType", from: "-none-", to: "" },
  { field: "direction", from: "missed", to: "" },
];

/** The ids a CRM's records already have in Canon. `held`: every record that has one; `any`: whether a file with ids came in; `archived`: the records archived since. */
export type Claims = { of: ReadonlyMap<string, string>; held: ReadonlySet<string>; any: boolean; archived: ReadonlySet<string> };

/** What a row's id columns say, as written. */
export type RowIds = Partial<Record<"sourceId" | "companyId" | "personId" | "dealId" | "relatedId", string>>;
const ID_FIELDS = ["sourceId", "companyId", "personId", "dealId", "relatedId"] as const;

const cellsOf = (mapping: ImportMapping, cells: readonly string[], field: string) =>
  mapping.flatMap((m, col) => (m === field && (cells[col] ?? "").trim() ? [cells[col].trim()] : []));

export const rowIds = (mapping: ImportMapping, records: readonly string[][]): RowIds[] =>
  records.slice(1).map((cells) => Object.fromEntries(ID_FIELDS.flatMap((f) => {
    const id = cellsOf(mapping, cells, f)[0];
    return id ? [[f, id.slice(0, 200)]] : [];
  })));

/** The Canon record each reference leads to, by kind and old id: what a cell of the rewritten row names. `archived`: ids of records archived in Canon. */
export type References = Readonly<Record<"company" | "person" | "deal", { of: ReadonlyMap<string, string>; any: boolean; archived: ReadonlySet<string> }>>;

export type MoveOptions = {
  object: MoveObject; kind?: string; mapping: ImportMapping; records: readonly string[][]; valueMap: ValueMap; refs: References;
  pipelines: readonly Pipeline[]; now: number;
  /** The file holds amounts in cents (Close's API does). */
  cents?: boolean;
  /** The type an activity already came in as, by its old id: it keeps it. */
  kinds?: ReadonlyMap<string, string>;
  /** How each number and date column is written (columnFormats). */
  formats?: readonly ColumnFormat[];
};

/** What the ordinary readers don't carry, by file row. */
export type MoveRow = { oldId?: string; warnings: string[]; people: RowPerson[]; createdAt?: number };
export type Moved = { mapping: (string | null)[]; records: string[][]; rows: ReadonlyMap<number, MoveRow>; refused: ReadonlyMap<number, Extract<ReadRow, { kind: "skip" | "error" }>> };

const list = (cells: readonly string[]) => [...new Set(cells.flatMap((c) => c.split(/[;,\n]/)).map((s) => s.trim().replace(/^'/, "")).filter(Boolean))];
/** A note's text. Only a tag HTML has makes it HTML: `<ana@example.com>` is what someone wrote. */
const TAG = /<\/?(?:p|div|br|span|a|ul|ol|li|b|i|u|s|strong|em|h[1-6]|hr|table|thead|tbody|tr|td|th|blockquote|pre|code|img|font|html|head|body|meta|style)(?:\s[^>]*)?\/?>/i;
const text = (s: string) => (TAG.test(s) ? htmlToText(s) : s);
const DATES = new Set(["createdOn", "closeDate", "wonOn", "lostOn", "closedOn", "dueDate", "doneOn", "date", "endAt"]);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The clock and zone a date cell ends with, as ISO writes them ("" without one): ` 2:05 PM` is `T14:05`. */
const clockOf = (cell: string): string => {
  const [, h, rest, half, zone = ""] = /[ T](\d{1,2})(:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(AM|PM)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(cell) ?? [];
  if (!h) return "";
  const hour = half ? (Number(h) % 12) + (half.toUpperCase() === "PM" ? 12 : 0) : Number(h);
  return `T${String(hour).padStart(2, "0")}${rest}${zone}`;
};
const YES = new Set(["done", "yes", "true", "1", "y", "completed", "complete", "closed"]);

/** The columns of a moved file that hold numbers and dates: those of the record's own fields (`own`), and the old CRM's dates beside them. */
export const moveFormatColumns = (object: MoveObject | null, mapping: ImportMapping, own: readonly FormatColumn[]): FormatColumn[] => (object
  ? [...own, ...mapping.flatMap((field, column) => (field && DATES.has(field) && !own.some((c) => c.column === column) ? [{ column, field, kind: "date" as const }] : []))]
  : [...own]);

/** The formats of a moved file's columns where readMove put them: one column per field. */
export const movedFormats = (formats: readonly ColumnFormat[], mapping: ImportMapping): ColumnFormat[] => {
  const by = openFormats(formats);
  return mapping.flatMap((field, column) => (field && by.has(field) ? [{ ...by.get(field)!, column }] : []));
};

/**
 * Rewrite the file's rows for the ordinary readers: one column per field, each reference as the record it leads to.
 * A reference whose id leads nowhere is dropped, with a warning, once records of its kind have ids; before that the
 * name or email beside it is left for the reader to match.
 */
export function readMove(o: MoveOptions): Moved {
  const { object, mapping, refs, pipelines, now } = o;
  const choice = valueChoices(o.valueMap);
  const formats = o.formats ?? columnFormats(moveFormatColumns(object, mapping, []), o.records, { american: true });
  const records = plainRecords(o.records, formats, o.cents && object === "deal" ? mapping.flatMap((m, col) => (m === "amount" ? [col] : [])) : []);
  const formatOf = new Map(formats.map((f) => [f.column, f]));
  const kinds = new Map(formats.map((f) => [f.field, f.kind]));
  const fields: string[] = [];
  const out: Map<string, string>[] = [];
  const rows = new Map<number, MoveRow>();
  const refused = new Map<number, Extract<ReadRow, { kind: "skip" | "error" }>>();
  const ids = rowIds(mapping, records);
  const repeats = new Map<string, number>();

  records.slice(1).forEach((cells, i) => {
    const row = i + 2;
    const cell = new Map<string, string>();
    out.push(cell);
    const at: MoveRow = { ...(ids[i].sourceId ? { oldId: ids[i].sourceId } : {}), warnings: [], people: [] };
    rows.set(row, at);
    const all = (f: string) => cellsOf(mapping, cells, f);
    const get = (f: string) => all(f)[0];
    const set = (f: string, value: string | undefined) => { if (value) cell.set(f, value); };
    const refuse = (error: CoerceError) => refused.set(row, { kind: "error", row, errors: [error] });
    /**
     * A date column's cell, read once: the day as it is written, and the time (noon without a clock, UTC without a
     * zone). One that can't be read is left off, and the row says so.
     */
    const dateIn = (f: string): { day: string; at: number } | null => {
      const col = mapping.findIndex((m, c) => m === f && (cells[c] ?? "").trim());
      if (col < 0) return null;
      const raw = cells[col].trim();
      const stamp = /^\d{12,14}$/.test(raw) ? Number(raw) : null;
      const format = formatOf.get(col);
      if (unsettled(format, raw)) {
        refuse(unsettledCell(f, (records[0][col] ?? "").trim() || f, "date", raw));
        return null;
      }
      const day = stamp === null ? normalizeDay(raw) : dayOf(stamp);
      const time = stamp ?? (day && (parseDateCell(day + clockOf(raw)) ?? parseDateCell(day)));
      if (day && time) return { day, at: time };
      const lost = `The date ${raw} can't be read, so it is left off`;
      if (/\d/.test(raw) && !at.warnings.includes(lost)) at.warnings.push(lost);
      return null;
    };
    const on = (f: string) => dateIn(f)?.day;
    const when = (f: string) => dateIn(f)?.at;

    // Everything the readers take as it is; what a move reads its own way is set below.
    for (const f of new Set(mapping)) {
      if (!f || (ID_FIELDS as readonly string[]).includes(f)) continue;
      const values = all(f);
      if (values.length) cell.set(f, f === "body" ? values.map(text).join("\n\n") : joinedCell(f === "description" ? values.map(text) : values, kinds.get(f)));
    }
    const owner = cell.get("owner");
    if (owner) {
      const to = choice("owner", owner);
      if (to !== undefined) cell.delete("owner");
      set("owner", to);
    }

    const archived = (what: string, id: string, name?: string) => {
      at.warnings.push(`${name ? `${name} (${id})` : `The ${what} with ID ${id}`} is archived in Canon, so it is not linked`);
      return null;
    };
    const refer = (what: "company" | "person" | "deal", id: string | undefined, name: string | undefined): string | null | undefined => {
      if (!id) return undefined;
      const found = refs[what].of.get(id);
      if (found) return found;
      if (refs[what].archived.has(id)) return archived(what, id, name);
      if (!refs[what].any && name) return undefined;
      at.warnings.push(`${name ? `${name} (${id})` : `The ${what} with ID ${id}`} isn't in Canon. Import it, then this file again, to link them`);
      return null;
    };
    const point = (what: "company" | "person" | "deal", field: string, id: string | undefined) => {
      const to = refer(what, id, cell.get(field));
      if (to === undefined) return;
      cell.delete(field);
      set(field, to ?? undefined);
    };

    if (object === "account") {
      set("domain", list(all("domain"))[0]);
      const said = get("customerStatus") ?? "";
      if (choice("customerStatus", said) === undefined && customerCell("customerStatus", said) === undefined) cell.delete("customerStatus");
      // The column may be left out of the import because no cell in it names a customer.
      if (!cell.has("customerStatus") && cells.some(saysProspect)) set("customerStatus", "Prospect");
    }
    if (object === "contact") {
      const parts = [get("firstName"), get("lastName")].filter(Boolean).join(" ");
      if (!get("fullName")) set("fullName", parts);
      cell.delete("firstName");
      cell.delete("lastName");
      const emails = [...all("email"), ...all("additionalEmails")];
      const good = list(emails).map(normalizeEmail).filter((e) => e.includes("@"));
      if (good.length) {
        set("email", good[0]);
        cell.delete("additionalEmails");
        set("additionalEmails", good.slice(1).join(";"));
      }
      const phones = list([...all("phone"), ...all("additionalPhones")]);
      set("phone", phones[0]);
      cell.delete("additionalPhones");
      set("additionalPhones", phones.slice(1).join(";"));
    }
    if (object !== "account") point("company", "company", ids[i].companyId);

    if (object === "deal") {
      const status = norm(get("status") ?? "");
      // Some CRMs don't name deals: one is called after its company, by name and not by the record its id leads to.
      if (!get("name")) set("name", get("company") ?? get("contactName") ?? (at.oldId && `Deal ${at.oldId}`));
      if (status === "deleted") refused.set(row, { kind: "skip", row, reason: "Deleted in the old CRM" });
      const person = refer("person", ids[i].personId, cell.get("contactName"));
      if (person) at.people.push({ id: person });
      else if (person === undefined) {
        const email = addressIn(cell.get("contactEmail"));
        const names = list(all("contactName"));
        at.people.push(...(email ? [{ email, ...(names[0] ? { name: names[0] } : {}) }] : names.map((name) => ({ name }))));
      }
      for (const f of ["contactName", "contactEmail"]) cell.delete(f);
      const named = cell.get("pipeline");
      let pipeline = pipelines.find((p) => p.isDefault) ?? pipelines[0];
      if (named) {
        cell.delete("pipeline");
        const to = choice("pipeline", named) ?? named;
        const found = pipelines.find((p) => p.name.toLowerCase() === to.toLowerCase());
        if (found) set("pipeline", (pipeline = found).name);
        // One pipeline takes every deal. With several, the person says which.
        else if (to && pipelines.length > 1) refuse({ field: "pipeline", message: `No pipeline named ${named}`, unmapped: named });
      }
      // The old CRM's own word for won or lost, unless the pipeline has a stage by that name.
      const stage = cell.get("stage");
      const word = norm(stage ?? "");
      const known = pipelines.flatMap((p) => p.stages).some((s) => s.active && (s.value.toLowerCase() === stage?.toLowerCase() || s.label.toLowerCase() === stage?.toLowerCase()));
      const closed = status === "won" || status === "lost" ? status : known || choice("stage", stage ?? "") !== undefined ? null : word === "won" || word === "closedwon" ? "won" : word === "lost" || word === "closedlost" ? "lost" : null;
      if (closed) {
        const last = pipeline?.stages.find((s) => s.active && s.forecastCategory === `closed_${closed}`);
        if (last) set("stage", last.value);
        else refuse({ field: "stage", message: `${pipeline?.name ?? "The pipeline"} has no stage for ${closed} deals. Add one, then import the file again` });
      }
      const chosen = (choice("stage", cell.get("stage") ?? "") ?? cell.get("stage") ?? "").toLowerCase();
      const into = [...(pipeline ? [pipeline] : []), ...pipelines].flatMap((p) => p.stages).find((s) => s.value.toLowerCase() === chosen || s.label.toLowerCase() === chosen);
      const outcome = into && stageOutcome(into);
      at.createdAt = when("createdOn");
      cell.delete("closeDate");
      set("closeDate", outcome?.isClosed ? on(outcome.isWon ? "wonOn" : "lostOn") ?? on("closedOn") ?? on("closeDate") ?? on("createdOn") ?? dayOf(now) : on("closeDate"));
    }

    if (object === "activity") {
      if (!at.oldId) {
        const text = fingerprint((f) => cellsOf(mapping, o.records[row - 1], f).join(" "));
        const n = repeats.get(text) ?? 0;
        repeats.set(text, n + 1);
        at.oldId = n ? `${text}-${n}` : text;
      }
      const typeCell = get("type");
      const to = typeCell === undefined ? undefined : choice("type", typeCell) ?? typeCell;
      if (to === "") refused.set(row, { kind: "skip", row, reason: `Left out: ${typeCell}` });
      let kind = to ? activityKind(to) : o.kind as ActivityObject | undefined;
      if (!kind && to) refuse({ field: "type", message: `${JSON.stringify(typeCell)} is not a note, task, call or meeting`, unmapped: typeCell });
      const word = norm(get("done") ?? get("status") ?? "");
      const done = YES.has(word) || when("doneOn") !== undefined;
      // A call in Canon is one that happened: one still to make is a task.
      if (kind === "call" && word && !done) kind = "task";
      const held = at.oldId ? o.kinds?.get(at.oldId) : undefined;
      if (held) kind = held as ActivityObject;
      set("type", kind);
      const created = when("createdOn"), due = when("dueDate"), began = when("date"), ended = when("doneOn");
      const until = when("endAt");
      cell.delete("endAt");
      if (until !== undefined) set("endAt", new Date(until).toISOString());
      cell.delete("date");
      const dated = kind === "note" ? created ?? began : kind === "task" ? created ?? (done ? ended ?? due : undefined) : began ?? due ?? ended ?? created;
      if (dated !== undefined) set("date", new Date(dated).toISOString());
      if (kind === "task") {
        cell.set("status", done ? "completed" : get("status") ?? "not_started");
        cell.delete("dueDate");
        set("dueDate", on("dueDate"));
      } else for (const f of ["status", "priority", "dueDate"]) cell.delete(f);
      if (kind !== "note" && !cell.has("subject")) set("subject", (cell.get("body") ?? typeCell ?? (kind ? `${kind[0].toUpperCase()}${kind.slice(1)}` : undefined))?.split("\n")[0].slice(0, 120));
      if (!cell.has("durationSeconds")) {
        const m = /^(?:(\d+):)?(\d{1,3}):(\d{2})$/.exec(get("callLength") ?? "");
        if (m) set("durationSeconds", String(Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3])));
      }
      // Zoho's Related To holds a deal, a company or a person, by an id no two of them share.
      const { relatedId } = ids[i];
      const related = relatedId === undefined ? undefined : (["deal", "company", "person"] as const).find((what) => refs[what].of.has(relatedId));
      const gone = relatedId === undefined || related ? undefined : (["deal", "company", "person"] as const).find((what) => refs[what].archived.has(relatedId));
      if (gone) archived(gone, relatedId!);
      else if (relatedId !== undefined && !related) at.warnings.push(`The record with ID ${relatedId} isn't in Canon. Import it, then this file again, to link them`);
      point("deal", "deal", ids[i].dealId ?? (related === "deal" ? relatedId : undefined));
      if (related === "company" && !ids[i].companyId) point("company", "company", relatedId);
      // The reader finds a person by email; one named beside no id is found by name at the row's company.
      const name = cell.get("personName");
      const personId = ids[i].personId ?? (related === "person" ? relatedId : undefined);
      const person = refer("person", personId, name ?? cell.get("person"));
      if (person !== undefined) cell.delete("person");
      set("person", person ?? undefined);
      if (person === undefined && !cell.has("person") && name) cell.set("person", name);
    }
    for (const f of cell.keys()) if (!fields.includes(f)) fields.push(f);
  });
  const own = new Set(MOVE_COLUMNS[object].map((c) => c.apiName));
  own.delete("owner");
  const kept = fields.filter((f) => !own.has(f) || (object === "activity" && f === "status"));
  return { mapping: kept, records: [kept, ...out.map((cell) => kept.map((f) => cell.get(f) ?? ""))], rows, refused };
}

/** What identifies a row of a file with no ids: what it says, when, and about whom, as written. Whether it is done may change. */
function fingerprint(cell: (field: string) => string): string {
  const said = ["type", "subject", "body", "date", "dueDate", "createdOn", "companyId", "company", "personId", "person", "personName", "dealId", "deal", "relatedId"].map(cell).join("\u0000");
  return `text-${fnv1a(said)}${fnv1a32(said, 0x01000193).toString(16).padStart(8, "0")}`;
}

/** A read row with what the move knows of it: its old id, the people its ids lead to, what was left off. */
export function annotate<R extends ReadRow | RecordRead>(read: readonly R[], moved: Moved): R[] {
  return read.map((r) => {
    const refused = moved.refused.get(r.row);
    if (refused) return refused as R;
    const at = moved.rows.get(r.row);
    if (!at || (r.kind !== "read" && r.kind !== "record")) return r;
    return {
      ...r, ...(at.oldId ? { oldId: at.oldId } : {}), ...(at.warnings.length ? { warnings: at.warnings } : {}),
      ...(at.people.length ? { person: at.people[0], others: at.people.slice(1) } : {}), ...(at.createdAt !== undefined && r.kind === "read" ? { createdAt: at.createdAt } : {}),
    };
  });
}

/** Who holds a website or email in Canon: its ledger stream (null: a record nobody worked), its register id and name. */
export type Holder = { stream: string | null; recordId: string | null; name: string };

/**
 * Give each website and email of the file to one row, and take it off a row whose record is another one. A row's id
 * says which record it is; an address never does once the record it leads to has an id of this CRM. A row with no id
 * has nothing but its address to go by, so one that loses it is left out.
 */
export function settleAddresses(object: "account" | "contact", rows: readonly ReadRow[], claims: Claims, holders: ReadonlyMap<string, Holder>): ReadRow[] {
  type Read = Extract<ReadRow, { kind: "read" }>;
  const field = object === "account" ? "domain" : "email";
  const label = (r: Read) => String(r.values[object === "account" ? "name" : "fullName"] ?? "").trim();
  const others = (r: Read) => (object === "contact" ? allValuesOf(null, r.values.additionalEmails).map(normalizeEmail).filter((e) => e !== r.key) : []);
  // A second row of one id is skipped later on; it holds no address meanwhile.
  const first = new Map<string, Read>();
  for (const r of rows) if (r.kind === "read" && r.oldId && !first.has(r.oldId)) first.set(r.oldId, r);
  const repeats = (r: Read) => !!r.oldId && first.get(r.oldId) !== r;
  const recordOf = (h: Holder | undefined) => h && (h.stream ?? h.recordId);
  const claimed = (r: Read) => (r.oldId ? claims.of.get(r.oldId) : undefined);
  const own = (r: Read) => claimed(r) ?? (r.key ? recordOf(holders.get(r.key)) : undefined);

  const main = new Map<string, Read[]>(), extra = new Map<string, Read[]>();
  for (const r of rows) {
    if (r.kind !== "read" || repeats(r)) continue;
    if (r.key) main.set(r.key, [...(main.get(r.key) ?? []), r]);
    for (const e of others(r)) extra.set(e, [...(extra.get(e) ?? []), r]);
  }
  const winner = new Map<string, Read | null>();
  for (const key of new Set([...main.keys(), ...extra.keys()])) {
    const holder = holders.get(key), mains = main.get(key) ?? [], extras = extra.get(key) ?? [];
    const withId = (all: readonly Read[]) => all.find((r) => r.oldId) ?? all[0];
    if (!holder) {
      winner.set(key, withId(mains) ?? extras[0] ?? null);
      continue;
    }
    // The row that is the holder already, else, for a record no id of this CRM has, a row that leads with the address.
    const taken = holder.stream !== null && claims.held.has(holder.stream);
    const free = taken ? [] : mains.filter((r) => !claimed(r));
    winner.set(key, [...mains, ...extras].find((r) => holder.stream !== null && claimed(r) === holder.stream)
      ?? (taken ? undefined : extras.find((r) => own(r) === recordOf(holder))) ?? free.find((r) => label(r).toLowerCase() === holder.name.trim().toLowerCase()) ?? withId(free) ?? null);
  }
  return rows.map((r): ReadRow => {
    if (r.kind !== "read") return r;
    const lost = (key: string) => winner.get(key) !== r;
    const values = { ...r.values };
    const { warnings: before = [] } = r;
    const warnings = [...before];
    let key = r.key;
    const gone = (what: string) => {
      const won = winner.get(what), by = won === r ? null : won;
      return `${what} belongs to ${(by ? label(by) : holders.get(what)?.name) || "another record"}`;
    };
    if (key && lost(key)) {
      if (!r.oldId) return { kind: "skip", row: r.row, reason: `${gone(key)}, and this row has no ID to tell them apart` };
      if (!repeats(r)) warnings.push(`${gone(key)}, so it is left off this one`);
      delete values[field];
      key = null;
    }
    const mine = others(r);
    // One that lost the address it was known by is not the record its others lead to.
    const other = r.key !== null && key === null && !claimed(r);
    const kept = mine.filter((e) => !lost(e) && !(other && holders.has(e)));
    if (kept.length !== mine.length) {
      if (!repeats(r)) for (const e of mine) if (!kept.includes(e)) warnings.push(`${gone(e)}, so it is left off this one`);
      if (kept.length) values.additionalEmails = kept;
      else delete values.additionalEmails;
    }
    return { ...r, key, values, ...(warnings.length ? { warnings } : {}) };
  });
}

/** A file's addresses, to look their holders up. */
export const addressesOf = (object: "account" | "contact", rows: readonly ReadRow[]) => [...new Set(rows.flatMap((r) =>
  (r.kind !== "read" ? [] : [...(r.key ? [object === "account" ? normalizeDomain(r.key) : r.key] : []), ...(object === "contact" ? allValuesOf(null, r.values.additionalEmails).map(normalizeEmail) : [])])))];
