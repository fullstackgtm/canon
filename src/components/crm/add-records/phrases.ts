/** The words of a search sentence: "Directors and above", "over 500", "Retail, Banking and 3 more". */
import { SIZE_BANDS } from "../../../../modules/kernel/dimensions";
import { canonIndustry, industryLabel } from "../../../../modules/kernel/industries";
import { COUNTRIES, LEVELS, type Persona } from "../../../../convex/lib/addRecords";
import { splitTitles } from "../../../../convex/lib/quickenrich";
import { count } from "@/lib/plural";

export function oneOf(values: readonly string[], none: string): string {
  if (!values.length) return none;
  if (values.length > 3) return `${values.slice(0, 2).join(", ")} and ${values.length - 2} more`;
  return values.length === 1 ? values[0] : `${values.slice(0, -1).join(", ")} or ${values[values.length - 1]}`;
}

/** Seniority from the top down: a run of levels from the C-suite reads as its last one "and above". */
const RANKED = ["cxo", "vp", "head", "director", "manager"];
const AND_ABOVE: Record<number, string> = { 2: "VPs and above", 3: "Heads and above", 4: "Directors and above", 5: "Managers and above" };

export function levelsPhrase(levels: readonly string[]): string {
  if (!levels.length) return AND_ABOVE[4];
  const run = RANKED.findIndex((level) => !levels.includes(level));
  const top = run < 0 ? RANKED.length : run;
  if (levels.length === top && AND_ABOVE[top]) return AND_ABOVE[top];
  return oneOf(LEVELS.filter((l) => levels.includes(l.value)).map((l) => l.label), "Anyone");
}

/** Neighbouring sizes read as one range; sizes with a gap are listed. */
export function sizesPhrase(bands: readonly string[]): string {
  const picked = SIZE_BANDS.map((band, i) => ({ ...band, i })).filter((band) => bands.includes(band.key));
  if (!picked.length || picked.length === SIZE_BANDS.length) return "any number of";
  const first = picked[0], last = picked[picked.length - 1];
  if (last.i - first.i + 1 !== picked.length) return oneOf(picked.map((b) => b.label), "");
  if (last.i === SIZE_BANDS.length - 1) return `over ${count(first.min - 1)}`;
  if (first.i === 0) return `up to ${count(last.max)}`;
  return `${count(first.min)}–${count(last.max)}`;
}

/** Industries by name, however an agent spelled them ("medical-practices"). */
export const industryNames = (values: readonly string[]) => values.map((v) => industryLabel(canonIndustry(v) ?? v));
export const countryNames = (codes: readonly string[]) => codes.map((code) => COUNTRIES.find((c) => c.value === code.toLowerCase())?.label ?? code);

/**
 * Who a persona searches for. Titles that each name a level say who on their own, whatever levels are picked; any
 * other title is a topic beside the departments, for the levels to be paired with.
 */
export function buyersOf(persona: Persona) {
  const { named, topics } = splitTitles(persona.titles);
  return { named, topics, titlesOnly: named.length > 0 && !topics.length && !persona.departments.length };
}

/** Who an ICP buys through, in a line: "Directors and above in Marketing". */
export function buyersPhrase(persona: Persona): string {
  const { named, topics, titlesOnly } = buyersOf(persona);
  if (titlesOnly) return oneOf(named, "");
  const areas = [...persona.departments, ...topics];
  // Titles that name a level are searched beside the levels in those areas, not within them.
  return `${levelsPhrase(persona.levels)}${areas.length ? ` in ${oneOf(areas, "")}` : ""}${named.length ? `, and ${oneOf(named, "")}` : ""}`;
}
