"use client";
import { useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { SelectField } from "@/components/ui/select";
import { getErrorMessage } from "@/lib/utils";

export function ShareReport({ reportId }: { reportId: Id<"reports"> }) {
  const [open, setOpen] = useState(false);
  const [visibility, setVisibility] = useState<"workspace" | "public">("workspace");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const views = useQuery(api.reportViews.list, open ? { reportId } : "skip");
  const settings = useQuery(api.reportViews.settings, open ? {} : "skip");
  const create = useAction(api.reportViews.create), revoke = useMutation(api.reportViews.revoke);
  const perform = async (f: () => Promise<unknown>) => { setBusy(true); setError(""); try { await f(); } catch (e) { setError(getErrorMessage(e)); } finally { setBusy(false); } };
  return <div className="relative">
    <button type="button" className="border border-border px-2 py-1 text-xs" onClick={() => setOpen(!open)}>Share snapshot</button>
    {open && <section className="absolute right-0 top-full z-30 mt-1 w-80 space-y-3 border border-border bg-popover p-4 text-xs shadow-lg">
      <h2 className="font-semibold">Shared views</h2><p>Publish the saved report as a snapshot. Copy the link now; it is shown once.</p>
      <SelectField aria-label="View visibility" value={visibility} onValueChange={v => setVisibility(v as typeof visibility)} options={[
        { value: "workspace", label: "Workspace members" },
        ...(settings?.admin || settings?.publicSharing === "members" ? [{ value: "public", label: "Anyone with the link" }] : []),
      ]} />
      <button disabled={busy} className="border px-2 py-1" onClick={() => void perform(async () => { const r = await create({ reportId, visibility }); setUrl(window.location.origin + r.path); })}>Publish view</button>
      {url && <input aria-label="Shared view link" className="w-full border bg-background p-2" readOnly value={url} onFocus={e => e.target.select()} />}
      {views?.map(v => <div key={v._id} className="flex flex-wrap items-center gap-2 border-t pt-2"><span>{v.visibility} · v{v.version}{v.revokedAt !== undefined ? " · Revoked" : ""}</span>{v.revokedAt === undefined && <><button disabled={busy} className="underline" onClick={() => void perform(() => create({ reportId, viewId: v._id, visibility: v.visibility }))}>Refresh</button><button disabled={busy} className="underline" onClick={() => void perform(() => revoke({ reportId, viewId: v._id }))}>Revoke</button></>}</div>)}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>}
  </div>;
}

export function ReportSharingSettings() {
  const settings = useQuery(api.reportViews.settings);
  const set = useMutation(api.reportViews.setPolicy);
  const [error, setError] = useState("");
  if (!settings?.admin) return null;
  return <section className="space-y-2 border border-border p-4"><h2 className="text-sm font-semibold">Public report views</h2><label className="text-sm">Who may publish or refresh public views? <SelectField aria-label="Who may share publicly" value={settings.publicSharing} onValueChange={v => { void set({ publicSharing: v as "admins" | "members" }).catch(e => setError(getErrorMessage(e))); }} options={[{ value: "admins", label: "Admins only" }, { value: "members", label: "All members" }]} /></label><p className="text-xs text-muted-foreground">Existing published snapshots remain accessible until revoked. Owners and admins manage their links.</p>{error && <p role="alert">{error}</p>}</section>;
}
