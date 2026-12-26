/** Validators the staged-fill functions and tables share (lib/staging.ts has the matching types). */
import { v, type Infer } from "convex/values";
import { icpSpecValidator } from "../../modules/kernel/icpSpec";
import { discoverySource } from "./tam/investigationValidator";

const termsValidator = v.object({ include: v.optional(v.array(v.string())), exclude: v.optional(v.array(v.string())) });
const keywordsValidator = v.object({ title: v.optional(termsValidator), company: v.optional(termsValidator) });

export const selectionValidator = v.object({
  region: v.optional(v.array(v.string())),
  industry: v.optional(v.array(v.string())),
  sizeBand: v.optional(v.array(v.string())),
  seniority: v.optional(v.array(v.string())),
  department: v.optional(v.array(v.string())),
  existing: v.optional(v.union(v.literal("new"), v.literal("existing"))),
  keywords: v.optional(keywordsValidator),
  accountsWithContacts: v.optional(v.boolean()),
  only: v.optional(v.literal("picked")),
});

/** A company and a person as a search found them. */
export const stagedAccount = v.object({
  discoverySources: v.optional(v.array(discoverySource)),
  domain: v.string(), name: v.string(), nameGuessed: v.optional(v.boolean()), industry: v.optional(v.string()), employees: v.optional(v.number()),
  country: v.optional(v.string()), linkedinUrl: v.optional(v.string()), segmentIds: v.optional(v.array(v.string())), existing: v.boolean(),
});
export const stagedContact = v.object({
  discoverySources: v.optional(v.array(discoverySource)),
  accountDomain: v.optional(v.string()), fullName: v.string(), title: v.optional(v.string()), email: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()), existing: v.boolean(),
});

/** The accounts a person picked to find buyers at. The review lists each of them, also where the search found nobody. */
export const searchedCompanies = v.array(v.object({ id: v.string(), domain: v.string(), name: v.string() }));
export type SearchedCompanies = Infer<typeof searchedCompanies>;

/** What a person searched for, and the ICP the search started from. */
export const askedValidator = v.object({
  icpKey: v.optional(v.string()),
  market: icpSpecValidator.fields.market,
  persona: icpSpecValidator.fields.persona,
});
export type Asked = Infer<typeof askedValidator>;
