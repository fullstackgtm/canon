/**
 * What a Salesforce lead says about the person it is (docs/salesforce-leads.md), and which of it a write may take: a
 * lead fills in, so a value anything else gave the person stays. The writer is convex/salesforceImportCanon.ts
 * upsertLeads. Pure: no database access.
 */
import type { LeadImport } from "../../engine/src/sync/salesforceImport/contracts.ts";
import { groupFields, groupOf, isPersonFact, winningFact } from "./canon/personHold.ts";
import type { PartyValues } from "./canon/partyLedger.ts";
import { lifecycleAfterConversion } from "./objects/leadConversion.ts";
import type { FoldState } from "./objects/fold.ts";
import type { ResolvedObjectDef } from "./objects/registry.ts";

/** What a lead says that Canon's person has no field for, each a text field of the workspace's own once a lead comes in. */
export const LEAD_CUSTOM = {
  status: { field: "custom.sf_lead_status", label: "Salesforce lead status" },
  source: { field: "custom.sf_lead_source", label: "Salesforce lead source" },
  company: { field: "custom.sf_lead_company", label: "Company on the lead" },
  created: { field: "custom.sf_lead_created", label: "Lead created in Salesforce" },
} as const;

/** Salesforce's own lead statuses, and the common names for the same thing, as Canon's five. Any other shows only as Salesforce wrote it. */
const STATUSES = new Map<string, string>(Object.entries({
  new: ["new", "open", "open - not contacted", "not contacted"],
  working: ["working", "working - contacted", "contacted", "attempted", "attempted to contact", "in progress"],
  nurturing: ["nurturing", "nurture", "recycled"],
  qualified: ["qualified", "closed - converted"],
  unqualified: ["unqualified", "disqualified", "not qualified", "closed - not converted", "junk"],
}).flatMap(([ours, theirs]) => theirs.map((status) => [status, ours])));
export const leadStatusOf = (status: string | undefined): string | null => STATUSES.get(status?.trim().toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ") ?? "") ?? null;

/** The ref every value of a lead is filed under. Not a contact's (`salesforce:contact:<id>`), which gives a register row its Salesforce id. */
export const leadRef = (sfId: string) => `salesforce:lead:${sfId}`;

export const leadPersonValues = (lead: LeadImport): PartyValues => ({
  fullName: lead.fullName, title: lead.title ?? null, email: lead.email ?? null, phone: lead.phone ?? null, additionalPhones: lead.mobile ? [lead.mobile] : null,
  ownerId: lead.memberId ?? null, leadStatus: leadStatusOf(lead.status), lifecycleStage: "lead",
  [LEAD_CUSTOM.status.field]: lead.status ?? null, [LEAD_CUSTOM.source.field]: lead.source ?? null, [LEAD_CUSTOM.company.field]: lead.company ?? null,
  [LEAD_CUSTOM.created.field]: lead.createdAt === undefined ? null : new Date(lead.createdAt).toISOString().slice(0, 10),
});

/** Which of a lead's fields the connected user could not read (LeadImport.unread), by the person's field: the lead only fills those in. */
function unreadFields(lead: LeadImport): ReadonlySet<string> {
  const not = (field: string) => lead.unread?.includes(field) === true;
  return new Set([
    ...(not("Title") ? ["title"] : []), ...(not("Email") ? ["email"] : []), ...(not("Company") ? [LEAD_CUSTOM.company.field] : []),
    ...(not("Status") ? ["leadStatus", LEAD_CUSTOM.status.field] : []), ...(not("LeadSource") ? [LEAD_CUSTOM.source.field] : []),
    // A mobile number stands in for the phone, and a phone decides whether the mobile is a second one.
    ...(not("Phone") || (not("MobilePhone") && !lead.phone) ? ["phone"] : []), ...(not("Phone") || not("MobilePhone") ? ["additionalPhones"] : []),
  ]);
}

/**
 * The values of `lead` that a person with this state takes: a field whose value is blank or is this lead's own (`legacy`:
 * an import from before leads were on the ledger made the register row the person started from, so its values are the
 * lead's too). A field a person set or cleared stays, with the ones that go with it. A blank only clears the lead's own
 * value. `undated`: fields something else says are blank, which the lead's value must be newer than to show.
 */
export function leadFill(
  def: Pick<ResolvedObjectDef, "byApiName">, state: FoldState | null, lead: LeadImport, o: { legacy?: boolean; crmContact?: boolean } = {},
): { values: PartyValues; undated: string[] } {
  const winner = (field: string) => winningFact(state?.fields[def.byApiName.get(field)?.fieldId ?? field]?.candidates ?? []);
  const ref = leadRef(lead.sfId);
  const own = (w: NonNullable<ReturnType<typeof winner>>) => w.sourceRef === ref || (o.legacy === true && w.sourceRef.startsWith("record:contact:"));
  const values: PartyValues = {};
  const undated: string[] = [];
  const says = leadPersonValues(lead);
  const unread = unreadFields(lead);
  const stage = winner("lifecycleStage");
  if (lead.converted) {
    // Only the stage a lead gave: what a person or a CRM's contact says about them stands.
    if (stage?.value === "lead" && own(stage)) says.lifecycleStage = lifecycleAfterConversion("lead", lead.converted.opportunity);
    else delete says.lifecycleStage;
    const status = winner("leadStatus");
    if (o.crmContact && !(status && own(status))) delete says.leadStatus;
  } else if (o.crmContact && !(stage && own(stage))) delete says.lifecycleStage;
  for (const [field, value] of Object.entries(says)) {
    if (!def.byApiName.has(field)) continue;
    const group = groupFields("contact", groupOf("contact", field)).map(winner);
    if (group.some((w) => w && (isPersonFact(w) || (w.value !== null && !own(w))))) continue;
    const now = winner(field);
    if (value === null && !(now && own(now))) continue;
    if (unread.has(field) && now && now.value !== null) continue;
    values[field] = value;
    if (now && now.value === null && !own(now)) undated.push(field);
  }
  return { values, undated };
}

const words = (name: string) => new Set(name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));

/** Whether two names could be one person's: they share a word, or one of them says nothing. An address is often a whole office's. */
export function couldBeSame(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = words(a ?? ""), right = words(b ?? "");
  return !left.size || !right.size || [...left].some((w) => right.has(w));
}
