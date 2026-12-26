"use client";
import { useState } from "react";
import { useQuery } from "convex/react";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { SelectField } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { OnlyThisComputer } from "@/components/only-this-computer";
import { getErrorMessage } from "@/lib/utils";

const AUDIENCE = { workspace: "Workspace members", public: "Anyone with the link" } as const;

export function ShareReport({ reportId }: { reportId: Id<"reports"> }) {
  const [open, setOpen] = useState(false);
  const [visibility, setVisibility] = useState<keyof typeof AUDIENCE>("workspace");
  const [made, setMade] = useState<{ viewId: Id<"reportViews">; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const { run, busy } = useViewerTask();
  const views = useQuery(api.reportViews.list, open ? { reportId } : "skip");
  const settings = useQuery(api.reportViews.settings, open ? {} : "skip");
  const fail = (cause: unknown) => void setError(getErrorMessage(cause));
  function publish(view?: NonNullable<typeof views>[number]) {
    setError("");
    void run(
      (client) => client.action(api.reportViews.create, view
        ? { reportId, viewId: view._id, visibility: view.visibility }
        : { reportId, visibility }),
      (result) => { if (!view) { setMade({ viewId: result.viewId, url: window.location.origin + result.path }); setCopied(false); } },
      fail,
    );
  }

  function revoke(viewId: Id<"reportViews">) {
    setError("");
    void run((client) => client.mutation(api.reportViews.revoke, { reportId, viewId }), () => { setMade((m) => (m?.viewId === viewId ? null : m)); }, fail);
  }
  function copy(url: string) {
    setError("");
    setCopied(false);
    void run((client) => client.step(() => navigator.clipboard.writeText(url)), () => { setCopied(true); }, () => { setError("Couldn't copy. Select the link and copy it by hand."); });
  }
  // Closing while a view is being published would lose its link, which is shown once.
  function change(next: boolean) {
    if (!next && busy) return;
    setOpen(next);
    if (!next) { setMade(null); setError(""); }
  }
  return <Dialog open={open} onOpenChange={change}>
    <DialogTrigger asChild><button type="button" className="border border-border px-2 py-1 text-xs font-medium hover:bg-muted">Share snapshot</button></DialogTrigger>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md [&>*]:min-w-0">
      <DialogHeader><DialogTitle>Share snapshot</DialogTitle><DialogDescription>Publish this report as it was last saved, with the numbers you can see now. Copy the link when it appears: it is shown once.</DialogDescription></DialogHeader>
      <div className="flex flex-wrap items-center gap-2">
        <SelectField aria-label="Who can open the link" className="min-w-0 flex-1" value={visibility} onValueChange={(v) => setVisibility(v as typeof visibility)} options={[
          { value: "workspace", label: AUDIENCE.workspace },
          ...(settings?.admin || settings?.publicSharing === "members" ? [{ value: "public", label: AUDIENCE.public }] : []),
        ]} />
        <Button size="sm" disabled={busy} onClick={() => publish()}>Publish view</Button>
      </div>
      {made && <div className="space-y-2">
        <OnlyThisComputer />
        <div className="flex gap-2">
          <input aria-label="Shared view link" className="min-w-0 flex-1 border border-input bg-background px-2 text-sm" readOnly value={made.url} onFocus={(e) => e.target.select()} />
          <Button size="sm" variant="outline" disabled={busy} onClick={() => copy(made.url)}>{copied ? "Copied" : "Copy link"}</Button>
        </div>
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!!views?.length && <ul aria-label="Shared views" className="divide-y divide-border border-y border-border text-sm">
        {views.map((v) => <li key={v._id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
          <span className="min-w-0 flex-1">{AUDIENCE[v.visibility]}<span className="block text-xs text-muted-foreground">Created {new Date(v._creationTime).toLocaleString()} · version {v.version}</span></span>
          {v.revokedAt !== undefined ? <span className="text-xs text-muted-foreground">Revoked</span> : <>
            <button type="button" disabled={busy} className="underline disabled:opacity-50" onClick={() => publish(v)}>Refresh</button>
            <button type="button" disabled={busy} className="underline disabled:opacity-50" onClick={() => revoke(v._id)}>Revoke</button>
          </>}
        </li>)}
      </ul>}
    </DialogContent>
  </Dialog>;
}

export function ReportSharingSettings() {
  const settings = useQuery(api.reportViews.settings);
  const { run } = useViewerTask();
  const [error, setError] = useState("");
  if (!settings?.admin) return null;
  return <section className="space-y-2 border border-border p-4"><h2 className="text-sm font-semibold">Public report views</h2><label className="text-sm">Who may publish or refresh public views? <SelectField aria-label="Who may share publicly" value={settings.publicSharing} onValueChange={v => { void run((client) => client.mutation(api.reportViews.setPolicy, { publicSharing: v as "admins" | "members" }), () => { setError(""); }, (cause) => { setError(getErrorMessage(cause)); }); }} options={[{ value: "admins", label: "Admins only" }, { value: "members", label: "All members" }]} /></label><p className="text-xs text-muted-foreground">Existing published snapshots remain accessible until revoked. Owners and admins manage their links.</p>{error && <p role="alert">{error}</p>}</section>;
}
