/**
 * Suggested audiences (the Audiences page's "Suggested" list): ready-made
 * contact filters from the workspace's active ICPs. Each ICP offers everyone
 * at its accounts, then one audience per persona title and per department it
 * names. A department Canon knows filters on the one a person's title names, as
 * the ICP's buyer is read, so "Operations" has the COO; any other word reads as
 * "title contains <keyword>". Pure: the query passes in the
 * ICPs and the saved audiences' filters, and gets back what is not saved yet.
 */
import type { ViewFilter } from "../../../modules/kernel/reportValidators.ts";
import type { IcpSpec } from "../../../modules/kernel/icpSpec.ts";
import { canonDepartments } from "../../../modules/kernel/icpVocabulary.ts";
import { DEPARTMENT_OPTIONS } from "../../../modules/kernel/titles.ts";

export const SUGGESTIONS_MAX = 12;
export const PER_ICP_MAX = 5;
const NAME_MAX = 80;

export type SuggestableIcp = { key: string; name: string; spec: IcpSpec; active: boolean; isDefault?: boolean };
export type AudienceSuggestion = { id: string; icpId: string; name: string; why: string; filter: ViewFilter[] };

/** A filter's identity regardless of order, so a saved audience hides the suggestion it came from. */
export function filterKey(filter: readonly ViewFilter[]): string {
  // Text matches compare case-insensitively, so "VP" and "vp" are the same filter.
  const value = (f: ViewFilter) => (f.op === "contains" || f.op === "startsWith") && typeof f.value === "string" ? f.value.toLowerCase() : f.value ?? null;
  return JSON.stringify(filter.map((f) => JSON.stringify([f.field, f.op, value(f), f.anyGroup ?? null, f.orGroup ?? null])).sort());
}

/** An ICP's name without the provenance suffix it was saved with ("acme.com (signup research)" is "acme.com"). */
export const icpLabel = (name: string) => name.replace(/\s*\((signup research|from website)\)\s*$/i, "").trim() || name;
const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const clip = (name: string) => (name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name);

export function suggestAudiences(icps: readonly SuggestableIcp[], saved: ReadonlyArray<readonly ViewFilter[]>): AudienceSuggestion[] {
  const taken = new Set(saved.map(filterKey));
  const out: AudienceSuggestion[] = [];
  const ordered = icps.filter((i) => i.active).sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  for (const icp of ordered) {
    const label = icpLabel(icp.name);
    const inIcp: ViewFilter = { field: "accountIcpIds", op: "hasAny", value: [icp.key] };
    const candidates: Array<Omit<AudienceSuggestion, "id" | "icpId">> = [
      { name: `Everyone at ${label}`, why: `Every person at an account in the ${label} ICP.`, filter: [inIcp] },
    ];
    const seen = new Set<string>();
    const keyword = (raw: string, why: string, typed: boolean) => {
      const word = raw.trim();
      const lower = word.toLowerCase();
      if (!lower || seen.has(lower)) return;
      seen.add(lower);
      const department = DEPARTMENT_OPTIONS.find((d) => d.value === lower);
      if (department) {
        const inIt: ViewFilter = { field: "department", op: "eq", value: lower };
        // Typed as a title it is a topic too, as the ICP's buyer reads it: "operations" also takes a VP of Revenue Operations.
        const filter: ViewFilter[] = typed ? [{ ...inIt, anyGroup: 1 }, { field: "title", op: "contains", value: lower, anyGroup: 1 }] : [inIt];
        candidates.push({ name: `${department.label} at ${label}`, why: `People at ${label} accounts who work in ${department.label}, going by their title.`, filter: [inIcp, ...filter] });
        return;
      }
      candidates.push({ name: `${capital(word)} at ${label}`, why, filter: [inIcp, { field: "title", op: "contains", value: lower }] });
    };
    for (const title of icp.spec.persona.titles) keyword(title, `People at ${label} accounts whose title mentions "${title.trim()}", a title the ICP's persona names.`, true);
    for (const dept of canonDepartments(icp.spec.persona.departments)) keyword(dept, `People at ${label} accounts whose title mentions ${dept}, a department the ICP's persona buys in.`, false);
    for (const c of candidates.slice(0, PER_ICP_MAX)) {
      const key = filterKey(c.filter);
      if (taken.has(key)) continue;
      taken.add(key);
      out.push({ ...c, name: clip(c.name), id: `${icp.key}:${key}`, icpId: icp.key });
      if (out.length >= SUGGESTIONS_MAX) return out;
    }
  }
  return out;
}
