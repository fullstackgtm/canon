/**
 * A board card's move shows on the next paint, before the save answers. Each column reads its cards from the
 * projection and the counts come from another read (or, on a deal pipeline, a live query), so neither shows the move
 * until it catches up. Until then the board lays its pending moves over what it read: the card sits only in its target
 * column and the headers shift by one. A move is dropped once every read it touches shows it, so dropping it changes
 * nothing on screen. Everything BoardView decides about a move is here, pure of React, so a test drives the board's
 * own rules.
 */
import type { ListRow, ListSort, ProjectedThrough } from "../../../convex/lib/objects/listSpec.ts";
import { projectedPast } from "../../../convex/lib/objects/views.ts";

export type Save = { shard: number; seq: number };
/** A read on screen: when it was asked for (`performance.now()`) and how far the projection had got. */
export type Read = { at: number; through: ProjectedThrough };
/**
 * One move of a card. `from` and `to` are column ids; `row` is the card as the target column draws it, its version the
 * newest the board knows. `sent` is the version the save expected, set when it is sent: a card's moves are sent one at
 * a time, in order. `answered` is set when the save succeeds; a refused or failed move is removed. `counted` is the
 * column the card's row named when the move began: its live overlay, the same snapshot as live totals, so where they
 * counted it even when the column drawing it trails the ledger.
 */
export type PendingMove = {
  n: number; id: string; row: ListRow; from: string; to: string; counted: string;
  sent: number | null; answered: { at: number; saves: Save[]; version: number } | null;
};
/** What a save answered: a problem means it was refused or failed. */
export type SaveOutcome = { problem: string | null; saves: Save[]; version?: number };
/**
 * A card as the live totals count it right now: its live row's column, amount and version. Null when the caller can't
 * read it or the totals don't count it (no access, archived, deleted); undefined until it has loaded.
 */
export type LiveCard = { column: string; amount: number; version: number } | null | undefined;
/** How long an answered move may wait for the reads to show it before the board shows what they say: just past a read's 4 s catch-up polling. */
export const RETIRE_AFTER_MS = 5000;

/** A live row as a LiveCard: null when it is missing or not active, which the pipeline totals don't count. */
export function liveCardOf(row: { version: number; values: Record<string, unknown>; lifecycle?: { status: string } } | null, field: string): LiveCard {
  if (!row || (row.lifecycle && row.lifecycle.status !== "active")) return null;
  const value = row.values[field];
  return { column: JSON.stringify(value === undefined || value === "" ? null : value), amount: typeof row.values.amount === "number" ? row.values.amount : 0, version: row.version };
}
/** Where a board's header counts come from: a projection read, or live totals read with each pending card's live row. */
export type Counts = { read: Read | null } | { live: (id: string) => LiveCard };

const byCard = <M extends PendingMove>(moves: readonly M[]): Map<string, M[]> => {
  const cards = new Map<string, M[]>();
  for (const m of [...moves].sort((a, b) => a.n - b.n)) cards.set(m.id, [...(cards.get(m.id) ?? []), m]);
  return cards;
};
const newest = (moves: readonly PendingMove[], id: string) => byCard(moves).get(id)?.at(-1);
/**
 * The card's moves are history: all answered, and its live row is at least as new as the last answer. The live row
 * and the totals then agree on where the card is, even when someone else has moved it since.
 */
const history = (card: readonly PendingMove[], live: LiveCard): boolean =>
  !!live && card.every((m) => m.answered) && live.version >= Math.max(...card.map((m) => m.answered!.version));

/** A projection read shows the move: it was asked for after the save answered, and the projection had passed the save. */
export const readShows = (read: Read | null | undefined, move: PendingMove): boolean =>
  move.answered !== null && read != null && read.at >= move.answered.at && projectedPast(read.through, move.answered.saves);

/** A column's cards show the move: none by its count, which then reads nothing, or a read that shows it. */
export const columnShows = (count: number | undefined, read: Read | null | undefined, move: PendingMove): boolean =>
  count === 0 || readShows(read, move);

/**
 * The column a new move of a card starts from: where its newest pending move put it, else where it is drawn. `drawn`
 * is the moves as the board draws them (`overtaken`), so a card someone else moved on starts where its live row put it.
 */
export const moveFrom = (drawn: readonly PendingMove[], id: string, drawnIn: string): string => newest(drawn, id)?.to ?? drawnIn;

/**
 * Moves with a new one for `row`, drawn in `drawnIn`, to column `to`; unchanged when it would go nowhere. The new move
 * starts from the card as the board draws it (`drawn`, the moves through `overtaken`): its column and its version.
 */
export function beginMove(moves: readonly PendingMove[], n: number, row: ListRow, drawnIn: string, to: string, field: string, drawn: readonly PendingMove[] = moves): PendingMove[] {
  const from = moveFrom(drawn, row.id, drawnIn);
  if (from === to) return [...moves];
  const last = newest(drawn, row.id);
  const version = Math.max(row.version, last?.row.version ?? 0);
  const value = row.values[field];
  const counted = JSON.stringify(value === undefined || value === "" ? null : value);
  return [...moves, { n, id: row.id, row: { ...row, version, values: { ...row.values, [field]: JSON.parse(to) } }, from, to, counted, sent: null, answered: null }];
}

/**
 * The saves to send now: per card, its first unsent move once nothing of that card is in flight, expecting the newest
 * version the board knows. `ready` holds a card back: on a live board, until its live row has loaded, so the totals
 * can never count a save before the board can see which stage they count the card in. `skip`: a refusal before it
 * left the move going nowhere, so nothing is sent.
 */
export function nextSends(moves: readonly PendingMove[], ready: (id: string) => boolean): Array<{ move: PendingMove; version: number; skip: boolean }> {
  const out: Array<{ move: PendingMove; version: number; skip: boolean }> = [];
  for (const [id, card] of byCard(moves)) {
    if (!ready(id) || card.some((m) => m.sent !== null && m.answered === null)) continue;
    const i = card.findIndex((m) => m.sent === null);
    if (i === -1) continue;
    const version = Math.max(card[i]!.row.version, ...card.slice(0, i).map((m) => m.answered?.version ?? 0));
    out.push({ move: card[i]!, version, skip: card[i]!.from === card[i]!.to });
  }
  return out;
}

/** The move is on its way, expecting `version`. */
export const markSent = (moves: readonly PendingMove[], n: number, version: number): PendingMove[] =>
  moves.map((m) => (m.n === n ? { ...m, sent: version } : m));

/**
 * The move's save answered. A refusal or failure removes it, and the card's next queued move starts where it did:
 * a card moved A to B to C whose first save is refused still goes to C, and A to B to A stays in A with nothing sent.
 * A success records its saves and version, which the card's later moves expect.
 */
export function applyAnswer(moves: readonly PendingMove[], n: number, out: SaveOutcome, at: number): PendingMove[] {
  const m = moves.find((x) => x.n === n);
  if (!m) return [...moves];
  if (out.problem) {
    const next = moves.filter((x) => x.id === m.id && x.n > n).sort((a, b) => a.n - b.n)[0];
    return moves.flatMap((x) => (x.n === n ? [] : x === next ? [{ ...x, from: m.from }] : [x]));
  }
  const version = out.version ?? m.sent ?? m.row.version;
  return moves.map((x) => (x.id !== m.id ? x : x.n === n ? { ...x, row: { ...x.row, version }, answered: { at, saves: out.saves, version } } : { ...x, row: { ...x.row, version: Math.max(x.row.version, version) } }));
}

const sortValue = (row: ListRow, field: string): unknown =>
  field === "updatedAt" ? row.updatedAt : field === "createdAt" ? row.createdAt : field === "recordTitle" ? row.title : row.values[field] ?? null;

function before(a: ListRow, b: ListRow, sort: ListSort): boolean {
  const x = sortValue(a, sort.field);
  const y = sortValue(b, sort.field);
  if (x === y) return false;
  if (x === null) return false;
  if (y === null) return true;
  const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
  return sort.dir === "asc" ? order < 0 : order > 0;
}

/**
 * The cards a column shows: its rows without the cards moving elsewhere, with the cards moving into it placed where
 * its sort puts them (a list sorts by last update, newest first, unless told otherwise, so a moved card goes on top).
 * A listed row stands in for a moved card only once the card's newest move has answered and the row is that new: a
 * live row from an earlier move must not draw the card with the stage it is leaving. `full`: the column has more cards
 * than it shows, so a card moved in pushes its last one out rather than growing it.
 */
export function cardsIn(column: string, rows: readonly ListRow[], moves: readonly PendingMove[], opts: { sort?: ListSort; full?: boolean } = {}): ListRow[] {
  const latest = new Map([...byCard(moves)].map(([id, card]) => [id, card.at(-1)!]));
  const sort = opts.sort ?? { field: "updatedAt", dir: "desc" };
  const kept = rows.flatMap((row) => {
    const m = latest.get(row.id);
    if (!m) return [row];
    if (m.to !== column) return [];
    return [m.answered && row.version >= m.answered.version ? row : m.row];
  });
  const listed = new Set(kept.map((r) => r.id));
  const cards = [...kept];
  for (const m of latest.values()) {
    if (m.to !== column || listed.has(m.id)) continue;
    const at = sort.field === "updatedAt" && sort.dir === "desc" ? 0 : cards.findIndex((r) => before(m.row, r, sort));
    cards.splice(at === -1 ? cards.length : at, 0, m.row);
  }
  return opts.full && cards.length > rows.length ? cards.slice(0, rows.length) : cards;
}

/**
 * How far each column's header is off from what the pending moves show: count and amount per column id.
 * - A projection read misses each move it doesn't show yet: the card leaves its `from` and joins its `to`.
 * - Live totals count each card where its live row says, at the same timestamp: the card leaves that column for its
 *   newest target, nothing when it is already there. Before the live row loads nothing has been sent, so the totals
 *   still count it where its row said when its first move began; a live row the caller can't read shifts nothing.
 */
export function headerShift(moves: readonly PendingMove[], counts: Counts, amountOf: ((row: ListRow) => number) | null): Map<string, { count: number; sum: number }> {
  const shift = new Map<string, { count: number; sum: number }>();
  const add = (column: string, sign: number, amount: number) => {
    const cur = shift.get(column) ?? { count: 0, sum: 0 };
    shift.set(column, { count: cur.count + sign, sum: cur.sum + sign * amount });
  };
  const move = (from: string, to: string, amount: number) => {
    if (from === to) return;
    add(from, -1, amount);
    add(to, 1, amount);
  };
  if ("read" in counts) {
    for (const m of moves) if (!readShows(counts.read, m)) move(m.from, m.to, amountOf?.(m.row) ?? 0);
    return shift;
  }
  for (const [id, card] of byCard(moves)) {
    const live = counts.live(id);
    if (live === null || history(card, live)) continue;
    const latest = card.at(-1)!;
    move(live === undefined ? card[0]!.counted : live.column, latest.to, live?.amount ?? amountOf?.(latest.row) ?? 0);
  }
  return shift;
}

/**
 * The moves as the board draws them: a card whose moves are history goes where its live row says, the column the
 * live totals count it in, when someone else has moved it on since; it then retires once that column's read shows it.
 */
export function overtaken(moves: readonly PendingMove[], counts: Counts, field: string): PendingMove[] {
  if ("read" in counts) return [...moves];
  return [...byCard(moves)].flatMap(([id, card]) => {
    const live = counts.live(id);
    const last = card.at(-1)!;
    if (!live || !history(card, live) || live.column === last.to) return card;
    // The card is drawn as its live row has it: that column, and that version for the next save to expect.
    return [...card.slice(0, -1), { ...last, to: live.column, row: { ...last.row, version: Math.max(last.row.version, live.version), values: { ...last.row.values, [field]: JSON.parse(live.column) } } }];
  });
}

/** A column's count and sum with its shift; a priced card entering a column with a null sum starts it. */
export function shifted<T extends { count: number; sum: number | null }>(total: T, shift: { count: number; sum: number } | undefined): T {
  if (!shift) return total;
  return { ...total, count: Math.max(0, total.count + shift.count), sum: shift.sum ? Math.max(0, (total.sum ?? 0) + shift.sum) : total.sum };
}

/** The headers show the move: its projection read does, or its card's moves have answered and the live totals count it at its newest target. */
export function countsShow(moves: readonly PendingMove[], m: PendingMove, counts: Counts): boolean {
  if ("read" in counts) return readShows(counts.read, m);
  const live = counts.live(m.id);
  const card = byCard(moves).get(m.id)!;
  return m.answered !== null && (live === null || (live !== undefined && (live.column === card.at(-1)!.to || history(card, live))));
}

/**
 * The moves still needed on screen: those whose headers or either column's cards don't show them yet. A card's moves
 * go together, so an earlier move left alone never takes the card back from where a later one put it. A card whose
 * moves have all answered goes no later than RETIRE_AFTER_MS after its last answer (`now`, on the answers' clock),
 * whatever the reads say: the board then shows what its reads and totals say.
 */
export function stillPending<M extends PendingMove>(moves: readonly M[], columnShown: (column: string, m: M) => boolean, shown: (m: M) => boolean, now = 0): M[] {
  const held = new Set(moves.filter((m) => !(m.answered && shown(m) && columnShown(m.from, m) && columnShown(m.to, m))).map((m) => m.id));
  for (const [id, card] of byCard(moves)) if (card.every((m) => m.answered) && now >= Math.max(...card.map((m) => m.answered!.at)) + RETIRE_AFTER_MS) held.delete(id);
  return moves.filter((m) => held.has(m.id));
}

/** When the next answered card reaches the bound, on the answers' clock; null when none is waiting. */
export function nextRetirement(moves: readonly PendingMove[]): number | null {
  const due = [...byCard(moves).values()].filter((card) => card.every((m) => m.answered)).map((card) => Math.max(...card.map((m) => m.answered!.at)) + RETIRE_AFTER_MS);
  return due.length ? Math.min(...due) : null;
}

/**
 * A board leaving the screen still sends every move a person made. Per card: wait for the save in flight, then send
 * the unsent moves in order, each expecting the version the save before it answered. A refusal hands its start to
 * the next move, which is skipped when that leaves it home; `send` reports each refusal, as on the board.
 */
export async function sendUnsent(card: readonly PendingMove[], flying: Promise<SaveOutcome> | undefined, send: (m: PendingMove, version: number) => Promise<SaveOutcome>): Promise<SaveOutcome[]> {
  const ordered = [...card].sort((a, b) => a.n - b.n);
  const inFlight = ordered.find((m) => m.sent !== null && m.answered === null);
  let queue = ordered.filter((m) => m.sent === null);
  let version = Math.max(...ordered.map((m) => Math.max(m.row.version, m.answered?.version ?? 0)));
  const refuse = (from: string) => { if (queue[0]) queue = [{ ...queue[0], from }, ...queue.slice(1)]; };
  if (inFlight && flying) {
    const out = await flying;
    if (out.problem) refuse(inFlight.from);
    else version = Math.max(version, out.version ?? inFlight.sent!);
  }
  const outcomes: SaveOutcome[] = [];
  while (queue.length) {
    const [m, ...rest] = queue;
    queue = rest;
    if (m!.from === m!.to) continue;
    let out: SaveOutcome;
    try {
      out = await send(m!, version);
    } catch (cause) {
      out = { saves: [], problem: cause instanceof Error ? cause.message : "Something went wrong" };
    }
    outcomes.push(out);
    if (out.problem) refuse(m!.from);
    else version = out.version ?? version;
  }
  return outcomes;
}

/** The saves a read must pass, per shard the furthest: every answered move's, or only those touching `column`. */
export function owedSaves(moves: readonly PendingMove[], extra: readonly Save[] = [], column?: string): Save[] {
  const furthest = new Map<number, number>();
  const all = [...extra, ...moves.flatMap((m) => (m.answered && (column === undefined || m.from === column || m.to === column) ? m.answered.saves : []))];
  for (const s of all) furthest.set(s.shard, Math.max(furthest.get(s.shard) ?? 0, s.seq));
  return [...furthest].sort(([a], [b]) => a - b).map(([shard, seq]) => ({ shard, seq }));
}

/** `seen` with any save of `owed` it hasn't passed; the same array when there is none, so a read waits only for new saves. */
export function owedBeyond(seen: readonly Save[], owed: readonly Save[]): readonly Save[] {
  const at = new Map(seen.map((s) => [s.shard, s.seq]));
  if (owed.every((s) => (at.get(s.shard) ?? 0) >= s.seq)) return seen;
  return owedSaves([], [...seen, ...owed]);
}
