"use client";

import { useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { apiMethodName } from "../../../../convex/lib/objects/methods";
import type { ApiFieldType } from "../../../../convex/lib/apiSources/request";
import { toast } from "@/lib/toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { SelectField } from "@/components/ui/select";
import { useConfirm } from "@/components/ui/confirm-dialog";

type Listed = NonNullable<FunctionReturnType<typeof api.apiSources.list>>;
type Source = Listed["sources"][number];
type TestResult = FunctionReturnType<typeof api.apiSourceActions.test>;
type FieldDraft = { slug?: string; label: string; path: string; type: ApiFieldType };
type Draft = {
  id?: Id<"apiSources">;
  name: string;
  method: "GET" | "POST";
  url: string;
  body: string;
  headers: Array<{ name: string; value: string }>;
  authIn: "none" | "header" | "query";
  authName: string;
  secret: string;
  hint: string | null;
  fields: FieldDraft[];
};

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-40";
const input = "border border-border bg-background px-2 py-1 text-sm";
const TYPE_LABEL: Record<ApiFieldType, string> = { text: "Text", number: "Number", boolean: "Checkbox" };

const blank = (): Draft => ({
  name: "", method: "GET", url: "", body: "", headers: [], authIn: "header", authName: "Authorization", secret: "", hint: null,
  fields: [{ label: "", path: "", type: "text" }],
});

const draftOf = (s: Source): Draft => ({
  id: s.id, name: s.name, method: s.method, url: s.url, body: s.body ?? "", headers: s.headers.map((h) => ({ ...h })),
  authIn: s.auth?.in ?? "none", authName: s.auth?.name ?? "Authorization", secret: "", hint: s.auth?.hint ?? null,
  fields: s.fields.map(({ slug, label, path, type }) => ({ slug, label, path, type })),
});

const hostOf = (url: string) => {
  try {
    return new URL(url.replace(/\{\{[^}]*\}\}/g, "x")).host;
  } catch {
    return url;
  }
};

/** The scalar values in a reply, by path, for mapping one with a click. */
function leaves(json: unknown, path = "", out: Array<{ path: string; value: string | number | boolean }> = []) {
  if (out.length >= 60) return out;
  if (json === null || json === undefined) return out;
  if (typeof json === "string" || typeof json === "number" || typeof json === "boolean") {
    if (path) out.push({ path, value: json });
    return out;
  }
  if (Array.isArray(json)) json.slice(0, 3).forEach((x, i) => leaves(x, `${path}[${i}]`, out));
  else for (const [k, x] of Object.entries(json)) if (/^[A-Za-z0-9_-]+$/.test(k)) leaves(x, path ? `${path}.${k}` : k, out);
  return out;
}

const labelOf = (path: string) => {
  const last = path.split(/[.[\]]/).filter((x) => x && !/^\d+$/.test(x)).at(-1) ?? path;
  const words = last.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/**
 * Customization, Data model: the APIs that fill an object's fields (convex/apiSources.ts). Each source maps values of
 * a JSON reply onto custom fields, and is a method of the object (`api_<id>`): a record page's action bar, an agent's
 * canon_call or the record API runs it on one record. Admins only; the query answers null to anyone else.
 */
export function ApiSources({ object, plural }: { object: "account" | "contact"; plural: string }) {
  const data = useQuery(api.apiSources.list, { object });
  const setEnabled = useMutation(api.apiSources.setEnabled);
  const remove = useMutation(api.apiSources.remove);
  const [confirmDialog, ask] = useConfirm();
  const [draft, setDraft] = useState<Draft | null>(null);
  if (!data) return null;
  return (
    <section id="api-sources" className="mt-8 scroll-mt-4">
      {confirmDialog}
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h3 className="font-display text-lg font-semibold">Fields from an API</h3>
          <p className="max-w-prose text-sm text-muted-foreground">
            Canon calls an API for one record at a time and writes what it answers into fields of {plural.toLowerCase()}, with the request as each value&apos;s
            evidence. Each source is a method of {plural.toLowerCase()}: add “Refresh from …” to a record page&apos;s action bar, run it on rows you select in the
            list, from an automation rule, or let an agent or the record API call it. Refresh every record now or on a schedule below.
          </p>
        </div>
        {!draft && <button type="button" className={btn} onClick={() => setDraft(blank())}><Plus className="h-3 w-3" /> New API source</button>}
      </div>
      {draft && <Editor object={object} draft={draft} variables={data.variables} onChange={setDraft} onDone={() => setDraft(null)} />}
      {data.sources.length > 0 && (
        <table className="w-full border border-border text-sm">
          <thead className="bg-muted/50 text-left text-xs font-medium text-muted-foreground">
            <tr><th className="px-3 py-2">Source</th><th className="px-3 py-2">Fields</th><th className="px-3 py-2">Method</th><th className="px-3 py-2" /></tr>
          </thead>
          <tbody>
            {data.sources.map((s) => (
              <tr key={s.id} className={cn("border-t border-border align-top", !s.enabled && "text-muted-foreground")}>
                <td className="px-3 py-2">
                  <span className="font-medium">{s.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground">{s.method} {hostOf(s.url)}{s.enabled ? "" : " · off"}</span>
                  {s.enabled && <Refresh source={s} plural={plural} />}
                </td>
                <td className="px-3 py-2 text-xs">{s.fields.map((f) => f.label).join(", ")}</td>
                <td className="px-3 py-2 font-mono text-xs">{apiMethodName(s.id)}</td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap justify-end gap-1">
                    <button type="button" className={btn} onClick={() => setDraft(draftOf(s))}><Pencil className="h-3 w-3" /> Edit</button>
                    <button type="button" className={btn} onClick={() => void setEnabled({ id: s.id, enabled: !s.enabled }).catch((e) => toast.error(getErrorMessage(e)))}>
                      {s.enabled ? "Turn off" : "Turn on"}
                    </button>
                    <button
                      type="button" className={btn} aria-label={`Delete ${s.name}`}
                      onClick={() => void ask({ title: `Delete ${s.name}?`, description: "Its fields and the values it wrote stay. Nobody can run it again.", confirmLabel: "Delete", destructive: true })
                        .then(async (ok) => {
                          if (!ok) return;
                          try {
                            await remove({ id: s.id });
                            void toast.success("Deleted");
                          } catch (e) {
                            void toast.error(getErrorMessage(e));
                          }
                        })}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const SCHEDULES = [
  { value: "off", label: "Not on a schedule" },
  { value: "1", label: "Every day" },
  { value: "7", label: "Every week" },
  { value: "30", label: "Every 30 days" },
];

/** Refreshing every record a source covers: now, or on a schedule, and how the latest refresh went. */
function Refresh({ source: s, plural }: { source: Source; plural: string }) {
  const refreshAll = useMutation(api.apiSources.refreshAll);
  const setSchedule = useMutation(api.apiSources.setSchedule);
  const run = s.run;
  const counts = run ? [
    `${run.records} checked`, run.applied ? `${run.applied} updated` : null, run.skipped ? `${run.skipped} skipped (missing what the request needs)` : null,
    run.failed ? `${run.failed} failed` : null,
  ].filter(Boolean).join(", ") : "";
  return (
    <div className="mt-2 flex flex-col gap-1 text-xs">
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button" className={btn} disabled={run?.running}
          onClick={() => void refreshAll({ id: s.id }).then(() => toast.success(`Refreshing the ${plural.toLowerCase()} you see. Progress shows here.`)).catch((e) => toast.error(getErrorMessage(e)))}
        >
          <RefreshCw className={cn("h-3 w-3", run?.running && "animate-spin")} /> {run?.running ? "Refreshing…" : "Refresh all"}
        </button>
        <SelectField
          aria-label={`Schedule for ${s.name}`} value={s.refreshEveryDays === null ? "off" : String(s.refreshEveryDays)} options={SCHEDULES} className="w-44"
          onValueChange={(value) => void setSchedule({ id: s.id, everyDays: value === "off" ? null : Number(value) }).catch((e) => toast.error(getErrorMessage(e)))}
        />
      </div>
      {run && (
        <p role="status" className="text-muted-foreground">
          {run.running ? "Running" : run.scheduled ? "Last scheduled refresh" : "Last refresh"} {new Date(run.startedAt).toLocaleString()}: {counts || "starting"}.
          {run.error ? <span className="block text-destructive">{run.error}</span> : null}
        </p>
      )}
      {s.nextRefreshAt !== null && <p className="text-muted-foreground">Next {new Date(s.nextRefreshAt).toLocaleString()}, as the admin who set the schedule. At most 5,000 records a run.</p>}
    </div>
  );
}

function Editor({ object, draft: d, variables, onChange, onDone }: {
  object: "account" | "contact"; draft: Draft; variables: Listed["variables"]; onChange: (d: Draft) => void; onDone: () => void;
}) {
  const save = useAction(api.apiSources.save);
  const test = useAction(api.apiSourceActions.test);
  const [busy, setBusy] = useState(false);
  const [recordId, setRecordId] = useState("");
  const [result, setResult] = useState<TestResult | null>(null);
  const set = (patch: Partial<Draft>) => onChange({ ...d, ...patch });
  const setField = (i: number, patch: Partial<FieldDraft>) => set({ fields: d.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
  const spec = {
    method: d.method, url: d.url, ...(d.method === "POST" && d.body.trim() ? { body: d.body } : {}),
    headers: d.headers.filter((h) => h.name.trim() || h.value.trim()),
    ...(d.authIn !== "none" ? { auth: { in: d.authIn, name: d.authName } } : {}),
  };
  const fields = d.fields.filter((f) => f.label.trim() || f.path.trim());

  async function go<T>(fn: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      void toast.error(getErrorMessage(e));
      return null;
    } finally {
      setBusy(false);
    }
  }

  const tryIt = () => void go(() => test({
    object, ...(d.id ? { id: d.id } : {}), spec, ...(d.secret.trim() ? { secret: d.secret } : {}),
    fields: fields.map(({ slug: _s, ...f }) => f), ...(recordId.trim() ? { recordId: recordId.trim() } : {}),
  })).then((r) => r && setResult(r));

  const submit = () => void go(() => save({
    ...(d.id ? { id: d.id } : {}), object, name: d.name, ...spec, headers: spec.headers, body: spec.body,
    auth: d.authIn === "none" ? null : { in: d.authIn, name: d.authName, ...(d.secret.trim() ? { secret: d.secret } : {}) },
    fields,
  })).then((id) => {
    if (!id) return;
    void toast.success(d.id ? "Saved" : `Added ${d.name.trim()}`);
    onDone();
  });

  let parsed: unknown;
  if (result?.ok) {
    try {
      parsed = JSON.parse(result.reply);
    } catch {
      parsed = undefined;
    }
  }
  const mapped = new Set(d.fields.map((f) => f.path.trim()));
  const offered = parsed === undefined ? [] : leaves(parsed).filter((l) => !mapped.has(l.path));

  return (
    <form className="mb-4 grid gap-4 border border-border bg-card p-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <label className="grid gap-1 text-xs">
        Name
        <input aria-label="Source name" autoFocus required value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="Clearbit, our data warehouse, …" className={cn(input, "max-w-sm")} />
      </label>

      <fieldset className="grid gap-2">
        <legend className="mb-1 text-xs font-medium">Request</legend>
        <div className="flex flex-wrap gap-2">
          <SelectField aria-label="Method" value={d.method} onValueChange={(v) => set({ method: v as Draft["method"] })} options={[{ value: "GET", label: "GET" }, { value: "POST", label: "POST" }]} className="w-24" />
          <input aria-label="URL" required value={d.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://api.example.com/v1/companies?domain={{domain}}" className={cn(input, "min-w-0 flex-1 font-mono text-xs")} />
        </div>
        <p className="text-xs text-muted-foreground">
          Put a field of the record in the path, query or body with {"{{…}}"}:{" "}
          {variables.slice(0, 14).map((x) => (
            <button key={x.name} type="button" title={x.label} className="mr-1 font-mono underline decoration-dotted" onClick={() => set({ url: `${d.url}{{${x.name}}}` })}>{`{{${x.name}}}`}</button>
          ))}
        </p>
        {d.method === "POST" && (
          <textarea aria-label="Body" value={d.body} onChange={(e) => set({ body: e.target.value })} rows={4} placeholder={'{ "domain": "{{domain}}" }'} className={cn(input, "font-mono text-xs")} />
        )}
        {d.headers.map((h, i) => (
          <div key={i} className="flex gap-2">
            <input aria-label="Header name" value={h.name} onChange={(e) => set({ headers: d.headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} placeholder="Header" className={cn(input, "w-48 font-mono text-xs")} />
            <input aria-label="Header value" value={h.value} onChange={(e) => set({ headers: d.headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })} placeholder="Value" className={cn(input, "flex-1 font-mono text-xs")} />
            <button type="button" aria-label="Remove header" className={btn} onClick={() => set({ headers: d.headers.filter((_, j) => j !== i) })}><X className="h-3 w-3" /></button>
          </div>
        ))}
        <div><button type="button" className={btn} onClick={() => set({ headers: [...d.headers, { name: "", value: "" }] })}><Plus className="h-3 w-3" /> Header</button></div>
      </fieldset>

      <fieldset className="grid gap-2">
        <legend className="mb-1 text-xs font-medium">Authentication</legend>
        <div className="flex flex-wrap gap-2">
          <SelectField aria-label="Send the credential as" value={d.authIn} onValueChange={(v) => set({ authIn: v as Draft["authIn"] })}
            options={[{ value: "header", label: "Header" }, { value: "query", label: "Query parameter" }, { value: "none", label: "None" }]} className="w-40" />
          {d.authIn !== "none" && (
            <>
              <input aria-label="Credential name" value={d.authName} onChange={(e) => set({ authName: e.target.value })} placeholder={d.authIn === "header" ? "Authorization" : "api_key"} className={cn(input, "w-48 font-mono text-xs")} />
              <input aria-label="Credential" type="password" autoComplete="off" value={d.secret} onChange={(e) => set({ secret: e.target.value })}
                placeholder={d.hint !== null ? `Saved, ends in ${d.hint}. Type to replace` : d.authIn === "header" ? "Bearer sk_…" : "Key"} className={cn(input, "flex-1 font-mono text-xs")} />
            </>
          )}
        </div>
        {d.authIn !== "none" && <p className="text-xs text-muted-foreground">Stored encrypted, sent only to this URL&apos;s host, and never shown again or written into a value&apos;s evidence.</p>}
      </fieldset>

      <fieldset className="grid gap-2">
        <legend className="mb-1 text-xs font-medium">Fields</legend>
        <p className="text-xs text-muted-foreground">Each value of the reply you map becomes a field of the record. Write its path like data.company.employees or items[0].name, or try the request and pick one.</p>
        {d.fields.map((f, i) => (
          <div key={f.slug ?? `new-${i}`} className="flex flex-wrap gap-2">
            <input aria-label="Field name" value={f.label} onChange={(e) => setField(i, { label: e.target.value })} placeholder="Field name" className={cn(input, "w-48")} />
            <input aria-label="Path in the reply" value={f.path} onChange={(e) => setField(i, { path: e.target.value })} placeholder="data.employees" className={cn(input, "min-w-0 flex-1 font-mono text-xs")} />
            <SelectField aria-label="Field type" value={f.type} disabled={f.slug !== undefined} onValueChange={(v) => setField(i, { type: v as ApiFieldType })}
              options={(Object.keys(TYPE_LABEL) as ApiFieldType[]).map((t) => ({ value: t, label: TYPE_LABEL[t] }))} className="w-32" />
            <button type="button" aria-label="Remove field" className={btn} disabled={d.fields.length === 1} onClick={() => set({ fields: d.fields.filter((_, j) => j !== i) })}><X className="h-3 w-3" /></button>
          </div>
        ))}
        <div><button type="button" className={btn} onClick={() => set({ fields: [...d.fields, { label: "", path: "", type: "text" }] })}><Plus className="h-3 w-3" /> Field</button></div>
      </fieldset>

      <fieldset className="grid gap-2 border-t border-border pt-3">
        <legend className="sr-only">Try it</legend>
        <div className="flex flex-wrap items-center gap-2">
          <input aria-label="Record id to try" value={recordId} onChange={(e) => setRecordId(e.target.value)} placeholder="Record id (optional)" className={cn(input, "w-56 font-mono text-xs")} />
          <button type="button" className={btn} disabled={busy || !d.url.trim()} onClick={tryIt}>Try it</button>
          <span className="text-xs text-muted-foreground">Calls the API once for a record you see. Writes nothing.</span>
        </div>
        {result && (
          <div className="grid gap-2 text-xs" role="status">
            <p><span className="text-muted-foreground">{result.record.title} · </span><span className="font-mono">{result.request}</span>{result.ok ? ` → ${result.status}` : ""}</p>
            {!result.ok ? <p className="text-destructive">{result.error}</p> : (
              <>
                {result.values.length > 0 && (
                  <table className="w-full max-w-2xl border border-border">
                    <tbody>
                      {result.values.map((v, i) => (
                        <tr key={i} className="border-t border-border">
                          <td className="px-2 py-1">{v.label || <span className="text-muted-foreground">(unnamed)</span>}</td>
                          <td className="px-2 py-1 font-mono">{v.path}</td>
                          <td className="px-2 py-1">{v.value !== null ? String(v.value) : <span className="text-muted-foreground">{v.reason}</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {offered.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    <span className="text-muted-foreground">Map a value:</span>
                    {offered.slice(0, 30).map((l) => (
                      <button
                        key={l.path} type="button" className={cn(btn, "font-mono")} title={String(l.value)}
                        onClick={() => {
                          const field: FieldDraft = { label: labelOf(l.path), path: l.path, type: typeof l.value === "number" ? "number" : typeof l.value === "boolean" ? "boolean" : "text" };
                          const empty = d.fields.findIndex((f) => !f.label.trim() && !f.path.trim() && f.slug === undefined);
                          set({ fields: empty === -1 ? [...d.fields, field] : d.fields.map((f, j) => (j === empty ? field : f)) });
                        }}
                      >
                        {l.path}
                      </button>
                    ))}
                  </div>
                )}
                <pre className="max-h-64 overflow-auto bg-muted p-2 font-mono text-[11px]">{result.reply}</pre>
              </>
            )}
          </div>
        )}
      </fieldset>

      <div className="flex gap-1">
        <button type="submit" disabled={busy || !d.name.trim() || !d.url.trim()} className={btn}>{d.id ? "Save" : "Add source"}</button>
        <button type="button" onClick={onDone} className={btn}>Cancel</button>
      </div>
    </form>
  );
}
