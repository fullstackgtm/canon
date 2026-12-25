import { recordHref } from "@/components/records/record-target";
import type { CANON_PAGES } from "../../../modules/kernel/manifest";
import { valueAt, type Doc } from "../../../modules/kernel/text";

/**
 * A Canon page a module links to (manifest CANON_PAGES): Settings > Team, the deals list, one deal's, company's or
 * person's record, Patch plans (`?plan=` opens a proposal the module made) or the companies list (`?line=` filters it
 * by query lines).
 */
export function canonHref(page: (typeof CANON_PAGES)[number], recordId?: unknown): string | null {
  if (page === "automations") return "/dashboard/automations";
  if (page === "targets") return "/dashboard/settings/targets";
  if (page === "settings") return "/dashboard/settings";
  if (page === "patchPlans") return "/dashboard/patch-plans";
  if (page === "workspace") return "/dashboard/settings/workspace";
  if (page === "team") return "/dashboard/settings/team";
  if (page === "deals") return "/dashboard/deals";
  if (page === "people") return "/dashboard/records/contact";
  if (page === "companies") return "/dashboard/accounts";
  if (typeof recordId !== "string" || !recordId) return null;
  return recordHref(page === "company" ? "account" : page === "person" ? "contact" : page === "lead" ? "lead" : "deal", recordId);
}
/**
 * The record a deal, company or person link of `doc` opens: a joined deal's ledger stream (`<ref>.recordId`), or the
 * company or person id its ref holds.
 */
export const canonRecordOf = (page: (typeof CANON_PAGES)[number], doc: Doc, ref: string | undefined): unknown =>
  ref === undefined ? undefined : valueAt(doc, page === "deal" ? `${ref}.recordId` : ref);
