/**
 * CSV import of companies, people and deals (CP10, docs/core-crm-parity.md):
 * parse a file, map its columns to registry fields, decide what every row
 * would do before anything is written, and write a company or person row
 * through the account and contact ledger (lib/canon/partyLedger.ts). Deals
 * are written by convex/csvImports.ts through the deal save path. Every other
 * object, and activities with their targets, is csvRecords.ts.
 *
 * Every row is written to the ledger as an `import` snapshot, source
 * `csv:<importId>:<row>`, where the import id is a digest of the file. A row
 * that matches a register row is promoted onto it, as a first edit is
 * (docs/cp0-object-layer.md, "One register"); a new one gets a stream the
 * projector inserts a register row for. Importing the same file again
 * re-asserts the same values from the same sources, which changes nothing.
 *
 * Pure apart from writeImportRow, which runs against PartyStores. No Node-only
 * imports: Convex actions, mutations and the browser share it.
 */
import { ConvexError } from "convex/values";
import { fnv1a, fnv1a32 } from "../../../engine/src/portable/hash.ts";
import { decodeWindows1252 } from "../emailLog/mime.ts";
import { ensureEntity, type ExternalId } from "../canon/ledger.ts";
import { accountExternalIds, contactExternalIds, normalizeDomain, normalizeEmail } from "../canon/identity.ts";
import {
  recordSeed, writeParty, type PartyObject, type PartyStores, type PartyValues, type PartyWriteResult,
  type RecordAccountSnapshot, type RecordContactSnapshot,
} from "../canon/partyLedger.ts";
import { planDealCreate, type DealCreateInput, type Pipeline } from "../pipelines.ts";
import { isCheckVerdict } from "../canon/policy.ts";
import { customerWord, saysNoCustomer, saysProspect, type CustomerStatus } from "../customers.ts";
import {
  bareFigure, cellCurrencies, columnFormats, currencyCell, NUMERIC_DAY, PERCENT, plainNumberCell, readNumber, unguarded, unsettled,
  type CellStyle, type ColumnFormat, type FileFormat, type FormatColumn, type FormatKind,
} from "./cellFormats.ts";
import { isCustomField, REGISTER_COLUMNS } from "./listSpec.ts";
import { coerce, DEAL_ROLES, isMultiValueType, readsAs, resolveObjectDef, STANDARD_OBJECTS, type CoerceError as FieldError, type DealRole, type FieldDef, type FieldValue, type ResolvedObjectDef } from "./registry.ts";

/**
 * `unmapped`: a cell that is no option of its picklist, or does not read as its custom field's type, as written; the reader can choose what it becomes.
 * `unsettled`: an amount or date that reads two ways, which the reader settles for its column (ReadOptions.formats).
 */
export type CoerceError = FieldError & { unmapped?: string; unsettled?: true };

export type ImportObject = PartyObject | "deal";
export const IMPORT_OBJECTS: readonly ImportObject[] = ["account", "contact", "deal"];
export const IMPORT_ROWS_MAX = 25_000;

/** The registry field (or import column, see IMPORT_COLUMNS) each column fills, by column position; null leaves the column out. */
export type ImportMapping = readonly (string | null)[];

/** The register row a dedupe key found: a row with a stream is written there, an unworked one is promoted. */
export type ImportMatch = { recordId: string; priorAccountId?: string; stream: string | null; snapshot: RecordAccountSnapshot | RecordContactSnapshot;
  /** Every value the register shows for the record: what an undo of this import puts back where the ledger held none. */
  shown?: Readonly<Record<string, FieldValue>>;
};
/** A Canon deal with a row's name: its company link, and whether a CRM sync links it to a CRM account instead (deals.ts companyLinkOf). */
export type DealMatch = { dealId: string; companyId: string | null; crmAccount: boolean; currency?: string; archived?: true; /** Found by the old CRM's id, not by name (csvMove.ts). */ byId?: true };

/** A row's Company cell against the register: a company found by domain or exact name, one this import creates, or a row error. */
export type CompanyLink = { kind: "linked"; companyId: string } | { kind: "created"; cell: string };
export type CompanyMiss = { kind: "unmatched"; cell: string } | { kind: "ambiguous"; cell: string; count: number };
export type CompanyMatch = CompanyLink | CompanyMiss | { kind: "displaced" } | { kind: "archived"; name: string };

/** A person on a deal's Contacts cell: an email and a role (`email:role`, `involved` when none is given). */
export type DealPerson = { email: string; role: DealRole };
/** The one person a prospect list's row names (its Contact name and Contact email): found by email, else by name at the deal's company. */
export type RowPerson = { email?: string; name?: string; /** Already found, by the old CRM's id (csvMove.ts). */ id?: string };
/** A deal's person as the preview resolved them. `keep`: only put them on the deal; a role they have, or their removal, stands. */
export type DealMember = { contactId: string; role: DealRole; keep?: true };

/** What the review step decided for a cell no option matches: import it as `to` (an option's value or label), or leave it out when `to` is empty. */
export type ValueMap = ReadonlyArray<{ field: string; from: string; to: string }>;
/** What new deals get where the file has nothing. A matched deal keeps its own. */
export type DealDefaults = { closeDate?: string; stage?: string };

/** The original operation survives matching, deduplication and completion of the other cell. */
export type CompanyInstruction<T> = Readonly<
  | { field: "company"; op: "promote"; targets: readonly T[] }
  | { field: "company" | "companies"; op: "add"; targets: readonly T[] }
>;

function companyInstructions(company: string | undefined, companies: string[], omittedList: boolean): CompanyInstruction<string>[] {
  const links: CompanyInstruction<string>[] = [];
  if (company) links.push(omittedList || companies.length
    ? { field: "company", op: "add", targets: [company] }
    : { field: "company", op: "promote", targets: [company] });
  if (companies.length) links.push({ field: "companies", op: "add", targets: companies });
  return links;
}

/** A person's pending links or a deal's people. `again` marks an existing stream the register did not match. */
export type RowLinks = { links?: readonly CompanyInstruction<CompanyLink>[]; members?: DealMember[]; warnings?: string[]; again?: true; createdAt?: number; ownerId?: string; ownerMiss?: string; columns?: DealColumns; oldId?: string };

/**
 * A deal's values the deals row holds and its ledger doesn't, as a CRM sync sets them: its revenue type, contract
 * length in months and products. An import writes them on the row (csvImports.ts writeDeals).
 */
export type DealColumns = { revenueType?: "one_time" | "recurring"; contractLengthMonths?: number; products?: string[] };

/** What one data row does. `row` is its spreadsheet row number (the header is row 1). `company` is null when the row names none. */
export type RowOutcome<M = ImportMatch> =
  | ({ kind: "create"; row: number; key: string | null; values: PartyValues; company: CompanyLink | null } & RowLinks)
  | ({ kind: "update"; row: number; key: string | null; values: PartyValues; match: M; company: CompanyLink | null } & RowLinks)
  | { kind: "skip"; row: number; reason: string }
  | { kind: "error"; row: number; errors: readonly CoerceError[]; company?: CompanyMiss };
export type DealOutcome = RowOutcome<DealMatch>;

/**
 * A typed row before deduplication. Deals have a Company and Contacts, people carry ordered instructions. `oldId`: the
 * record's id in the CRM the file comes from (csvMove.ts), which then says which record the row is, not its name.
 */
export type ReadRow =
  | { kind: "read"; row: number; identityError?: string; key: string | null; values: PartyValues; company: string | null; links?: readonly CompanyInstruction<string>[]; people?: DealPerson[]; person?: RowPerson; pipeline?: string; owner?: string; columns?: DealColumns; joins?: true; oldId?: string; warnings?: string[]; others?: RowPerson[]; createdAt?: number;
      /** The currencies the amount's own sign or code may mean. */ signed?: readonly (string | null)[] }
  | { kind: "skip"; row: number; reason: string }
  | { kind: "error"; row: number; errors: readonly CoerceError[] };

/** The separator a file uses, read from its header line: a comma unless semicolons or tabs (Excel in many locales) outnumber commas outside quotes. */
export function delimiterOf(src: string): string {
  const count = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (let i = 0; i < src.length && (quoted || (src[i] !== "\n" && src[i] !== "\r")); i++) {
    if (src[i] === '"') quoted = !quoted;
    else if (!quoted && src[i] in count) count[src[i] as keyof typeof count]++;
  }
  return count[";"] > count[","] && count[";"] >= count["\t"] ? ";" : count["\t"] > count[","] ? "\t" : ",";
}

/** What the review says of a file that wasn't UTF-8. */
export const READ_AS_WINDOWS = "Canon read this file as Windows-1252. Check accented names and symbols before importing. If you combined exports, save each as CSV UTF-8 before joining them.";

export function decodeCsv(bytes: ArrayBuffer): string {
  return decodeCsvWithEncoding(bytes).text;
}

export function decodeCsvWithEncoding(bytes: ArrayBuffer): { text: string; encoding: "utf-8" | "windows-1252" } {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    const text = decoder.decode(bytes);
    // Convex can return undefined for invalid UTF-8 where browsers throw TypeError.
    if (typeof text === "string") return { text, encoding: "utf-8" };
  } catch (error) {
    if (typeof error !== "object" || error === null || !("name" in error) || error.name !== "TypeError") throw error;
  }
  return { text: decodeWindows1252(new Uint8Array(bytes)), encoding: "windows-1252" };
}

/** The records of an RFC 4180 file: quoted cells, "" escapes, CRLF, a leading BOM, commas, semicolons or tabs (`separator`, when the header line does not tell). A blank line is an empty record. */
export function parseCsv(text: string, separator?: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delimiter = separator ?? delimiterOf(src);
  const endCell = () => {
    record.push(cell);
    cell = "";
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (src[i + 1] === '"') cell += src[++i];
      else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) endCell();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endCell();
      records.push(record);
      record = [];
    } else cell += ch;
  }
  if (cell || record.length) {
    endCell();
    records.push(record);
  }
  return records;
}

/**
 * Deal fields a CSV fills. The stage sets the forecast category, probability, closed and won; the company comes from
 * the Company column; Notes fill the deal's description. No column maps to a CRM id: an import never links a deal to
 * a CRM record (M16).
 */
const DEAL_FIELDS = new Set(["name", "amount", "currency", "closeDate", "stage", "dealType", "nextStep", "lossReason", "description", "lastContactedOn"]);
/** A field's name in the wizard where it differs from the record's: a deal's description takes a file's notes. */
const IMPORT_LABELS: Readonly<Record<ImportObject, Readonly<Record<string, string>>>> = { account: { renewalDate: "Renewal date (marks them a customer)" }, contact: {}, deal: { description: "Notes (description)" } };

/**
 * The fields a CSV may fill: the register's columns (a deal's own) and the
 * object's custom fields that are not archived, less users (a Canon user, not
 * a CSV value), lookups (a record id, not a CSV value) and a check's verdict
 * (a contact's emailStatus, which a lookup sets: lib/canon/policy.ts).
 */
export function importableFields(object: ImportObject, def: ResolvedObjectDef): FieldDef[] {
  // Deals are written through their scalar writer (csvImports.ts factValues), so a deal import leaves list-valued fields out.
  const listValued = (f: FieldDef) => f.type === "multipicklist" || isMultiValueType(f.type);
  const has = (f: FieldDef) => (object === "deal" ? DEAL_FIELDS.has(f.apiName) : Object.hasOwn(REGISTER_COLUMNS[object], f.fieldId))
    || (isCustomField(f) && f.archivedAt === undefined && f.type !== "lookup" && f.type !== "formula" && !(object === "deal" && listValued(f)));
  return def.fields.filter((f) => !f.system && f.type !== "user" && !isCheckVerdict(object, f.apiName) && has(f));
}

/**
 * Columns read beside the registry fields: a company by domain or name, a deal's pipeline by name, and the
 * association columns: a person's several companies, a deal's people with roles.
 */
const IMPORT_COLUMNS: Readonly<Record<ImportObject, ReadonlyArray<{ apiName: string; label: string }>>> = {
  account: [],
  contact: [{ apiName: "company", label: "Company" }, { apiName: "companies", label: "Companies (separate with semicolons, keep existing primary)" }],
  deal: [
    { apiName: "company", label: "Company" }, { apiName: "pipeline", label: "Pipeline" },
    { apiName: "contacts", label: "Contacts (email:role, separated by ;)" },
    { apiName: "contactName", label: "Contact name" }, { apiName: "contactEmail", label: "Contact email" },
    { apiName: "owner", label: "Owner (a member's email or name)" },
    { apiName: "revenueType", label: "Revenue type (one time or recurring)" },
    { apiName: "contractLength", label: "Contract length (months)" },
    { apiName: "products", label: "Products (separated by ;)" },
  ],
};

export type PickOption = { value: string; label: string };
/** A picklist's options a cell may be mapped onto. A deal's stages are its pipelines', not the field's. */
export const pickOptions = (f: FieldDef): { options?: PickOption[] } =>
  (f.type === "picklist" || f.type === "multipicklist" ? { options: f.options.filter((o) => o.active).map(({ value, label }) => ({ value, label })) } : {});

/** Everything a column may map to, as the wizard lists it. */
export const importColumns = (object: ImportObject, def: ResolvedObjectDef): Array<{ apiName: string; label: string; options?: PickOption[] }> =>
  [...importableFields(object, def).map((f) => ({ apiName: f.apiName, label: IMPORT_LABELS[object][f.apiName] ?? f.label, ...pickOptions(f) })), ...IMPORT_COLUMNS[object]];

export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** When a row's person was last contacted, on them and on their deal. A column of any activity ("Last activity") is not one, nor one that may say how or with whom ("Last touchpoint"). */
const LAST_CONTACTED = Object.fromEntries(["lastcontacted", "lastcontact", "lastcontactdate", "lastcontacteddate", "lastcontactedon", "lastcontactedat", "datelastcontacted", "dateoflastcontact", "contactedon", "datecontacted",
  "lasttouch", "lasttouched", "lasttouchdate", "lastspoke", "lastreachedout", "lastoutreachdate"].map((h) => [h, "lastContactedOn"]));

/** Headers other tools export, by normalized header. */
const SYNONYMS: Readonly<Record<ImportObject, Readonly<Record<string, string>>>> = {
  account: {
    company: "name", companyname: "name", account: "name", accountname: "name", organization: "name", website: "domain", url: "domain", companydomain: "domain",
    companywebsite: "domain", numberofemployees: "employees", employeecount: "employees", headcount: "employees", revenue: "annualRevenue", linkedin: "linkedinUrl",
    companyphone: "phone", companylinkedin: "linkedinUrl",
    customer: "customerStatus", iscustomer: "customerStatus", existingcustomer: "customerStatus", client: "customerStatus", isclient: "customerStatus",
    lifecyclestage: "customerStatus", lifecycle: "customerStatus", accounttype: "customerStatus", companytype: "customerStatus", customertype: "customerStatus", type: "customerStatus", relationship: "customerStatus",
    renewal: "renewalDate", renews: "renewalDate", renewson: "renewalDate", renewalon: "renewalDate", nextrenewal: "renewalDate", nextrenewaldate: "renewalDate", contractrenewal: "renewalDate", contractrenewaldate: "renewalDate", subscriptionrenewal: "renewalDate", subscriptionrenewaldate: "renewalDate",
    contractend: "renewalDate", contractends: "renewalDate", contractenddate: "renewalDate", contractexpiry: "renewalDate", contractexpirydate: "renewalDate", contractexpiration: "renewalDate", contractexpirationdate: "renewalDate", contractexpires: "renewalDate",
    subscriptionend: "renewalDate", subscriptionends: "renewalDate", subscriptionenddate: "renewalDate",
  },
  contact: {
    name: "fullName", firstname: "fullName", lastname: "fullName", contact: "fullName", contactname: "fullName", contactperson: "fullName", primarycontact: "fullName", contactemail: "email", emailaddress: "email", workemail: "email", jobtitle: "title", position: "title",
    phonenumber: "phone", mobile: "phone", linkedin: "linkedinUrl", stage: "lifecycleStage", lifecycle: "lifecycleStage",
    companyname: "company", account: "company", accountname: "company", organization: "company", employer: "company", companydomain: "company", companywebsite: "company",
    associatedcompanies: "companies", othercompanies: "companies",
    [norm("Companies (separated by ;, the first is primary)")]: "companies",
    ...LAST_CONTACTED,
  },
  deal: {
    deal: "name", dealname: "name", opportunity: "name", opportunityname: "name", value: "amount", dealvalue: "amount", dealamount: "amount", dealstage: "stage",
    estvalue: "amount", estimatedvalue: "amount", potentialvalue: "amount", opportunityvalue: "amount", dealsize: "amount", status: "stage",
    expectedclosedate: "closeDate", estclosedate: "closeDate", estimatedclosedate: "closeDate", targetclosedate: "closeDate", expectedclose: "closeDate",
    contact: "contactName", firstname: "contactName", lastname: "contactName", contactperson: "contactName", primarycontact: "contactName", fullname: "contactName", email: "contactEmail", emailaddress: "contactEmail", workemail: "contactEmail", companyname: "company", account: "company", accountname: "company", organization: "company",
    companydomain: "company", type: "dealType", associatedcontacts: "contacts", people: "contacts", buyingcommittee: "contacts",
    // Canon's own export names an amount's currency after it (src/lib/list-csv.ts).
    amountcurrency: "currency", dealcurrency: "currency", currencycode: "currency",
    dealowner: "owner", owneremail: "owner", opportunityowner: "owner", rep: "owner", repemail: "owner", salesrep: "owner", assignedto: "owner",
    revenue: "revenueType", contractlength: "contractLength", contractmonths: "contractLength", term: "contractLength", termmonths: "contractLength",
    lostreason: "lossReason", closedlostreason: "lossReason", deallostreason: "lossReason", reasonlost: "lossReason", reasonforloss: "lossReason", whylost: "lossReason",
    product: "products", productname: "products", notes: "description", note: "description", dealnotes: "description", comments: "description",
    ...LAST_CONTACTED,
  },
};

/** Columns that may share one field: their cells are joined with a space (a first and a last name). */
export const JOINED: ReadonlySet<string> = new Set(["fullName", "contactName"]);

/** A header as it is matched. One with no Latin letter or digit is matched as written, or every such header would be the same one. */
const headerKey = (h: string) => norm(h) || h.trim().toLowerCase();

/** A column's headerKey; one with no header is known by its position, as the import names it. */
const columnHeaderKey = (h: string, column: number) => (headerKey(h) || headerKey(`Column ${column + 1}`)).slice(0, 200);

/** What tells each column of a file apart, to know it again: its headerKey, and which one it is of those that share it. */
export function columnKeys(header: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return header.map((h, i) => {
    const key = columnHeaderKey(h, i);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return n === 1 ? key : `${key}#${n}`;
  });
}

/** The fields earlier imports made from a header (OrgObjectExtension csvHeaders), by columnKeys, in the order made. */
export type KnownHeaders = ReadonlyMap<string, readonly string[]>;

/** Match a header by apiName, label or a common synonym, else by a field an earlier import made from it, independently of other columns. */
function headerFields(object: ImportObject, def: ResolvedObjectDef, header: readonly string[], known: KnownHeaders) {
  const keys = columnKeys(header);
  const byKey = new Map<string, string>();
  for (const f of importColumns(object, def)) byKey.set(headerKey(f.apiName), f.apiName).set(headerKey(f.label), f.apiName);
  return (h: string, column: number): string[] => {
    const key = columnHeaderKey(h, column);
    const named = byKey.get(key) ?? SYNONYMS[object][key];
    const filled = known.get(keys[column]) ?? [];
    // A custom field given a header's name since is not the one a file with it filled. Canon's own fields always come first.
    return !named ? [...filled] : isCustomField({ apiName: named }) ? [...filled, named] : [named, ...filled];
  };
}

/** On a row that also names a person, these are the person's unless the header says company. */
const PERSONAL = new Set(["phone", "linkedinUrl"]);
const COMPANY_HEADERS = new Set(["company", "companyname", "account", "accountname", "organization", "employer"]);
const OF_A_PERSON = new Set(["email", "phone", "title"]);

/**
 * The bare Name columns beside a company column and a person's own details: each row's person in a list of prospects,
 * the deal in a list of deals. Alone, a bare Name is a company's or a deal's.
 */
export function nameOrPerson(header: readonly string[]): number[] {
  const keys = header.map(norm);
  const either = keys.some((k) => COMPANY_HEADERS.has(k)) && keys.some((k) => OF_A_PERSON.has(SYNONYMS.contact[k] ?? k));
  return either ? keys.flatMap((k, i) => (k === "name" ? [i] : [])) : [];
}

/** A Stage beside a close date is a list of deals. A Status says as much of a person, so it does not count. */
function listsDeals(header: readonly string[]): boolean {
  const has = (field: string) => header.some((h) => norm(h) !== "status" && (norm(h) === norm(field) || SYNONYMS.deal[norm(h)] === field));
  return has("stage") && has("closeDate");
}

/**
 * The columns that name each row's person, or none when the file names nobody. Every import of the file reads this one
 * answer, so they agree on whose a column is. First and last name go together, else it is one column with the whole
 * name. A Name that could be the person's or the deal's (nameOrPerson) is the deal's in a list of deals.
 */
function personNames(header: readonly string[]): number[] {
  const at = (is: (key: string) => boolean) => header.flatMap((h, i) => (is(norm(h)) ? [i] : []));
  const first = at((k) => k === "firstname");
  const last = at((k) => k === "lastname");
  if (first.length && last.length) return [...first, ...last];
  const whole = at((k) => k === "fullname" || (!["name", "firstname", "lastname"].includes(k) && SYNONYMS.contact[k] === "fullName"));
  if (whole.length) return whole.slice(0, 1);
  return [...(listsDeals(header) ? [] : nameOrPerson(header)), ...first, ...last];
}

/** What a person's name fills in each import. */
const PERSON_NAME: Partial<Record<ImportObject, string>> = { contact: "fullName", deal: "contactName" };

/**
 * Whether a column fills the account's customer status: many files have a Type or a Lifecycle stage, and only one with a
 * cell that names a customer is about this: a yes or a 1 says so only under a header that asks. Without the rows, only Canon's own header is sure to be.
 */
export const namesCustomers = (header: string, cells?: readonly string[]) =>
  norm(header) === "customerstatus" || !!cells?.some((c) => (/customer|client/.test(norm(header)) ? customerCell("customerStatus", c.trim()) : customerWord(c)));

/** A field takes one column unless it joins them. A file's own Stage column fills the stage before its Status does. `records`: the file, for a header its cells explain. */
export function autoMap(object: ImportObject, def: ResolvedObjectDef, header: readonly string[], known: KnownHeaders = new Map(), records?: readonly string[][]): ImportMapping {
  const fields = headerFields(object, def, header, known);
  const field = (h: string, i: number) => fields(h, i)[0] ?? null;
  const taken = new Set<string>();
  const people = personNames(header);
  // In an import of people, a bare Name can only be theirs.
  const names = people.length || object !== "contact" ? people : header.flatMap((h, i) => (norm(h) === "name" ? [i] : []));
  // Beside a Company column, a bare Name is not the company's.
  const bareName = object === "account" && header.some((h, i) => norm(h) !== "name" && field(h, i) === "name");
  const staged = object === "deal" && header.some((h, i) => norm(h) !== "status" && field(h, i) === "stage");
  // LinkedIn's Connections.csv: its URL is the person's profile, never their company's website.
  const linkedIn = people.length > 0 && header.some((h) => norm(h) === "connectedon");
  // In a file that also holds deals, a Stage is how far the deal is ("Proposal sent"), not the person's lifecycle stage.
  const ofDeals = object === "contact" && header.some((h) => norm(h) === "stage") ? columnsFor("deal", resolveObjectDef(STANDARD_OBJECTS.deal), header, undefined, records) : [];
  return header.map((h, i) => {
    const apiName = names.includes(i) ? PERSON_NAME[object] : linkedIn && norm(h) === "url" ? (object === "contact" ? "linkedinUrl" : null) : fields(h, i).find((f) => !taken.has(f) || JOINED.has(f));
    // Beside a person's name, a lifecycle stage or a type is theirs.
    if (object === "account" && apiName === "customerStatus" && (!namesCustomers(h, records?.slice(1).map((r) => r[i] ?? "")) || (people.length && !/^(?:is|existing)?(?:customer|client|account|company)/.test(norm(h))))) return null;
    if (!apiName || (taken.has(apiName) && !JOINED.has(apiName))) return null;
    if (JOINED.has(apiName) && !names.includes(i)) return null;
    if (bareName && norm(h) === "name" && apiName === "name") return null;
    if (object === "account" && (people.length || nameOrPerson(header).length) && PERSONAL.has(apiName) && !norm(h).startsWith("company")) return null;
    if (apiName === "lifecycleStage" && norm(h) === "stage" && ofDeals.includes(i)) return null;
    if (staged && norm(h) === "status" && apiName === "stage") return null;
    taken.add(apiName);
    return apiName;
  });
}

/** Whether every filled cell of a column is a person's lifecycle stage ("Lead", "Customer"). */
function namesLifecycle(records: readonly string[][], column: number): boolean {
  const options = pickOptions(resolveObjectDef(STANDARD_OBJECTS.contact).byApiName.get("lifecycleStage")!).options ?? [];
  const cells = records.slice(1).map((r) => unguarded(r[column] ?? "").trim()).filter(Boolean);
  return cells.length > 0 && cells.every((c) => options.some((o) => same(o.value, c) || same(o.label, c)));
}

/**
 * The columns of a file that bring in another object, or none when the file does not hold it: one spreadsheet often
 * lists companies, the people there and what each is worth, and each is an import of its own. It is an offer the person
 * can pass over, so a file with anything of a company's own beside its name holds companies. Without an amount or a
 * close date, a Stage beside a next step is a deal's too, unless all it says is lifecycle stages; a Status may be the
 * person's. `records`: the file, for what its Stage says.
 */
export function columnsFor(object: ImportObject, def: ResolvedObjectDef, header: readonly string[], known?: KnownHeaders, records: readonly string[][] = []): number[] {
  const mapping = autoMap(object, def, header, known, object === "contact" ? records : undefined);
  const columns = mapping.flatMap((apiName, i) => (apiName ? [i] : []));
  const has = (apiName: string) => mapping.includes(apiName);
  const held = object === "account" ? has("name") && columns.length > 1
    : object === "contact" ? personNames(header).length > 0
    : (has("name") || has("company")) && (has("amount") || has("closeDate") || (has("nextStep") && header.some((h, i) => mapping[i] === "stage" && norm(h) !== "status" && !namesLifecycle(records, i))));
  return held ? columns : [];
}

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
/** A month by name or abbreviation (Oct, Sept, October), 1-12, else 0. */
const monthOf = (word: string) => {
  const w = word.toLowerCase().replace(/\.$/, "");
  const i = MONTH_NAMES.findIndex((m) => w.length >= 3 && m.startsWith(w));
  return i + 1;
};
/** A two-digit year as spreadsheets write one: 00-69 are 2000s, 70-99 the 1900s. */
const fullYear = (y: string) => (y.length === 2 ? (Number(y) < 70 ? 2000 : 1900) + Number(y) : Number(y));
const ymdOf = (y: number, m: number, d: number): string | null => {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (m < 1 || m > 12 || t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
};
/** Excel's day 0 (it counts 1900 as a leap year, so its serials match this base from March 1900 on). */
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

/**
 * A date cell as YYYY-MM-DD, from the shapes spreadsheets save: 2026-10-20 or 2026/10/20 (with or without a time),
 * 10/20/2026 and 10/20/26 (month first unless `dayFirst`, or when a part can only be the day), 20-Oct-2026,
 * Oct 20, 2026 and October 20th 2026, and an Excel day serial (46315). Null when it reads as none of them.
 */
export function normalizeDay(cell: string, dayFirst = false): string | null {
  const s = cell.trim().replace(/(?:,? |T)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:AM|PM)?\s*(?:Z|[+-]\d{2}:?\d{2})?$/i, "");
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return ymdOf(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]), y = fullYear(m[3]);
    return (dayFirst && !(b > 12 && a <= 12)) || (a > 12 && b <= 12) ? ymdOf(y, b, a) : ymdOf(y, a, b);
  }
  m = /^(\d{1,2})(?:st|nd|rd|th)?[-\s.]+([a-z]+\.?)[-\s.,]+(\d{2}|\d{4})$/i.exec(s);
  if (m && monthOf(m[2])) return ymdOf(fullYear(m[3]), monthOf(m[2]), Number(m[1]));
  m = /^([a-z]+\.?)[-\s]+(\d{1,2})(?:st|nd|rd|th)?,?[-\s]+(\d{2}|\d{4})$/i.exec(s);
  if (m && monthOf(m[1])) return ymdOf(fullYear(m[3]), monthOf(m[1]), Number(m[2]));
  if (/^\d{5}$/.test(s) && Number(s) >= 20000 && Number(s) <= 80000) return new Date(EXCEL_EPOCH + Number(s) * 86_400_000).toISOString().slice(0, 10);
  return null;
}

/** Checkbox cells as Canon exports them (Yes, No) and as other tools write them. */
const CHECKBOX_CELLS: Readonly<Record<string, "true" | "false">> = { yes: "true", no: "false", true: "true", false: "false", y: "true", n: "false" };

/**
 * A cell as the registry parses it, the one cell parser every CSV import uses: what Canon's export writes for a
 * field (src/lib/list-csv.ts) reads back as the value it was. Users and lookups are resolved by the importer, not here.
 * A file's cells come here as plainRecords wrote them. A cell from elsewhere reads the American way.
 */
export function cleanCell(object: string, field: FieldDef, raw: string): string {
  const cell = unguarded(raw);
  // A date reads in any shape normalizeDay knows; one it can't read is left for the registry to refuse.
  if (field.type === "date") return normalizeDay(cell) ?? cell;
  // A day and a time apart ("2026-04-03 14:30 +0200") as the registry takes them. One with no zone is left for it to refuse.
  if (field.type === "datetime" && !readsAs(field, cell)) return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(cell.trim()) ? isoTime(cell) ?? cell : cell;
  if (field.type === "checkbox") return CHECKBOX_CELLS[cell.trim().toLowerCase()] ?? cell;
  if (field.type === "picklist" || field.type === "multipicklist") {
    // A multi-select cell lists its options separated by semicolons, by value or label.
    const option = (s: string) => field.options.find((o) => same(o.value, s) || same(o.label, s))?.value ?? s;
    return field.type === "picklist" ? option(cell) : cell.split(";").map((s) => option(s.trim())).join(";");
  }
  // 15.5% is 15.5, as a percent field reads.
  if (field.type === "number") return readNumber(cell.replace(PERCENT, ""));
  if (field.type === "currency") {
    // A CSV holds whole units; money is stored in cents across the app.
    const units = readNumber(cell);
    return units !== "" && Number.isFinite(Number(units)) ? String(Math.round(Number(units) * 100)) : units;
  }
  if (object === "account" && field.apiName === "domain") return normalizeDomain(cell);
  return cell;
}

/** A day with a time and a zone as ISO 8601, or null. */
function isoTime(cell: string): string | null {
  const m = /^(.*?\d),?\s+(\d{1,2})(:\d{2})(:\d{2}(?:\.\d+)?)?\s*(AM|PM)?\s*(Z|[+-]\d{2}:?\d{2})$/i.exec(cell.trim());
  const day = m && normalizeDay(m[1]);
  if (!m || !day) return null;
  const hour = m[5] ? (Number(m[2]) % 12) + (m[5].toUpperCase() === "PM" ? 12 : 0) : Number(m[2]);
  return `${day}T${String(hour).padStart(2, "0")}${m[3]}${m[4] ?? ":00"}${m[6].toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")}`;
}

/**
 * The file with every cell of its number and date columns read once, by its own column's format, and written as it
 * reads in any: 12000.50, 2026-04-03. Everything that joins, moves, scales or types a cell starts from these. Cells
 * nothing settles stay as written. `cents`: the columns whose amounts are in cents. Doing it again changes nothing.
 */
export function plainRecords(records: readonly (readonly string[])[], formats: readonly ColumnFormat[], cents: readonly number[] = []): string[][] {
  return records.map((cells, i) => {
    const out = [...cells];
    if (i) for (const f of formats) {
      const raw = out[f.column] ?? "";
      if (!raw.trim()) continue;
      if (f.kind === "number") out[f.column] = plainNumberCell(raw, f, cents.includes(f.column));
      else if (!unsettled(f, raw)) {
        const cell = unguarded(raw).trim(), numeric = NUMERIC_DAY.exec(cell)?.[0];
        const day = numeric && normalizeDay(numeric, f.as === "dayFirst");
        if (day) out[f.column] = day + cell.slice(numeric.length).replace(/^,/, "");
      }
    }
    return out;
  });
}

/** Whether a field's cells read by a column's style: a number (money too) or a date. */
const formatKind = (field: FieldDef | undefined): FormatKind | null =>
  field?.type === "number" || field?.type === "currency" ? "number" : field?.type === "date" || field?.type === "datetime" ? "date" : null;

/** A field's column as columnFormats takes it, when it holds numbers or dates. */
export function formatColumn(field: FieldDef | undefined, column: number, name: string): FormatColumn[] {
  const kind = formatKind(field);
  return kind ? [{ column, field: name, kind, ...(field?.type === "currency" ? { money: true } : {}) }] : [];
}

/** The columns of a mapped file that hold numbers and dates. */
export const formatColumns = (def: ResolvedObjectDef, mapping: ImportMapping): FormatColumn[] => mapping.flatMap((field, column) => {
  return field ? formatColumn(def.byApiName.get(field), column, field) : [];
});

/** Why a cell that reads two ways fails its row. */
export function unsettledCell(field: string, label: string, kind: FormatKind, cell: string): CoerceError {
  const [a, b] = cellReadings(kind, cell);
  return { field, message: `${label}: ${cell} could be ${a.reads} or ${b.reads}`, unsettled: true };
}

/** What a cell is in each style its column could be written in. */
export function cellReadings(kind: FormatKind, cell: string): Array<{ as: CellStyle; reads: string }> {
  if (kind === "date") {
    return (["dayFirst", "monthFirst"] as const).map((as) => {
      const day = normalizeDay(cell, as === "dayFirst");
      const [y, m, d] = (day ?? "").split("-").map(Number);
      return { as, reads: day ? `${d} ${MONTH_NAMES[m - 1][0].toUpperCase()}${MONTH_NAMES[m - 1].slice(1)} ${y}` : cell };
    });
  }
  return (["comma", "dot"] as const).map((as) => {
    const read = Number(readNumber(bareFigure(cell), as));
    return { as, reads: Number.isFinite(read) ? read.toLocaleString("en-US", { maximumFractionDigits: 6 }) : cell };
  });
}

/** A column whose amounts or dates the review step shows as Canon read them, or asks about: `as` null, and its cells can't import until the person says. */
export type FormatReading = { column: number; field: string; as: CellStyle | null; cell: string; choices: Array<{ as: CellStyle; reads: string }> };

/** The formats worth telling, each with one cell and what it is, both ways where it reads two ways. */
export const formatReadings = (formats: readonly ColumnFormat[]): FormatReading[] => formats.filter((f) => f.tell && f.cell).map(({ column, field, kind, as, cell, either }) => {
  const choices = cellReadings(kind, cell);
  return { column, field, as, cell, choices: either ? choices : choices.filter((c) => c.as === as) };
});

/** The review step's choice for a cell, by field and by the cell's text in any case. */
export function valueChoices(map: ValueMap): (field: string, cell: string) => string | undefined {
  const by = new Map(map.map((m) => [`${m.field}\u0000${m.from.trim().toLowerCase()}`, m.to]));
  return (field, cell) => by.get(`${field}\u0000${cell.trim().toLowerCase()}`);
}

/** A picklist cell with the review step's choices applied, and an error for each item that is still not an option. */
export function chooseOptions(column: string, field: FieldDef, raw: string, choice: ReturnType<typeof valueChoices>): { cell: string; errors: CoerceError[] } {
  if (field.type !== "picklist" && field.type !== "multipicklist") return { cell: raw, errors: [] };
  const items = field.type === "picklist" ? [unguarded(raw).trim()] : unguarded(raw).split(";").map((s) => s.trim()).filter(Boolean);
  const errors: CoerceError[] = [];
  const cell = items.flatMap((item) => {
    const to = choice(column, item) ?? item;
    if (to && !field.options.some((o) => o.active && (same(o.value, to) || same(o.label, to)))) {
      errors.push({ field: column, message: `${field.label}: ${JSON.stringify(item)} is not an option`, unmapped: item });
    }
    return to ? [to] : [];
  }).join(";");
  return { cell, errors };
}

const TYPE_NOUNS: Readonly<Partial<Record<FieldDef["type"], string>>> = {
  number: "a number", currency: "an amount", date: "a date", datetime: "a date and time", checkbox: "yes or no", emails: "an email", phones: "a phone number", links: "a link",
};

/** How a sheet says someone was never contacted: nothing to import. */
const NEVER = /^(?:never|none|no|not yet|not contacted|n\/?a|tbd|[-–—?.]+)$/i;

/** Whether a cell reads as the field's type, as an import cleans and parses it. How its column is written changes what it is, never whether it reads. */
export const cellFits = (object: string, field: FieldDef, cell: string) => readsAs(field, cleanCell(object, field, cell));

/**
 * What an account cell says of being a customer. In a column of its own, "Customer - Direct" and "yes" say it is one,
 * "Former customer" that it is not, and a stage before that ("Prospect", "Lead") says nothing. In the Status column
 * only the word customer itself is read, which is no account status.
 */
export function customerCell(field: "status" | "customerStatus", cell: string): CustomerStatus | "" | undefined {
  const word = customerWord(cell);
  if (word || field === "status") return word ?? undefined;
  if (/^(?:y|yes|true|1|x)$/i.test(cell)) return "customer";
  if (/^(?:n|no|false|0)$/i.test(cell)) return "not_customer";
  return saysNoCustomer(cell) ? "" : undefined;
}

/** The dedupe key: a company's domain, a person's email, a deal's name. */
function keyOf(object: ImportObject, values: PartyValues): string | null {
  if (object === "account") return typeof values.domain === "string" && values.domain ? normalizeDomain(values.domain) : null;
  if (object === "deal") return typeof values.name === "string" && values.name ? values.name : null;
  return typeof values.email === "string" && values.email.includes("@") ? normalizeEmail(values.email) : null;
}

/** Whether two names are one, whatever their case and spacing: an option's label is saved with single spaces. */
const flat = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const same = (a: string, b: string) => flat(a) === flat(b);

/** A deal's stage by value or label, in the pipeline the row names (by name or id), else in any pipeline. */
function dealStage(pipelines: readonly Pipeline[], stage: string, pipelineCell: string | undefined): { ok: true; value: string } | { ok: false; error: CoerceError } {
  const chosen = pipelineCell === undefined ? null : pipelines.find((p) => same(p.name, pipelineCell) || p.id === pipelineCell);
  if (chosen === undefined) return { ok: false, error: { field: "pipeline", message: `No pipeline named ${pipelineCell}` } };
  const find = (p: Pipeline) => p.stages.find((st) => st.active && (same(st.value, stage) || same(st.label, stage)));
  const found = chosen ? find(chosen) : pipelines.map(find).find(Boolean);
  if (found) return { ok: true, value: found.value };
  const elsewhere = chosen ? pipelines.find((p) => p !== chosen && find(p)) : undefined;
  if (chosen && elsewhere) return { ok: false, error: { field: "stage", message: `${find(elsewhere)!.label} is a stage of ${elsewhere.name}, not ${chosen.name}` } };
  return { ok: false, error: { field: "stage", message: `No stage named ${stage}`, unmapped: stage } };
}

/**
 * Type every data row through the registry. Empty cells are left out: an
 * import fills and updates, it never clears. A deal's stage is checked against
 * `pipelines` and the row's Pipeline column first. `valueMap` holds what the
 * review step chose for cells that are no option of theirs; a deal whose stage
 * is left out is not imported. `formats` is how each number and date column is written (columnFormats); a cell that
 * reads two ways in a column nothing settles fails its row. A deal's amount brings the currencies its sign or code may
 * mean (`signed`), for classifyDeals to settle.
 */
export function readRows(
  object: ImportObject, def: ResolvedObjectDef, mapping: ImportMapping, file: readonly string[][], pipelines: readonly Pipeline[] = [], valueMap: ValueMap = [],
  { formats = columnFormats(formatColumns(def, mapping), file, { american: true }) }: { formats?: readonly ColumnFormat[] } = {},
): ReadRow[] {
  const records = plainRecords(file, formats);
  const choice = valueChoices(valueMap);
  const named = mapping.includes("name");
  const unique = object === "contact" ? ["company", "companies", "email"] : object === "deal" ? ["company"] : [];
  for (const field of unique) {
    if (mapping.indexOf(field) !== mapping.lastIndexOf(field)) throw new ConvexError(`Map only one column to ${field}`);
  }
  // A populated standard list is evidence even if an earlier upload failed, or a custom field now shares its name.
  const omittedLists = object === "contact" ? (records[0] ?? []).flatMap((label, col) => {
    if (mapping[col] === "company" || mapping[col] === "companies") return [];
    const key = norm(label);
    const list = key === "companies" || SYNONYMS.contact[key] === "companies"
      || IMPORT_COLUMNS.contact.some(c => c.apiName === "companies" && norm(c.label) === key);
    return list ? [col] : [];
  }) : [];
  const formatOf = new Map(formats.map((f) => [f.column, f]));
  return records.slice(1).map((cells, i): ReadRow => {
    const row = i + 2;
    const input: Record<string, string> = {};
    const extra: Record<string, string> = {};
    const unmapped: CoerceError[] = [];
    let customer: string | undefined;
    /** The row names a stage before customer. */
    let notYet = object === "account" && cells.some(saysProspect);
    let amountCurrencies: ReturnType<typeof cellCurrencies> = null;
    mapping.forEach((apiName, col) => {
      const field = apiName ? def.byApiName.get(apiName) : undefined;
      const cell = (cells[col] ?? "").trim();
      if (!cell || !apiName) return;
      if (!field) extra[apiName] = JOINED.has(apiName) && extra[apiName] ? `${extra[apiName]} ${cell}` : cell;
      else if (object === "deal" && apiName === "stage") input.stage = cell;
      else if (object === "account" && (apiName === "status" || apiName === "customerStatus") && choice(apiName, cell) === undefined && customerCell(apiName, unguarded(cell).trim()) !== undefined) {
        const said = customerCell(apiName, unguarded(cell).trim())!;
        notYet ||= said === "";
        // A column of its own is asked before the Status column.
        if (apiName === "customerStatus") customer = said || customer;
        else customer ??= said;
      } else {
        const chosen = chooseOptions(apiName, field, cell, choice);
        unmapped.push(...chosen.errors);
        if (chosen.errors.length || !chosen.cell) return;
        const lastContacted = field.apiName === "lastContactedOn";
        if (lastContacted && NEVER.test(unguarded(chosen.cell).trim())) return;
        const format = formatOf.get(col);
        if (unsettled(format, chosen.cell)) {
          unmapped.push(unsettledCell(apiName, field.label, format!.kind, chosen.cell));
          return;
        }
        if (object === "deal" && field.apiName === "amount") amountCurrencies = cellCurrencies(chosen.cell);
        const clean = object === "deal" && field.apiName === "currency" ? currencyCell(chosen.cell) : cleanCell(object, field, chosen.cell);
        // A lone currency sign, comma or semicolon is an empty cell too, and clears nothing.
        if (!clean || (isMultiValueType(field.type) && !/[^;,\s]/.test(clean))) return;
        // A picklist cell that is no option was caught above. The review step can leave any other custom value that does not fit blank, and a last contact in words ("two weeks ago").
        if ((isCustomField(field) || lastContacted) && field.type !== "picklist" && field.type !== "multipicklist" && !cellFits(object, field, chosen.cell)) {
          if (choice(apiName, cell) !== "") unmapped.push({ field: apiName, message: `${field.label}: ${JSON.stringify(cell)} is not ${TYPE_NOUNS[field.type] ?? "a value it takes"}`, unmapped: cell });
          return;
        }
        input[field.apiName] = input[field.apiName] ? `${input[field.apiName]}${isMultiValueType(field.type) ? ";" : " "}${clean}` : clean;
      }
    });
    if (customer && input.customerStatus === undefined) input.customerStatus = customer;
    // Only a customer has something to renew. IMPORT_LABELS says so where the column is mapped.
    if (object === "account" && input.renewalDate && input.customerStatus === undefined && !notYet) input.customerStatus = "customer";
    // Another contact's row may leave the deal's own cells blank: it can only join the deal another row makes. When they were last contacted is about them, and makes no deal.
    const joins = object === "deal" && !named && Object.keys(input).every((k) => k === "lastContactedOn") && !unmapped.length && !!extra.company;
    if (!Object.keys(input).length && !unmapped.length && !joins) return { kind: "skip", row, reason: "Empty row" };
    // A list of prospects has no deal names: each deal is named after its company.
    if (object === "deal" && !named && extra.company) input.name = extra.company.includes("/") ? cellDomain(extra.company) ?? extra.company : extra.company;
    if (input.stage !== undefined && object === "deal") {
      const chosen = choice("stage", input.stage);
      if (chosen === "") return { kind: "skip", row, reason: `Left out: ${input.stage}` };
      const stage = dealStage(pipelines, chosen ?? input.stage, extra.pipeline);
      if (stage.ok) input.stage = stage.value;
      else {
        unmapped.push(stage.error);
        delete input.stage;
      }
    }
    const coerced = coerce(def, input, { mode: "update" });
    if (!coerced.ok || unmapped.length) return { kind: "error", row, errors: [...unmapped, ...(coerced.ok ? [] : coerced.errors)] };
    const values: PartyValues = Object.fromEntries(coerced.values.map((c) => [def.byFieldId.get(c.fieldId)!.apiName, c.value]));
    const omittedList = omittedLists.some(col => splitList(cells[col]).length > 0);
    const links = object === "contact" ? companyInstructions(extra.company, splitList(extra.companies), omittedList) : [];
    const people = parseDealPeople(extra.contacts);
    if (!people.ok) return { kind: "error", row, errors: [{ field: "contacts", message: people.message }] };
    const owner = extra.owner;
    const email = addressIn(extra.contactEmail);
    const person: RowPerson = { ...(email ? { email } : {}), ...(extra.contactName ? { name: extra.contactName } : {}) };
    const columns = dealColumnsOf(extra);
    if (!columns.ok) return { kind: "error", row, errors: [columns.error] };
    return {
      kind: "read", row, key: keyOf(object, values), values, company: object === "deal" ? extra.company ?? null : null,
      ...(links.length ? { links } : {}), ...(people.people.length ? { people: people.people } : {}), ...(owner ? { owner } : {}),
      ...(email || person.name ? { person } : {}), ...(extra.pipeline && input.stage === undefined ? { pipeline: extra.pipeline } : {}),
      ...(Object.keys(columns.columns).length ? { columns: columns.columns } : {}), ...(joins ? { joins } : {}), ...(amountCurrencies ? { signed: amountCurrencies } : {}),
    };
  });
}

const codesOf = (signed: readonly (string | null)[] | undefined): string[] => signed?.filter((c) => c !== null) ?? [];
/** The one currency an amount's sign is taken for: the workspace's when it can be, else the usual one, or null when it has no usual one. */
const signCode = (signed: readonly (string | null)[], workspace: string): string | null => (signed.includes(workspace) ? workspace : signed[0]);

/**
 * A deal row's values with the currency its amount's own sign or code gives it. A sign that can mean the currency the
 * deal has (`held`), or the workspace's, says nothing new ("$" on a Canadian deal is its dollar). One that disagrees with a Currency
 * cell, or could be several others, is an error.
 */
function signedValues(values: PartyValues, signed: readonly (string | null)[] | undefined, held: string | undefined, workspace: string): { values: PartyValues } | { error: string } {
  const codes = codesOf(signed);
  if (!codes.length || values.amount === undefined) return { values };
  if (typeof values.currency === "string") return codes.includes(values.currency.toUpperCase()) ? { values } : { error: `The amount is in ${codes[0]} but the Currency column says ${values.currency}` };
  if (codes.includes(held ?? workspace)) return { values };
  const code = signCode(signed!, workspace);
  return code ? { values: { ...values, currency: code } } : { error: `The amount could be in ${codes.join(", ")}. Add a Currency column` };
}

/** A row's Revenue type, Contract length and Products cells, typed: "one time" or "recurring", a whole number of months (12 or "12 months"), a list. */
function dealColumnsOf(extra: Record<string, string>): { ok: true; columns: DealColumns } | { ok: false; error: CoerceError } {
  const columns: DealColumns = {};
  if (extra.revenueType !== undefined) {
    const r = norm(extra.revenueType);
    if (r === "onetime" || r === "nonrecurring") columns.revenueType = "one_time";
    else if (r === "recurring" || r === "subscription") columns.revenueType = "recurring";
    else return { ok: false, error: { field: "revenueType", message: `${JSON.stringify(extra.revenueType)} is not a revenue type: one time or recurring` } };
  }
  if (extra.contractLength !== undefined) {
    const m = /^(\d{1,3})(?:[.,]0+)?\s*(?:mo|mos|month|months)?$/i.exec(extra.contractLength.trim());
    if (!m || Number(m[1]) < 1) return { ok: false, error: { field: "contractLength", message: `${JSON.stringify(extra.contractLength)} is not a contract length: a whole number of months` } };
    columns.contractLengthMonths = Number(m[1]);
  }
  const products = splitList(extra.products);
  if (products.length) columns.products = products;
  return { ok: true, columns };
}

/** The items of a cell that lists several, separated by `;`, `|` or line breaks (a comma is the file's own separator). */
export const splitList = (cell: string | undefined): string[] => (cell ?? "").split(/[;|\n]/).map((s) => s.trim()).filter(Boolean);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The address in a person's email cell. "n/a" has none, which leaves their name to find them by. A mistyped one is still an address: nobody has it. */
export const addressIn = (cell: string | undefined) => (cell?.includes("@") ? normalizeEmail(cell) : undefined);

/** A Contacts cell: `jane@x.com:champion; bob@y.com`. A role is a deal role's value or label (`N-1`); none means `involved`. */
export function parseDealPeople(cell: string | undefined): { ok: true; people: DealPerson[] } | { ok: false; message: string } {
  const people = new Map<string, DealPerson>();
  for (const item of splitList(cell)) {
    const colon = item.indexOf(":");
    const email = normalizeEmail(colon < 0 ? item : item.slice(0, colon));
    const roleCell = colon < 0 ? "" : item.slice(colon + 1).trim();
    if (!EMAIL.test(email)) return { ok: false, message: `${JSON.stringify(item)} is not an email, optionally followed by :role` };
    const role = roleCell === "" ? "involved" : DEAL_ROLES.find((r) => norm(r) === norm(roleCell) || norm(DEAL_ROLE_LABELS[r]) === norm(roleCell));
    if (!role) return { ok: false, message: `${JSON.stringify(roleCell)} is not a deal role (${DEAL_ROLES.join(", ")})` };
    people.set(email, { email, role });
  }
  return { ok: true, people: [...people.values()] };
}

/** The roles' labels, as the committee panel shows them. */
const DEAL_ROLE_LABELS: Readonly<Record<DealRole, string>> = {
  executive: "Executive", n1: "N-1", champion: "Champion", user: "User", procurement: "Procurement", security: "Security", signer: "Signer", involved: "Involved",
};

/** The dedupe keys to look up: register domains or emails, or deal names. */
export const importKeys = (rows: readonly ReadRow[]) => [...new Set(rows.flatMap((r) => (r.kind === "read" && r.key ? [r.key] : [])))];

/** Matching and retry checks must use the same company cells for every import type. */
export function rowCompanyCells(row: ReadRow): string[] {
  if (row.kind !== "read") return [];
  return [...(row.company ? [row.company] : []), ...(row.links?.flatMap(link => link.targets) ?? [])];
}

export const companyCells = (rows: readonly ReadRow[]) => [...new Set(rows.flatMap(rowCompanyCells))];

/** The Owner cells: members, looked up by email or name (memberNamed). */
export const ownerCells = (rows: readonly ReadRow[]) => [...new Set(rows.flatMap((r) => (r.kind === "read" && r.owner ? [r.owner] : [])))];

/** A member an Owner or user cell may name. Only an active member is matched. */
export type CsvMember = { id: string; name: string; email?: string; active: boolean };

/**
 * The active member a CSV cell names, by email in any case or by exact name, as Canon's export writes a user field
 * (src/lib/list-csv.ts): one member, or why the cell names none.
 */
export function memberNamed(cell: string, members: readonly CsvMember[]): { ok: true; id: string } | { ok: false; message: string } {
  // A member read twice (once by email, once in a scan of names) is one member.
  const active = [...new Map(members.filter((m) => m.active).map((m) => [m.id, m])).values()];
  const email = normalizeEmail(cell);
  const byEmail = active.filter((m) => m.email !== undefined && normalizeEmail(m.email) === email);
  const found = byEmail.length ? byEmail : active.filter((m) => m.name.trim() === cell.trim());
  if (found.length === 1) return { ok: true, id: found[0].id };
  return { ok: false, message: found.length ? `${found.length} members are named ${cell}; use an email` : `No active member is ${cell}` };
}

/** The emails of the people the Contacts and Contact email cells name. */
export const personEmails = (rows: readonly ReadRow[]) => [...new Set(rows.flatMap((r) => (r.kind === "read" ? [...(r.people ?? []).map((p) => p.email), ...(r.person?.email && EMAIL.test(r.person.email) ? [r.person.email] : [])] : [])))];

/** A person's name at a company: how someone with no email is found. */
export const nameAt = (name: string, companyId: string) => `${name.trim().toLowerCase()}\u0000${companyId}`;

/** A Company cell read as a domain (`acme.com`, `https://www.acme.com/`), or null for a name. */
export function cellDomain(cell: string): string | null {
  const d = normalizeDomain(cell);
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null;
}

/** What makes two Company cells one company within a file: the domain, else the name. */
const companyKeyOf = (cell: string) => cellDomain(cell) ?? cell;

/** A register company as the matcher reads it. */
export type RegisterCompany = { id: string; name: string; domain: string; stream?: string | null };

/**
 * Each Company cell's company: the one with its domain, else the one with
 * exactly its name. Several with the name is ambiguous; none creates one when
 * `create` is set and is unmatched otherwise.
 */
export function matchCompanies(cells: readonly string[], companies: readonly RegisterCompany[], create: boolean): Map<string, CompanyMatch> {
  const domains = new Map<string, string>();
  const names = new Map<string, Set<string>>();
  for (const company of companies) {
    const domain = normalizeDomain(company.domain);
    if (domain && !domains.has(domain)) domains.set(domain, company.id);
    let ids = names.get(company.name);
    if (!ids) names.set(company.name, ids = new Set());
    ids.add(company.id);
  }
  return new Map(cells.map((cell): [string, CompanyMatch] => {
    const domain = cellDomain(cell);
    const companyId = domain && domains.get(domain);
    if (companyId) return [cell, { kind: "linked", companyId }];
    const named = [...(names.get(cell) ?? [])];
    if (named.length === 1) return [cell, { kind: "linked", companyId: named[0] }];
    if (named.length > 1) return [cell, { kind: "ambiguous", cell, count: named.length }];
    return [cell, create ? { kind: "created", cell } : { kind: "unmatched", cell }];
  }));
}

type Read = Extract<ReadRow, { kind: "read" }>;
type RowError = Extract<RowOutcome<never>, { kind: "error" }>;

/** Why a row that names something a person archived is not imported. */
export const archivedMessage = (name: string) => `${name} is archived in Canon. Restore it to import this row.`;

const ARCHIVED_DEAL = "is also the name of an archived deal, which stays archived. This row makes a new one";
const archivedDealWarning = (name: string) => `${name} ${ARCHIVED_DEAL}`;
/** Whether a review's warning is about an archived deal, not a link the import leaves out. */
export const isArchivedDealWarning = (message: string) => message.endsWith(ARCHIVED_DEAL);

/** A row's company, or the row error its Company cell is. */
function companyOf(row: Read, companies: ReadonlyMap<string, CompanyMatch>): { ok: true; link: CompanyLink | null } | { ok: false; outcome: RowError } {
  const match = row.company ? companies.get(row.company) : undefined;
  if (!match) return { ok: true, link: null };
  if (match.kind === "linked" || match.kind === "created") return { ok: true, link: match };
  if (match.kind === "displaced") {
    const message = "The original company is missing or a different company now matches. Wait for the list to refresh. If it was merged or replaced, review the company and upload a corrected file.";
    return { ok: false, outcome: { kind: "error", row: row.row, errors: [{ field: "company", message }] } };
  }
  if (match.kind === "archived") {
    return { ok: false, outcome: { kind: "error", row: row.row, errors: [{ field: "company", message: archivedMessage(match.name) }] } };
  }
  const message = match.kind === "ambiguous" ? `${match.count} companies are named ${match.cell}` : `No company matches ${match.cell}`;
  return { ok: false, outcome: { kind: "error", row: row.row, errors: [{ field: "company", message }], company: match } };
}

function linksOf(row: Read, companies: ReadonlyMap<string, CompanyMatch>): { ok: true; links: CompanyInstruction<CompanyLink>[] } | { ok: false; outcome: RowError } {
  const links: CompanyInstruction<CompanyLink>[] = [];
  for (const instruction of row.links ?? []) {
    const targets = new Map<string, CompanyLink>();
    for (const cell of instruction.targets) {
      const match = companyOf({ ...row, company: cell }, companies);
      if (!match.ok) return match;
      const link = match.link;
      if (!link) return { ok: false, outcome: { kind: "error", row: row.row, errors: [{ field: instruction.field, message: `No company matches ${cell}` }] } };
      const key = link.kind === "linked" ? link.companyId : `new:${cellDomain(link.cell) ?? link.cell}`;
      if (!targets.has(key)) targets.set(key, link);
    }
    links.push({ ...instruction, targets: [...targets.values()] });
  }
  return { ok: true, links };
}

/** The required fields a new record's values leave empty, as row errors. */
export function missingRequired(def: ResolvedObjectDef, values: PartyValues): CoerceError[] {
  return def.fields
    .filter((f) => f.required && !f.system && f.archivedAt === undefined && (values[f.apiName] ?? null) === null)
    .map((f) => ({ field: f.apiName, message: `${f.label} is required` }));
}

/**
 * What each company or person row will do: update the register row its key
 * matches, create a record, skip a repeat of an earlier row's key, or fail
 * with the reasons. `again` holds the rows with an existing identity outside the register.
 */
export function classify(
  object: PartyObject, def: ResolvedObjectDef, rows: readonly ReadRow[], matches: ReadonlyMap<string, ImportMatch>,
  companies: ReadonlyMap<string, CompanyMatch> = new Map(), again: ReadonlySet<number> = new Set(),
  /** The one record a row was matched to by name (a row with an old CRM's id) or by LinkedIn profile. */
  named: ReadonlyMap<number, ImportMatch> = new Map(),
): RowOutcome[] {
  const seen = new Map<string, number>();
  const keyName = object === "account" ? "domain" : "email";
  // A row with no domain or email is the earlier row's company or person when it has their name (and company).
  const nameOf = (r: Read) => {
    const name = r.values[object === "account" ? "name" : "fullName"];
    if (typeof name !== "string") return null;
    if (object === "account") return name.trim();
    const at = r.links?.flatMap((l) => l.targets.map(companyKeyOf)).sort().join(";");
    return at ? nameAt(name, at) : null;
  };
  const holder = new Map<string, Read>();
  for (const r of rows) {
    const name = r.kind === "read" && !r.identityError && !r.oldId ? nameOf(r) : null;
    if (r.kind !== "read" || !name) continue;
    const held = holder.get(name);
    if (!held || (r.key && !held.key)) holder.set(name, r);
  }
  /** The latest day the repeats of a row say its person was last contacted, by that row. */
  const contacted = new Map<number, string>();
  const repeats = (r: Read, of: number, reason: string): RowOutcome => {
    const day = r.values.lastContactedOn;
    if (typeof day === "string" && day > (contacted.get(of) ?? "")) contacted.set(of, day);
    return { kind: "skip", row: r.row, reason };
  };
  const outcomes = rows.map((r): RowOutcome => {
    if (r.kind !== "read") return r;
    // An id says more than an address, so a repeated one is judged first and holds no address.
    const repeat = r.oldId ? seen.get(`id:${r.oldId}`) : undefined;
    if (repeat !== undefined) return repeats(r, repeat, `Same record as row ${repeat}`);
    if (r.oldId) seen.set(`id:${r.oldId}`, r.row);
    if (r.key && seen.has(r.key)) return repeats(r, seen.get(r.key)!, `Same ${keyName} as row ${seen.get(r.key)}`);
    if (r.key) seen.set(r.key, r.row);
    if (r.identityError) return { kind: "error", row: r.row, errors: [{ field: keyName, message: r.identityError }] };
    const held = r.key || r.oldId || named.has(r.row) ? undefined : holder.get(nameOf(r) ?? "");
    // Two people of one company can have one name. Rows with one LinkedIn profile are one row by now (byProfile).
    const others = !!held && typeof r.values.linkedinUrl === "string" && (named.has(held.row) || typeof held.values.linkedinUrl === "string");
    if (held && held !== r && !others) return repeats(r, held.row, `Same ${object === "account" ? "company" : "person"} as row ${held.row}`);
    const extra = linksOf(r, companies);
    if (!extra.ok) return extra.outcome;
    const links = {
      ...(extra.links.length ? { links: extra.links } : {}), ...(r.oldId ? { oldId: r.oldId } : {}), ...(r.warnings?.length ? { warnings: r.warnings } : {}),
      ...(typeof r.values.ownerId === "string" ? { ownerId: r.values.ownerId } : {}), ...(r.owner && r.values.ownerId === undefined ? { ownerMiss: r.owner } : {}),
    };
    const match = named.get(r.row) ?? (r.key ? matches.get(r.key) : undefined);
    if (match) return { kind: "update", row: r.row, key: r.key, values: r.values, match, company: null, ...links };
    const missing = again.has(r.row) ? [] : missingRequired(def, r.values);
    if (missing.length) return { kind: "error", row: r.row, errors: missing };
    if (object === "contact" && r.values.fullName == null && !r.key) return { kind: "error", row: r.row, errors: [{ field: "fullName", message: "A person needs a name or an email" }] };
    return { kind: "create", row: r.row, key: r.key, values: r.values, company: null, ...links, ...(again.has(r.row) ? { again: true as const } : {}) };
  });
  return outcomes.map((o) => {
    const day = contacted.get(o.row);
    return (o.kind === "create" || o.kind === "update") && day && day > String(o.values.lastContactedOn ?? "") ? { ...o, values: { ...o.values, lastContactedOn: day } } : o;
  });
}

/** A deal row's values as deals.create takes them. */
export function dealCreateInput(values: PartyValues, columns?: DealColumns): DealCreateInput {
  const text = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  return {
    name: text("name") ?? "", closeDate: text("closeDate") ?? "", stage: text("stage") ?? "",
    ...(typeof values.amount === "number" ? { amount: values.amount } : {}),
    ...(text("currency") ? { currency: text("currency") } : {}), ...(text("dealType") ? { dealType: text("dealType") } : {}),
    ...(columns?.revenueType ? { revenueType: columns.revenueType } : {}),
  };
}

/** What a deals file's cells found: people by email, and by name at a company (nameAt); members by their Owner cell. */
export type DealLookups = { people?: ReadonlyMap<string, string>; named?: ReadonlyMap<string, string>; owners?: ReadonlyMap<string, string>;
  /** Deals by the old CRM's id, and every deal that has one: none of those is another row's by name (csvMove.ts). */
  claimed?: { of: ReadonlyMap<string, DealMatch & { archived?: boolean }>; held: ReadonlySet<string> };
};
/** `currency`: the workspace's, for a new deal whose row names none. `skipUnknownOwners`: skip a row whose Owner cell names no member, rather than import it owned by the importer. */
export type DealOptions = { currency?: string; skipUnknownOwners?: boolean; defaults?: DealDefaults };

/** How long a deal's notes may grow as the rows of its other people add theirs. */
const JOINED_NOTES_MAX = 10_000;

/**
 * What each deal row will do. A deal is the same as another with its name and
 * company (its name alone when no Company column is mapped): a repeat of an
 * earlier row adds its person, its note and what that row left blank, and is skipped; a
 * Canon deal is updated, else the row creates one, which needs what
 * deals.create needs (planDealCreate).
 */
export function classifyDeals(
  rows: readonly ReadRow[], deals: ReadonlyMap<string, readonly DealMatch[]>, companies: ReadonlyMap<string, CompanyMatch>,
  pipelines: readonly Pipeline[], byCompany: boolean, def?: ResolvedObjectDef, { people = new Map(), named: byName = new Map(), owners = new Map(), claimed = { of: new Map(), held: new Set() } }: DealLookups = {},
  { currency = "USD", skipUnknownOwners = false, defaults = {} }: DealOptions = {},
): DealOutcome[] {
  type Planned = Extract<DealOutcome, { kind: "create" | "update" }>;
  const first = new Map<string, Planned>();
  const labelOf = (apiName: string) => IMPORT_LABELS.deal[apiName] ?? def?.byApiName.get(apiName)?.label ?? apiName;
  /** The people a row names who are in the register join the deal; the others are listed and the deal still imports. */
  const peopleOf = (r: Read, link: CompanyLink | null) => {
    const members: DealMember[] = (r.people ?? []).flatMap((p) => (people.has(p.email) ? [{ contactId: people.get(p.email)!, role: p.role }] : []));
    const warnings = [...(r.warnings ?? []), ...(r.people ?? []).filter((p) => !people.has(p.email)).map((p) => `No person has the email ${p.email}; not added to the deal`)];
    for (const { email, name, id } of [...(r.person ? [r.person] : []), ...(r.others ?? [])]) {
      // An email nobody has is someone else than the person with that name at the company.
      const contactId = id ?? (email ? people.get(email) : name && link?.kind === "linked" ? byName.get(nameAt(name, link.companyId)) : undefined);
      if (!contactId) warnings.push(`${name && email ? `${name} (${email})` : name ?? email} is not in Canon yet; not added to the deal`);
      else if (!members.some((m) => m.contactId === contactId)) members.push({ contactId, role: "involved", keep: true });
    }
    return { members, warnings };
  };
  const sharedKey = (r: Read) => `${r.key}\u0000${r.company ?? ""}`;
  const sharing = new Map<string, number>();
  for (const r of rows) if (r.kind === "read" && r.oldId) sharing.set(sharedKey(r), (sharing.get(sharedKey(r)) ?? 0) + 1);
  // A row that names its pipeline picks its own stage there: the default is a stage of the default pipeline.
  const pipelined = new Set(rows.flatMap((r) => (r.kind === "read" && r.pipeline ? [r.row] : [])));
  const withDefaults = (row: number, values: PartyValues): PartyValues => ({
    ...(defaults.closeDate ? { closeDate: defaults.closeDate } : {}), ...(defaults.stage && !pipelined.has(row) ? { stage: defaults.stage } : {}), ...values,
  });
  /** What the rows of a planned deal said, before its amount's sign settled its currency. */
  const said = new Map<Planned, { values: PartyValues; signed: Read["signed"]; notes: ReadonlySet<unknown> }>();
  const plan = (r: ReadRow): DealOutcome => {
    if (r.kind !== "read") return r;
    const company = companyOf(r, companies);
    if (!company.ok) return company.outcome;
    if (!r.key) return { kind: "error", row: r.row, errors: [{ field: "name", message: "Deal name is required" }] };
    const link = company.link;
    const companyKey = !link ? "" : link.kind === "linked" ? link.companyId : `new:${cellDomain(link.cell) ?? link.cell}`;
    const dedupe = r.oldId ? `id:${r.oldId}` : `${r.key}\u0000${byCompany ? companyKey : ""}`;
    const { members, warnings } = peopleOf(r, link);
    const same = first.get(dedupe);
    if (same && r.oldId) return { kind: "skip", row: r.row, reason: `Same record as row ${same.row}` };
    if (same) {
      const before = said.get(same)!;
      // Whichever of its people was contacted last says when the deal was.
      const met = [before.values.lastContactedOn, r.values.lastContactedOn].filter((d) => typeof d === "string").sort().at(-1);
      // Another person's note goes under the deal's own, with their name.
      const own = before.values.description, note = r.values.description;
      const noted = typeof own === "string" && typeof note === "string" && !before.notes.has(note) ? `${own}\n${[r.person?.name ?? r.person?.email, note].filter(Boolean).join(": ")}` : "";
      const keepsNote = noted !== "" && noted.length <= JOINED_NOTES_MAX;
      const lost = Object.keys(r.values).filter((k) => k !== "lastContactedOn" && !(k === "description" && (keepsNote || before.notes.has(note))) && JSON.stringify(before.values[k] ?? r.values[k]) !== JSON.stringify(r.values[k])).map(labelOf);
      const together = { values: { ...r.values, ...before.values, ...(met ? { lastContactedOn: met } : {}), ...(keepsNote ? { description: noted } : {}) }, signed: before.values.amount === undefined ? r.signed : before.signed, notes: new Set([...before.notes, ...(keepsNote || own === undefined ? [note] : [])]) };
      const held = same.kind === "update" ? same.match.currency : undefined;
      const settled = signedValues(together.values, together.signed, held, currency);
      if ("error" in settled) return { kind: "error", row: r.row, errors: [{ field: "currency", message: settled.error }] };
      // This row's amount, the same figure or not, is in a currency the deal isn't.
      const codes = codesOf(r.signed);
      if (codes.length && !codes.includes(String(settled.values.currency ?? held ?? currency).toUpperCase()) && r.values.currency === undefined) {
        const code = signCode(r.signed!, currency);
        lost.push(`${labelOf("currency")}${code ? ` (${code})` : ""}`);
      }
      const fits = same.kind === "update" ? null : planDealCreate(pipelines, dealCreateInput(withDefaults(same.row, settled.values), same.columns), currency);
      if (fits && !fits.ok) return { kind: "error", row: r.row, errors: [{ field: "deal", message: fits.error }] };
      same.values = settled.values;
      said.set(same, together);
      const added = members.filter((m) => !same.members?.some((x) => x.contactId === m.contactId));
      if (added.length) same.members = [...(same.members ?? []), ...added];
      return { kind: "skip", row: r.row, reason: [`Same deal as row ${same.row}`, ...(added.length ? ["its person is added to that deal"] : []), ...(keepsNote ? ["its note is added to that deal's"] : []), ...warnings, ...(lost.length ? [`not imported: its ${lost.join(", ")}`] : [])].join("; ") };
    }
    if (r.joins) return { kind: "skip", row: r.row, reason: "Nothing else to import in this row" };
    const planned = <T extends Planned>(o: T): T => {
      first.set(dedupe, o);
      said.set(o, { values: r.values, signed: r.signed, notes: new Set([r.values.description]) });
      return o;
    };
    const sameName = (deals.get(r.key) ?? []).filter((d) => !d.archived);
    const known = r.oldId ? claimed.of.get(r.oldId) : undefined;
    if (known?.archived) return { kind: "skip", row: r.row, reason: "Archived in Canon" };
    const matches = (d: DealMatch) => !byCompany || (d.companyId ?? "") === companyKey;
    let named = sameName.filter(matches);
    if (!known && !named.length && deals.get(r.key)?.some((d) => d.archived && matches(d))) warnings.push(archivedDealWarning(r.key));
    if (known) named = [{ ...known, byId: true }];
    else if (r.oldId) {
      // Its id is new, so a deal with its name is this one only when it is the one such deal, on both sides.
      named = named.filter((d) => !claimed.held.has(d.dealId));
      if (named.length > 1 || (sharing.get(sharedKey(r)) ?? 0) > 1) named = [];
    }
    // A CRM deal's company is its CRM account's, which the import cannot compare: neither duplicate it nor guess.
    if (!named.length && companyKey && sameName.some((d) => d.companyId === null && d.crmAccount)) {
      return { kind: "error", row: r.row, errors: [{ field: "name", message: `A CRM deal is named ${r.key}; link it to a company first` }] };
    }
    if (named.length > 1) return { kind: "error", row: r.row, errors: [{ field: "name", message: `${named.length} deals are named ${r.key}; map a Company column` }] };
    // The Owner cell's member owns the deal; an email no member has is listed, and the deal imports without that owner.
    const ownerId = r.owner ? owners.get(r.owner) : undefined;
    if (r.owner && !ownerId && skipUnknownOwners) return { kind: "skip", row: r.row, reason: `No active member is ${r.owner}` };
    if (r.owner && !ownerId) warnings.push(`No active member is ${r.owner}; ${named.length === 1 ? "the deal keeps its owner" : "you will own the deal"}`);
    const extra = {
      ...(members.length ? { members } : {}), ...(warnings.length ? { warnings } : {}),
      ...(ownerId ? { ownerId } : {}), ...(r.owner && !ownerId ? { ownerMiss: r.owner } : {}), ...(r.columns ? { columns: r.columns } : {}),
      ...(r.oldId ? { oldId: r.oldId } : {}), ...(r.createdAt !== undefined ? { createdAt: r.createdAt } : {}),
    };
    const settled = signedValues(r.values, r.signed, named[0]?.currency, currency);
    if ("error" in settled) return { kind: "error", row: r.row, errors: [{ field: "currency", message: settled.error }] };
    if (named.length === 1) return planned({ kind: "update", row: r.row, key: r.key, values: settled.values, match: named[0], company: link, ...extra });
    const values = withDefaults(r.row, settled.values);
    const checked = planDealCreate(pipelines, dealCreateInput(values, r.columns), currency);
    if (!checked.ok) return { kind: "error", row: r.row, errors: [{ field: "deal", message: checked.error }] };
    const missing = def ? missingRequired(def, values).filter((e) => e.field.startsWith("custom.")) : [];
    if (missing.length) return { kind: "error", row: r.row, errors: missing };
    return planned({ kind: "create", row: r.row, key: r.key, values: settled.values, company: link, ...extra });
  };
  // A row that makes no deal itself (nothing but a contact, or no close date) joins the one another row made, wherever that is. Defaults fill what no row had.
  const joins = (r: ReadRow) => r.kind === "read" && !!r.joins;
  const early = rows.map((r) => (joins(r) ? null : plan(r)));
  const outcomes = early.map((o, i) => (o && o.kind !== "error" ? o : plan(rows[i])));
  return outcomes.map((o) => (o.kind === "create" ? { ...o, values: withDefaults(o.row, o.values) } : o));
}

/** Problems a preview lists, at most this many. */
export const PREVIEW_PROBLEMS_MAX = 200;

export type ImportPreview = {
  counts: { create: number; update: number; skip: number; error: number };
  /** Rows by their Company cell (and the extra companies of a Companies column): linked to a register company, creating one, or failing to match. */
  companies: { linked: number; created: number; unmatched: number; ambiguous: number };
  /** An activity's target cells: those that found a company, person or deal, and those that found none. */
  targets: { matched: number; unmatched: number };
  /** A deal's Owner cells: rows whose email is a member's, and the emails no member has. */
  owners: { matched: number; unknown: string[] };
  /** A `warn` row still imports, without the link it names. `unmapped`: all that stops the row is a choice the review step asks for (`unknownValues`, a column's format). */
  problems: Array<{ row: number; kind: "skip" | "error" | "warn"; message: string; unmapped?: true }>;
  /** Cells that are no option of their picklist, or a stage no pipeline has, each with the rows it fails: the review step maps them (ValueMap). */
  unknownValues: Array<{ field: string; value: string; rows: number }>;
};

/** What `summarize` reads of an outcome: every importer's outcome fits it. */
export type Summarizable = {
  kind: "create" | "update" | "skip" | "error";
  row: number;
  reason?: string;
  errors?: readonly CoerceError[];
  company?: CompanyLink | CompanyMiss | null;
  links?: readonly CompanyInstruction<CompanyLink>[];
  again?: true;
  warnings?: readonly string[];
  /** An activity's targets that matched, and the cells that did not. */
  targets?: readonly unknown[];
  misses?: readonly string[];
  ownerId?: string;
  ownerMiss?: string;
};

export function summarize(outcomes: readonly Summarizable[]): ImportPreview {
  const counts = { create: 0, update: 0, skip: 0, error: 0 };
  const companies = { linked: 0, created: 0, unmatched: 0, ambiguous: 0 };
  const targets = { matched: 0, unmatched: 0 };
  const owners = { matched: 0, unknown: new Set<string>() };
  const problems: ImportPreview["problems"] = [];
  const unknown = new Map<string, { field: string; value: string; rows: number }>();
  for (const o of outcomes) {
    counts[o.kind === "create" && o.again ? "update" : o.kind]++;
    if (o.company) companies[o.company.kind]++;
    for (const instruction of o.links ?? []) for (const target of instruction.targets) companies[target.kind]++;
    targets.matched += o.targets?.length ?? 0;
    targets.unmatched += o.misses?.length ?? 0;
    if (o.ownerId) owners.matched++;
    if (o.ownerMiss) owners.unknown.add(o.ownerMiss);
    const errors = o.kind === "error" ? o.errors ?? [] : [];
    for (const { field, unmapped: value } of errors) {
      if (value === undefined) continue;
      const key = `${field}\u0000${value.toLowerCase()}`;
      const at = unknown.get(key) ?? { field, value, rows: 0 };
      unknown.set(key, { ...at, rows: at.rows + 1 });
    }
    if (problems.length >= PREVIEW_PROBLEMS_MAX) continue;
    if (o.kind === "skip") problems.push({ row: o.row, kind: "skip", message: o.reason ?? "" });
    if (o.kind === "error") problems.push({ row: o.row, kind: "error", message: errors.map((e) => e.message).join("; "), ...(errors.every((e) => e.unmapped !== undefined || e.unsettled) ? { unmapped: true as const } : {}) });
    for (const message of o.warnings ?? []) if (problems.length < PREVIEW_PROBLEMS_MAX) problems.push({ row: o.row, kind: "warn", message });
  }
  return { counts, companies, targets, owners: { matched: owners.matched, unknown: [...owners.unknown].slice(0, PREVIEW_PROBLEMS_MAX) }, problems, unknownValues: [...unknown.values()].sort((a, b) => b.rows - a.rows).slice(0, PREVIEW_PROBLEMS_MAX) };
}

/** A stable digest of a file (FNV-1a, two seeds): the same file is the same import. */
export function importIdOf(object: string, text: string): string {
  return `${object}-${fnv1a(text)}${fnv1a32(text, 0x01000193).toString(16).padStart(8, "0")}`;
}

/** A company or person row to write. */
export type ImportWrite =
  | { kind: "create"; row: number; key: string | null; values: PartyValues; source?: ExternalId }
  | { kind: "update"; row: number; key: string | null; values: PartyValues; match: ImportMatch; source?: ExternalId };

export function importRowIdentity(object: PartyObject, importId: string, outcome: ImportWrite) {
  const recordId = outcome.kind === "update" ? outcome.match.recordId : undefined;
  const ids = object === "account" ? accountExternalIds({ domain: outcome.key, recordId }) : contactExternalIds({ email: outcome.key, recordId });
  return {
    projectionId: recordId ?? `csv:${importId}:${outcome.row}`,
    externalIds: [...(outcome.source ? [outcome.source] : []), ...ids, { provider: `csv:${importId}`, externalId: String(outcome.row) }],
  };
}

/**
 * Write one row to its record's stream. A matched row with a stream lands
 * there (`streamId`, checked by the caller); a matched unworked row is
 * promoted, its register row seeding the stream; a new row is found again on
 * a re-run by its key, or by its file row when it has none.
 */
export async function writeImportRow(
  s: PartyStores,
  a: { orgId: string; object: PartyObject; importId: string; actorId: string; now: number; outcome: ImportWrite; streamId?: string },
): Promise<PartyWriteResult & { entityId: string }> {
  const o = a.outcome;
  const ref = `csv:${a.importId}:${o.row}`;
  const label = a.object === "account" ? o.values.name : o.values.fullName;
  const entityId = a.streamId ?? await ensureEntity(s.facts, {
    orgId: a.orgId, entityType: a.object, projectionTable: a.object === "account" ? "recordAccounts" : "recordContacts",
    ...importRowIdentity(a.object, a.importId, o), ...(typeof label === "string" ? { label } : {}),
  });
  // A row matched to a record's stream claims its old CRM's id there; ensureEntity claims it for the others.
  if (a.streamId && o.source && !await s.facts.findEntityByExternalId(a.orgId, o.source.provider, o.source.externalId)) {
    await s.facts.addExternalId({ orgId: a.orgId, entityId, ...o.source });
  }
  const out = await writeParty(s, {
    orgId: a.orgId, object: a.object, streamId: entityId, now: a.now, values: o.values,
    source: { kind: "import", ref, actorId: a.actorId },
    seed: async () => (o.kind === "update" ? recordSeed(a.object, o.match.snapshot) : null),
  });
  return { ...out, entityId };
}
