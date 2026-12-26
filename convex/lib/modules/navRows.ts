/** What the nav and the Modules lists show of a module: where it opens, the pages it links, and its upgrades. */
import type { Doc } from "../../_generated/dataModel";
import { NAV_SLOTS, moduleSlug, type ModuleManifest, type NavIcon } from "../../../modules/kernel/manifest.ts";
import { migrates } from "../../../modules/kernel/upgrade.ts";

/**
 * The module's nav entry, if it has pages. With a landing page per role, it opens the module's root, which lands each
 * on theirs. One that takes a place in the nav (NAV_SLOTS) carries its id, and the old URL that now opens the module.
 */
export const navOf = (m: Pick<ModuleManifest, "id" | "nav">) => (m.nav ? {
  label: m.nav.label, icon: m.nav.icon, section: m.nav.section, href: `/dashboard/m/${moduleSlug(m.id)}${typeof m.nav.landing === "string" ? `/${m.nav.landing}` : ""}`,
  ...(m.nav.slot ? { id: m.nav.slot as string, legacy: NAV_SLOTS[m.nav.slot].href as string } : {}),
} : null);
/** The places in the nav where the module shows Canon's own page, each with the id workspace.nav hides it by. */
export const linksOf = (m: Pick<ModuleManifest, "links">) => (m.links ?? []).map((slot) => ({ id: slot as string, ...(NAV_SLOTS[slot] as { section: string; label: string; icon: NavIcon; href: string; badge?: "dueTasks" }) }));
/** A pending upgrade as the Recipes row and canon_module show it: how far it is, or the doc that stopped it. */
/** `who` reads it. What stopped one can name a doc, which only an admin may always read. */
export const upgradeOf = (pkg: Doc<"modulePackages">, who: { role: string }) => {
  const p = pkg.pending;
  if (!p) return null;
  const cutover = p.phase === "cutover";
  return {
    version: p.version, done: p.done, step: p.step, steps: cutover ? (p.staged ?? []).length : p.work.length, error: !p.error ? null : who.role === "admin" ? p.error : "Something in it doesn't fit the new version. Ask an admin, who sees what to change.",
    phase: cutover ? ("cutover" as const) : migrates(p.work) ? ("migrate" as const) : ("rebuild" as const),
    collection: (cutover ? p.staged?.[p.step] : p.work[p.step]?.collection) ?? null,
  };
};

export const autoUpgradeOf = (pkg: Doc<"modulePackages">) => pkg.autoUpgrade?.version === pkg.version ? pkg.autoUpgrade : null;
