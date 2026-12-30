"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { changeSelection, moveBoardCard, refreshSelection as refreshRecords } from "./list-operations";
import { rememberSaved } from "./remembered-saves";
import type { Patch } from "./party-edit";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { PEOPLE_FILTER_PARAM, MODULE_RETURN_PARAM, jsonQueryValue, moduleFilterHref, resolveAllowedFilterForm, parsePeopleFilter, peopleFilterContext } from "@/lib/people-list";
import type { ViewFilter } from "../../../modules/kernel/reportValidators";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "convex/react";
import { Archive, ArrowDown, ArrowUp, CalendarDays, Columns3, GitMerge, KanbanSquare, RefreshCw, Rows3, Undo2, UserCheck } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { indexObjectDef, type ObjectDef } from "../../../convex/lib/objects/registry";
import { FILTERS_MAX, listColumns, type ListRow, type ListSort, type Scalar } from "../../../convex/lib/objects/listSpec";
import { BOARD_FIELD_TYPES, collapseDayFilters, dayColumnsOf, expandDayFilters, omitUnavailableFilters, viewGroupOf, type ViewGroup } from "../../../convex/lib/objects/views";
import { PEOPLE_FILTER_RELATIONS, relatedPeopleField, type PeopleFilterDefs } from "../../../convex/lib/objects/peopleFilters";
import { groupKeyKind } from "../../../convex/lib/objects/reportSpec";
import { REPORT_BUCKETS } from "../../../modules/kernel/reportLanguage";
import { EmptyState, LoadingRows, ViewFrame, ReadFailure, SelectionBar } from "@/components/dashboard";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useUrlState } from "@/lib/url-state";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { contactLinks, linkedinLink, FieldInput, formatValue, isEditable, isLongText, optionChips, type CellValue, type FieldDescription, type ObjectDescription, type TeamMember } from "./fields";
import { FilterBar, isComplete } from "./filter-bar";
import { BoardView, type BoardSaves } from "./board-view";
import { CalendarView } from "./calendar-view";
import { calendarKind, calendarZone } from "../../../convex/lib/objects/calendar";
import { localTime } from "../../../convex/lib/timeZone";
import { saveOf, saveProblem } from "./board-move";
export { saveOf, saveProblem } from "./board-move";
import { GroupedRows, type RowContext } from "./grouped-list";
import { AiCell, useContactAiFields, useContactAnswers } from "@/components/research/ai-cell";
import { ContactAudienceActions } from "./audience-actions";
import { CsvImport } from "./csv-import-button";
import { columnsWith } from "./list-links";
import { CustomCsvImport } from "./custom-csv-import";
import { ExportView } from "./list-export";
import { useObjectList, type ListedObject, type Save } from "./use-object-list";
import { DealCreateDialog } from "./deal-create";
import { useLookupTitles } from "./lookup-field";
import { dealAmountText, useWorkspaceMoney, type Money } from "./money";
import { announceDealStage, RecordLink, RecordQuickView, STAGE_FIELDS, useRecordInspection, useRecordsSaved } from "./record-context";
import { recordHref } from "./record-target";
export { recordHref } from "./record-target";
import { ConvertLeadDialog } from "./convert-lead";
import { MergeDialog } from "./merge-dialog";
import { SelectField } from "@/components/ui/select";

/** Records one merge takes (convex/lib/canon/partyMerge.ts MERGE_RECORDS_MAX). */
const MERGE_MAX = 9;

const DEFAULT_COLUMN_COUNT = 6;

type WritableObject = "lead" | "task" | "note" | "call" | "meeting" | "offering" | "product" | "deal";
type Spec = { filter: ViewFilter[]; sort?: ListSort; columns: string[]; layout: "table" | "board" | "calendar"; groupBy?: string; group?: ViewGroup; calendar?: { field: string } };
const UNGROUPED_TEXT = ["domain", "email", "phone", "linkedinUrl", "website", "description", "nextStep", "subject"];
const BUCKET_LABELS: Record<(typeof REPORT_BUCKETS)[number], string> = { day: "By day", week: "By week", month: "By month", quarter: "By quarter", year: "By year" };

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";


function defaultSpec(desc: ObjectDescription): Spec {
  const fields = desc.fields.filter((f) => !f.system && !f.hidden && f.type !== "formula" && f.fieldId !== desc.titleFieldId).slice(0, DEFAULT_COLUMN_COUNT - 1);
  // Converted leads leave the default view; the Open, Converted and All switch changes that.
  return { filter: desc.apiName === "lead" ? [OPEN_LEADS] : [], columns: [...fields.map((f) => f.apiName), "updatedAt"], layout: "table" };
}

const openingSpec = (desc: ObjectDescription, columns: string): Spec => {
  const spec = defaultSpec(desc);
  return columns ? { ...spec, columns: columnsWith(columns, desc.fields, spec.columns) } : spec;
};

const OPEN_LEADS: ViewFilter = { field: "convertedAt", op: "empty" };
const CONVERTED_LEADS: ViewFilter = { field: "convertedAt", op: "notEmpty" };
const isLeadStatusFilter = (f: ViewFilter) => f.field === "convertedAt" && f.orGroup === undefined && f.anyGroup === undefined;
const leadView = (filter: readonly ViewFilter[]): "open" | "converted" | "all" =>
  filter.some((f) => isLeadStatusFilter(f) && f.op === "empty") ? "open" : filter.some((f) => isLeadStatusFilter(f) && f.op === "notEmpty") ? "converted" : "all";

function CreateDialog({ desc, team, open, onClose, onCreated }: {
  desc: ObjectDescription;
  team?: readonly TeamMember[];
  open: boolean;
  onClose: () => void;
  onCreated: (streamId: string, save: Save[]) => void;
}) {
  const session = useViewerSession();
  const [values, setValues] = useState<Record<string, CellValue>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const fields = desc.fields.filter((f) => isEditable(f) && !desc.readOnlyFields.includes(f.apiName));

  async function submit() {
    setBusy(true);
    const sent = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null && v !== ""));
    await session.run((client) => client.action(api.objects.writeScoped, { object: desc.apiName as WritableObject, values: sent as never }), (r) => {
      setBusy(false);
      if (r.status === "invalid") {
        setErrors(Object.fromEntries(r.errors.map((e) => [e.field, e.message])));
        return;
      }
      setValues({});
      setErrors({});
      onCreated(r.streamId, saveOf(r));
    }, (cause) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New {desc.label.toLowerCase()}</DialogTitle>
          <DialogDescription>Fields marked * are required.</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="flex flex-col gap-3"
        >
          {fields.map((f) => (
            <label key={f.fieldId} className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">{f.label}{f.required ? " *" : ""}</span>
              <FieldInput field={f} value={values[f.apiName] ?? null} team={team} onChange={(next) => setValues((cur) => ({ ...cur, [f.apiName]: next }))} />
              {errors[f.apiName] && <span className="text-xs text-destructive">{errors[f.apiName]}</span>}
            </label>
          ))}
          <DialogFooter>
            <button type="button" onClick={onClose} className={btn}>Cancel</button>
            <button type="submit" disabled={busy} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>{busy ? "Saving…" : "Create"}</button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function BulkEdit({ fields, team, busy, onApply }: {
  fields: readonly FieldDescription[];
  team?: readonly TeamMember[];
  busy: boolean;
  onApply: (apiName: string, value: CellValue) => void;
}) {
  const [apiName, setApiName] = useState(fields[0]?.apiName ?? "");
  const [value, setValue] = useState<CellValue>(null);
  const field = fields.find((f) => f.apiName === apiName);
  if (!field) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-medium text-muted-foreground">Set</span>
      <SelectField aria-label="Bulk edit field" value={apiName} onValueChange={(v) => { setApiName(v); setValue(null); }}
        options={fields.map((f) => ({ value: f.apiName, label: f.label }))} />
      <span className="text-xs font-medium text-muted-foreground">to</span>
      <div className="w-56"><FieldInput key={apiName} field={field} value={value} team={team} onChange={setValue} /></div>
      <button type="button" disabled={busy} onClick={() => onApply(apiName, value)} className={btn}>Apply</button>
    </div>
  );
}

function ColumnChooser({ columns, choices, onChange }: {
  columns: string[];
  choices: Array<{ name: string; label: string }>;
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button type="button" className={btn} aria-expanded={open} onClick={() => setOpen(!open)}><Columns3 className="h-3 w-3" /> Columns</button>
      {open && (
        <div className="absolute right-0 z-20 mt-1 max-h-80 w-60 overflow-y-auto border border-border bg-popover p-2 shadow-md">
          {choices.map((c) => {
            const i = columns.indexOf(c.name);
            return (
              <div key={c.name} className="flex items-center justify-between gap-2 py-0.5 text-sm">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={i >= 0} onChange={() => onChange(i >= 0 ? columns.filter((x) => x !== c.name) : [...columns, c.name])} />
                  {c.label}
                </label>
                {i >= 0 && (
                  <span className="flex gap-1">
                    <button type="button" aria-label={`Move ${c.label} left`} disabled={i === 0} onClick={() => onChange(columns.map((x, j) => (j === i - 1 ? c.name : j === i ? columns[i - 1] : x)))} className="text-xs text-muted-foreground disabled:opacity-30">←</button>
                    <button type="button" aria-label={`Move ${c.label} right`} disabled={i === columns.length - 1} onClick={() => onChange(columns.map((x, j) => (j === i + 1 ? c.name : j === i ? columns[i + 1] : x)))} className="text-xs text-muted-foreground disabled:opacity-30">→</button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ObjectListView({ object }: { object: string }) {
  // Only the company and people registers offer bulk methods (apiMethods below); every other list skips them.
  const desc = useQuery(api.objects.describe, object === "account" || object === "contact" ? { object } : { object, includeMethods: false });
  if (desc === undefined) return <div className="p-4 sm:p-8"><LoadingRows /></div>;
  if (desc === null) return <div className="p-4 text-sm sm:p-8 text-muted-foreground">There is no object called {object}.</div>;
  if (!desc.pages) return <div className="p-4 text-sm sm:p-8 text-muted-foreground">{desc.pluralLabel} have their own page for now.</div>;
  return <Loaded desc={desc} />;
}

function Loaded({ desc }: { desc: ObjectDescription }) {
  const object = desc.apiName as ListedObject;
  const def = useMemo(() => indexObjectDef(desc as unknown as ObjectDef), [desc]);
  const columns = useMemo(() => {
    const all = new Map(listColumns(def));
    // The register keeps no creation time (its `createdAt` reads as last modified): don't offer it.
    if (desc.register) all.delete("createdAt");
    return all;
  }, [def, desc.register]);
  const team = useQuery(api.users.list) as TeamMember[] | undefined;
  const views = useQuery(api.savedViews.list, { object });
  const session = useViewerSession();
  const [url, setUrl] = useUrlState({ view: "", bin: "", layout: "", pipeline: "", audience: "", filter: "", returnTo: "", month: "", new: "", columns: "" });
  const org = useQuery(api.shell.organization);
  const zone = calendarZone(org?.timezone);
  const search = useSearchParams();
  const returnPresent = search.has(MODULE_RETURN_PARAM);
  const canFilterRelated = object === "contact" && desc.readable && !url.audience && !returnPresent;
  const canFilterCompany = canFilterRelated && "canFilterCompany" in desc && desc.canFilterCompany;
  const company = useQuery(api.objects.describe, canFilterCompany ? { object: "account", includeMethods: false } : "skip");
  const opportunity = useQuery(api.objects.describe, canFilterRelated ? { object: "deal", includeMethods: false } : "skip");
  const relatedPending = canFilterRelated && ((canFilterCompany && company === undefined) || opportunity === undefined);
  const relatedDefs = useMemo<PeopleFilterDefs>(() => ({
    ...(company?.readable ? { account: indexObjectDef(company as unknown as ObjectDef) } : {}),
    ...(opportunity?.readable ? { deal: indexObjectDef(opportunity as unknown as ObjectDef) } : {}),
  }), [company, opportunity]);
  const { filterColumns, filterFields, fieldGroups } = useMemo(() => {
    const filterColumns = new Map(columns);
    const filterFields = [...desc.fields];
    const fieldGroups = new Map<string, string>();
    for (const { object, prefix, label } of PEOPLE_FILTER_RELATIONS) {
      const target = relatedDefs[object];
      if (!target) continue;
      const targetColumns = listColumns(target);
      for (const field of (object === "account" ? company : opportunity)?.fields ?? []) {
        const column = targetColumns.get(field.apiName);
        if (!column || field.hidden) continue;
        const name = `${prefix}.${field.apiName}`;
        filterColumns.set(name, { ...column, field: name });
        filterFields.push({ ...field, apiName: name });
        fieldGroups.set(name, label);
      }
    }
    return { filterColumns, filterFields, fieldGroups };
  }, [columns, desc.fields, relatedDefs, company, opportunity]);
  const dayColumns = useMemo(() => dayColumnsOf(def, relatedDefs), [def, relatedDefs]);
  const listModules = useQuery(api.modules.contributions, object === "contact" ? { page: "people" } : "skip");
  const context = peopleFilterContext({ ...url, filterPresent: search.has(PEOPLE_FILTER_PARAM), returnPresent });
  const incoming = useMemo(() => {
    if (context.kind === "core" || relatedPending) return null;
    try {
      const value = jsonQueryValue({ [PEOPLE_FILTER_PARAM]: url.filter }, PEOPLE_FILTER_PARAM);
      return { filter: parsePeopleFilter(value, def, new Set(filterColumns.keys()), relatedDefs, dayColumns), problem: null };
    } catch (e) { return { filter: null, problem: getErrorMessage(e) }; }
  }, [context.kind, url.filter, def, filterColumns, relatedDefs, dayColumns, relatedPending]);
  const moduleReturn = useMemo(() => {
    if (context.kind === "core" || !returnPresent) return null;
    if (listModules === undefined) return { target: null, problem: null };
    try { return { target: resolveAllowedFilterForm(url.returnTo, listModules), problem: null }; }
    catch (e) { return { target: null, problem: getErrorMessage(e) }; }
  }, [context.kind, returnPresent, url.returnTo, listModules]);
  const incomingKey = context.kind === "filter" ? JSON.stringify([url.filter, returnPresent, url.returnTo]) : "";
  const [loadedFilterKey, setLoadedFilterKey] = useState("");
  const contextProblem = incoming?.problem ?? moduleReturn?.problem ?? null;
  const contextPending = context.kind === "filter" && (relatedPending || (returnPresent && listModules === undefined));
  const inspection = useRecordInspection();
  const pipelines = useQuery(api.pipelines.list, object === "deal" ? {} : "skip");
  const bin = url.bin === "1";
  const [spec, setSpec] = useState<Spec>(() => openingSpec(desc, url.columns));
  const [dirty, setDirty] = useState(false);
  // Counts specs loaded from outside the filter bar, so its typed drafts reset then and only then.
  const [specLoads, setSpecLoads] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [merging, setMerging] = useState(false);
  const [busy, setBusy] = useState(false);
  // `?new=1` opens the create form, for a link that means "add one" (the ICPs page's Add offering).
  const [creating, setCreatingState] = useState(() => url.new === "1");
  const setCreating = (open: boolean) => {
    setCreatingState(open);
    if (!open && url.new) setUrl({ new: "" });
  };
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ name: string; shared: boolean } | null>(null);
  // A destructive button asks once more before it acts.
  const [confirming, setConfirming] = useState<"view" | "records" | null>(null);
  const [boardSaves, setBoardSaves] = useState<BoardSaves>({ n: 0, saves: [] });
  // When the list opened: a calendar with no month in its link shows this one. A render reads no clock.
  const [openedAt] = useState(() => Date.now());
  const activeView = useMemo(() => views?.find((v) => v._id === url.view) ?? null, [views, url.view]);

  // Opening a saved view loads its spec; edits after that mark it dirty until saved.
  useEffect(() => {
    if ((object === "contact" && url.audience) || context.kind === "filter") return;
    if (activeView) setSpec(activeView.spec as Spec);
    else if (!url.view) setSpec({ ...openingSpec(desc, url.columns), ...(url.layout === "board" || url.layout === "calendar" ? { layout: url.layout } : {}) });
    setSpecLoads((n) => n + 1);
    setDirty(false);
    setSelected(new Set());
  }, [activeView, url.view, url.audience, url.layout, url.columns, context.kind, desc, object]);

  // Editing an audience (?audience=<id>, from Audiences): its filter loads into the list, and the audience buttons save it back.
  const audience = useQuery(api.audiences.byId, object === "contact" && url.audience ? { audienceId: url.audience as Id<"audiences"> } : "skip") ?? null;
  useEffect(() => {
    if (!audience) return;
    setSpec((cur) => ({ ...cur, filter: collapseDayFilters(audience.filter, dayColumnsOf(def)) }));
    setSpecLoads((n) => n + 1);
    setSelected(new Set());
  }, [audience?._id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!incoming) { setLoadedFilterKey(""); return; }
    const loaded = incoming.filter;
    if (!loaded || contextProblem || contextPending) return;
    setSpec((cur) => ({ ...cur, layout: "table", filter: collapseDayFilters(loaded, dayColumns) }));
    setSpecLoads((n) => n + 1);
    setSelected(new Set());
    setDirty(false);
    setLoadedFilterKey(incomingKey);
  }, [incoming, incomingKey, contextProblem, contextPending, dayColumns]);

  const deleting = useRef<string | null>(null);
  // The selected view was deleted or unshared (here or elsewhere): fall back to the default list, and say so.
  useEffect(() => {
    if (session.isActive() && views && url.view && !activeView) {
      if (url.view !== deleting.current) void viewerToast(session).info("That saved view is no longer available");
      setUrl({ view: "" });
    }
  }, [session, views, url.view, activeView, setUrl]);

  const edit = (patch: Partial<Spec>) => {
    // A key patched to undefined leaves the spec (no grouping), so a saved view never carries it.
    setSpec((cur) => Object.fromEntries(Object.entries({ ...cur, ...patch }).filter(([, v]) => v !== undefined)) as Spec);
    setDirty(true);
    // A selection belongs to the rows it was made on; new filters mean new rows.
    if (patch.filter || patch.sort || patch.layout || "group" in patch) setSelected(new Set());
  };

  // A filter on a field that is gone (archived since the view was saved) is left out, not sent.
  const filter = useMemo(() => omitUnavailableFilters(spec.filter, (f) => filterColumns.has(f.field)).filter(isComplete), [spec.filter, filterColumns]);
  // What the list request carries: day-picked timestamp filters widened to whole days.
  const listFilter = useMemo(() => expandDayFilters(filter, dayColumns), [filter, dayColumns]);
  const handoffProblem = useMemo(() => {
    try { parsePeopleFilter(listFilter, def, new Set(filterColumns.keys()), relatedDefs); return null; }
    catch (e) { return getErrorMessage(e); }
  }, [listFilter, def, filterColumns, relatedDefs]);
  const hasRelatedFilters = listFilter.some((f) => relatedPeopleField(f.field));
  const fieldByName = (name: string) => filterFields.find((f) => f.apiName === name);
  // Fields a board makes columns of (views.ts BOARD_FIELD_TYPES), picklists first so a board opens on one as it always has.
  const boardFields = desc.fields
    .filter((f) => BOARD_FIELD_TYPES.includes(f.type) && !f.hidden && groupKeyKind(def, f.apiName) !== null)
    .sort((a, b) => BOARD_FIELD_TYPES.indexOf(a.type) - BOARD_FIELD_TYPES.indexOf(b.type));
  const bulkable = desc.writable;
  const viewGroup = viewGroupOf(spec);
  const groupBy = spec.layout === "board" ? boardFields.find((f) => f.apiName === viewGroup?.field) ?? boardFields[0] : undefined;
  const board = Boolean(groupBy) && !bin;
  // Fields a calendar places records by: a date (a calendar day) or a date-time (placed in the workspace's zone).
  const dateFields = desc.fields.filter((f) => (f.type === "date" || f.type === "datetime") && !f.hidden && !f.system && calendarKind(def, f.apiName) !== null);
  const calendarField = spec.layout === "calendar" ? dateFields.find((f) => f.apiName === spec.calendar?.field) ?? dateFields[0] : undefined;
  const calendar = Boolean(calendarField) && !bin;
  const month = /^\d{4}-\d{2}$/.test(url.month) ? url.month : localTime(openedAt, zone).date.slice(0, 7);
  // Fields a table can group by: a value (picklist, owner, lookup, yes/no, fit) or a date by bucket. Not the archive.
  const groupChoices = [...columns.keys()].filter((c) => {
    const f = fieldByName(c);
    // A name, identifier or free text has a group per record: not offered (the API still groups by it).
    const oneEach = f?.type === "text" && (f.fieldId === desc.titleFieldId || f.unique || UNGROUPED_TEXT.includes(c));
    return c !== "id" && c !== "recordTitle" && groupKeyKind(def, c) !== null && !f?.hidden && !oneEach;
  });
  const tableGroup = spec.layout === "table" && !bin && viewGroup && groupChoices.includes(viewGroup.field) ? viewGroup : null;
  const groupKind = tableGroup ? groupKeyKind(def, tableGroup.field) : null;
  // A deal board grouped by stage shows one pipeline: its stages in order, and "No stage" on the default.
  const pipeline = groupBy?.apiName === "stage" ? pipelines?.find((p) => (p.id ?? "") === url.pipeline) ?? pipelines?.[0] : undefined;
  const stageTotals = useQuery(api.pipelines.totals, board && pipeline && !listFilter.length ? {} : "skip");
  const pipelineColumns = pipeline && [
    ...pipeline.stages.map((s) => ({ value: s.value, label: s.active ? s.label : `${s.label} (inactive)`, accepts: s.active })),
    ...(pipeline.isDefault ? [{ value: "", label: "No stage", accepts: true }] : []),
  ];
  // A request takes FILTERS_MAX filters; a day filter can take two, a board column adds one, and a group one or two (a date range).
  const filterRoom = FILTERS_MAX - listFilter.length - (spec.layout === "board" ? 1 : spec.layout === "calendar" ? 2 : tableGroup ? (groupKind === "value" ? 1 : 2) : 0);
  const contextWaiting = (relatedPending && spec.filter.some((f) => relatedPeopleField(f.field))) || (context.kind === "filter" && (contextProblem !== null || handoffProblem !== null || contextPending || loadedFilterKey !== incomingKey));
  const grouped = Boolean(tableGroup) && !contextWaiting;
  const selectedRelations = [...new Set(spec.columns.flatMap((c) => filterColumns.has(c) ? relatedPeopleField(c)?.relation.prefix ?? [] : []))];
  const allQuery = contextWaiting ? null : { object, filter: listFilter, ...(selectedRelations.length ? { related: selectedRelations } : {}), ...(spec.sort && columns.has(spec.sort.field) ? { sort: spec.sort } : {}), ...(bin ? { deleted: true } : {}) };
  const listQuery = board || grouped || calendar ? null : allQuery;
  // What decides membership and order, as use-object-list watches it.
  const watch = useMemo(() => {
    const names = [...filter.map((f) => f.field), spec.sort?.field ?? "updatedAt"];
    if (object === "deal" && (board || grouped)) names.push("amount", "currency");
    return [...new Set(names.flatMap((n) => {
      const col = columns.get(n);
      if (!col) return [];
      if (col.fieldId) return [col.fieldId as string];
      return col.column === "updated_at" ? ["$updatedAt"] : col.column === "created_at" ? ["$createdAt"] : col.column === "title" ? ["$title"] : [];
    }))];
  }, [filter, spec.sort, columns, object, board, grouped]);
  const { rows, total, hasMore, loadMore, loadingMore, reload, error, hide } = useObjectList(listQuery, { watch });
  const onCreated = (saves: Save[]) => {
    if (!session.isActive()) return;
    setCreating(false);
    void viewerToast(session).success(`Created ${desc.label.toLowerCase()}`);
    if (board || grouped || calendar) setBoardSaves((cur) => ({ n: cur.n + 1, saves }));
    else void reload(saves);
  };
  // Contact AI fields are display-only columns: the register's rows carry no custom values, so a cell reads the
  // answer (quote and source on hover). They never reach the list request, so they can't be filtered or sorted by.
  const contactAiFields = useContactAiFields();
  const aiByColumn = useMemo(() => new Map(object === "contact" ? contactAiFields.map((f) => [`custom.${f.slug}`, f]) : []), [object, contactAiFields]);

  const labelOf = (name: string) => (aiByColumn.has(name) ? aiByColumn.get(name)!.label : name === "recordTitle" ? desc.fields.find((f) => f.fieldId === desc.titleFieldId)?.label ?? "Name" : (fieldGroups.has(name) ? `${fieldGroups.get(name)} › ${fieldByName(name)?.label}` : fieldByName(name)?.label) ?? (name === "createdAt" ? "Created" : name === "updatedAt" ? "Last modified" : name));
  const shownColumns = spec.columns.filter((c) => (filterColumns.has(c) || aiByColumn.has(c)) && c !== "recordTitle" && c !== "id");
  // Hidden fields stay off the chooser (a view that already shows one keeps it); an AI field is offered once.
  const columnChoices = [...new Set([...filterColumns.keys(), ...aiByColumn.keys()])].filter((c) => c !== "id" && c !== "recordTitle" && (!fieldByName(c)?.hidden || shownColumns.includes(c))).map((name) => ({ name, label: labelOf(name) }));
  const shownAiFields = shownColumns.flatMap((c) => aiByColumn.get(c) ?? []);
  const aiAnswers = useContactAnswers(rows?.map((r) => r.id), shownAiFields);
  const editable = desc.fields.filter((f) => isEditable(f) && !desc.readOnlyFields.includes(f.apiName));

  const lookupFields = filterFields.filter((f) => f.type === "lookup" && shownColumns.includes(f.apiName));
  const lookupTitles = useLookupTitles(lookupFields, rows);
  const chipsOf = (row: ListRow, name: string) => {
    if (relatedPeopleField(name)) return null;
    const f = fieldByName(name);
    if (!f) return null;
    const value = row.values[f.fieldId] as CellValue;
    // Long text shows its first two lines; the record page has the rest.
    if (isLongText(f) && typeof value === "string" && value) return <span className="line-clamp-2 whitespace-pre-line">{value}</span>;
    return optionChips(f, value) ?? contactLinks(f, value) ?? linkedinLink(f, value);
  };
  const money = useWorkspaceMoney();
  // A deal's money is in its own currency; any other record's in the workspace's.
  const moneyOf = (row: ListRow): Money => (object === "deal" && typeof row.values.currency === "string" && row.values.currency ? { ...money, currency: row.values.currency } : money);
  const cell = (row: ListRow, name: string, titles: Record<string, string>): string => {
    if (name === "createdAt") return new Date(row.createdAt).toLocaleString();
    if (name === "updatedAt") return new Date(row.updatedAt).toLocaleString();
    const f = fieldByName(name);
    const related = relatedPeopleField(name);
    if (related) return (row.related?.[related.relation.prefix] ?? []).map((r) => {
      if (related.field === "createdAt" || related.field === "updatedAt") return new Date(r[related.field]).toLocaleString();
      if (!f) return "";
      const value = r.values[f.fieldId];
      if (f.type === "lookup" && typeof value === "string") return titles[value] ?? value;
      if (related.relation.object === "deal" && related.field === "amount") return dealAmountText(value, r.values.currency, money);
      return formatValue(f, value as CellValue, team, related.relation.object === "deal" && typeof r.values.currency === "string" ? { ...money, currency: r.values.currency } : money);
    }).filter(Boolean).join("; ");
    const value = f ? row.values[f.fieldId] : null;
    if (f?.type === "lookup" && typeof value === "string") return titles[value] ?? value;
    if (object === "deal" && name === "amount") return dealAmountText(value, row.values.currency, money);
    return f ? formatValue(f, value as CellValue, team, moneyOf(row)) : "";
  };

  const toggleSort = (name: string) => {
    const col = columns.get(name);
    if (!col || col.kind === "multi") return;
    const next: ListSort = spec.sort?.field === name && spec.sort.dir === "asc" ? { field: name, dir: "desc" } : { field: name, dir: "asc" };
    edit({ sort: next });
  };

  const runOnSelection = useCallback(async (op: "update" | "delete" | "restore", values?: Record<string, CellValue>) => {
    // Only rows on screen: a selection never reaches records the current filters hide.
    const onScreen = new Set((rows ?? []).map((r) => r.id));
    const ids = [...selected].filter((id) => onScreen.has(id));
    if (!ids.length) return;
    setBusy(true);
    const change = desc.register
      ? { register: true as const, object: object as "account" | "contact", op, values: values as Patch | undefined }
      : { register: false as const, object: desc.apiName, op, values };
    let refresh: Promise<unknown> | undefined;
    await changeSelection(session, ids, change, (out) => {
      const saves: Save[] = [];
      const problems: string[] = [];
      for (const r of out.results.values()) {
        saves.push(...saveOf(r));
        const p = saveProblem(r);
        if (p) problems.push(p);
      }
      const failed = out.failed.size + problems.length;
      const ok = ids.length - failed;
      const verb = op === "update" ? "Updated" : op === "delete" ? "Archived" : "Restored";
      if (failed) void viewerToast(session).error(`${verb} ${ok} of ${ids.length}. ${[...new Set([...problems, ...out.failed.values()])].slice(0, 3).join(" ")}`);
      else void viewerToast(session).success(`${verb} ${ok} ${ok === 1 ? desc.label.toLowerCase() : desc.pluralLabel.toLowerCase()}`);
      // One deal closed from the list is asked about as anywhere else; several are not, and hold today's date.
      const saved = [...out.results].find(([, r]) => r.status === "applied");
      if (object === "deal" && op === "update" && saved && Object.keys(values ?? {}).some((f) => STAGE_FIELDS.includes(f))) announceDealStage(session, saved[0], ids.length === 1 && "version" in saved[1] ? saved[1].version : 0);
      // Keep the ones that failed selected, so a retry is one click.
      setSelected(new Set([...out.failed.keys(), ...[...out.results].filter(([, r]) => saveProblem(r)).map(([id]) => id)]));
      refresh = reload(saves);
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
    try { await refresh; } finally { if (session.isActive()) setBusy(false); }
  }, [session, selected, rows, object, desc, reload]);

  // An API source's method (convex/apiSources.ts) on the selected companies or people: objects.callScoped with their
  // ids, the method a record page's button runs, as the member, a few records at a time on the server.
  const apiMethods = desc.register && (object === "account" || object === "contact") ? desc.methods.filter((m) => m.source === "api" && m.allowed) : [];
  const refreshSelection = useCallback(async (method: { name: string; label: string }) => {
    if (object !== "account" && object !== "contact") return;
    const onScreen = new Set((rows ?? []).map((r) => r.id));
    const ids = [...selected].filter((id) => onScreen.has(id));
    if (!ids.length) return;
    setBusy(true);
    let refresh: Promise<unknown> | undefined;
    await refreshRecords(session, object, method.name, ids, (out) => {
      const noun = out.records === 1 ? desc.label.toLowerCase() : desc.pluralLabel.toLowerCase();
      const skipped = out.skipped ? `, ${out.skipped} skipped${out.skipReason ? ` (${out.skipReason})` : ""}` : "";
      if (out.failed) void viewerToast(session).error(`${method.label}: ${out.records - out.failed} of ${out.records} ${noun} done, ${out.applied} updated${skipped}. ${out.error ?? ""}`);
      else void viewerToast(session).success(`${method.label}: ${out.records} ${noun} done, ${out.applied} updated${skipped}`);
      setSelected(new Set(out.failedIds));
      refresh = reload();
    }, (cause) => { void viewerToast(session).error(`${method.label}: ${getErrorMessage(cause)}`); });
    try { await refresh; } finally { if (session.isActive()) setBusy(false); }
  }, [session, selected, rows, object, desc, reload]);

  // A card moves through the record page's own edit (board-move.ts): the same validation, permissions and history.
  async function moveCard(field: string, row: ListRow, key: Scalar | null) {
    return moveBoardCard(session, { object: desc.apiName, register: desc.register, field }, row, key, (out) => {
      if (out.problem) void viewerToast(session).error(`Couldn't move ${row.title || "this record"}. ${out.problem}`);
      else if (object === "deal" && STAGE_FIELDS.includes(field)) announceDealStage(session, row.id, out.version);
      setBoardSaves((cur) => ({ n: cur.n + 1, saves: out.saves }));
    });
  }

  async function saveView(asNew: boolean) {
    if (contextWaiting) { void viewerToast(session).error("Wait for a valid filter before saving a view."); return; }
    // A board or calendar opened from a link (?layout=board) shows its first field without naming it: the view saves the one shown.
    const saved = { ...spec, filter, ...(board && groupBy ? { group: { field: groupBy.apiName } } : {}), ...(calendar && calendarField ? { calendar: { field: calendarField.apiName } } : {}) };
    const failed = (cause: unknown): undefined => { void viewerToast(session).error(getErrorMessage(cause)); };
    if (activeView && !asNew) {
      await session.run((client) => client.mutation(api.savedViews.update, { viewId: activeView._id, spec: saved }), () => {
        setDirty(false);
        void viewerToast(session).success(`Saved ${activeView.name}`);
      }, failed);
      return;
    }
    const name = naming?.name.trim();
    if (!name) return;
    await session.run((client) => client.mutation(api.savedViews.create, { object, name, shared: naming!.shared, spec: saved }), (id) => {
      setNaming(null);
      setUrl({ view: id, ...(context.kind === "filter" && !returnPresent ? { filter: "" } : {}) });
    }, failed);
  }

  async function deleteView() {
    if (!session.isActive() || !activeView) return;
    if (confirming !== "view") {
      setConfirming("view");
      return;
    }
    setConfirming(null);
    // Leave the view first, so its disappearing from the list is not reported as someone else's doing.
    const viewId = activeView._id;
    deleting.current = viewId;
    setUrl({ view: "" });
    await session.run((client) => client.mutation(api.savedViews.remove, { viewId }), () => undefined, (cause) => {
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }

  const allSelected = rows !== null && rows.length > 0 && rows.every((r) => selected.has(r.id));
  const hrefOf = (row: ListRow) => recordHref(desc.apiName, row.id);
  useRecordsSaved((saves) => { if (board || grouped || calendar) setBoardSaves((current) => ({ n: current.n + 1, saves })); });
  // A grouped table's rows are spread over its groups, so a selection (which acts on the rows on screen) is for the plain table.
  const selectable = bulkable && !grouped;
  const columnCount = 1 + shownColumns.length + (selectable ? 1 : 0) + (object === "lead" && !bin ? 1 : 0);

  const tableHead = (
    <thead className="bg-muted/50 text-left text-xs font-medium text-muted-foreground">
      <tr>
        {selectable && (
          <th className="w-8 px-3 py-2">
            <input type="checkbox" aria-label="Select all" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set((rows ?? []).map((r) => r.id)))} />
          </th>
        )}
        {["recordTitle", ...shownColumns].map((name) => {
          const sortable = columns.has(name) && columns.get(name)?.kind !== "multi";
          const dir = spec.sort?.field === name ? spec.sort.dir : null;
          return (
            <th key={name} className="whitespace-nowrap px-3 py-2" title={aiByColumn.get(name)?.question} aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined}>
              {sortable ? (
                <button type="button" onClick={() => toggleSort(name)} className="inline-flex items-center gap-1 hover:text-foreground">
                  {labelOf(name)}
                  {dir === "asc" && <ArrowUp className="h-3 w-3" />}
                  {dir === "desc" && <ArrowDown className="h-3 w-3" />}
                </button>
              ) : labelOf(name)}
            </th>
          );
        })}
        {object === "lead" && !bin && <th className="px-3 py-2" />}
      </tr>
    </thead>
  );
  const renderRow = (row: ListRow, at: RowContext) => (
    <tr key={row.id} className={cn("border-t border-border", selected.has(row.id) && "bg-primary/5")}>
      {selectable && (
        <td className="px-3 py-2">
          <input
            type="checkbox"
            aria-label={`Select ${row.title}`}
            checked={selected.has(row.id)}
            onChange={() => setSelected((cur) => {
              const next = new Set(cur);
              if (next.has(row.id)) next.delete(row.id);
              else next.add(row.id);
              return next;
            })}
          />
        </td>
      )}
      <td className="max-w-xs px-3 py-2 record-name">
        <div className="flex min-w-0 items-center gap-1">
          <RecordLink object={object} id={row.id} recordName={row.title} className="min-w-0 truncate hover:underline">
            {row.title || "Untitled"}
          </RecordLink>
          <RecordQuickView object={object} id={row.id} label={row.title || "Untitled"} />
        </div>
      </td>
      {shownColumns.map((name) => {
        const ai = aiByColumn.get(name);
        return (
          <td key={name} className="max-w-xs truncate px-3 py-2">
            {ai ? <AiCell field={ai} answer={at.aiAnswers?.[row.id]?.[ai.slug]} /> : chipsOf(row, name) ?? (cell(row, name, at.lookupTitles) || <span className="text-muted-foreground">—</span>)}
          </td>
        );
      })}
      {object === "lead" && !bin && (
        <td className="whitespace-nowrap px-3 py-2 text-right">
          {row.values.convertedAt ? (
            <span className="text-xs font-medium text-muted-foreground">Converted</span>
          ) : (
            <button type="button" onClick={() => setConvertingId(row.id)} className={btn}><UserCheck className="h-3 w-3" /> Convert</button>
          )}
        </td>
      )}
    </tr>
  );

  return (
    <ViewFrame
      title={bin ? `Archived ${desc.pluralLabel.toLowerCase()}` : desc.pluralLabel}
      description={bin ? "Archived records are hidden from lists, search, reports and agents until restored." : undefined}
      actions={[
        { id: `${object}-refresh`, label: "Refresh", onClick: () => board || grouped || calendar ? setBoardSaves((current) => ({ n: current.n + 1, saves: [] })) : void reload() },
        ...(desc.canCreate && !bin ? [{ id: `${object}-new`, label: `New ${desc.label.toLowerCase()}`, onClick: () => setCreating(true), primary: true }] : []),
      ]}
      secondaryActions={<>
        {!board && !calendar && allQuery && <ExportView desc={{ ...desc, fields: filterFields.map((f) => ({ ...f, label: fieldGroups.has(f.apiName) ? `${fieldGroups.get(f.apiName)} › ${f.label}` : f.label })) }} query={allQuery} columns={shownColumns.filter((c) => !aiByColumn.has(c))} team={team} className="view-action" />}
        {(object === "account" || object === "contact" || (object === "deal" && desc.canCreate)) && !bin && <CsvImport object={object} label={desc.pluralLabel.toLowerCase()} className="view-action" />}
        {(["task", "note", "call", "meeting"].includes(object)) && desc.canCreate && !bin && <CsvImport object="activity" kind={object} label="activities" className="view-action" />}
        {(object === "lead" || object === "product") && desc.canCreate && !bin && <CsvImport object={object} label={desc.pluralLabel.toLowerCase()} className="view-action" />}
        {desc.kind === "custom" && desc.canCreate && !bin && <CustomCsvImport desc={desc} className="view-action" />}
      </>}
      filterReset={{ onClick: () => edit({ filter: [] }), disabled: !spec.filter.length }}
      controls={<div><div className="mb-3 flex flex-wrap items-center gap-2">
        <SelectField aria-label="Saved view" value={url.view} onValueChange={(view) => setUrl({ view, filter: "", returnTo: "" })}
          options={[
            { value: "", label: `All ${desc.pluralLabel.toLowerCase()}` },
            ...(views ?? []).map((v) => ({ value: v._id, label: `${v.name}${v.shared ? " (shared)" : ""}` })),
          ]} />
        {activeView?.mine && dirty && <button type="button" disabled={contextWaiting} onClick={() => void saveView(false)} className={btn}>Save view</button>}
        {naming ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void saveView(true);
            }}
          >
            <input
              autoFocus
              aria-label="View name"
              placeholder="View name"
              value={naming.name}
              onChange={(e) => setNaming({ ...naming, name: e.target.value })}
              className="border border-border bg-background px-2 py-1 text-xs"
            />
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={naming.shared} onChange={(e) => setNaming({ ...naming, shared: e.target.checked })} /> Share with team
            </label>
            <button type="submit" disabled={contextWaiting || !naming.name.trim()} className={btn}>Save</button>
            <button type="button" onClick={() => setNaming(null)} className="text-xs text-muted-foreground hover:text-foreground">Cancel</button>
          </form>
        ) : desc.readable && (
          <button type="button" disabled={contextWaiting} onClick={() => setNaming({ name: "", shared: false })} className={btn}>Save as new view</button>
        )}
        {activeView?.mine && (
          <button type="button" onClick={() => void deleteView()} onBlur={() => setConfirming(null)} className={btn}>
            {confirming === "view" ? `Confirm delete ${activeView.name}` : "Delete view"}
          </button>
        )}
        <span className="mx-1 h-4 w-px bg-border" />
        {object === "lead" && !bin && (
          <div role="radiogroup" aria-label="Lead status view" className="flex border border-border">
            {([["open", "Open"], ["converted", "Converted"], ["all", "All"]] as const).map(([key, text]) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={leadView(spec.filter) === key}
                onClick={() => edit({ filter: [...spec.filter.filter((f) => !isLeadStatusFilter(f)), ...(key === "open" ? [OPEN_LEADS] : key === "converted" ? [CONVERTED_LEADS] : [])] })}
                className={cn("px-2 py-1 text-xs", leadView(spec.filter) === key && "bg-primary text-primary-foreground")}
              >
                {text}
              </button>
            ))}
          </div>
        )}
        <div role="radiogroup" aria-label="Layout" className="flex border border-border">
          <button type="button" role="radio" aria-checked={!board && !calendar} onClick={() => edit({ layout: "table" })} className={cn("flex items-center gap-1 px-2 py-1 text-xs", !board && !calendar && "bg-primary text-primary-foreground")}><Rows3 className="h-3 w-3" /> Table</button>
          <button
            type="button"
            role="radio"
            aria-checked={board}
            disabled={!boardFields.length || bin || listFilter.length >= FILTERS_MAX}
            // A table grouped by a board's field keeps it as the board's columns.
            onClick={() => edit({ layout: "board", group: { field: boardFields.some((f) => f.apiName === viewGroup?.field) ? viewGroup!.field : boardFields[0]!.apiName } })}
            className={cn("flex items-center gap-1 px-2 py-1 text-xs disabled:opacity-40", board && "bg-primary text-primary-foreground")}
          >
            <KanbanSquare className="h-3 w-3" /> Board
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={calendar}
            disabled={!dateFields.length || bin || listFilter.length >= FILTERS_MAX - 1}
            onClick={() => edit({ layout: "calendar", calendar: { field: dateFields.some((f) => f.apiName === spec.calendar?.field) ? spec.calendar!.field : dateFields[0]!.apiName } })}
            className={cn("flex items-center gap-1 px-2 py-1 text-xs disabled:opacity-40", calendar && "bg-primary text-primary-foreground")}
          >
            <CalendarDays className="h-3 w-3" /> Calendar
          </button>
        </div>
        {calendar && dateFields.length > 1 && (
          <SelectField aria-label="Calendar by" value={calendarField?.apiName ?? ""} onValueChange={(v) => edit({ calendar: { field: v } })}
            options={dateFields.map((f) => ({ value: f.apiName, label: f.label }))} />
        )}
        {board && boardFields.length > 1 && (
          <SelectField aria-label="Group board by" value={groupBy?.apiName ?? ""} onValueChange={(v) => edit({ group: { field: v } })}
            options={boardFields.map((f) => ({ value: f.apiName, label: f.label }))} />
        )}
        {!board && !calendar && !bin && groupChoices.length > 0 && (
          <SelectField aria-label="Group by" value={tableGroup?.field ?? ""} disabled={!tableGroup && filterRoom < 2}
            onValueChange={(v) => edit({ group: v ? { field: v, ...(groupKeyKind(def, v) === "value" ? {} : { bucket: "month" as const }) } : undefined })}
            options={[{ value: "", label: "No grouping" }, ...groupChoices.map((c) => ({ value: c, label: `Group by ${labelOf(c).toLowerCase()}` }))]} />
        )}
        {tableGroup && groupKind !== "value" && (
          <SelectField aria-label="Group dates" value={tableGroup.bucket ?? "month"} onValueChange={(v) => edit({ group: { field: tableGroup.field, bucket: v as ViewGroup["bucket"] } })}
            options={REPORT_BUCKETS.map((b) => ({ value: b, label: BUCKET_LABELS[b] }))} />
        )}
        {board && pipeline && pipelines && pipelines.length > 1 && (
          <SelectField aria-label="Pipeline" value={pipeline.id ?? ""} onValueChange={(v) => setUrl({ pipeline: v })}
            options={pipelines.map((p) => ({ value: p.id ?? "", label: p.name }))} />
        )}
        {!board && !calendar && <ColumnChooser columns={shownColumns} choices={columnChoices} onChange={(next) => edit({ columns: next })} />}
        {object === "contact" && !bin && !contextWaiting && (context.kind === "core" || !returnPresent) && <ContactAudienceActions filter={listFilter} viewId={activeView?._id} audience={audience} onDoneEditing={() => setUrl({ audience: "", filter: "", returnTo: "" })} />}
        {object === "contact" && !bin && !hasRelatedFilters && !contextWaiting && !handoffProblem && listModules?.some((m) => m.listActions?.length) && (
          <details className="relative">
            <summary className={cn(btn, "cursor-pointer")}>Modules</summary>
            <div className="absolute right-0 z-20 mt-1 min-w-52 border border-border bg-popover p-2 shadow-md">
              {listModules.filter((m) => m.listActions?.length).map((m) => <div key={m.module} className="py-1"><p className="px-2 text-xs font-medium text-muted-foreground">{m.title}</p>{m.listActions?.map((action) => <Link key={action.id} className="block px-2 py-1 text-sm hover:bg-muted" href={moduleFilterHref(m.module, action, listFilter)}>{action.label}</Link>)}</div>)}
            </div>
          </details>
        )}
        {moduleReturn?.target && !contextWaiting && !handoffProblem && <Link className={btn} href={moduleFilterHref(moduleReturn.target.module, moduleReturn.target.form, listFilter)}>Back to {moduleReturn.target.title}</Link>}
        {desc.canDelete && <button type="button" onClick={() => { setSelected(new Set()); setUrl({ bin: bin ? "" : "1" }); }} className={btn}>
          {bin ? <><Undo2 className="h-3 w-3" /> Back to list</> : <><Archive className="h-3 w-3" /> Archived</>}
        </button>}
      </div>

      <div>
        {contextProblem && <p role="alert" className="mb-2 text-sm text-destructive">Could not open this filter. {contextProblem}</p>}
        {context.kind === "filter" && handoffProblem && !contextProblem && <p role="alert" className="mb-2 text-sm text-destructive">{handoffProblem}</p>}
        {!!activeView?.omittedClauses && <p role="status" className="mb-2 text-sm text-muted-foreground">Some saved filters or sorting were left out because your role does not see those fields. Saving this view keeps these omissions.</p>}
        <FilterBar allowLogic={object !== "contact" || !returnPresent} filters={spec.filter} columns={filterColumns} dayColumns={dayColumns} canAdd={filterRoom >= 2 && spec.filter.length < FILTERS_MAX} resetKey={specLoads} fields={filterFields} fieldGroups={fieldGroups} team={team} onChange={(next) => edit({ filter: next })} />
      </div></div>}
    >

      {contextWaiting ? <div className="p-4 text-sm text-muted-foreground">{contextProblem || handoffProblem ? "No People request was made. Reopen the filter from its module." : "Loading filter…"}</div> : board && groupBy ? (
        <BoardView
          // A board's pending moves and reads belong to its grouping and filters: another set starts clean.
          key={`${groupBy.apiName}|${pipeline?.id ?? ""}|${JSON.stringify(listFilter)}`}
          object={object}
          groupBy={groupBy}
          filter={listFilter}
          sort={spec.sort}
          watch={watch}
          onStale={() => setBoardSaves((cur) => ({ n: cur.n + 1, saves: [] }))}
          cardFields={desc.fields.filter((f) => shownColumns.includes(f.apiName) && f.fieldId !== groupBy.fieldId).slice(0, 3)}
          team={team}
          // A grouping field the edit endpoint does not take, or the caller's role may not change, makes a read-only board.
          writable={desc.writable && !desc.readOnlyFields.includes(groupBy.apiName)}
          readOnly={desc.writable ? `${groupBy.label} is read-only for you here, so cards stay put.` : `You can't edit ${desc.pluralLabel.toLowerCase()}, so cards stay put.`}
          hrefOf={hrefOf}
          onMove={(row, key) => moveCard(groupBy.apiName, row, key)}
          saves={boardSaves}
          columns={pipelineColumns}
          // Org-wide totals: only while no filter narrows the columns.
          totals={pipeline && !listFilter.length && stageTotals && !stageTotals.partial ? new Map(stageTotals.stages.map((t) => [t.stage, t])) : undefined}
        />
      ) : calendar && calendarField ? (
        <CalendarView
          object={object}
          field={calendarField}
          kind={calendarKind(def, calendarField.apiName)!}
          filter={listFilter}
          zone={zone}
          month={month}
          onMonth={(next) => setUrl({ month: next })}
          writable={desc.writable && !desc.readOnlyFields.includes(calendarField.apiName)}
          onMove={async (row, value) => { await moveCard(calendarField.apiName, row, value); }}
          saves={boardSaves}
        />
      ) : grouped && tableGroup ? (
        <GroupedRows
          object={object}
          def={def}
          group={tableGroup}
          field={fieldByName(tableGroup.field)}
          label={labelOf(tableGroup.field)}
          filter={listFilter}
          related={selectedRelations}
          sort={spec.sort && columns.has(spec.sort.field) ? spec.sort : undefined}
          watch={watch}
          onStale={() => setBoardSaves((cur) => ({ n: cur.n + 1, saves: [] }))}
          team={team}
          saves={boardSaves}
          columnCount={columnCount}
          header={tableHead}
          lookupFields={lookupFields}
          aiFields={shownAiFields}
          renderRow={renderRow}
        />
      ) : (
        <>
          {selectable && selected.size > 0 && (
            <SelectionBar count={selected.size} onClear={() => setSelected(new Set())}>
              {bin ? (
                <button type="button" disabled={busy} onClick={() => void runOnSelection("restore")} className={btn}><Undo2 className="h-3 w-3" /> Restore</button>
              ) : (
                <>
                  <BulkEdit fields={editable} team={team} busy={busy} onApply={(apiName, value) => void runOnSelection("update", { [apiName]: value })} />
                  {apiMethods.map((m) => (
                    <button key={m.name} type="button" disabled={busy} title={m.description} onClick={() => void refreshSelection(m)} className={btn}>
                      <RefreshCw className="h-3 w-3" /> {m.label}
                    </button>
                  ))}
                  {desc.canDelete && <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (confirming !== "records") return setConfirming("records");
                      setConfirming(null);
                      void runOnSelection("delete");
                    }}
                    onBlur={() => setConfirming(null)}
                    className={cn(btn, confirming === "records" && "border-destructive text-destructive")}
                  >
                    <Archive className="h-3 w-3" /> {confirming === "records" ? `Confirm archive ${selected.size}` : "Archive"}
                  </button>}
                  {desc.register && desc.canDelete && selected.size >= 2 && selected.size <= MERGE_MAX && (
                    <button type="button" disabled={busy} onClick={() => setMerging(true)} className={btn}><GitMerge className="h-3 w-3" /> Merge</button>
                  )}
                </>
              )}
            </SelectionBar>
          )}
          {error && <ReadFailure message={error} retry={() => void reload()} retained={rows !== null} />}
          {rows === null ? (
            error ? null : <LoadingRows />
          ) : rows.length === 0 ? (
            <EmptyState
              icon={bin ? Archive : Rows3}
              title={bin ? "Nothing is archived" : filter.length ? "No records match these filters" : `No ${desc.pluralLabel.toLowerCase()} yet`}
              description={bin ? "Records you delete show up here." : filter.length ? "Change or remove a filter." : desc.canCreate ? `Create the first ${desc.label.toLowerCase()}.` : "Records appear here as they are created."}
            />
          ) : (
            <>
              <div className="mb-2 text-xs font-medium text-muted-foreground">{rows.length} of {total}</div>
              <div className="overflow-x-auto border border-border">
                <table className="w-full text-sm">
                  {tableHead}
                  <tbody>{rows.map((row) => renderRow(row, { lookupTitles, aiAnswers }))}</tbody>
                </table>
              </div>
              {hasMore && (
                <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className={cn(btn, "mt-4 px-4 py-2")}>
                  {loadingMore ? "Loading…" : "Load more"}
                </button>
              )}
            </>
          )}
        </>
      )}

      {desc.canCreate && (desc.apiName === "deal" ? (
        <DealCreateDialog desc={desc} open={creating} onClose={() => setCreating(false)} onCreated={(created) => onCreated(saveOf(created.result))} />
      ) : (
        <CreateDialog desc={desc} team={team} open={creating} onClose={() => setCreating(false)} onCreated={(_id, saves) => onCreated(saves)} />
      ))}
      {object === "lead" && convertingId && (
        <ConvertLeadDialog leadId={convertingId} open onClose={() => setConvertingId(null)} onConverted={() => void reload()} />
      )}
      {merging && desc.register && (
        <MergeDialog
          object={object as "account" | "contact"}
          // In the order they are listed, so the first one on screen is the default survivor.
          ids={(rows ?? []).map((r) => r.id).filter((id) => selected.has(id))}
          onClose={() => setMerging(false)}
          onMerged={(survivorId, merged) => {
            setMerging(false);
            setSelected(new Set());
            // The losers leave the list at once; the read that follows can still list them until the record service has the merge.
            hide(merged.loserIds);
            // The survivor's page, opened next, shows the values it took until its reads have them.
            rememberSaved(session, [{ object, id: survivorId, values: merged.values, version: merged.version, tag: "merge" }]);
            void reload([]);
            inspection?.open({ object, id: survivorId });
          }}
        />
      )}

    </ViewFrame>
  );
}
