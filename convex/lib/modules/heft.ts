import type { ModuleManifest } from "../../../modules/kernel/manifest.ts";

/** Where a module adds to Canon's own pages, as the Browse tile names it. */
const SURFACES: Record<string, string> = { dealPage: "Deal page", companyPage: "Company page", personPage: "Person page", deals: "Deals list", people: "People list", team: "Team page" };

/**
 * How much a module adds, counted from its manifest, for the Browse tab's tiles: its pages (and their names, without
 * the per-record ones), its data stores, what runs on its own (jobs, schedules and watches), what people can do in it,
 * its exports, the Canon pages it adds to, and whether it asks a model. `size` picks the tile: large, medium or small.
 */
export function moduleHeft(m: ModuleManifest) {
  const count = (o: object | undefined) => (o ? Object.keys(o).length : 0);
  const pageNames = [...new Set(m.pages.filter((p) => !p.path.includes(":") && !p.title.includes("{")).map((p) => p.tab?.label ?? p.title))];
  const surfaces = Object.keys(m.contributes ?? {}).flatMap((k) => (SURFACES[k] ? [SURFACES[k]] : []));
  const automations = count(m.jobs) + count(m.schedules) + (m.watches?.length ?? 0);
  const heft = {
    pages: m.pages.length, pageNames, stores: count(m.collections), automations, actions: count(m.ops), exports: count(m.exports),
    surfaces, ai: Object.values(m.calls ?? {}).some((c) => c.ai !== undefined), sends: m.outbound !== undefined,
  };
  // Pages weigh most; a panel on a core page weighs two, since it changes a page people already use.
  const score = heft.pages + heft.stores / 2 + automations + surfaces.length * 2;
  return { ...heft, size: score >= 60 ? ("large" as const) : score >= 18 ? ("medium" as const) : ("small" as const) };
}

