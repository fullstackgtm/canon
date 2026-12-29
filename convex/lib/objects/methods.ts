/**
 * What a record can do beyond a field patch (docs/object-contract.md, D1): each object's methods, declared as data
 * beside its fields, and the two checks every way of running one passes (D4). `admitMethod` decides by the caller's
 * role on the object, and `objects.describe` shows its answer as `allowed`. `admitRecord` then decides by the record.
 * The handlers live in convex/objects.ts, apart from the declarations, so a declaration stays data.
 *
 * Pure: no database access, no Node-only imports.
 */
import { can, refusal } from "../capabilities.ts";
import { hiddenFields, isRestricted, lockedFields, may, narrowsReads, type Access, type RecordOp } from "../access.ts";
import { REFRESH_FIELDS } from "../offerings.ts";
import { ACTIVITY_OBJECTS } from "../activities.ts";
import { DEAL_ROLES } from "./registry.ts";
import { BUCKET_MAX, GROUP_IDS_MAX } from "./duplicates.ts";
import { DEPARTMENTS, LEVELS, LOOK_MAX, MAX_CHOSEN_ACCOUNTS, MAX_PLAN_COMPANIES } from "../addRecords.ts";
import { LINE_EDIT_FIELDS, MAX_DEAL_LINES } from "./lineItems.ts";
import { isCustomObjectName } from "../../../modules/kernel/reportLanguage.ts";
import { jsonSchema, type FieldSpec, type ObjectValidator, type ValidatorJSON } from "../../../modules/kernel/schema.ts";
import type { Capability } from "../../../modules/kernel/capabilities.ts";

export type MethodDecl = {
  label: string;
  description: string;
  target: "record" | "records" | "object";
  /** How many records one call of a method on several names (default: 2 to GROUP_IDS_MAX, a merge's). */
  ids?: { min: number; max: number };
  kind: "read" | "write";
  latency: "sync" | "job";
  access: {
    may: "read" | "edit" | "create" | "delete";
    row: "visible" | "owner";
    /** Fields that must not be hidden or read-only for the caller's role; "all": every field of the object. */
    unlocked?: readonly string[] | "all";
    /** "reads" refuses a role that sees only some records; "rules" refuses a role with any record rule at all. */
    unrestricted?: "reads" | "rules";
    /** Another object whose records the method writes: the operations the role needs on it, and its fields that must not be locked. */
    writes?: { object: string; may: readonly RecordOp[]; unlocked?: readonly string[] };
    /** Another object the method reads: whether the role must read its records, and its fields that must not be hidden. */
    reads?: { object: string; records?: true; visible?: readonly string[] };
  };
  capability?: Capability;
  args?: ObjectValidator;
  returns?: ValidatorJSON;
  risk: "read" | "write" | "dangerous";
  /** A kept tool's approval key that holds this method too: canon_delete_record, which a line-item replacement does part of. */
  heldAs?: string;
  agent: "allowed" | "human";
  reason?: string;
  cost?: string;
  /** An automation must authorize a workspace credit cap for this job. */
  automationCredits?: true;
  stability: "preview" | "stable";
  since: string;
};

const field = (fieldType: ValidatorJSON, label: string, optional = false): FieldSpec => ({ fieldType, label, optional });
const choice = (values: readonly string[]): ValidatorJSON => ({ type: "union", value: values.map((value) => ({ type: "literal", value })) });
const people: ValidatorJSON = { type: "ref", to: "people" };
const preview = { target: "record", kind: "write", latency: "sync", agent: "allowed", stability: "preview", since: "2026-12-05" } as const;
const dealPeople = { access: { may: "edit", row: "owner" }, capability: "deals.write" } as const;

const setRole: MethodDecl = {
  ...preview, ...dealPeople, risk: "write",
  label: "Set a person's role",
  description: "Put a person on the deal in a role, or change their role. Executive, N-1, Champion and Signer hold one person: whoever held it stays on the deal as Involved.",
  args: { type: "object", value: { contactId: field(people, "Person"), role: field(choice(DEAL_ROLES), "Role"), reason: field({ type: "string" }, "Reason", true) } },
};

const removeRole: MethodDecl = {
  ...preview, ...dealPeople, risk: "dangerous",
  label: "Take a person off the deal",
  description: "Remove a person and their role from the deal.",
  args: { type: "object", value: { contactId: field({ type: "string" }, "Person") } },
};

const logActivity: MethodDecl = {
  ...preview, access: { may: "read", row: "visible" }, risk: "write",
  label: "Log an activity",
  description: "Save a note, task, call or meeting about this record, and about any other companies, people and deals named. It shows on each one's timeline.",
  args: {
    type: "object", value: {
      kind: field(choice(ACTIVITY_OBJECTS), "Kind"),
      values: field({ type: "record", keys: { type: "string" }, values: field({ type: "any" }, "Value") }, "Field values by apiName"),
      accounts: field({ type: "array", value: { type: "ref", to: "companies" } }, "Also about these companies", true),
      contacts: field({ type: "array", value: people }, "Also about these people", true),
      deals: field({ type: "array", value: { type: "ref", to: "deals" } }, "Also about these deals, by stream id", true),
    },
  },
};

const readOne = { target: "record", kind: "read", latency: "sync", risk: "read", access: { may: "read", row: "visible" }, agent: "allowed", stability: "preview", since: "2026-12-06" } as const;
const writeOne = { ...preview, since: "2026-12-06" } as const;
const stream: ValidatorJSON = { type: "string" };
const lineVersions = field({ type: "array", value: { type: "object", value: { id: field(stream, "Line item"), version: field({ type: "number" }, "Its version") } } }, "Every line the deal has now, each with the version you read (forDeal's lines)");

const replaceLineItems: MethodDecl = {
  ...writeOne, capability: "deals.write",
  // Lines left out are archived, which canon_delete_record holds as dangerous: so is this, under that tool's hold too.
  risk: "dangerous", heldAs: "canon_delete_record",
  access: { may: "edit", row: "visible", writes: { object: "lineItem", may: ["create", "edit", "delete"], unlocked: LINE_EDIT_FIELDS }, reads: { object: "lineItem", records: true } },
  label: "Replace the deal's line items",
  description: `Set the deal's products: the lines given, in order, become its lines, and any line left out is archived. Keep a line by passing its id and version; a line without an id is new. At most ${MAX_DEAL_LINES} lines. expected must list every current line with the version you read: if any changed, the call answers conflict with the current versions and changes nothing.`,
  args: {
    type: "object", value: {
      expected: lineVersions,
      lines: field({
        type: "array", value: {
          type: "object", value: {
            id: field(stream, "Line item to keep", true), version: field({ type: "number" }, "Its version", true),
            productId: field(stream, "Product"), quantity: field({ type: "number" }, "Quantity"),
            unitPrice: field({ type: "union", value: [{ type: "number" }, { type: "null" }] }, "Unit price, in cents"), totalPrice: field({ type: "number" }, "Total price, in cents"),
          },
        },
      }, "The deal's lines, in order"),
    },
  },
};

const applyLineItemsAmount: MethodDecl = {
  ...writeOne, capability: "deals.write", risk: "write",
  access: { may: "edit", row: "visible", unlocked: ["amount"], reads: { object: "lineItem", records: true, visible: ["totalPrice"] } },
  label: "Use the line items total as the amount",
  description: "Set the deal's amount to the total of its line items. expected lists every current line with the version you read, and expectedVersion is the deal's: if either changed, the call answers conflict and changes nothing.",
  args: { type: "object", value: { expectedVersion: field({ type: "number" }, "The deal's version you read"), expected: lineVersions } },
};

const roles: MethodDecl = {
  ...readOne,
  label: "Read the deal's people",
  description: "The people on the deal and the role each plays (the buying committee), the company's other people, whether you may change roles (canEdit), and the roles its CRM lists.",
};

const dealRoles: MethodDecl = {
  ...readOne, access: { may: "read", row: "visible", reads: { object: "deal", visible: ["companyId"] } },
  label: "Read the company's deal roles",
  description: "The roles the company's people play across its deals, each with the deal's name, outcome and close date.",
  args: { type: "object", value: { domain: field({ type: "string" }, "The company's domain, to include deals that name it", true), stream: field(stream, "The company's stream id", true) } },
};

const related: MethodDecl = {
  ...readOne,
  label: "Read related records",
  description: "A company's people, parent and child companies, or a person's companies (primary first) and deals, with the links a CRM lists that Canon does not.",
};

const duplicates: MethodDecl = {
  ...readOne, target: "object",
  label: "List duplicates",
  description: "Groups of records that look like the same company or person, strongest first, each with why, among the records you see. Groups someone dismissed are left out. A group with family is one company on several websites: put its companies under a parent with setParent, do not merge them. family.parent suggests one of them, or a company to add first. canAct says whether you may merge and dismiss.",
};

const previewMerge: MethodDecl = {
  ...readOne, target: "records", capability: "cleanup.run", access: { may: "read", row: "visible", unlocked: "all" },
  label: "Preview a merge",
  description: `Each record's values with their source, and the default pick per field, for merging the 2 to ${GROUP_IDS_MAX} records named in ids. Then merge, on the record that survives.`,
};

const dismissDuplicates: MethodDecl = {
  ...writeOne, target: "records", capability: "cleanup.run", risk: "write", access: { may: "read", row: "visible" },
  label: "Dismiss duplicates",
  ids: { min: 2, max: BUCKET_MAX },
  description: `Mark the 2 to ${BUCKET_MAX} records named in ids as not duplicates of each other, so none of them is offered again, even in a bigger group.`,
};

/** logActivity on a lead or a custom object: a record of its own kind, read where the activity's form saves it. */
const logActivityOn = (may: "read" | "edit"): MethodDecl => ({ ...logActivity, access: { may, row: "visible" }, since: "2026-12-06" });

const activities: MethodDecl = {
  ...readOne,
  label: "Read the record's activities",
  description: "The notes, tasks, calls and meetings about this record, newest first, each with the records it is about. A company's include its people's and its deals'. Emails, LinkedIn messages and texts are not among them: a person's answer has the latest as lastMessage, so read the person before you call them uncontacted.",
};

const companies: ValidatorJSON = { type: "ref", to: "companies" };
/** A change to a person's companies: an edit of the person that reads the company as the caller sees it (associations.changeAs). */
const personCompany = (label: string, description: string, extra: Record<string, FieldSpec> = {}): MethodDecl => ({
  ...writeOne, risk: "write", access: { may: "edit", row: "visible", unlocked: ["accountId"], reads: { object: "account", records: true } }, label, description,
  args: { type: "object", value: { accountId: field(companies, "Company"), ...extra } },
});
const linkAccount = personCompany("Link a company", "Add a company the person is at. Their first company is their primary; primary: true makes this one primary.", { primary: field({ type: "boolean" }, "Make it their primary company", true) });
const unlinkAccount: MethodDecl = {
  ...personCompany("Unlink a company", "Remove a company from the person's companies. Removing their primary makes the oldest remaining company primary."),
  risk: "dangerous",
};
const makePrimaryAccount = personCompany("Make a company primary", "Make one of the person's companies their primary, and the others not.");

const setParent: MethodDecl = {
  ...writeOne, risk: "write", access: { may: "edit", row: "visible" },
  label: "Set the parent company",
  description: "Set the company's parent company, or remove it with parentId null.",
  args: { type: "object", value: { parentId: field({ type: "union", value: [companies, { type: "null" }] }, "Parent company, or null") } },
};

/** Merging edits the survivor and deletes the rest, showing and picking every field (recordMerges.mergeAs). */
const mergeInto = (object: "account" | "contact", ref: ValidatorJSON): MethodDecl => ({
  ...writeOne, capability: "cleanup.run", risk: "dangerous",
  access: { may: "edit", row: "visible", unlocked: "all", writes: { object, may: ["delete"] } },
  label: "Merge duplicates into this record",
  // GROUP_IDS_MAX is the merge dialog's limit, recordMerges' MERGE_RECORDS_MAX (objectMethods.test.ts holds them equal).
  description: `Merge the records in loserIds (1 to ${GROUP_IDS_MAX - 1}) into this one, which survives. picks names, per field, the record whose value it keeps (previewMerge shows the default picks); a field not named keeps this record's. Answers the merge's mergeId, which undoMerge takes.`,
  args: { type: "object", value: { loserIds: field({ type: "array", value: ref }, "The records merged into this one"), picks: field({ type: "record", keys: { type: "string" }, values: field({ type: "string" }, "Record") }, "Field apiName to the id of the record whose value it keeps") } },
});
const undoMerge: MethodDecl = {
  ...writeOne, capability: "cleanup.run", risk: "dangerous", access: { may: "read", row: "visible" },
  label: "Undo a merge",
  description: "Undo a merge into this record: the merged records, their links and this record's values come back. What changed since the merge stays as it is and is named in kept: a field by its name, a link, deal, enrollment or planned step as link:, deal:, enrollment: or step: and its id.",
  args: { type: "object", value: { mergeId: field({ type: "string" }, "The merge's id, from merge") } },
};

/** Deals a workspace had before it connected the CRM that has them too (dealTwins.ts). */
const dealDuplicates: MethodDecl = {
  ...duplicates, since: "2026-12-25",
  description: "Deals that came from a file or were typed in (own), each with the deals a connected HubSpot or Salesforce brought that may be the same one (twins), why they look alike, and whether the match is clear. Until they are settled, totals can count them twice. canAct says whether you may merge and dismiss.",
};
const dismissDealTwins: MethodDecl = {
  ...dismissDuplicates, since: "2026-12-25", ids: { min: 2, max: 2 },
  label: "Say two deals are different",
  description: "Mark the two deals named in ids, one of the workspace's own and one a CRM brought, as different. They are not offered again, whatever a later sync brings.",
};
const mergeCrmDeal: MethodDecl = {
  ...writeOne, since: "2026-12-25", capability: "cleanup.run", risk: "dangerous",
  access: { may: "edit", row: "visible", unlocked: "all", writes: { object: "deal", may: ["delete"] } },
  label: "Join the CRM's copy of this deal",
  description: "Make this deal, which came from a file or was typed in, and the CRM's copy named in loserIds one deal. This one stays with its notes, calls, tasks, people and next step, and follows the CRM from then on; a value changed here since it was added stays. duplicates lists the pairs. Answers the merge's mergeId, which undoMerge takes.",
  args: { type: "object", value: { loserIds: field({ type: "array", value: { type: "ref", to: "deals" } }, "The CRM's copy: one deal") } },
};

/** The kinds of job a `job` method starts, each read by objects.job from the store it already writes. */
export const JOB_KINDS = ["companyPeople", "dealState", "automationRun"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

const job = { target: "record", kind: "write", latency: "job", risk: "write", agent: "allowed", stability: "preview", since: "2026-12-05" } as const;
const contactFind = (kind: "email" | "phone", noun: string, unlocked: readonly string[], cost: string) => ({
  ...job, access: { may: "edit", row: "visible", unlocked }, cost, automationCredits: true,
  label: `Find ${noun}`,
  description: `Look up the person's ${noun} and write what is found onto them. Answers done with the lookup's result: found, not_found, already_has_${kind} or limit_reached.`,
  args: { type: "object", value: { accountId: field({ type: "ref", to: "companies" }, "The person's company") } },
}) satisfies MethodDecl;

const findPeople = {
  ...job, capability: "imports.run", automationCredits: true,
  access: { may: "read", row: "visible", unrestricted: "reads", writes: { object: "contact", may: ["create", "edit"], unlocked: ["fullName", "title", "email", "emailStatus", "linkedinUrl"] } },
  label: "Find people",
  description: "Find up to five buyers at the company from its website and public sources, and add them as people. Starts a background run, or answers the run already going; read it with objects.job. The company needs a public website domain.",
  cost: "Reserves up to five people's worth of credits (one per newly kept person, five more per valid work email) and returns what it does not spend. Pass maxCredits only after the person agrees to that reservation; a lower maxCredits answers invalid with the amount.",
  args: { type: "object", value: { maxCredits: field({ type: "number" }, "Credits the person agreed to reserve"), icpId: field({ type: "string" }, "ICP to judge buyers by (default: the company's first)", true) } },
} satisfies MethodDecl;

/** What findPeople's panel reads before a run (companyPeople.read): whether the role may run it, its reservation, and the latest run. */
const findPeopleStatus: MethodDecl = {
  ...readOne, since: "2026-12-06",
  label: "Read find people",
  description: "Whether your role may find people at the company (canFind), the credits a run reserves (estimateCredits, which findPeople takes as maxCredits once the person agrees), the most people one run keeps (limit), whether paid sources run here (paid), the company's latest run, and the people its runs kept that you see (contacts).",
};

/** Finding buyers at several companies at once (addRecords.chosenAccounts, startBuyers): the CRM's own free search and its review. */
const buyersAtMany = {
  target: "records", ids: { min: 1, max: MAX_CHOSEN_ACCOUNTS }, latency: "sync", capability: "imports.run", agent: "allowed", stability: "preview", since: "2026-12-25",
  // Approving a person also writes their company, so a role that may not edit companies is told before it searches.
  access: { may: "edit", row: "visible", unrestricted: "reads", writes: { object: "contact", may: ["create", "edit"] } },
} as const;
const findBuyersCheck: MethodDecl = {
  ...buyersAtMany, kind: "read", risk: "read",
  label: "Check companies before finding buyers",
  description: `Before findBuyers, for 1 to ${MAX_CHOSEN_ACCOUNTS} companies named in ids: the people already in the CRM at each (people), and why one can't be searched (skip: no_website or do_not_contact). Starts nothing.`,
};
const findBuyers: MethodDecl = {
  ...buyersAtMany, kind: "write", risk: "dangerous",
  label: "Find buyers at companies",
  description: `Search the free sources for the people in the roles you name at 1 to ${MAX_CHOSEN_ACCOUNTS} companies named in ids, and hold them for review; nobody is added until the review is approved. Name levels, departments or titles, or an icpId for that ICP's buyers; with neither, the first active ICP's. Answers value: jobId, how many companies are searched, and the ones skipped with why. Read the job with canon_tam fill_status, the people at each company and why each fits with fill_by_company, keep or leave out single people with choose_fill, and add them with approve_fill, or send the person to /dashboard/imports/<jobId>.`,
  cost: `Free: spends no credits. Without a data source it runs on the caller's ChatGPT plan, at most ${MAX_PLAN_COMPANIES} companies at a time.`,
  args: { type: "object", value: {
    levels: field({ type: "array", value: choice(LEVELS.map((level) => level.value)) }, "Seniority levels", true), departments: field({ type: "array", value: choice(DEPARTMENTS) }, "Departments", true),
    titles: field({ type: "array", value: { type: "string" } }, "Words in the title", true), icpId: field({ type: "string" }, "ICP whose buyers to find", true),
  } },
};

/** Reaching a person with no address (reach.ts). */
const reach: MethodDecl = {
  ...readOne, since: "2026-12-26",
  label: "Read how to reach a person",
  description: "How to reach someone, above all without an email address: next is what comes first (email, linkedin, phone, text, lookup: use findEmail, office: call their company and ask for them, look: use findWays; null: no way, or alone: they are to be left alone), with the profile and numbers you may use. personMayCall means only your person may call. guess is an address worked out from how others at the company write theirs, with why: nobody checked it, so tell your person it is a guess and never save it or write to it yourself; they take it on this person's page. last is the latest findWays: what was found with the page that shows it, and what was looked for and missed.",
};
const findWays: MethodDecl = {
  ...writeOne, since: "2026-12-26", target: "records", ids: { min: 1, max: LOOK_MAX }, risk: "write", access: { may: "edit", row: "visible" },
  label: "Find ways to reach people",
  description: `Look on the web for a work address, a LinkedIn profile and a phone number of the 1 to ${LOOK_MAX} people named in ids, and their company's main number. Only what a page or a search result shows for that person at that company is saved, with its source. For workspaces with no email lookup; the others use findEmail. Ask your person first: it runs on their ChatGPT plan, at most three searches a person. Answers value: started, skipped with why, and problem when nothing could start. Then read each with reach, whose last says how it went; a person takes up to three minutes, one after another.`,
  cost: "Free: spends no credits. Runs on the caller's connected ChatGPT plan.",
};

const regenerateState = {
  ...job, access: { may: "edit", row: "owner", unrestricted: "rules" }, capability: "deals.write",
  label: "Regenerate deal state",
  description: "Read the deal's calls, emails and facts again and rewrite its evidence-backed state. Starts a background run, or answers the run already going; read it with objects.job. Answers done with connected false when the caller has no ChatGPT plan connected.",
  cost: "Runs on the caller's connected ChatGPT plan; spends no workspace credits.",
} satisfies MethodDecl;

/** The workspace's first offering, from what signup research found about its own company (docs/offerings.md). */
const fillFromResearch: MethodDecl = {
  ...writeOne, target: "object", risk: "write", since: "2026-12-10",
  access: { may: "create", row: "visible" },
  label: "Start from signup research",
  description: "Create the workspace's first offering from what signup research found about its own company: name, summary, website, named customers and alternatives, with the research's quotes as evidence. Answers applied with the new record, or invalid when the workspace already has an offering or has no research to start from.",
  args: { type: "object", value: {} },
};

const refreshFromWebsite = {
  ...job, since: "2026-12-10",
  access: { may: "edit", row: "visible", unlocked: REFRESH_FIELDS, reads: { object: "offering", visible: ["website", "name", "category"] } },
  label: "Read website",
  description: "Read the offering's public website and fill empty pricing and competitor fields. Pricing quotes are saved in History. Pass overwrite to replace existing values. Answers done with connected false when the caller has no ChatGPT plan connected.",
  cost: "Runs on the caller's connected ChatGPT plan; spends no workspace credits.",
  args: { type: "object", value: { overwrite: field({ type: "boolean" }, "Replace existing pricing and competitors (default: false)", true) } },
} satisfies MethodDecl;

/** The core registry: each object's methods by name. */
export const CORE_METHODS = {
  account: { logActivity, findPeople, findPeopleStatus, findBuyersCheck, findBuyers, related, dealRoles, duplicates, previewMerge, dismissDuplicates, setParent, merge: mergeInto("account", companies), undoMerge, activities },
  contact: {
    setAutomaticMerges: {
      ...writeOne, target: "object", risk: "dangerous", capability: "automations.manage", access: { may: "read", row: "visible" },
      label: "Set automatic duplicate merges",
      description: "Admins can turn nightly exact duplicate merges on or off. Read duplicates for the current setting.",
      args: { type: "object", value: { enabled: field({ type: "boolean" }, "Merge exact duplicate people nightly") } },
    },
    logActivity, related, duplicates: { ...duplicates, description: duplicates.description + " Admins also see automaticMerges." }, previewMerge, dismissDuplicates, linkAccount, unlinkAccount, makePrimaryAccount, merge: mergeInto("contact", people), undoMerge, activities,
    findEmail: contactFind("email", "work email", ["email", "emailStatus"], "Billed only on a hit, within the workspace's daily and monthly lookup limits. For lookups a person starts, workspaces with a connected Deepline account use Deepline first. A person who already has an email answers it without a lookup, unless an email to it failed: then it is looked up again and a hit replaces it."),
    findPhone: contactFind("phone", "phone number", ["phone"], "Billed only on a hit, within the workspace's daily and monthly phone lookup limits. A person who already has a phone answers it without a lookup."),
    reach, findWays,
  },
  deal: { setRole, removeRole, logActivity, regenerateState, roles, replaceLineItems, applyLineItemsAmount, activities, duplicates: dealDuplicates, dismissDuplicates: dismissDealTwins, merge: mergeCrmDeal, undoMerge: { ...undoMerge, since: "2026-12-25", access: mergeCrmDeal.access } },
  offering: { fillFromResearch, refreshFromWebsite },
  // An activity about a lead names it by its edge alone; activityTargets.logAs checks that the caller sees the lead.
  lead: { logActivity: logActivityOn("read"), activities },
  // Every custom object (an org's own, `custom_…`), under this one key; logAs needs edit on the record it is about.
  custom: { logActivity: logActivityOn("edit"), activities },
} as const satisfies Readonly<Record<string, Readonly<Record<string, MethodDecl>>>>;

export type MethodObject = keyof typeof CORE_METHODS;
export type MethodKey = { [O in MethodObject]: `${O}.${keyof (typeof CORE_METHODS)[O] & string}` }[MethodObject];
type JobsOf<O extends MethodObject> = { [N in keyof (typeof CORE_METHODS)[O]]: (typeof CORE_METHODS)[O][N] extends { latency: "job" } ? `${O}.${N & string}` : never }[keyof (typeof CORE_METHODS)[O]];
export type JobMethodKey = { [O in MethodObject]: JobsOf<O> }[MethodObject];
export type SyncMethodKey = Exclude<MethodKey, JobMethodKey>;
/** The registry key a custom object's methods sit under: `Method.of` for one, while `object` is its own name. */
export const CUSTOM = "custom";
/** `object` is the record's object; `of` its key in CORE_METHODS, the same but for a custom object (CUSTOM). */
export type Method = { object: string; of: MethodObject; name: string; key: MethodKey; decl: MethodDecl };

const registryOf = (object: string): MethodObject | null =>
  object === CUSTOM ? null : isCustomObjectName(object) ? CUSTOM : Object.hasOwn(CORE_METHODS, object) ? object as MethodObject : null;

export function methodsOf(object: string): Method[] {
  const of = registryOf(object);
  if (!of) return [];
  return Object.entries(CORE_METHODS[of]).map(([name, decl]) => ({ object, of, name, key: `${of}.${name}` as MethodKey, decl }));
}

export const methodOf = (object: string, name: string): Method | null => methodsOf(object).find((m) => m.name === name) ?? null;

/** Every declared method: a custom object's once, under CUSTOM. */
export const allMethods = (): Method[] => (Object.keys(CORE_METHODS) as MethodObject[]).flatMap((of) =>
  Object.entries(CORE_METHODS[of]).map(([name, decl]) => ({ object: of, of, name, key: `${of}.${name}` as MethodKey, decl })));

/**
 * A method's action in an MCP approval key, `canon_call.<action>`: `<registry key>_<method in snake case>`, as
 * deal_remove_role. A custom object's methods share one key under CUSTOM (custom_log_activity), whatever its name.
 */
export const methodAction = ({ of, name }: { of: string; name: string }) => `${of}_${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;

export const RULE_METHOD_PREFIX = "rule_";
export const ruleMethodName = (ruleId: string) => `${RULE_METHOD_PREFIX}${ruleId}`;
export const parseRuleMethodName = (name: string): string | null => {
  const suffix = name.slice(RULE_METHOD_PREFIX.length);
  return name.startsWith(RULE_METHOD_PREFIX) && /^[A-Za-z0-9_-]+$/.test(suffix) ? suffix : null;
};

const MANUAL_RULE_METHOD = {
  target: "record", kind: "write", latency: "job", risk: "write", agent: "allowed", stability: "preview", since: "2026-12-06",
  args: { type: "object", value: {} },
} as const;

/**
 * An API source's method (docs/api-sources.md): `api_<sourceId>` on the company or person object it fills. It calls the
 * source for one record and proposes the mapped values of the reply through the write gate, as the caller.
 */
export const API_METHOD_PREFIX = "api_";
export const apiMethodName = (sourceId: string) => `${API_METHOD_PREFIX}${sourceId}`;
export const parseApiMethodName = (name: string): string | null => {
  const suffix = name.slice(API_METHOD_PREFIX.length);
  return name.startsWith(API_METHOD_PREFIX) && /^[a-z0-9]{1,64}$/.test(suffix) ? suffix : null;
};
export const isApiSourceObject = (object: string): object is "account" | "contact" => object === "account" || object === "contact";

const API_METHOD = {
  target: "record", kind: "write", latency: "sync", risk: "write", agent: "allowed", stability: "preview", since: "2026-12-08",
  args: { type: "object", value: {} },
} as const;

/** An API source's method as its source declares it: named for the source, and needing its fields writable. */
export function apiSourceMethod(source: { name: string; fields: ReadonlyArray<{ slug: string; label: string }> }): MethodDecl {
  return {
    ...API_METHOD,
    label: `Refresh from ${source.name}`,
    description: `Call ${source.name} for this record and write what it answers into ${source.fields.map((f) => f.label).join(", ") || "its fields"}. A value waits in Fact Review unless the field's write gate accepts it.`,
    access: { may: "edit", row: "visible", unlocked: source.fields.map((f) => `custom.${f.slug}`) },
    cost: `Calls ${source.name} once, under the workspace's own key with it; spends no Canon credits.`,
  };
}

export type RuleMethod = { object: string; name: string; key: string; ruleId: string; decl: typeof MANUAL_RULE_METHOD };
export type ApiMethod = { object: "account" | "contact"; name: string; key: string; apiSourceId: string; decl: typeof API_METHOD };

export function callableMethodOf(object: string, name: string): RuleMethod | ApiMethod | Method | null {
  const ruleId = parseRuleMethodName(name);
  if (ruleId !== null) return { object, name, key: `${object}.${name}`, ruleId, decl: MANUAL_RULE_METHOD };
  const apiSourceId = parseApiMethodName(name);
  if (apiSourceId !== null) return isApiSourceObject(object) ? { object, name, key: `${object}.${name}`, apiSourceId, decl: API_METHOD } : null;
  return methodOf(object, name);
}

export const methodOfAction = (action: string): Method | null => allMethods().find((m) => methodAction(m) === action) ?? null;

/**
 * Who runs a method: their access (role, rules and field locks), the member as lib.ts withRole loads them (a workspace
 * role's capabilities with it), and the agent client a service token names (lib.ts agentClientOf), null for a person.
 */
export type MethodCaller = { access: Access; member: { role: string; capabilities?: readonly string[] }; agent: string | null };
export function admitManualRuleMethod(caller: Pick<MethodCaller, "access"> | null, object: string): string | null {
  const access = caller?.access;
  if (access?.preview) return `You are viewing as ${access.preview.asName}: changes are off until you exit the preview`;
  if (!access || !may(access, object, "edit")) return `Your role cannot edit ${object} records`;
  if (!may(access, object, "read")) return `Your role cannot read ${object} records`;
  return null;
}

/** The record a call targets, as its object's resolver read it: whether the caller sees it, and its owner. */
export type MethodRecord = { seen: boolean; ownerId: string | null };

const holds = (caller: MethodCaller, cap: Capability) => can(caller.member, cap);

/** Whether the caller's role may run the method on its object at all, or why not. */
export function admitMethod(caller: MethodCaller, { object, decl }: Pick<Method, "object" | "decl"> & Partial<Method>): string | null {
  const { access } = caller;
  if (decl.kind === "write" && access.readOnly) return "This agent has read-only access.";
  if (decl.kind === "write" && access.preview) return `You are viewing as ${access.preview.asName}: changes are off until you exit the preview`;
  if (!may(access, object, decl.access.may)) return `Your role cannot ${decl.access.may} ${object} records`;
  // A record the role cannot read is one it never finds, whatever else it may do to it.
  if (!may(access, object, "read")) return `Your role cannot read ${object} records`;
  const { unlocked = [], unrestricted, writes, reads } = decl.access;
  const barred = writes?.may.find((op) => !may(access, writes.object, op));
  if (writes && barred) return `Your role cannot ${barred} ${writes.object} records`;
  if (reads?.records && !may(access, reads.object, "read")) return `Your role cannot read ${reads.object} records`;
  const ownLocked = lockedFields(access, object);
  const locked = (unlocked === "all" ? ownLocked[0] : unlocked.find((f) => ownLocked.includes(f))) ?? writes?.unlocked?.find((f) => lockedFields(access, writes.object).includes(f));
  if (locked) return `${locked} is hidden or read-only for your role`;
  const hidden = reads?.visible?.find((f) => hiddenFields(access, reads.object).includes(f));
  if (reads && hidden) return `${reads.object} ${hidden} is hidden for your role`;
  if (unrestricted === "reads" && narrowsReads(access)) return "Your role sees only some records, so this is not available to it; ask an admin";
  if (unrestricted === "rules" && isRestricted(access)) return "Your role sees only part of some records, so this is not available to it; ask an admin";
  if (decl.capability && decl.access.row !== "owner" && !holds(caller, decl.capability)) return refusal(decl.capability);
  if (caller.agent && decl.agent === "human") return `An agent can't ${decl.label.toLowerCase()}: ${decl.reason}`;
  return null;
}

/**
 * The records a call lists, checked before anything is read, as the function it wraps checks them: a records method's
 * ids (duplicates.dismiss, recordMerges.preview) and a merge's losers, each named once and at most the merge dialog's
 * limit. Over the limit, nothing past it is admitted or read.
 */
export function listProblems(method: NonNullable<ReturnType<typeof callableMethodOf>>, call: { id?: string; ids?: string[]; args?: Record<string, unknown> }): Extract<MethodResult, { status: "invalid" }> | null {
  const lists: Array<[field: string, ids: unknown, min: number, max: number]> = [];
  if (method.decl.target === "records") {
    const { min, max } = method.decl.ids ?? { min: 2, max: GROUP_IDS_MAX };
    lists.push(["ids", call.ids, min, max]);
  }
  if (method.name === "merge") lists.push(["loserIds", call.args?.loserIds, 1, GROUP_IDS_MAX - 1]);
  for (const [field, ids, min, max] of lists) {
    if (!Array.isArray(ids)) continue;
    const named = ids.map((x) => (typeof x === "string" ? x.trim() : x));
    const message = named.length < min || named.length > max ? `Name ${min} to ${max} records`
      : new Set(named).size !== named.length || (field === "loserIds" && named.includes(call.id?.trim())) ? "Name each record once" : null;
    if (message) return { status: "invalid", ...(call.id !== undefined ? { id: call.id } : {}), errors: [{ field, message }] };
  }
  return null;
}

/** Whether the caller may run the method on this record, or why not. A record they do not see reads as missing. */
export function admitRecord(caller: MethodCaller, { decl }: Pick<Method, "decl"> & Partial<Method>, record: MethodRecord | null): string | null {
  if (!record?.seen) return "Record not found";
  if (decl.access.row === "owner" && record.ownerId !== caller.access.userId && !(decl.capability && holds(caller, decl.capability))) {
    return decl.capability ? `${refusal(decl.capability)}, and you don't own this record` : "Only the record's owner can do this";
  }
  return null;
}

/**
 * A method's answer. `id` is the target record; a method on an object or on several records has none. A sync method
 * that makes a record names it in `created`. A write that appends to its target's own stream answers the stream's
 * `version` (deal.applyLineItemsAmount); a deal's roles and lines are edges and records of their own, so the rest
 * answer none. A write whose function answers more than that (a merge's mergeId) carries it in `value`.
 * `conflict`: something the call said it read has changed, and nothing was written; `value` carries
 * what is current where the method can say (a deal's line versions). A read method answers `done` with its value. A
 * job method answers `started` with the job objects.job reads, or `done` with its action's result when it finished
 * inside the call.
 */
export type MethodResult =
  | { status: "applied" | "unchanged"; id?: string; version?: number; created?: { object: string; id: string }; value?: unknown }
  | { status: "invalid"; id?: string; errors: Array<{ field?: string; message: string }> }
  | { status: "conflict"; id?: string; version?: number; errors: Array<{ field?: string; message: string }>; value?: unknown }
  | { status: "started"; id: string; job: { id: string; kind: JobKind } }
  | { status: "done"; id?: string; value: unknown };

export type DescribedMethod = Pick<MethodDecl, "label" | "description" | "target" | "kind" | "latency" | "risk" | "heldAs" | "agent" | "reason" | "cost" | "stability" | "since"> & {
  name: string;
  source?: "core" | "module" | "rule" | "api";
  ruleId?: string;
  apiSourceId?: string;
  allowed: boolean;
  args: Record<string, unknown>;
};

/** An object's methods as `objects.describe` lists them, each `allowed` by admitMethod. */
export function describeMethods(caller: MethodCaller | null, object: string): DescribedMethod[] {
  return methodsOf(object).map((m) => {
    const { label, description, target, kind, latency, risk, heldAs, agent, reason, cost, stability, since, args } = m.decl;
    return {
      name: m.name, source: "core", label, description, target, kind, latency, risk, agent, stability, since,
      ...(heldAs ? { heldAs } : {}), ...(reason ? { reason } : {}), ...(cost ? { cost } : {}),
      allowed: caller !== null && admitMethod(caller, m) === null,
      args: jsonSchema(args ?? { type: "object", value: {} }),
    };
  });
}

/** An API source's method as `objects.describe` lists it, `allowed` by admitMethod on the source's own declaration. */
export function describeApiMethod(caller: MethodCaller | null, object: string, source: { id: string; name: string; fields: ReadonlyArray<{ slug: string; label: string }> }): DescribedMethod {
  const { args, access: _access, ...decl } = apiSourceMethod(source);
  return {
    ...decl, name: apiMethodName(source.id), source: "api", apiSourceId: source.id,
    allowed: caller !== null && admitMethod(caller, { object, decl: apiSourceMethod(source) }) === null,
    args: jsonSchema(args ?? { type: "object", value: {} }),
  };
}

export function describeRuleMethod(caller: MethodCaller | null, object: string, rule: { id: string; name: string; sentence: string }): DescribedMethod {
  const { args, ...decl } = MANUAL_RULE_METHOD;
  return {
    ...decl, name: ruleMethodName(rule.id), source: "rule", ruleId: rule.id, label: rule.name, description: rule.sentence,
    allowed: admitManualRuleMethod(caller, object) === null,
    args: jsonSchema(args),
  };
}
