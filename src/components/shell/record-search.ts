import { rawStages } from "../../../convex/lib/hubspotImport.ts";
import { CLOSED_DEAL_STAGES, type SearchHit } from "../../../convex/lib/objects/listSpec.ts";
import { formatExactDealAmount } from "../../lib/deal-money.ts";
import { STANDARD_OBJECTS, type PicklistOption } from "../../../convex/lib/objects/registry.ts";
import { recordHref } from "../records/record-target.ts";
import type { ModuleActivitySearchHit } from "../../../modules/kernel/activities.ts";

export type PaletteRecord = { key: string; id: string; title: string; detail: string | null; href: string };
export type PaletteRecordGroup = { object: string; label: string; records: PaletteRecord[] };

/** Opportunities, then companies, then people; the other objects after them by name. */
const ORDER = ["deal", "account", "contact", "lead"];
const isClosedDeal = (hit: SearchHit) => hit.object === "deal" && CLOSED_DEAL_STAGES.includes(String(hit.detail?.stage ?? ""));
const rank = (o: string) => (ORDER.includes(o) ? ORDER.indexOf(o) : ORDER.length);

const labels: Readonly<Record<string, { pluralLabel: string }>> = STANDARD_OBJECTS;
const dealFields: ReadonlyArray<{ apiName: string; options?: readonly PicklistOption[] }> = STANDARD_OBJECTS.deal.fields;
type Stages = readonly { value: string; label: string }[];
const defaultStages = dealFields.find((f) => f.apiName === "stage")?.options ?? [];

const text = (v: unknown) => (typeof v === "string" && v ? v : null);

export function searchHitDetail(hit: SearchHit, stages: Stages = defaultStages): string | null {
  const d = hit.detail ?? {};
  if (hit.object === "account") return text(d.domain);
  if (hit.object === "contact") return text(d.email) ?? text(d.company);
  if (hit.object === "deal") {
    const amount = formatExactDealAmount(d, "symbol");
    const stage = stages.find((option) => option.value === d.stage);
    if (!stage) return amount || null;
    const { lookUp, unnamed } = rawStages([{ ...stage, active: true }]);
    const label = lookUp.length || unnamed.length ? null : stage.label;
    return [amount, label].filter(Boolean).join(" · ") || null;
  }
  return null;
}

/** Search hits grouped by object for the palette, keeping the server's order within each group except that open opportunities come before closed ones. `customLabels`: plural labels of the org's own objects. */
export function groupSearchHits(hits: readonly SearchHit[], customLabels: Readonly<Record<string, string>> = {}, stages?: Stages): PaletteRecordGroup[] {
  const groups = new Map<string, PaletteRecordGroup>();
  const ordered = [...hits.filter((h) => !isClosedDeal(h)), ...hits.filter(isClosedDeal)];
  for (const hit of ordered) {
    let g = groups.get(hit.object);
    if (!g) groups.set(hit.object, (g = { object: hit.object, label: customLabels[hit.object] ?? labels[hit.object]?.pluralLabel ?? hit.object, records: [] }));
    g.records.push({ key: `${hit.object}:${hit.id}`, id: hit.id, title: hit.title || "Untitled", detail: searchHitDetail(hit, stages), href: recordHref(hit.object, hit.id) });
  }
  return [...groups.values()].sort((a, b) => rank(a.object) - rank(b.object) || a.object.localeCompare(b.object));
}

export function groupActivitySearchHits(hits: readonly ModuleActivitySearchHit[]): PaletteRecordGroup[] {
  return hits.length ? [{ object: "module-activity", label: "Activities", records: hits.map((hit) => ({
    key: hit.id, id: hit.id, title: hit.title, detail: `${hit.moduleTitle} · ${hit.activityKind}`, href: hit.source.href,
  })) }] : [];
}
