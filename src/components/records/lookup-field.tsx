"use client";

import { AddRecordsDialog } from "../crm/add-records-dialog";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { viewerHasUnrestrictedRecords } from "@/lib/action-cache";
import { LOOKUP_BATCH, waitForList } from "./list-operations";
import { useVisibleRefresh } from "./use-visible-refresh";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useDealStages } from "../shell/use-deal-stages";
import { searchHitDetail } from "../shell/record-search";
import { announceRecordsSaved, RecordLink } from "./record-context";
export { recordHref } from "./record-target";
import type { FunctionArgs } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { SearchHit } from "../../../convex/lib/objects/listSpec";
import { FieldSaveNote, useFieldSave, type CellValue, type FieldDescription, type FieldSave } from "./fields";

export type ListedObject = FunctionArgs<typeof api.objects.list>["object"];
export type PickedRecord = { id: string; title: string; domain?: string };

const SEARCH_DEBOUNCE_MS = 150;
const linkBtn = "text-xs text-muted-foreground underline hover:text-foreground";

/** Only results for the current search can be picked, even when the same term is entered again. */
export function RecordPicker({ object, label, autoFocus, onPick, onCancel, allowAdd, company, onSearch }: {
  object: ListedObject;
  label: string;
  autoFocus?: boolean;
  allowAdd?: boolean;
  company?: string;
  onSearch?: (value: string) => void;
  onPick: (picked: PickedRecord) => void;
  onCancel?: () => void;
}) {
  const session = useViewerSession();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const stages = useDealStages(open && object === "deal");
  const term = open ? q.trim() : "";
  const request = useMemo(() => ({ object, term, attempt, session }), [object, term, attempt, session]);
  const [answer, setAnswer] = useState<{ request: typeof request; hits: SearchHit[] | null; active: number }>();
  const current = answer?.request === request ? answer : undefined;
  const failed = current?.hits === null;
  const hits = current?.hits ?? [];
  const active = current?.active ?? 0;

  useEffect(() => {
    if (!request.term) return;
    let live = true;
    const settle = (hits: SearchHit[] | null) => {
      if (live) setAnswer({ request, hits, active: 0 });
    };
    const timer = setTimeout(() => {
      void request.session.run((client) => client.action(api.objects.search, {
        q: request.term, objects: [request.object], limit: 8, perObject: 8,
      }), ({ hits }) => { settle(hits); }, () => { settle(null); });
    }, SEARCH_DEBOUNCE_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [request]);

  function pick(hit: SearchHit) {
    setOpen(false);
    onPick({ id: hit.id, title: hit.title, ...(allowAdd && object === "account" && typeof hit.detail?.domain === "string" ? { domain: hit.detail.domain } : {}) });
  }

  function retry() {
    input.current?.focus();
    setAttempt((n) => n + 1);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
      e.stopPropagation();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (hits[active]) pick(hits[active]);
      else if (failed) retry();
      return;
    }
    if (e.key === "Escape" && (term || onCancel)) {
      e.preventDefault();
      e.stopPropagation();
      input.current?.focus();
      setOpen(false);
      onCancel?.();
      return;
    }
    if (!q.trim() || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const last = hits.length - 1;
    let next: number;
    if (e.key === "ArrowDown") next = Math.min(last, active + 1);
    else if (e.key === "ArrowUp") next = Math.max(0, active - 1);
    else if (e.key === "Home" && hits.length) next = 0;
    else if (e.key === "End" && hits.length) next = last;
    else return;
    e.preventDefault();
    e.stopPropagation();
    setOpen(true);
    if (current && hits[next]) {
      setAnswer({ ...current, active: next });
      list.current?.children[next]?.scrollIntoView?.({ block: "nearest" });
    }
  }

  const status = !current ? "Searching…" : failed ? "Search failed." : "No matches";
  const popup = "absolute z-20 mt-1 max-h-60 w-full overflow-y-auto border border-border bg-popover text-sm shadow-md";
  return (
    <div className="relative" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <input
        ref={input}
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={hits.length > 0}
        aria-controls={hits.length ? listId : undefined}
        aria-activedescendant={hits.length ? `${listId}-${active}` : undefined}
        autoComplete="off"
        placeholder={label}
        autoFocus={autoFocus}
        value={q}
        onChange={(e) => { setQ(e.target.value); onSearch?.(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onKeyDown={onKeyDown}
        className="w-full border border-border bg-background px-2 py-1 text-sm"
      />
      {allowAdd && q.trim() && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {onSearch && <span>{object === "account" ? "Company" : "Buyer"} not selected. Select a match or clear the search to skip.</span>}
          {(object === "account" || object === "contact") && <AddChoice object={object} text={q} company={company} select={onPick} />}
        </div>
      )}
      <div className={term && !hits.length ? `${popup} px-2 py-1.5` : "sr-only"}>
        <span role="status">{term && !hits.length && status}</span>
        {failed && (
          <button type="button" className={`${linkBtn} ml-2`} onMouseDown={(e) => e.preventDefault()} onKeyDown={onKeyDown} onClick={retry}>Retry</button>
        )}
      </div>
      {current && hits.length > 0 && (
        <ul ref={list} id={listId} role="listbox" aria-label={label} className={popup}>
          {hits.map((hit, index) => {
            const hint = hit.detail && searchHitDetail(hit, stages);
            return (
              <li key={hit.id} id={`${listId}-${index}`} role="option" aria-selected={active === index}
                onMouseDown={(e) => e.preventDefault()}
                onPointerMove={() => { if (active !== index) setAnswer({ ...current, active: index }); }}
                onClick={(e) => { e.preventDefault(); pick(hit); }}
                className="cursor-pointer break-words px-2 py-1.5 border-l-2 border-transparent aria-selected:border-primary aria-selected:bg-accent">
                <span>{hit.title || hit.id}</span>
                {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function AddChoice({ object, ...picker }: { object: "account" | "contact"; text: string; company?: string; select: (record: PickedRecord) => void }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const [adding, setAdding] = useState(false);
  const permission = mine.objects[object];
  if (mine.preview || !permission?.read || !permission.create || (object === "account" && permission.visibility !== "all" && !permission.unowned) || (object === "contact" && (!permission.edit || permission.visibility !== "all"))) return null;
  return <>
    <button type="button" className={linkBtn} onClick={() => setAdding(true)}>Add {object === "account" ? "company" : "person"}</button>
    {adding && <AddRecordsDialog open onOpenChange={setAdding} object={object} picker={picker} onAdded={() => announceRecordsSaved(session, [], [object])} />}
  </>;
}

/**
 * A lookup's target as the viewer may read it, nothing while it isn't read or they may not. Read again for a few
 * seconds while missing: the list trails a record that was just added.
 */
export function useLookupTarget(object: ListedObject, id: string | null) {
  const session = useViewerSession();
  const [read, setRead] = useState<{ object: ListedObject; id: string; row: { title?: string; values: Record<string, unknown> } }>();
  useEffect(() => {
    if (!id) return;
    let live = true;
    void session.run(async (client) => {
      for (let attempt = 0; attempt < 8 && live; attempt++) {
        const row = (await client.action(api.objects.list, { object, filter: [{ field: "id", op: "eq", value: id }], limit: 1 }).catch(() => null))?.rows[0];
        if (row) return row;
        await waitForList(client, 500);
      }
    }, (row) => { if (live && row) setRead({ object, id, row }); }, () => undefined);
    return () => { live = false; };
  }, [session, object, id]);
  return read?.object === object && read.id === id ? read.row : undefined;
}

/** A lookup's target as a link, named by its title once read. An account opens on the Accounts page. */
export function LookupLink({ object, id, title: known, className = "px-2 py-1 record-value record-link underline" }: { object: ListedObject; id: string; title?: string; className?: string }) {
  const target = useLookupTarget(object, known ? null : id);
  return <RecordLink object={object} id={id} className={className}>{known || target?.title || id}</RecordLink>;
}

/**
 * Titles of the records that `fields` (lookups) point at in `rows`, read through the viewer's own list access. For a
 * viewer who sees only some records they are read again while the tab is visible, and a record the read no longer
 * answers loses its title: it may have moved to someone else. A failed read keeps what is shown.
 */
export function useLookupTitles(fields: readonly FieldDescription[], rows: ReadonlyArray<{ values: Record<string, unknown>; related?: Partial<Record<"company" | "deal", { values: Record<string, unknown> }[]>> }> | undefined | null): Record<string, string> {
  const session = useViewerSession();
  const { mine: viewer } = useViewerSnapshot();
  const [titles, setTitles] = useState<Record<string, string>>({});
  const latest = useRef(0);
  const wanted = new Map<string, Set<string>>();
  for (const f of fields) {
    if (!("lookupTo" in f)) continue;
    const relation = f.apiName.startsWith("company.") ? "company" : f.apiName.startsWith("deal.") ? "deal" : null;
    const targets = relation ? (rows ?? []).flatMap((r) => r.related?.[relation] ?? []) : rows ?? [];
    for (const row of targets) {
      const id = row.values[f.fieldId];
      if (typeof id === "string" && id) wanted.set(f.lookupTo, (wanted.get(f.lookupTo) ?? new Set()).add(id));
    }
  }
  const key = JSON.stringify([...wanted].map(([object, ids]) => [object, [...ids].sort()]).sort());
  const read = useCallback(() => {
    const mine = ++latest.current;
    const targets = JSON.parse(key) as Array<[ListedObject, string[]]>;
    const shown = new Set(targets.flatMap(([, ids]) => ids));
    for (const [object, ids] of targets) {
      for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
        const batch = ids.slice(i, i + LOOKUP_BATCH);
        void session.run((client) => client.action(api.objects.list, {
          object, filter: [{ field: "id", op: "in", value: batch }], limit: batch.length,
        }), (page) => {
          if (mine !== latest.current) return;
          const asked = new Set(batch);
          setTitles((cur) => Object.fromEntries([
            ...Object.entries(cur).filter(([id]) => shown.has(id) && !asked.has(id)),
            ...page.rows.map((r) => [r.id, r.title] as const),
          ]));
        }, () => undefined);
      }
    }
  }, [session, key]);
  useEffect(() => {
    read();
    // A counter, not a DOM node: bumping its latest value drops the reads still out.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { latest.current++; };
  }, [read]);
  useVisibleRefresh(wanted.size && !viewerHasUnrestrictedRecords(viewer) ? key : null, read);
  return titles;
}

/** A lookup in a form (a new record, a bulk edit): search the target object and pick one, as a record page does; the value is its id. */
export function LookupInput({ field, value, onChange }: { field: FieldDescription; value: CellValue | undefined; onChange: (next: string | null) => void }) {
  const [picked, setPicked] = useState<PickedRecord | null>(null);
  if (!("lookupTo" in field)) return null;
  const object = field.lookupTo as ListedObject;
  const id = typeof value === "string" && value ? value : null;
  if (!id) return <RecordPicker object={object} label={`Search ${field.label.toLowerCase()}`} onPick={(p) => { setPicked(p); onChange(p.id); }} />;
  return (
    <div className="flex items-center gap-3">
      <LookupLink object={object} id={id} title={picked?.id === id ? picked.title : undefined} />
      <button type="button" onClick={() => onChange(null)} className={linkBtn}>Change</button>
    </div>
  );
}

/** A lookup on a record page: its target as a link, changed by searching the target object, or cleared. */
export function LookupField({ field, value, version, readOnly, onSave }: {
  field: FieldDescription;
  value: CellValue | undefined;
  version: number;
  readOnly: boolean;
  /** Saves the value, which the caller shows from the call until the save is refused. */
  onSave: (next: string | null, expectedVersion: number) => Promise<FieldSave>;
}) {
  const [editing, setEditing] = useState(false);
  // The record picked last, whose title is known before a read of it.
  const [picked, setPicked] = useState<PickedRecord | null>(null);
  const saves = useFieldSave(field.fieldId, onSave);
  // The version the person saw when they began: a change someone else saved while the picker was open is a conflict.
  const startedAt = useRef(version);
  if (!("lookupTo" in field)) return null;
  const object = field.lookupTo as ListedObject;
  const id = typeof value === "string" && value ? value : null;

  const start = () => { startedAt.current = version; setEditing(true); };
  function pick(p: PickedRecord) {
    setPicked(p);
    setEditing(false);
    if (p.id !== id) void saves.commit(p.id, startedAt.current);
  }

  if (editing && !readOnly) {
    return (
      <div data-field-editor className="contents" onKeyDown={(event) => { if (event.key === "Escape" && !(event.target as HTMLElement).closest("[data-add-screen]")) setEditing(false); }}>
        <RecordPicker object={object} label={`Search ${field.label.toLowerCase()}`} autoFocus allowAdd onCancel={() => setEditing(false)} onPick={pick} />
      </div>
    );
  }
  return (
    <>
      <div className="flex items-center gap-3">
        {id ? <LookupLink object={object} id={id} title={picked?.id === id ? picked.title : undefined} /> : <span className="px-2 py-1 record-value text-muted-foreground">—</span>}
        {!readOnly && (
          <>
            <button type="button" onClick={start} className={linkBtn}>{id ? "Change" : "Set"}</button>
            {id && <button type="button" onClick={() => void saves.commit(null, version)} className={linkBtn}>Clear</button>}
          </>
        )}
      </div>
      {!readOnly && <FieldSaveNote save={saves} onEditAgain={start} />}
    </>
  );
}
