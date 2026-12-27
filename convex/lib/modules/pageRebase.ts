/**
 * Moving a version of a module's page onto the page beneath it as it stands now (docs/module-page-versions.md). Each
 * part's own line merges three ways by itself and the order merges among parts beside each other, so a change next to
 * a person's is no clash and no part ever appears twice. Pure.
 */
import { merge3 } from "../../../recipes/merge.ts";
import type { ModuleManifest, Node, PageDecl } from "../../../modules/kernel/manifest.ts";
import { identify, keptWords, linesOf, offeredColumns, parseLines, renderLines, settle, type Offered, type PartLine } from "../../../modules/kernel/pageVersion.ts";

type Version = { text: string; base: string };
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
function withRest(ids: readonly string[], all: readonly string[]): string[] {
  const out = [...ids];
  all.forEach((id, i) => { if (!out.includes(id)) out.splice(i ? out.indexOf(all[i - 1]) + 1 : 0, 0, id); });
  return out;
}

/** Lines in page order: each part, then what is inside it, so lines that say the same are the same text. */
function inPageOrder(lines: Iterable<PartLine>, group?: (g: string, ids: string[]) => string[]): PartLine[] {
  const left = new Map([...lines].map((l) => [l.id, l])), groups = new Map<string, string[]>();
  for (const id of left.keys()) groups.set(parentOf(id), [...(groups.get(parentOf(id)) ?? []), id]);
  if (group) for (const [g, ids] of groups) groups.set(g, group(g, ids));
  const from = (g: string): PartLine[] => (groups.get(g) ?? []).flatMap((id) => { const line = left.get(id)!; left.delete(id); return [line, ...from(`${id}/`)]; });
  const out = from("");
  // An added column whose table is gone has no place, and stays at the end for the count of what no longer applies.
  return [...out, ...left.values()];
}

/** One group of siblings in order: whichever side moved something, else both moves where merge3 keeps them apart. */
function orderOf(base: readonly string[], ours: readonly string[], beneath: readonly string[]): { ids: string[]; clash: boolean } {
  // A column both added stands where the version put it, as its words are the version's.
  const now = beneath.filter((id) => base.includes(id) || !ours.includes(id));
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

/** `version` on `now`, the page beneath it as it stands. `module` is the module's own page: its words say which values a name may hold. */
export function rebase(version: Version, now: readonly PartLine[], module: readonly PartLine[]): Rebased {
  const base = parseLines(version.base, Infinity).lines, ours = parseLines(version.text, Infinity).lines;
  const [B, O, N] = [base, ours, now].map((ls) => new Map(ls.map((l) => [l.id, l])));
  const conflicts = new Set<string>(), lost = new Set<string>(), own = new Map(module.map((l) => [l.id, l.label]));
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
    const said = b && own.has(l.id) && b.label !== own.get(l.id) && b.label !== o.label ? keptWords(own.get(l.id)!, o.label) : o.label;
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
  const inGroup = (ls: Iterable<string>, g: string) => [...ls].filter((id) => merged.has(id) && parentOf(id) === g);
  const lines = inPageOrder(merged.values(), (g) => {
    const { ids, clash } = orderOf(inGroup(B.keys(), g), inGroup(O.keys(), g), inGroup(N.keys(), g));
    if (clash) conflicts.add(g || "page");
    return ids;
  });
  return { lines, conflicts: [...conflicts], lost: [...lost] };
}

/** What a row holds: a version, over the ones it was put on, first to last, each as it was saved. */
export type Kept = Version & { earlier?: Version[] };
export const versionsOf = (row: Kept): Version[] => [...(row.earlier ?? []), { text: row.text, base: row.base }];

const rowOf = (versions: readonly Version[]): Kept => ({ ...versions.at(-1)!, ...(versions.length > 1 ? { earlier: versions.slice(0, -1) } : {}) });

/** `lines`, the module's page unless `module` is given too, with each row moved onto the one beneath it. */
export const over = (rows: readonly Kept[], lines: PartLine[], module: readonly PartLine[] = lines): PartLine[] => rows.flatMap(versionsOf).reduce((beneath, v) => rebase(v, beneath, module).lines, lines);

/** What a row says of itself on the page beneath it. */
export function standing(row: Kept, now: PartLine[], module: readonly PartLine[]): Pick<Rebased, "conflicts" | "lost"> {
  const conflicts = new Set<string>(), lost = new Set<string>();
  versionsOf(row).reduce((beneath, v) => {
    // One of its versions over another is no clash: only what differs from the page beneath them all is.
    const at = rebase(v, beneath, module), alone = new Set(rebase(v, now, module).conflicts);
    for (const id of at.conflicts) if (alone.has(id)) conflicts.add(id);
    for (const id of at.lost) lost.add(id);
    return at.lines;
  }, now);
  return { conflicts: [...conflicts], lost: [...lost] };
}

/** `version` without the lines that say nothing: on any page beneath, both rebase to the same. */
export function changesOnly(version: Version): Version {
  const [base, text] = [version.base, version.text].map((t) => parseLines(t, Infinity).lines), B = new Map(base.map((l) => [l.id, l])), T = new Set(text.map((l) => l.id));
  const group = (ls: readonly PartLine[], g: string) => ls.flatMap((l) => (parentOf(l.id) === g && B.has(l.id) && T.has(l.id) ? [l.id] : []));
  // Where parts moved or came, the lines beside them say where.
  const ordered = new Set([...new Set(text.map((l) => parentOf(l.id)))].filter((g) => !same(group(base, g), group(text, g)) || text.some((l) => parentOf(l.id) === g && !B.has(l.id))));
  const says = new Set(text.filter((l) => { const b = B.get(l.id); return ordered.has(parentOf(l.id)) || !b || b.shown !== l.shown || b.label !== l.label; }).map((l) => l.id));
  const only = (ls: readonly PartLine[]) => renderLines(ls.filter((l) => says.has(l.id)));
  return { text: only(text), base: only(base) };
}

/**
 * `row`, one person's version, put over `existing`, what some members share already, or over nothing yet. Those members
 * may have different pages beneath: `unders` are they. The shared row keeps both, one over the other, so each member's
 * page becomes what the person's version makes of it, and nothing the row held before is written anew. Each of `now`,
 * `then` and `conflicts` is by the index in `unders`.
 */
export function promoted(row: Kept, existing: Kept | null, unders: readonly PartLine[][], module: readonly PartLine[], drawn: (lines: PartLine[]) => ReadonlySet<string>): { next: Kept; now: PartLine[][]; then: PartLine[][]; conflicts: string[][]; lost: string[] } {
  if (row.earlier) {
    // Each of the person's versions in turn, on what the ones before it made of the shared row.
    const [first, ...rest] = versionsOf(row).reduce<ReturnType<typeof promoted>[]>((done, v) => [...done, promoted({ text: v.text, base: v.base }, done.at(-1)?.next ?? existing, unders, module, drawn)], []), last = rest.at(-1)!;
    const steps = [first, ...rest];
    return { next: last.next, now: first.now, then: last.then, conflicts: unders.map((_, i) => [...new Set(steps.flatMap((s) => s.conflicts[i]))]), lost: [...new Set(steps.flatMap((s) => s.lost))] };
  }
  const now = unders.map((u) => over(existing ? [existing] : [], u, module)), wanted = now.map((n) => rebase(row, n, module));
  const [base, text] = [row.base, row.text].map((t) => parseLines(t, Infinity).lines), B = new Map(base.map((l) => [l.id, l])), there = wanted.map((w) => drawn(w.lines));
  // What no member's page has a place for isn't in the preview, so it stays the person's: an edit to a part that is
  // gone, words that can't stay, and an added column no role is shown any more.
  const undrawn = text.filter((l) => l.id.includes("/+") && !B.has(l.id) && !now.some((n) => n.some((x) => x.id === l.id)) && !there.some((t) => t.has(l.id))).map((l) => l.id);
  const lost = new Set([...wanted[0].lost.filter((id) => wanted.every((w) => w.lost.includes(id))), ...undrawn]), has = new Set(now.flat().map((l) => l.id));
  const keep = (ls: PartLine[]) => renderLines(ls.flatMap((l) => (!lost.has(l.id) ? [l] : has.has(l.id) ? [{ ...l, label: B.get(l.id)?.label ?? null }] : [])));
  const next = changesOnly({ text: keep(text), base: keep(base) });
  return {
    next: existing ? { ...next, earlier: versionsOf(existing) } : next, now, then: now.map((n) => rebase(next, n, module).lines),
    conflicts: wanted.map((w) => w.conflicts), lost: [...lost],
  };
}

/** Whether `version` says something of a part `beneath` doesn't have now, its place among others included, or words that can't stand. */
export function waits(version: Version, beneath: readonly PartLine[], module: readonly PartLine[]): boolean {
  const here = new Set(beneath.map((l) => l.id));
  return rebase(version, beneath, module).lost.length > 0 || parseLines(changesOnly(version).base, Infinity).lines.some((l) => !here.has(l.id));
}

/**
 * `saved`, the page as an agent leaves it for the person whose row is `own`. What they set that waits for the module
 * isn't on the page, so the agent never saw it: their version stays as they saved it, with the agent's over it. One with
 * nothing that waits is replaced, so a row grows only when the module drops something.
 */
export function savedOver(saved: Version, own: Kept, beneath: PartLine[], module: readonly PartLine[]): Kept {
  const versions = versionsOf(own), top = versions.pop()!;
  if (waits(top, over(versions, beneath, module), module)) versions.push(top);
  if (!versions.length) return saved;
  const base = renderLines(over(versions, beneath, module));
  return saved.text === base ? rowOf(versions) : rowOf([...versions, changesOnly({ text: saved.text, base })]);
}

const ROLES = ["admin", "manager", "rep", "other"] as const;
/** The whole page, every role's parts named, and the columns any role that sees it may add. What a version is kept against. */
export function wholePage(m: ModuleManifest, page: PageDecl): { parts: Node[]; offered: () => Offered } {
  return { parts: identify(page.body), offered: () => {
    const offers = ROLES.filter((r) => !page.roles || page.roles.includes(r)).map((r) => offeredColumns(m, page, r));
    return Object.fromEntries(Object.keys(page.bind ?? {}).map((from) => [from, Object.assign({}, ...offers.map((o) => o[from] ?? {}))]));
  } };
}

/**
 * `text`, what a member's page says once they changed it, as a version is stored: the whole page's lines with theirs in
 * place, and the page it was made from. Or why it can't be stored.
 */
export function stored(now: { whole: { beneath: PartLine[]; lines: PartLine[] }; offered: () => Offered }, parts: Node[], text: string): { text: string; base: string } | { error: string } {
  const read = parseLines(text);
  if (read.problems.length) return { error: read.problems[0] };
  const said = new Map(now.whole.lines.map((l) => [l.id, l]));
  const drew = new Map(linesOf(settle(parts, now.whole.lines, now.offered())).map((l) => [l.id, l]));
  // A part as the page drew it before is unchanged, also where the page draws other than their version says (a last tab shows).
  const theirs = new Map(linesOf(settle(parts, read.lines, now.offered())).map((l) => {
    const was = drew.get(l.id);
    return [l.id, was && was.shown === l.shown && was.label === l.label ? said.get(l.id) ?? l : l];
  }));
  // A column they added and took out again is one the page would still draw.
  const rest = now.whole.lines.filter((l) => theirs.has(l.id) || !drew.has(l.id)).map((l) => l.id);
  const next = renderLines(inPageOrder(withRest([...theirs.keys()], rest).map((id) => theirs.get(id) ?? said.get(id)!)));
  return { text: next, base: renderLines(now.whole.beneath) };
}
