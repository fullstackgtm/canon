"use client";

import { useViewerSession } from "@/components/shell/viewer-session";

import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueries } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import Link from "next/link";
import { ArrowRightLeft, Lock } from "lucide-react";
import type { ListRow, ListSort, Scalar } from "../../../convex/lib/objects/listSpec";
import { boardColumns, projectedPast, type BoardColumnOf } from "../../../convex/lib/objects/views";
import { ReadFailure } from "@/components/dashboard";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatValue, type FieldDescription, type TeamMember } from "./fields";
import { useLookupTitles } from "./lookup-field";
import { dealAmountText, useWorkspaceMoney } from "./money";
import { rememberOpened } from "./opened-record";
import { RecordQuickView } from "./record-context";
import { recordHref } from "./record-target";
import { useGroups } from "./use-groups";
import { useObjectList, type ListedObject, type Save } from "./use-object-list";
import { applyAnswer, beginMove, cardsIn, columnShows, countsShow, headerShift, liveCardOf, markSent, moveFrom, nextRetirement, nextSends, overtaken, owedBeyond, owedSaves, sendUnsent, shifted, stillPending, type Counts, type HeaderTotal, type LiveCard, type PendingMove, type Read, type SaveOutcome } from "./board-pending";
import type { MoveOutcome } from "./board-move";
import { cn } from "@/lib/utils";

/** Cards a column shows before "Show more", which adds a page of the list's own size (50). */
const COLUMN_CARDS = 20;
const ROW_TYPE = "application/x-canon-row";
const keyId = (key: Scalar | null) => JSON.stringify(key);

/** Saves the board has made, with a counter so a column reloads once per batch. */
export type BoardSaves = { n: number; saves: Save[] };
/** A column given in place of the field's own (a deal pipeline's stages): `value` "" holds the records with none. */
export type BoardColumnSpec = { value: string; label: string; accepts: boolean };
/** A column's count and amount (cents), shown in its header. */
export type ColumnTotal = { count: number; amount: number | null; currency?: string | null };

function BoardColumn({
  object, column, field, filter, sort, watch, onStale, cardFields, team, saves, writable, total, shownTotal, dragging, setDragging, moves, onRead, hrefOf, moveTo, targets, limit,
}: {
  limit?: number;
  object: ListedObject;
  column: BoardColumnOf;
  field: FieldDescription;
  filter: ViewFilter[];
  sort?: ListSort;
  watch: readonly string[];
  onStale: () => void;
  cardFields: readonly FieldDescription[];
  team?: readonly TeamMember[];
  saves: BoardSaves;
  writable: boolean;
  /** From the server's grouped counts; null while they load. */
  total: HeaderTotal | null;
  /** `total` with the moves its read doesn't show yet. */
  shownTotal: HeaderTotal | null;
  dragging: ListRow | null;
  setDragging: (row: ListRow | null) => void;
  moves: readonly PendingMove[];
  /** The column's first page on screen, null while none is (or the column reads nothing). */
  onRead: (column: string, read: Read | null) => void;
  hrefOf: (row: ListRow) => string;
  /** Move a card drawn in column `from` (a column id) to the column with `key`. */
  moveTo: (row: ListRow, key: Scalar | null, from: string) => void;
  /** Columns a card can be moved into, for its Move to menu. */
  targets: readonly BoardColumnOf[];
}) {
  const session = useViewerSession();
  const own: ViewFilter = column.key === null ? { field: field.apiName, op: "empty" } : { field: field.apiName, op: "eq", value: column.key };
  // The column's own predicate narrows the view's filters. An empty column reads nothing.
  const query = total && total.count > 0 ? { object, filter: [...filter, own], ...(sort ? { sort } : {}), limit: limit ?? COLUMN_CARDS } : null;
  const id = keyId(column.key);
  // The saves this column's reads must pass: those of the moves it shows, from its first read on. They only grow, so
  // a retired move reloads nothing.
  const [owed, setOwed] = useState<readonly Save[]>(() => owedSaves(moves, saves.saves, id));
  const grown = owedBeyond(owed, owedSaves(moves, saves.saves, id));
  if (grown !== owed) setOwed(grown);
  const { rows, total: listed, hasMore, loadMore, loadingMore, reload, error, read } = useObjectList(query, { watch, onStale, pastSaves: owed });
  // A column that reads nothing shows no cards, not the last query's.
  const cards = cardsIn(id, query ? rows ?? [] : [], moves, { sort, full: hasMore });
  const busy = new Set(moves.filter((m) => m.answered === null).map((m) => m.id));
  useEffect(() => {
    onRead(id, read);
    return () => onRead(id, null);
  }, [id, read, onRead]);
  const [over, setOver] = useState(false);
  // A company on a card reads by name, as it does in the table.
  const lookupTitles = useLookupTitles(cardFields.filter((f) => f.type === "lookup"), cards);
  const money = useWorkspaceMoney();
  const amount = shownTotal?.sum != null ? dealAmountText(shownTotal.sum, shownTotal.currency, money) : "";
  const accepts = writable && column.accepts;
  const refused = dragging !== null && !accepts;

  // Reload after each batch of saves, and when a move it shows owes a save it hasn't waited for. A new query's first
  // read already waits for them (pastSaves).
  const hasQuery = query !== null;
  const owedKey = JSON.stringify(owed);
  const handled = useRef({ n: saves.n, owed: owedKey });
  useEffect(() => {
    const last = handled.current;
    handled.current = { n: saves.n, owed: owedKey };
    if (hasQuery && (saves.n !== last.n || owedKey !== last.owed)) void reload(JSON.parse(owedKey) as Save[]);
  }, [saves.n, hasQuery, owedKey, reload]);

  return (
    <section
      aria-label={`${column.label} column`}
      onDragOver={(e) => {
        if (!accepts || !e.dataTransfer.types.includes(ROW_TYPE)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!accepts) return;
        const raw = e.dataTransfer.getData(ROW_TYPE);
        if (!raw) return;
        const dragged = JSON.parse(raw) as { row: ListRow; from: string };
        moveTo(dragged.row, column.key, dragged.from);
      }}
      className={cn(
        "flex w-[85vw] shrink-0 snap-start flex-col border border-border bg-muted/30 sm:w-72",
        dragging && accepts && "border-dashed border-primary/60",
        over && "border-solid border-primary bg-primary/5",
        refused && "opacity-50",
      )}
    >
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs font-medium">
        <span className="flex min-w-0 items-center gap-1">
          {writable && !column.accepts && <Lock aria-label="Takes no cards" className="h-3 w-3 shrink-0 text-muted-foreground" />}
          <span className="truncate">{column.label}</span>
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground">{shownTotal === null ? "…" : `${shownTotal.count.toLocaleString()}${amount ? ` · ${amount}` : ""}`}</span>
      </header>
      <div className="flex min-h-24 flex-col gap-2 p-2">
        {error && <p className="text-xs text-destructive">{error}</p>}
        {query && rows === null && !error && cards.length === 0 && (shownTotal?.count ?? 0) > 0 && <p className="px-1 text-xs text-muted-foreground">Loading…</p>}
        {cards.map((row) => {
          // The card moves from the column drawing it, whatever stage a newer live row gives it.
          const elsewhere = targets.filter((t) => keyId(t.key) !== id);
          return (
            <article
              key={row.id}
              draggable={writable}
              onDragStart={(e) => {
                e.dataTransfer.setData(ROW_TYPE, JSON.stringify({ row, from: id }));
                e.dataTransfer.effectAllowed = "move";
                setDragging(row);
              }}
              onDragEnd={() => setDragging(null)}
              aria-busy={busy.has(row.id) || undefined}
              className="relative border border-border bg-card p-2 text-sm shadow-sm hover:border-primary/50"
            >
              <div className="flex items-start gap-1">
                <Link href={hrefOf(row)} onNavigate={() => rememberOpened(session, object, row.id, row.title || "Untitled")} draggable={false} className="record-name min-w-0 flex-1 font-medium after:absolute after:inset-0 hover:underline">
                  {row.title || "Untitled"}
                </Link>
                <RecordQuickView object={object} id={row.id} label={row.title || "Untitled"} className="relative z-[1]" />
                {writable && elsewhere.length > 0 && (
                  <DropdownMenu>
                    <DropdownMenuTrigger aria-label={`Move ${row.title || "Untitled"} to…`} className="relative z-[1] inline-flex h-6 w-6 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground">
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
                      <DropdownMenuGroup>
                        <DropdownMenuLabel className="text-xs">Move to</DropdownMenuLabel>
                        {elsewhere.map((t) => <DropdownMenuItem key={keyId(t.key)} onSelect={() => moveTo(row, t.key, id)}>{t.label}</DropdownMenuItem>)}
                      </DropdownMenuGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
              {cardFields.map((f) => {
                const raw = row.values[f.fieldId];
                if (f.type === "lookup" && "lookupTo" in f && typeof raw === "string" && raw) {
                  return (
                    <div key={f.fieldId} className="truncate text-xs text-muted-foreground">
                      {f.label}: <Link href={recordHref(f.lookupTo as ListedObject, raw)} draggable={false} className="relative z-[1] underline">{lookupTitles[raw] ?? "…"}</Link>
                    </div>
                  );
                }
                const shown = object === "deal" && f.apiName === "amount"
                  ? dealAmountText(raw, row.values.currency, money)
                  : formatValue(f, raw as never, team, typeof row.values.currency === "string" && row.values.currency && object === "deal" ? { ...money, currency: row.values.currency } : money);
                return shown ? <div key={f.fieldId} className="truncate text-xs text-muted-foreground">{f.label}: <span className="tabular-nums">{shown}</span></div> : null;
              })}
            </article>
          );
        })}
        {rows !== null && hasMore && limit === undefined && (
          <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className="px-1 text-left text-xs text-primary hover:underline disabled:opacity-50">
            {loadingMore ? "Loading…" : `Show more (${rows.length.toLocaleString()} of ${listed.toLocaleString()})`}
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * A board: a column per value of a picklist, user or yes/no field, in the field's order, then "No <field>". Counts
 * (and a deal's amount) come from the server's grouped read and each column's cards from the list, both through the
 * caller's scoped client. Dragging a card, or its Move to menu, sets the field through the record page's own edit.
 */
export function BoardView({
  object, groupBy, filter, sort, watch, onStale, cardFields, team, writable, readOnly, hrefOf, onMove, saves, columns: given, totals, limit,
}: {
  /** A recipe query bounds each column; list boards keep their pagination. */
  limit?: number;
  /** Columns in place of the field's own (a deal pipeline's stages). */
  columns?: readonly BoardColumnSpec[];
  /** Org-wide totals by column value, in place of the grouped counts (a deal pipeline with no filter). */
  totals?: ReadonlyMap<string, ColumnTotal>;
  /** Membership fields (use-object-list watch), with the grouping field. */
  watch: readonly string[];
  /** Another person's edit moved a card: reload every column. */
  onStale: () => void;
  object: ListedObject;
  sort?: ListSort;
  groupBy: FieldDescription;
  filter: ViewFilter[];
  cardFields: readonly FieldDescription[];
  team?: readonly TeamMember[];
  writable: boolean;
  /** Why cards can't be moved, shown above a board that isn't writable. */
  readOnly?: string;
  hrefOf: (row: ListRow) => string;
  /** Set the field at `row.version`; resolves once the edit is answered (the caller reports a refusal). */
  onMove: (row: ListRow, key: Scalar | null) => Promise<MoveOutcome | null>;
  saves: BoardSaves;
}) {
  const [dragging, setDragging] = useState<ListRow | null>(null);
  const [moves, setMoves] = useState<PendingMove[]>([]);
  // A move started from an event and a save answered later read the moves as they are now, not as a render had them.
  const movesNow = useRef<PendingMove[]>([]);
  const update = useCallback((next: (cur: PendingMove[]) => PendingMove[]) => {
    movesNow.current = next(movesNow.current);
    setMoves(movesNow.current);
  }, []);
  const [reads, setReads] = useState<ReadonlyMap<string, Read | null>>(new Map());
  const onRead = useCallback((column: string, read: Read | null) => setReads((cur) => (cur.get(column) === read ? cur : new Map(cur).set(column, read))), []);
  const nextMove = useRef(0);
  const sending = useRef(new Set<number>());
  // Saves in flight, so a board that leaves the screen can send each card's later moves after them.
  const session = useViewerSession();
  const flying = useRef(new Map<number, Promise<SaveOutcome | null>>());
  const queued = useRef(new Map<number, typeof onMove>());
  // The counts wait for the saves of the moves still on screen; they only grow, so a retired move reads nothing again.
  const [groupOwed, setGroupOwed] = useState<readonly Save[]>([]);
  const grown = owedBeyond(groupOwed, owedSaves(moves, saves.saves));
  if (grown !== groupOwed) setGroupOwed(grown);
  const groupOwedKey = JSON.stringify(groupOwed);
  const groupSaves = useMemo(() => ({ n: saves.n, saves: JSON.parse(groupOwedKey) as Save[] }), [saves.n, groupOwedKey]);
  const { res, read: groupsRead, error, reload } = useGroups(totals ? null : { object, filter, group: { field: groupBy.apiName } }, groupSaves);
  // Org-wide totals are live, and each pending card's live row arrives at the same timestamp: its stage is where the
  // totals count the card. One query per card, so a new card's subscription leaves the others' results in place.
  const liveIds = totals ? [...new Set(moves.map((m) => m.id))].sort().join(",") : "";
  const liveQueries = useMemo(() => Object.fromEntries(liveIds ? liveIds.split(",").map((id) => [id, { query: api.objects.hotRows, args: { streamIds: [id as Id<"canonEntities">] } }]) : []), [liveIds]);
  const live = useQueries(liveQueries);
  const liveCard = (id: string): LiveCard | undefined => {
    const r = live[id] as Array<{ version: number; values: Record<string, unknown>; lifecycle?: { status: string } } | null> | Error | undefined;
    if (r === undefined) return undefined;
    return liveCardOf(Array.isArray(r) ? r[0] ?? null : null, groupBy.fieldId);
  };
  const counted: Counts = totals ? { live: liveCard } : { read: groupsRead };
  const columns: BoardColumnOf[] = given
    ? given.map((c) => ({ key: c.value === "" ? null : c.value, label: c.label, accepts: c.accepts }))
    : boardColumns(groupBy, team ?? [], res?.groups.map((g) => g.key));
  const current = res && projectedPast(res.projectedThrough, groupOwed);
  const counts = new Map(res?.groups.map((g, i) => [keyId(g.key), {
    count: g.count, sum: current ? g.sum : null, currency: res.currencies?.groups[i],
  }]));
  const totalOf = (key: Scalar | null): HeaderTotal | null => {
    const org = totals?.get(key === null ? "" : String(key));
    if (totals) return org ? { count: org.count, sum: org.amount, currency: org.currency } : { count: 0, sum: null };
    return counts.get(keyId(key)) ?? (res && !res.truncated ? { count: 0, sum: null } : null);
  };
  // A card someone else has moved on since my moves answered is drawn where its live row says.
  const drawn = overtaken(moves, counted, groupBy.fieldId);
  const columnShown = (column: string, m: PendingMove) => {
    const c = columns.find((col) => keyId(col.key) === column);
    return !c || columnShows(totalOf(c.key)?.count, reads.get(column), m);
  };
  const shift = headerShift(moves, counted);
  const shownTotalOf = (key: Scalar | null) => {
    const t = totalOf(key);
    return t && shifted(t, shift.get(keyId(key)));
  };
  // The answers' clock, advanced when an answered card reaches its bound (RETIRE_AFTER_MS).
  const [now, setNow] = useState(0);
  const due = nextRetirement(moves);
  useEffect(() => {
    if (due === null) return;
    const timer = setTimeout(() => setNow(performance.now()), Math.max(0, due - performance.now()) + 20);
    return () => clearTimeout(timer);
  }, [due]);
  const kept = new Set((drawn.length ? stillPending(drawn, columnShown, (m) => countsShow(moves, m, counted), now) : drawn).map((m) => m.n));
  const retired = moves.filter((m) => !kept.has(m.n)).map((m) => m.n).join(",");
  useEffect(() => {
    if (!retired) return;
    const gone = new Set(retired.split(",").map(Number));
    update((cur) => cur.filter((m) => !gone.has(m.n)));
  }, [retired, update]);
  // Saves leave from an effect after the commit that subscribed to their cards' live rows, and on a live board only
  // once a card's live row has loaded (nextSends).
  const ready = totals ? liveIds.split(",").filter((id) => id && liveCard(id) !== undefined).join(",") : "*";
  useEffect(() => {
    const isReady = (id: string) => ready === "*" || ready.split(",").includes(id);
    for (const next of nextSends(movesNow.current, isReady)) {
      const { move, version, skip } = next;
      if (sending.current.has(move.n)) continue;
      sending.current.add(move.n);
      if (skip) {
        queued.current.delete(move.n);
        update((cur) => cur.filter((m) => m.n !== move.n));
        continue;
      }
      update((cur) => markSent(cur, move.n, version));
      const send = queued.current.get(move.n);
      if (!send || !session.isActive()) continue;
      queued.current.delete(move.n);
      const answer = send({ ...move.row, version }, JSON.parse(move.to) as Scalar | null)
        .catch((cause: unknown): SaveOutcome => ({ saves: [], problem: cause instanceof Error ? cause.message : "Something went wrong" }));
      flying.current.set(move.n, answer);
      void answer.then((out) => {
        flying.current.delete(move.n);
        if (!out || !session.isActive()) return;
        update((cur) => applyAnswer(cur, move.n, out, performance.now()));
      });
    }
  }, [session, moves, ready, update]);
  // A board that leaves the screen (another view, a filter, a record opened) still sends every move made on it.
  useEffect(() => () => {
    if (!session.isActive()) return;
    const cards = new Map<string, PendingMove[]>();
    for (const m of movesNow.current) cards.set(m.id, [...(cards.get(m.id) ?? []), m]);
    for (const card of cards.values()) {
      if (!card.some((m) => m.sent === null)) continue;
      const inFlight = card.find((m) => m.sent !== null && m.answered === null);
      void sendUnsent(card, inFlight ? flying.current.get(inFlight.n) : undefined, async (m, version) => {
        const send = queued.current.get(m.n);
        if (!send || !session.isActive()) return null;
        queued.current.delete(m.n);
        return send({ ...m.row, version }, JSON.parse(m.to) as Scalar | null);
      });
    }
  }, [session]);
  const targets = writable ? columns.filter((c) => c.accepts) : [];
  const moveTo = (row: ListRow, key: Scalar | null, drawnIn: string) => {
    setDragging(null);
    const to = keyId(key);
    // A card someone else moved on is moved from where the board draws it, not from where my last move had put it.
    const asDrawn = (cur: readonly PendingMove[]) => overtaken(cur, counted, groupBy.fieldId);
    if (moveFrom(asDrawn(movesNow.current), row.id, drawnIn) === to) return;
    const n = ++nextMove.current;
    queued.current.set(n, onMove);
    update((cur) => beginMove(cur, n, row, drawnIn, to, groupBy.fieldId, asDrawn(cur)));
  };
  if (error) return <ReadFailure message={error} retry={reload} retained={false} />;
  if (groupBy.type === "user" && team === undefined) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  return (
    <>
      {!writable && readOnly && <p className="mb-2 flex items-center gap-1 text-xs text-muted-foreground"><Lock className="h-3 w-3" /> {readOnly}</p>}
      {res?.truncated && <p className="mb-2 text-xs text-muted-foreground">Showing the first {res.groups.length} values. Filter to see the rest.</p>}
      {res?.partialSums && <p className="mb-2 text-xs text-muted-foreground">Some amounts are unavailable. Narrow the filters to see more totals.</p>}
      <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-4 sm:snap-none">
        {columns.map((c) => (
          <BoardColumn
            key={keyId(c.key)}
            object={object}
            column={c}
            field={groupBy}
            filter={filter}
            sort={sort}
            watch={[...watch, groupBy.fieldId]}
            onStale={onStale}
            cardFields={cardFields}
            team={team}
            saves={saves}
            writable={writable}
            total={totalOf(c.key)}
            shownTotal={shownTotalOf(c.key)}
            dragging={dragging}
            setDragging={setDragging}
            moves={drawn}
            onRead={onRead}
            hrefOf={hrefOf}
            moveTo={moveTo}
            targets={targets}
            limit={limit}
          />
        ))}
      </div>
    </>
  );
}
