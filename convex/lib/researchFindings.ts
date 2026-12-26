/**
 * Signup research as a few lines of text a person can carry to their own Canon: /start/<token> writes it, and "Who do
 * you sell to?" on an own install reads it (icps.createFromFindings). It carries what a claim would save, word for
 * word: buyer titles match literally, so nothing here rewrites a value. Pure and Node-free: both pages import it.
 */
import type { IcpSpec } from "../../modules/kernel/icpSpec.ts";
import { cleanResearchSpec, specFromIcp, type DerivedIcp } from "../../modules/kernel/icpResearchSpec.ts";
import { companyDomain } from "./workspaceDomain.ts";

export const FINDINGS_MAX = 20_000;
const LABELS = { name: "Company", website: "Website", summary: "What it sells", icp: "Ideal customer" } as const;
/** Any space within a line, so a label is looked for once per line. */
const SPACE = "[^\\S\\r\\n\\u2028\\u2029]";
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const isEmpty = (spec: IcpSpec) => ![spec.market, spec.persona].some((part) => Object.values(part).some((values) => values?.length));

/** Null when research found no ideal customer, or only a template one. */
export function findingsText(r: {
  domain: string;
  companyFinding?: { name: string; summary: string } | null;
  companySummaryEdit?: string | null;
  icp?: DerivedIcp | null;
  icpSource?: string | null;
}): string | null {
  if (!r.icp || r.icpSource === "heuristic") return null;
  const spec = cleanResearchSpec(specFromIcp(r.icp));
  if (isEmpty(spec)) return null;
  const summary = oneLine(r.companySummaryEdit ?? r.companyFinding?.summary ?? "");
  return [
    "Canon research. To use it on your own Canon, open its ICPs page and paste all of this under “Who do you sell to?”.",
    `${LABELS.name}: ${oneLine(r.companyFinding?.name ?? "") || r.domain}`,
    `${LABELS.website}: ${r.domain}`,
    ...(summary ? [`${LABELS.summary}: ${summary}`] : []),
    // Empty lists are left out: readSpec puts them back. JSON leaves these two line breaks as they are.
    `${LABELS.icp}: ${JSON.stringify(spec, (_, value) => (Array.isArray(value) && !value.length ? undefined : value)).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")}`,
  ].join("\n");
}

/** The ideal customer in pasted text, or null when it isn't one. Only lists of words are read. */
function readSpec(json: string): IcpSpec | null {
  let raw: Record<string, Record<string, unknown> | undefined> | null;
  try { raw = JSON.parse(json); } catch { return null; }
  const list = (part: string, key: string) => {
    const values = raw?.[part]?.[key];
    return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
  };
  const spec = cleanResearchSpec({
    market: { industries: list("market", "industries"), employeeBands: list("market", "employeeBands"), countries: list("market", "countries") },
    persona: { levels: list("persona", "levels"), departments: list("persona", "departments"), titles: list("persona", "titles"), countries: list("persona", "countries") },
    exclude: { industries: list("exclude", "industries"), countries: list("exclude", "countries"), titles: list("exclude", "titles") },
  });
  return isEmpty(spec) ? null : spec;
}

export type Findings = { name: string; website: string | null; summary: string; spec: IcpSpec };

export function readFindings(text: string): Findings | { problem: string } {
  const line = (label: string) => text.slice(0, FINDINGS_MAX).match(new RegExp(`^(?:${SPACE}|[>*-])*${label}:${SPACE}*(\\S.*)$`, "im"))?.[1].trim() ?? "";
  const written = line(LABELS.icp);
  if (!written) return { problem: `This has no “${LABELS.icp}” line. Copy all of the research from its page and paste it again.` };
  const spec = readSpec(written);
  if (!spec) return { problem: `The “${LABELS.icp}” line can't be read. Copy the research from its page again and paste it unchanged.` };
  const website = companyDomain(line(LABELS.website));
  return { name: line(LABELS.name) || website || "My company", website, summary: line(LABELS.summary), spec };
}
