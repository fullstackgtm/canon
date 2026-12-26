// GENERATED from convex/lib/objects/textSearch.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
/**
 * Search by remembered words (record service 1.73.0): the words of a deal's notes and of logged notes, calls, meetings
 * and tasks. The record service evaluates it in SQL (projectionQuery.ts searchText) and the in-memory client here:
 * both read the same fields and match the same way. Who may find an entry is decided and tested in the record service;
 * the in-memory client knows no edges (searchTextInMemory).
 *
 * Every word of the query has to start a word of the entry, in any order. An entry with the words side by side comes
 * first, then the most recent. An activity about records the caller sees none of is not found: they could not read it
 * on any record's timeline either. For a caller who may not read one of an activity's links, it has to be about a
 * record they see by a link they may read: what the hidden link holds then changes nothing.
 *
 * Pure: no database access, no Node-only imports.
 */
import { ListRequestError, ownerAdmitted, type ListRow, type OwnerScope, type ProjectedThrough, type SearchHit } from "./listSpec.ts";
import type { ResolvedObjectDef } from "./registry.ts";

/** The objects whose text is searched, each with its fields, longest text first: a snippet comes from the first that matches the most words. */
export const TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  deal: ["description", "nextStep"],
  note: ["body"],
  call: ["notes", "subject"],
  meeting: ["notes", "title"],
  task: ["description", "subject"],
};
export const TEXT_OBJECTS = Object.keys(TEXT_FIELDS);
/** When an entry happened, where that is not when it was logged (as its timeline line is dated: lib/activities.ts activityOf). */
export const TEXT_AT: Readonly<Record<string, string>> = { call: "callAt", meeting: "startAt" };
/** The records an activity names, the one to open first, and the lookup that names each. A lead is named by an edge alone. */
export const TEXT_TARGETS = [["deal", "dealId"], ["contact", "contactId"], ["account", "accountId"], ["lead", null]] as const;
export type TextTarget = (typeof TEXT_TARGETS)[number][0];

/** The title field of each record an activity names: a record whose title the caller may not read is not named. */
export const TARGET_TITLE: Readonly<Record<TextTarget, string>> = { deal: "name", contact: "fullName", account: "name", lead: "lastName" };

export const TEXT_LIMIT_DEFAULT = 20;
export const TEXT_LIMIT_MAX = 50;
const WORDS_MAX = 16;
const SNIPPET_LEAD = 40;
const SNIPPET_MAX = 180;

/** `objects` keeps entries of those objects and those that open one of them. `scopes` narrows each object to what the caller sees (as SearchRequest); `hidden` names the fields, by apiName, the caller may not read. */
export type TextSearchRequest = { q: string; limit?: number; objects?: readonly string[]; scopes?: Readonly<Record<string, OwnerScope>>; hidden?: Readonly<Record<string, readonly string[]>> };
/** The entry the words are in: `object` and `id` name it (a deal names itself), `text` is the part that matched, `at` when it happened. */
export type TextMatch = { object: string; id: string; field: string; text: string; at: number };
/** A search hit: the record to open, with who and which company in `detail`, and the entry that matched. */
export type TextHit = SearchHit & { detail: { person: string | null; company: string | null }; match: TextMatch };
export type TextSearchResponse = { hits: TextHit[]; projectedThrough: ProjectedThrough };

export type CompiledTextSearch = { words: string[]; phrase: string; limit: number; objects: readonly string[] | null; scopes: Readonly<Record<string, OwnerScope>>; hides: (object: string, field: string) => boolean };

/** The words a query looks for: lowercased, without the punctuation around them. A single character finds nothing. */
export function searchWords(q: string): string[] {
  const words = [...new Set(q.toLowerCase().split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean))].slice(0, WORDS_MAX);
  return words.join("").length < 2 ? [] : words;
}

export function compileTextSearch(req: TextSearchRequest): CompiledTextSearch {
  const q = req.q.trim();
  if (!q || q.length > 200) throw new ListRequestError("q must be 1 to 200 characters");
  const limit = req.limit ?? TEXT_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > TEXT_LIMIT_MAX) throw new ListRequestError(`limit must be 1 to ${TEXT_LIMIT_MAX}`);
  const words = searchWords(q);
  return { words, phrase: words.join(" "), limit, objects: req.objects?.length ? req.objects : null, scopes: req.scopes ?? {}, hides: (object, field) => Boolean(req.hidden?.[object]?.includes(field)) };
}

/** Scripts written without spaces: a word in them can start anywhere. */
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const escaped = (word: string) => word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&").replace(/['’‘]/g, "['’‘]");
/** Where `word` starts a word, as a pattern RE2 (the record service's) and JavaScript read alike. */
export const wordPattern = (word: string): string => `${UNSPACED.test(word) ? "()" : "(^|[^\\p{L}\\p{N}])"}${escaped(word)}`;
/** The longest run of `word` with no apostrophe, whose two forms wordPattern treats as one: a cheap first test. */
export const wordProbe = (word: string): string => word.split(/['’‘]/).reduce((a, b) => (b.length > a.length ? b : a));

const has = (text: string, word: string) => new RegExp(wordPattern(word), "iu").test(text);
/** Whether every word the caller looks for starts a word of `text`. */
export const saysAll = (text: string, s: CompiledTextSearch): boolean => s.words.length > 0 && s.words.every((w) => has(text, w));

/** The fields of `def` searched for the caller, in TEXT_FIELDS order: those it has and they may read (none when its title is hidden). A deal's own text fields count as its notes. */
export function textFields(def: ResolvedObjectDef, s: CompiledTextSearch): Array<{ apiName: string; fieldId: string }> {
  if (s.hides(def.apiName, def.titleFieldId)) return [];
  const custom = def.apiName === "deal" ? def.fields.filter((f) => f.type === "text" && f.apiName.startsWith("custom.") && f.archivedAt === undefined).map((f) => f.apiName) : [];
  return [...(TEXT_FIELDS[def.apiName] ?? []), ...custom].flatMap((apiName) => {
    const field = def.byApiName.get(apiName);
    return field && !s.hides(def.apiName, apiName) ? [{ apiName, fieldId: field.fieldId }] : [];
  });
}

/** Whether the caller may not read one of the lookups an activity names its records in. */
export const linksHidden = (object: string, s: CompiledTextSearch): boolean => TEXT_TARGETS.some(([, field]) => field !== null && s.hides(object, field));

/** The part of `text` around the words, on one line. */
export function textAround(text: string, s: CompiledTextSearch): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= SNIPPET_MAX) return line;
  const at = [s.phrase, ...s.words].map((w) => line.search(new RegExp(wordPattern(w), "iu"))).find((i) => i >= 0) ?? 0;
  let from = Math.max(0, Math.min(at - SNIPPET_LEAD, line.length - SNIPPET_MAX));
  if (from > 0) from = Math.min(line.indexOf(" ", from) + 1 || from, at);
  let to = Math.min(line.length, from + SNIPPET_MAX);
  // Back to a space, when there is one after the match starts: text written without spaces is cut where it is.
  const space = line.lastIndexOf(" ", to);
  if (to < line.length && space > at) to = space;
  return `${from > 0 ? "…" : ""}${line.slice(from, to).trim()}${to < line.length ? "…" : ""}`;
}

/** The text that says most of the words the caller looks for, when together the texts say them all. */
export function matching<T extends { text: string }>(texts: readonly T[], s: CompiledTextSearch): T | null {
  if (!s.words.length || !s.words.every((w) => texts.some((t) => has(t.text, w)))) return null;
  return fullest(texts, s);
}
/** The one of `texts` that says most of the words, the first of equals. */
function fullest<T extends { text: string }>(texts: readonly T[], s: CompiledTextSearch): T {
  const words = (text: string) => s.words.filter((w) => has(text, w)).length;
  return texts.reduce((a, b) => (words(b.text) > words(a.text) ? b : a));
}

/** An entry whose words matched. `refs` are the records it is about, by object; a deal's own entry names its company in `companyId`. */
export type TextEntry = { object: string; id: string; title: string; updatedAt: number; at: number; texts: Array<{ field: string; text: string }>; refs: Partial<Record<TextTarget, readonly string[]>>; companyId?: string | null };
/** A record the caller sees, by id: `companyId` is a deal's or a person's company, when they may read that link. */
export type TextRecord = { title: string; updatedAt: number; companyId?: string | null };
export type TextRecords = Readonly<Record<TextTarget, ReadonlyMap<string, TextRecord>>>;

export const byRank = (s: CompiledTextSearch) => {
  const phrase = (e: TextEntry) => Number(e.texts.some((t) => t.text.toLowerCase().includes(s.phrase)));
  return (a: TextEntry, b: TextEntry) => phrase(b) - phrase(a) || b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};

/**
 * Each entry as a hit that opens the record it is about: its deal, else its person, company or lead, else the entry's
 * own page; a record of an object asked for comes before the others. `records` holds only what the caller sees, so a record outside their role is neither opened nor named.
 */
export function textHits(entries: readonly TextEntry[], records: TextRecords, s: CompiledTextSearch): TextHit[] {
  return entries.map((e) => {
    const about = (object: TextTarget) => (e.refs[object] ?? []).flatMap((id) => { const r = records[object].get(id); return r ? [{ object, id, ...r }] : []; })[0];
    const [deal, contact, account, lead] = TEXT_TARGETS.map(([object]) => about(object));
    const open = [deal, contact, account, lead].find((r) => r && s.objects?.includes(r.object)) ?? deal ?? contact ?? account ?? lead ?? { object: e.object, id: e.id, title: e.title, updatedAt: e.updatedAt };
    const company = account?.title ?? [e.companyId, deal?.companyId, contact?.companyId].flatMap((id) => (id && records.account.get(id)?.title) || [])[0] ?? null;
    const best = fullest(e.texts, s);
    return {
      object: open.object, id: open.id, title: open.title, updatedAt: open.updatedAt, detail: { person: contact?.title ?? null, company },
      match: { object: e.object, id: e.id, field: best.field, text: textAround(best.text, s), at: e.at },
    };
  });
}

/**
 * searchText over list rows of the text objects, `records` being every live record the caller sees. It knows what an
 * activity is about by its lookups alone, where the record service also reads its edges.
 */
export function searchTextInMemory(rows: readonly ListRow[], defs: ReadonlyMap<string, ResolvedObjectDef>, records: TextRecords, s: CompiledTextSearch): TextHit[] {
  if (!s.words.length) return [];
  const entries = rows.flatMap((r): TextEntry[] => {
    const def = defs.get(r.object);
    const scope = s.scopes[r.object];
    if (!def || r.status !== "active" || (scope && !ownerAdmitted(scope, scope.field === "id" ? r.id : r.values[scope.field] ?? null))) return [];
    const texts = textFields(def, s).flatMap(({ apiName, fieldId }) => { const text = r.values[fieldId]; return typeof text === "string" && text ? [{ field: apiName, text }] : []; });
    if (!matching(texts, s)) return [];
    const at = TEXT_AT[r.object] && !s.hides(r.object, TEXT_AT[r.object]) ? r.values[TEXT_AT[r.object]] : undefined;
    const link = (field: string) => { const id = s.hides(r.object, field) ? null : r.values[field]; return typeof id === "string" && id ? [id] : []; };
    const refs: TextEntry["refs"] = r.object === "deal" ? { deal: [r.id] } : Object.fromEntries(TEXT_TARGETS.map(([object, field]) => [object, field ? link(field) : []]));
    const about = TEXT_TARGETS.flatMap(([object]) => (refs[object] ?? []).map((id) => [object, id] as const));
    if ((about.length || (r.object !== "deal" && linksHidden(r.object, s))) && !about.some(([object, id]) => records[object].has(id))) return [];
    if (s.objects && !s.objects.includes(r.object) && !TEXT_TARGETS.some(([object]) => s.objects!.includes(object) && refs[object]?.some((id) => records[object].has(id)))) return [];
    return [{
      object: r.object, id: r.id, title: r.title, updatedAt: r.updatedAt, texts,
      at: r.object === "deal" ? r.updatedAt : typeof at === "number" ? at : r.createdAt,
      refs,
      companyId: r.object === "deal" ? link("companyId")[0] ?? null : null,
    }];
  });
  return textHits(entries.sort(byRank(s)).slice(0, s.limit), records, s);
}

/** Two lists of hits as one, in the order each came in (byRank): an entry both found is shown once, as the first has it. */
export function mergeTextHits(hits: readonly TextHit[], more: readonly TextHit[], s: CompiledTextSearch): TextHit[] {
  const entries = new Map([...more, ...hits].map((h) => [`${h.match.object}/${h.match.id}`, h]));
  const phrase = (h: TextHit) => Number(h.match.text.toLowerCase().includes(s.phrase));
  return [...entries.values()].sort((a, b) => phrase(b) - phrase(a) || b.match.at - a.match.at).slice(0, s.limit);
}

/** `text` in parts, those that match a word of `q` marked: how a screen shows why a result was found. */
export function markWords(text: string, q: string): Array<{ text: string; hit: boolean }> {
  const words = searchWords(q);
  if (!words.length) return [{ text, hit: false }];
  const parts: Array<{ text: string; hit: boolean }> = [];
  let from = 0;
  for (const m of text.matchAll(new RegExp(words.sort((a, b) => b.length - a.length).map((w) => `(?:${wordPattern(w)})`).join("|"), "giu"))) {
    // The pattern takes the character before the word, which is not part of the match.
    const lead = m.slice(1).find((g) => g !== undefined)?.length ?? 0;
    if (m.index + lead > from) parts.push({ text: text.slice(from, m.index + lead), hit: false });
    parts.push({ text: m[0].slice(lead), hit: true });
    from = m.index + m[0].length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false });
  return parts;
}

/** Records found by name, without the activities `text` holds too: that hit says who the activity was with. */
export function namedOnly<H extends { object: string; id: string }>(named: readonly H[], text: readonly TextHit[]): H[] {
  const entries = new Set(text.map((h) => `${h.match.object}/${h.match.id}`));
  return named.filter((h) => h.object === "deal" || !entries.has(`${h.object}/${h.id}`));
}
