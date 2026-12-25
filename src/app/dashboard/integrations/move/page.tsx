"use client";

import Link from "next/link";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ArrowLeft, ArrowRight, Check, CircleAlert, Loader2 } from "lucide-react";
import { ViewFrame } from "@/components/dashboard";
import { CsvImportDialog } from "@/components/records/csv-import";
import { LeftBehind } from "@/components/records/csv-left-behind";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { api } from "../../../../../convex/_generated/api";
import { MOVE_CRMS, moveKey, OTHER_CRM, type MoveCrm, type MoveFile } from "../../../../../convex/lib/objects/csvMove.ts";

type Saved = NonNullable<FunctionReturnType<typeof api.crmMoves.list>>[number];
/** CRMs Canon connects to by itself, by moveKey. */
const CONNECTS: Readonly<Record<string, string>> = { hubspot: "HubSpot", salesforce: "Salesforce" };

const sameSlot = (file: { object: string; kind?: string }, f: MoveFile) => file.object === f.object && file.kind === f.kind;

function MoveContent() {
  const router = useRouter();
  const from = useSearchParams().get("from")?.trim() ?? "";
  const moves = useQuery(api.crmMoves.list);
  const go = (name: string) => router.replace(`/dashboard/integrations/move${name ? `?from=${encodeURIComponent(name)}` : ""}`, { scroll: false });

  const key = moveKey(from);
  const known = MOVE_CRMS.find((c) => c.key === key);
  const saved = moves?.find((m) => m.source === key);
  const label = known?.label ?? saved?.label ?? from;
  const crm: MoveCrm | null = key ? known ?? { key, label, ...OTHER_CRM } : null;

  return (
    <ViewFrame
      title={crm ? `Move from ${label}` : "Move from another CRM"}
      description="Bring in the companies, people, deals and notes your old CRM exports, linked to each other the way they were."
      controls={
        crm ? <button type="button" onClick={() => go("")} className="eyebrow inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" /> Another CRM</button>
          : <Link href="/dashboard/integrations" className="eyebrow inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" /> Integrations</Link>
      }
    >
      {moves === undefined ? <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Loading…</p>
        : moves === null ? <p className="text-sm">Your role can&apos;t import files. Ask an admin of this workspace to do the move.</p>
          : crm ? <Files key={crm.key} crm={crm} saved={saved} />
            : <Choose moves={moves} onChoose={go} />}
    </ViewFrame>
  );
}

function Choose({ moves, onChoose }: { moves: readonly Saved[]; onChoose: (name: string) => void }) {
  const [name, setName] = useState("");
  const key = moveKey(name);
  const others = moves.filter((m) => !MOVE_CRMS.some((c) => c.key === m.source));
  const row = "flex min-h-12 w-full items-center justify-between gap-4 px-4 py-3 text-left text-sm transition-colors hover:bg-muted/50";
  return (
    <section aria-label="The CRM you are leaving" className="max-w-2xl">
      <h2 className="mb-3 text-sm font-medium">Which CRM are you leaving?</h2>
      <ul className="divide-y divide-border border border-border">
        {[...MOVE_CRMS.map((c) => ({ name: c.label, move: moves.find((m) => m.source === c.key) })), ...others.map((m) => ({ name: m.label, move: m }))].map((c) => (
          <li key={c.name}>
            <button type="button" className={row} onClick={() => onChoose(c.name)}>
              <span className="font-medium">{c.name}</span>
              <span className="flex items-center gap-3 text-xs text-muted-foreground">{c.move && "Started"}<ArrowRight className="size-4" aria-hidden /></span>
            </button>
          </li>
        ))}
        {Object.entries(CONNECTS).map(([provider, label]) => (
          <li key={provider}>
            <Link className={row} href={`/dashboard/integrations?selected=${provider}`}>
              <span className="font-medium">{label}</span>
              <span className="flex items-center gap-3 text-xs text-muted-foreground">Connects without files<ArrowRight className="size-4" aria-hidden /></span>
            </Link>
          </li>
        ))}
        <li>
          <form className="flex flex-wrap items-center gap-2 px-4 py-3" onSubmit={(e) => { e.preventDefault(); if (key && !CONNECTS[key]) onChoose(name.trim()); }}>
            <label htmlFor="other-crm" className="w-full text-sm font-medium sm:w-auto sm:flex-1">Another one</label>
            <Input id="other-crm" value={name} onChange={(e) => setName(e.target.value)} placeholder="Its name" maxLength={60} className="min-w-0 flex-1" />
            <button type="submit" disabled={!key || !!CONNECTS[key]} className="view-action">Continue</button>
            {CONNECTS[key] && <p role="status" className="w-full text-xs text-muted-foreground">Canon connects to {CONNECTS[key]} without files. Choose it above.</p>}
          </form>
        </li>
      </ul>
    </section>
  );
}

function Files({ crm, saved }: { crm: MoveCrm; saved?: Saved }) {
  const [open, setOpen] = useState<MoveFile | null>(null);
  const mayDeals = useQuery(api.csvImports.permissions, { object: "deal" }) !== null;
  const filesOf = (f: MoveFile) => {
    // The newest import of each file: one brought in again replaces what it did before.
    const names = new Set<string>();
    return (saved?.files ?? []).filter((x) => sameSlot(x, f) && !names.has(x.name) && names.add(x.name));
  };
  const isIn = (f: MoveFile) => filesOf(f).some((x) => x.status === "completed" && !x.undone);
  const running = (saved?.files ?? []).some((x) => x.status === "processing" || x.status === "pending");
  // The first file after the last one that is in: a file the CRM had nothing in is passed over.
  const last = crm.files.findLastIndex(isIn);
  const next = crm.files[last + 1];
  const finished = last >= 0;
  return (
    <div className="grid max-w-3xl gap-6">
      <div className="grid gap-1 text-sm">
        <p>{crm.before}</p>
        {crm.cannot && <p className="text-muted-foreground">{crm.cannot}</p>}
      </div>
      <section aria-label="Files to bring in">
        <h2 className="mb-1 text-sm font-medium">Bring these in, in this order</h2>
        <p className="mb-3 text-xs text-muted-foreground">People link to the companies before them, and deals and notes to both. Skip a file you don&apos;t have. Each one shows what every row will do before anything is saved.</p>
        <ol className="divide-y divide-border border border-border">
          {crm.files.map((f, i) => {
            const done = filesOf(f);
            return (
              <li key={`${f.object}${f.kind ?? ""}`} className="grid gap-2 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <span aria-hidden className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-full border text-xs", isIn(f) ? "border-primary text-primary" : "border-border text-muted-foreground")}>{isIn(f) ? <Check className="size-3.5" /> : i + 1}</span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-medium">{f.label}</h3>
                      <p className="text-xs text-muted-foreground">{f.where}</p>
                    </div>
                  </div>
                  {f.object === "deal" && !mayDeals ? <p className="text-xs text-muted-foreground">Your role can&apos;t import deals. Ask an admin to bring in this file.</p> : <button type="button" disabled={running} aria-label={`Choose the ${f.label} file`} onClick={() => setOpen(f)}
                    className={cn("view-action max-sm:min-h-11", f === next && !running && "view-action-primary")}>{done.length ? "Import again or add another" : "Choose file"}</button>}
                </div>
                {done.map((x) => <Imported key={x.jobId} file={x} />)}
              </li>
            );
          })}
        </ol>
        {finished && <p className="mt-3 text-xs text-muted-foreground">Brought in the wrong file? <Link href="/dashboard/imports" className="underline">Undo it in Past imports</Link>, newest first, then import the right one.</p>}
      </section>
      <section aria-label="After the files" className="grid gap-2 border border-border px-4 py-3 text-sm">
        <h2 className="font-medium">{finished ? "Start selling from here" : "When the files are in"}</h2>
        <p className="text-muted-foreground">Home puts the follow-ups that are due and your open deals in order, so you know who to call first.</p>
        <Link href="/dashboard/home" className={cn("view-action justify-self-start max-sm:min-h-11", finished && !next && "view-action-primary")}>See who to call first <ArrowRight className="size-3.5" aria-hidden /></Link>
      </section>
      {open && (
        <CsvImportDialog object={open.object} label={open.label.toLowerCase()} kind={open.kind} onClose={() => setOpen(null)}
          move={{ source: crm.key, label: crm.label, choices: saved?.choices ?? [], cents: crm.key === "close" }} />
      )}
    </div>
  );
}

function Imported({ file }: { file: Saved["files"][number] }) {
  const [open, setOpen] = useState(false);
  const job = useQuery(api.csvImports.job, { jobId: file.jobId });
  // The list knows when the import behind a job is gone; the job alone reads as still running.
  const { status } = file;
  return (
    <div className="grid gap-1 pl-9 text-xs">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 break-all font-medium">{file.name}</span>
        {status === "failed" ? <span className="inline-flex items-center gap-1 text-destructive"><CircleAlert className="size-3.5 self-center" aria-hidden /> Stopped{job?.done ? ` after ${job.done.toLocaleString("en-US")} rows` : ""}. {job?.error} Import it again to go on where it stopped, or split a large file in two.</span>
          : status === "processing" || status === "pending" ? <span role="status" className="text-muted-foreground">Importing{job?.total ? ` ${(job.done ?? 0).toLocaleString("en-US")} of ${job.total.toLocaleString("en-US")} rows` : ""}…</span>
            : <span className="text-muted-foreground">{file.undone ? "Taken back. Import it again if you need it" : file.detail}</span>}
      </p>
      {!file.undone && !!job?.failures.length && <button type="button" aria-expanded={open} className="justify-self-start underline max-sm:min-h-8" onClick={() => setOpen(!open)}>{open ? "Hide" : "See"} what was left out</button>}
      {open && <LeftBehind jobId={file.jobId} />}
    </div>
  );
}

export default function MovePage() {
  return <Suspense><MoveContent /></Suspense>;
}
