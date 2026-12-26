/**
 * One company's related websites (duplicates.ts, `domain_family`) as a parent and its branches: which company of the
 * group is the parent, or the one to add above them, and whether parent links already settle it. Pure.
 */
import { companySite } from "./companySite.ts";
import { companyNameKey, domainKey, findDuplicates, pairKeys, type DuplicateGroup, type DuplicateRow } from "./duplicates.ts";

export type FamilyParent = { id: string } | { add: { name: string; domain: string } };

/**
 * What "not duplicates" says of these companies, as pairs. Of a family it says its websites are not one company's: two
 * records on one website may still be duplicates, which are in a group of their own.
 */
export function apartPairs(companies: readonly DuplicateRow[]): string[] {
  const family = findDuplicates("account", companies).some((g) => isFamily(g.matches) && g.size === companies.length);
  const host = new Map(companies.map((c) => [c.id, companySite(c.domain)?.host]));
  return pairKeys(companies.map((c) => c.id)).filter((pair) => { const [x, y] = pair.split("|"); return !family || host.get(x!) !== host.get(y!); });
}
type Member = { id: string; name: string; domain?: string | null };

/** Whether a group is one company across several websites, which belong under a parent, not in one record. */
export const isFamily = (matches: DuplicateGroup["matches"]) => matches.some((m) => m.reason === "domain_family");
/**
 * What to call the company above these, all on one site: the name most of them have (Bosch Global), or the site's in a
 * branch's own spelling (Turtle Beach, of Turtle Beach Japan on jp.turtlebeach.com), never a branch's whole name.
 */
function nameOf(branches: ReadonlyArray<{ name: string; label: string }>): string {
  const named = branches.filter((b) => companyNameKey(b.name));
  for (const { name } of named) if (named.filter((b) => b.name === name).length > Math.max(1, named.length / 2)) return name;
  const { label } = branches[0]!;
  const key = (text: string) => text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  for (const { name } of branches) {
    const words = name.split(/\s+/).filter(Boolean);
    for (let from = 0; from < words.length; from++) for (let to = from + 1; to <= words.length; to++) {
      const run = words.slice(from, to).join(" ");
      if (key(run) === key(label)) return run.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    }
  }
  return label.length <= 4 ? label.toUpperCase() : label[0]!.toUpperCase() + label.slice(1);
}

/**
 * The parent of a group of related websites, or null when nothing in it says which one: bosch.com above us.bosch.com and
 * bosch.de. A company on a bare site that is no country's comes first (.com before others), then the site most of them
 * are on, whose company is added when Canon has none (us.bosch.com and de.bosch.com alone). Countries' sites next to each
 * other (acme.de, acme.fr) name no parent.
 */
export function familyParent(members: readonly Member[]): FamilyParent | null {
  const sites = members.flatMap((m) => { const site = companySite(m.domain); return site && domainKey(m) && !(site.shared && site.own) ? [{ ...m, ...site }] : []; });
  const on = new Map<string, typeof sites>();
  for (const s of sites) on.set(s.root, [...(on.get(s.root) ?? []), s]);
  const global = (root: string) => root.split(".").at(-1)!.length > 2;
  const rank = (root: string) => [global(root) ? 0 : 1, root.endsWith(".com") ? 0 : 1, -on.get(root)!.length] as const;
  const roots = [...on.keys()].sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.localeCompare(b);
  });
  const bare = (root: string) => on.get(root)!.find((s) => s.host === root);
  const best = roots.find((root) => global(root) && bare(root)) ?? roots.find((root) => global(root) || on.size === 1);
  if (!best) return null;
  const holder = bare(best);
  if (holder) return { id: holder.id };
  return { add: { name: nameOf(on.get(best)!), domain: best } };
}

/**
 * Whether parent links (`parentOf`: a company's parent) leave nothing to group: they hold all of `members` together,
 * through a company outside them too, or everyone but the parent has a parent of its own already.
 */
export function settledFamily(members: readonly Member[], parentOf: Readonly<Record<string, string>>): boolean {
  const top = (id: string) => {
    const seen = new Set<string>();
    while (parentOf[id] && !seen.has(id)) { seen.add(id); id = parentOf[id]!; }
    return id;
  };
  if (new Set(members.map((m) => top(m.id))).size === 1) return true;
  const [last, another] = members.filter((m) => !parentOf[m.id]);
  if (!last || another) return !last;
  const parent = familyParent(members);
  return members.some((m) => parentOf[m.id] === last.id) || (parent !== null && "id" in parent && parent.id === last.id);
}
