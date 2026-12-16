"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerClient } from "@/lib/viewer-session";
import type { Save } from "./use-object-list";
import type { PageKind } from "../../../recipes/blocks";
import { useMemo, useState } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { PageSection } from "../../../recipes/kernel";
import type { Context } from "../../../recipes/conditions";
import { offered } from "../../../recipes/actions";
import { resolveQuery, type DataQuery } from "../../../recipes/data";
import type { ListResponse } from "../../../convex/lib/objects/listSpec";
import { FieldInput, InlineField, fieldPatch, type ObjectDescription, type CellValue, type TeamMember } from "./fields";
import { BoardView, type BoardSaves } from "./board-view";
import { saveOf, saveProblem, type MoveOutcome, type SaveResult } from "./board-move";
import { overlaid } from "./hot-overlay";
import { editParty, type Patch } from "./party-edit";
import { createDataRecord } from "./data-create";
import { announceRecordsSaved, RecordLink } from "./record-context";
import type { ListedObject } from "./use-object-list";
import { LookupField } from "./lookup-field";
import { recordHref } from "./record-target";
import { getErrorMessage } from "@/lib/utils";

type FormQuery = Extract<DataQuery, { fields: unknown }>;
export function DataForm({ query, desc, initial, buttons, onSubmit, onSaved, team }: { team?: readonly TeamMember[]; query: FormQuery; desc: ObjectDescription; initial: Record<string, CellValue>; buttons: { id: string; label: string; disabled: boolean }[]; onSubmit: (client: ViewerClient, values: Record<string, CellValue>, action: string) => Promise<Save[]>; onSaved: (saves: Save[]) => void }) {
  const session = useViewerSession();
  const [values, setValues] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const fields = query.fields.map((name) => desc.fields.find((f) => f.apiName === name)).filter((f) => f && !f.hidden);
  return <form className="grid min-w-0 gap-3" onSubmit={async (e) => {
    e.preventDefault();
    const id = ((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value;
    const button = buttons.find((b) => b.id === id) ?? buttons[0];
    if (!button || button.disabled || busy) return;
    setBusy(true); setMessage("");
    await session.run((client) => onSubmit(client, values, button.id), (saves) => {
      setBusy(false);
      setValues(initial);
      setMessage("Saved");
      onSaved(saves);
    }, (cause) => {
      setBusy(false);
      setMessage(getErrorMessage(cause));
    });
  }}>
    {fields.map((f) => f && <label key={f.fieldId} className="min-w-0 text-sm">{f.label}<FieldInput team={team} field={f} value={values[f.apiName] ?? null} disabled={!desc.canCreate || desc.readOnlyFields.includes(f.apiName) || busy} onChange={(value) => setValues((v) => ({ ...v, [f.apiName]: value }))} /></label>)}
    {buttons.map((button) => <button key={button.id} type="submit" value={button.id} disabled={busy || button.disabled} className="border border-border px-2 py-1 text-sm disabled:opacity-50">{button.label}</button>)}
    {message && <p role="status" className="text-sm">{message}</p>}
  </form>;
}

export function DataWriteResult({ section, query: q, desc, rows, pageObject, context, record, pageFields, reload, externalSaves }: { section: Extract<PageSection, { component: "form" | "detail" | "board" }>; query: DataQuery; desc: ObjectDescription; rows?: ListResponse; pageObject: PageKind; context: Context; record: { id: string; values: Record<string, unknown> }; pageFields: readonly { apiName: string; fieldId: string; hidden?: boolean }[]; reload: () => void; externalSaves?: BoardSaves }) {
  const session = useViewerSession();
  const team = useQuery(api.users.list, {}) as TeamMember[] | undefined;
  const [error, setError] = useState("");
  const [saves, setSaves] = useState<BoardSaves>({ n: 0, saves: [] });
  const boardSaves = useMemo(() => ({ n: saves.n + (externalSaves?.n ?? 0), saves: [...saves.saves, ...(externalSaves?.saves ?? [])] }), [saves, externalSaves]);
  // A detail's company or person as it stands: a save shows before the projector writes it back.
  const listed = section.component === "detail" ? rows?.rows[0] as (ListResponse["rows"][number] & { stream?: string | null }) | undefined : undefined;
  // A first edit of a row nobody worked starts its stream: the block follows it from the save's answer until a read links it.
  const [adopted, setAdopted] = useState<{ id: string; stream: string } | null>(null);
  const stream = listed ? listed.stream ?? (adopted?.id === listed.id ? adopted.stream : null) : null;
  const hot = useQuery(api.objects.hotRows, desc.register && stream ? { streamIds: [stream as Id<"canonEntities">] } : "skip");
  const changed = (saved: BoardSaves["saves"] = []) => { reload(); announceRecordsSaved(session, saved, [q.object]); };
  const offers = offered(section.actions ?? [], section.component, ["kernel.editField", "kernel.createRecord", "kernel.logActivity"], { deleted: false, ...context, canEdit: section.component === "form" ? desc.canCreate : desc.writable }, {}, pageObject);
  const edit = offers.find((o) => o.action.runs === "kernel.editField");
  const canEdit = Boolean(edit && !edit.disabled && desc.writable);
  async function saved(row: ListResponse["rows"][number], field: string, value: CellValue, version: number): Promise<MoveOutcome | null> {
    if (!canEdit || desc.readOnlyFields.includes(field)) return { problem: "Read-only", saves: [] };
    let answer: MoveOutcome | null = null;
    await session.run(async (client) => {
      if (desc.register) {
        const definition = desc.fields.find((f) => f.apiName === field)!;
        const out = await editParty({ write: (args) => client.action(api.objects.writeScoped, args) },
          { object: q.object as "account" | "contact", id: row.id, values: fieldPatch(q.object, definition, value) as Patch, idempotencyKey: crypto.randomUUID(), expectedVersion: version });
        const result = { problem: saveProblem(out), saves: out.status === "applied" ? out.saves : [], ...("version" in out ? { version: out.version } : {}) };
        return { result, stream: "stream" in out ? out.stream : undefined };
      }
      const out = await client.action(api.objects.writeScoped, { object: q.object, streamId: row.id, values: { [field]: value }, expectedVersion: version } as never) as SaveResult;
      return { result: { problem: saveProblem(out), saves: saveOf(out), version: out.version }, stream: undefined };
    }, ({ result, stream }) => {
      answer = result;
      if (stream && !(row as { stream?: string | null }).stream) setAdopted({ id: row.id, stream });
      setError(result.problem ?? "");
      setSaves((s) => ({ n: s.n + 1, saves: result.saves }));
      if (!result.problem) changed(result.saves);
    }, (cause) => {
      answer = { problem: getErrorMessage(cause), saves: [] };
      setError(getErrorMessage(cause));
      setSaves((s) => ({ n: s.n + 1, saves: [] }));
    });
    return answer;
  }
  const save = async (row: ListResponse["rows"][number], field: string, value: CellValue, version: number) => {
    const answer = await saved(row, field, value, version);
    return answer !== null && !answer.problem;
  };
  if (section.component === "form" && "fields" in q) {
    const initial = Object.fromEntries(Object.entries(q.defaults).map(([name, value]) => {
      if (!value || typeof value !== "object") return [name, value];
      const resolved = resolveQuery({ ...q, filter: [{ field: name, op: "eq", value }] }, record, pageFields);
      return [name, resolved.filter[0].value];
    })) as Record<string, CellValue>;
    return <DataForm team={team} query={q} desc={desc} initial={initial} buttons={offers.filter((o) => o.action.runs !== "kernel.editField").map((o) => ({ id: o.action.id, label: o.label, disabled: o.disabled || !desc.canCreate }))} onSaved={changed} onSubmit={async (client, values, id) => {
      const action = offers.find((o) => o.action.id === id);
      if (!action || action.disabled) throw new Error("This action is unavailable");
      let saved: BoardSaves["saves"] = [];
      if (action.action.runs === "kernel.logActivity") {
        if (!["note", "task", "call", "meeting"].includes(q.object)) throw new Error("Choose an activity object");
        const out = await client.action(api.activityTargets.logScoped, { object: q.object, values, targets: [{ object: pageObject, id: record.id }], idempotencyKey: crypto.randomUUID() } as never);
        const problem = saveProblem(out); if (problem) throw new Error(problem);
        saved = saveOf(out);
      } else saved = await createDataRecord(client, desc, values, crypto.randomUUID());
      return saved;
    }} />;
  }
  const chosen = "columns" in q ? desc.fields.filter((f) => !f.hidden && (q.columns.includes(f.apiName) || q.columns.includes(f.fieldId))) : [];
  if (section.component === "board" && "groupBy" in q) {
    const group = desc.fields.find((f) => (f.apiName === q.groupBy.field || f.fieldId === q.groupBy.field) && !f.hidden);
    if (!group) return <p role="alert">Grouping field unavailable</p>;
    return <>{error && <p role="alert">{error}</p>}<BoardView object={q.object as ListedObject} limit={q.limit} groupBy={group} team={team} filter={q.filter as never} sort={q.sort} watch={[]} onStale={() => setSaves((s) => ({ n: s.n + 1, saves: [] }))} cardFields={chosen} writable={canEdit && !desc.register && !desc.readOnlyFields.includes(group.apiName)} readOnly={desc.register ? "Can’t move cards here yet: this object has no compare-and-set edit path." : "Cards are read-only for you here."} hrefOf={(row) => recordHref(q.object, row.id)} onMove={(row, value) => saved(row, group.apiName, value, row.version)} saves={boardSaves} /></>;
  }
  const row = listed && (overlaid(listed.stream || !stream ? listed : { ...listed, stream }, hot?.[0]) ?? listed);
  if (!row) return <p>No matching record.</p>;
  return <div className="grid min-w-0 gap-2"><RecordLink object={q.object} id={row.id}>{row.title}</RecordLink>{error && <p role="alert">{error}</p>}{chosen.map((field) => <div key={`${row.id}:${field.fieldId}`} className="min-w-0 text-sm"><span className="text-muted-foreground">{field.label}</span>{field.type === "lookup" ? <LookupField field={field} value={row.values[field.fieldId] as CellValue} version={row.version} readOnly={!canEdit || desc.readOnlyFields.includes(field.apiName)} onSave={(value, version) => save(row, field.apiName, value, version)} /> : <InlineField team={team} field={field} value={row.values[field.fieldId] as CellValue} version={row.version} readOnly={!canEdit || desc.readOnlyFields.includes(field.apiName)} onSave={(value, version) => save(row, field.apiName, value, version)} />}</div>)}</div>;
}
