/**
 * Who is a customer. One rule for every surface: what someone said (the account field `customerStatus`, set by a
 * person, a file or a CRM), else whether the company has a won deal. The record service answers it as `isCustomer` on
 * every account it lists (lib/objects/listSpec.ts isCustomerOf), counting only the won deals the reader may see.
 *
 * It is not a fifth account status: New, Working, Qualified and Disqualified say where someone's work on an account
 * stands, and a customer can be any of them while a second deal is worked.
 *
 * Pure: no Convex runtime, no Node-only imports.
 */
import { fieldLevel, may, type Access } from "./access.ts";
import type { ListFilter } from "./objects/listSpec.ts";

export type CustomerStatus = "customer" | "not_customer";

/** Whether this role may know who is a customer. One that may not reads every list as if nobody were. */
export const seesCustomers = (access: Access) => may(access, "account", "read") && fieldLevel(access, "account", "isCustomer") !== "hidden";

/** `seesCustomers` for a role's own rules on accounts as permissions.mine gives them. */
export const showsCustomers = (fields: Readonly<Record<string, string | undefined>> | undefined) => fields?.isCustomer !== "hidden";

/** The companies still to win, as a register filter. */
export const NOT_CUSTOMERS: ListFilter = { field: "isCustomer", op: "eq", value: false };
export const CUSTOMERS: ListFilter = { field: "isCustomer", op: "eq", value: true };

const ALREADY = "(?:customer|client|evangelist)s?";
const LEFT = "(?:not|non|no longer|former|past|ex|previous|old|lost|churned|inactive|lapsed|cancell?ed)";
const NOT_YET = /\b(?:prospect|prospective|potential|target|future|possible|lead|opportunity)\b/;

/**
 * What a file's or a CRM's own word for a company says: "Customer - Direct" is a customer, "Former customer" is not
 * one, whatever was won before, and "Prospect" says nothing (null).
 */
export function customerWord(word: unknown): CustomerStatus | null {
  if (typeof word !== "string") return null;
  const said = word.toLowerCase().replace(/[^\p{L}]+/gu, " ").trim();
  if (NOT_YET.test(said)) return null;
  if (said === "churned" || new RegExp(`^${LEFT} (?:a |an |paying )?${ALREADY}\\b`).test(said) || new RegExp(`^${ALREADY} (?:former|past|lost|churned|inactive|lapsed|cancell?ed)\\b`).test(said)) return "not_customer";
  return new RegExp(`^(?:(?:our|existing|current|active|paying|new|key) )?${ALREADY}\\b`).test(said) ? "customer" : null;
}

/**
 * What a CRM's own record of a company says of it, by HubSpot's lifecycle stage or Salesforce's account Type: null for a
 * word that names no customer, as every company in a CRM has some stage; undefined when the field was not read.
 */
export function crmCustomerStatus(provider: string, raw: unknown): CustomerStatus | null | undefined {
  const row = raw as { properties?: Record<string, unknown>; Type?: unknown } | null | undefined;
  const said = provider === "hubspot" ? row?.properties?.lifecyclestage : provider === "salesforce" ? row?.Type : undefined;
  return said === undefined ? undefined : customerWord(said);
}

/** Words for a company that is no customer, in the columns where a file says who is one. */
export const saysNoCustomer = (word: string) => NOT_YET.test(word.toLowerCase())
  || /^(?:subscriber|mql|sql|marketing qualified|sales qualified|other|partner|reseller|vendor|supplier|competitor|analyst|investor|press|integrator|working|qualified|unqualified|new|nurture|installation partner|technology partner|channel partner)\b/i.test(word.trim());

/** Whether a cell calls a company a prospect or a lead and nothing else, in whatever column of a file it stands. */
export const saysProspect = (cell: string) => /^(?:(?:new|hot|warm|cold|open|sales|marketing|qualified|unqualified|target) )*(?:prospect|lead|suspect|opportunity|mql|sql)s?$/.test(cell.toLowerCase().replace(/[^\p{L}]+/gu, " ").trim());

/** A row as it is shown: what someone just said of it stands before the next read has it as `isCustomer`. */
export const isCustomerRow = (row: { customerStatus?: unknown; isCustomer?: unknown }) => (row.customerStatus ? row.customerStatus === "customer" : row.isCustomer === true);

/** A company's name in a line of text, saying when it is a customer. */
export const companyWords = (company: { name: string; customer?: boolean } | null | undefined) => company && (company.customer ? `${company.name} (customer)` : company.name);

/** Whether a person is at a customer: their company is one, or, with no company that says otherwise, their own stage says so. */
export function atCustomer(person: { lifecycleStage?: unknown }, company: { isCustomer?: unknown; customerStatus?: unknown } | null | undefined): boolean {
  if (company?.isCustomer === true) return true;
  return company?.customerStatus !== "not_customer" && (person.lifecycleStage === "customer" || person.lifecycleStage === "evangelist");
}
