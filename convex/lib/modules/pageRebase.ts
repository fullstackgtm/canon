/**
 * Moving a version of a module's page onto the page beneath it as it stands now (docs/module-page-versions.md). Each
 * part's own line merges three ways by itself and the order merges among parts beside each other, so a change next to
 * a person's is no clash and no part ever appears twice. Pure.
 */
import { merge3 } from "../../../recipes/merge.ts";
import { keptWords, parseLines, type PartLine } from "../../../modules/kernel/pageVersion.ts";

export type Rebased = {
  lines: PartLine[];
  /** Parts both changed, where the version's holds. */
  conflicts: string[];
  /** Parts the version changed that the page beneath no longer has, or whose new words leave none of the version's. */
  lost: string[];
};

const parentOf = (id: string) => id.slice(0, id.lastIndexOf("/") + 1);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** `ids` with each of `all` it lacks put after the one before it in `all`. */
export function withRest(ids: readonly string[], all: readonly string[]): string[] {
  const out = [...ids];
  all.forEach((id, i) => { if (!out.includes(id)) out.splice(i ? out.indexOf(all[i - 1]) + 1 : 0, 0, id); });
  return out;
}

/** One group of siblings in order: whichever side moved something, else both moves where merge3 keeps them apart. */
function orderOf(base: readonly string[], ours: readonly string[], now: readonly string[]): { ids: string[]; clash: boolean } {
  const common = new Set(base.filter((id) => ours.includes(id) && now.includes(id)));
  const [b, o, n] = [base, ours, now].map((ids) => ids.filter((id) => common.has(id)));
  if (same(b, o)) {
    // The version moved nothing: the page's order, with what the version added after what it followed.
    return { ids: withRest(now, ours), clash: false };
  }
  if (same(b, n) || same(o, n)) return { ids: withRest(ours, now), clash: false };
  const merged = merge3(b.join("\n"), o.join("\n"), n.join("\n"));
  const ids = merged.text.split("\n");
  // Both moved the same part: line merging would clash or name it twice, so the version's order holds.
  if (merged.conflicts || new Set(ids).size !== ids.length || ids.length !== common.size) return { ids: withRest(ours, now), clash: true };
  return { ids: withRest(withRest(ids, now), ours), clash: false };
}

export function rebase(version: { text: string; base: string }, now: readonly PartLine[]): Rebased {
  const base = parseLines(version.base, Infinity).lines, ours = parseLines(version.text).lines;
  const [B, O, N] = [base, ours, now].map((ls) => new Map(ls.map((l) => [l.id, l])));
  const conflicts = new Set<string>(), lost = new Set<string>();
  function pick<T>(id: string, b: T | undefined, o: T, n: T): T {
    if (o === n || b === n) return o;
    if (b === o) return n;
    conflicts.add(id);
    return o;
  }
  const merged = new Map<string, PartLine>();
  for (const l of now) {
    const o = O.get(l.id), b = B.get(l.id);
    if (!o) { merged.set(l.id, l); continue; }
    // The module's new words may no longer fill in a value the version's did: the rest of the version's words stay.
    const said = b && b.label !== l.label && b.label !== o.label ? keptWords(l.label, o.label) : o.label;
    const gone = said === null && o.label !== null;
    if (gone) lost.add(l.id);
    merged.set(l.id, { id: l.id, shown: pick(l.id, b?.shown, o.shown, l.shown), label: gone ? l.label : pick(l.id, b?.label, said, l.label) });
  }
  for (const o of ours) {
    if (N.has(o.id)) continue;
    const b = B.get(o.id);
    // The version's own addition stays. A part the module dropped goes, and an edit to it is said to have gone.
    if (!b) merged.set(o.id, o);
    else if (b.shown !== o.shown || b.label !== o.label) lost.add(o.id);
  }
  const groups = [...new Set([...merged.keys()].map(parentOf))];
  const inGroup = (ls: Iterable<string>, g: string) => [...ls].filter((id) => merged.has(id) && parentOf(id) === g);
  const lines = groups.flatMap((g) => {
    const { ids, clash } = orderOf(inGroup(B.keys(), g), inGroup(O.keys(), g), inGroup(N.keys(), g));
    if (clash) conflicts.add(g || "page");
    return ids.map((id) => merged.get(id)!);
  });
  return { lines, conflicts: [...conflicts], lost: [...lost] };
}
