"use client";

/**
 * The Add screen: one box that works out what was typed or pasted (convex/lib/addEntry.ts), and under it, while the
 * box is empty, the workspace's ICPs to find more records from.
 */
import type { PickedRecord } from "../../records/lookup-field";
import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ChevronRight } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { readEntry } from "../../../../convex/lib/addEntry";
import { marketIsNarrow } from "../../../../convex/lib/addRecords";
import { emptySpec } from "../../../../convex/lib/icps";
import { industryLabel } from "../../../../modules/kernel/industries";
import type { IcpSpec } from "../../../../modules/kernel/icpSpec";
import { canSearch, mayTurnOnSearch, onPlan, WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { PEOPLE_ACCEPT } from "@/lib/sheet-accept";
import { ContactsHelp } from "@/components/records/contacts-help";
import { refusedByName } from "@/lib/spreadsheet-file";
import { useViewerSession } from "@/components/shell/viewer-session";
import { DialogClose } from "@/components/ui/dialog";
import { viewerToast } from "@/lib/viewer-toast";
import { LargerLists, PlanSearch, TurnOnSearch, WithoutKey } from "../turn-on-search";
import { CompanyEntry, type Buyers } from "./companies";
import type { Met } from "./met";
import { CANT_ADD, PeopleEntry } from "./people";
import { buyersPhrase, countryNames, oneOf } from "./phrases";
import { count, plural } from "@/lib/plural";
import { field, Foot, heading, pad, quiet, textLink } from "./shell";
import { missing, useMarketSizes } from "./use-market";

export type AddContext = NonNullable<FunctionReturnType<typeof api.addRecords.context>>;
/** `key`: the saved ICP it starts from. */
export type Search = { name: string; spec: IcpSpec; key?: string };
/** What was filled in under the box, by field. */
export type Details = Readonly<Record<string, string>>;
export type AddProps = {
  object: "account" | "contact";
  ctx: AddContext;
  /** What the workspace calls each kind of record, plural and lower case. */
  nouns: { account: string; contact: string };
  /** The caller may import files and lists. */
  importable: boolean;
  onText: (text: string) => void;
  details: Details;
  onDetails: (details: Details) => void;
  /** Hand a file to the importer; `review` opens it at its review step. */
  onImport: (file: File, review?: boolean) => void;
  /** A record was written: the page can reload. */
  onAdded?: () => void;
  /** The box's text was used: clear it and close. */
  picker?: boolean;
  onDone: (picked?: PickedRecord) => void;
  /** Go on to what the person said. False when the box has moved on to someone else. Absent where the dialog only picks a record. */
  onMet?: (met: Met) => boolean;
};

const COPY = {
  account: { one: "Company name or website", many: "Company name, website or a list", label: "Companies to add" },
  contact: { one: "Name, number, email or LinkedIn URL", many: "Name, number, email or a list", label: "People to add" },
};
const ROWS_MAX = 8;

/** The ICPs to search from. Accounts lead with the companies not yet in Canon, people with who is looked for. */
function Searches({ object, ctx, onSearch }: Pick<AddProps, "object" | "ctx"> & { onSearch: (search: Search) => void }) {
  const icps = ctx.icps.filter((icp) => icp.active !== false);
  const { sizes, loading } = useMarketSizes(object === "account" ? icps.map((icp) => icp.spec.market) : []);
  const market = (spec: IcpSpec) => oneOf(spec.market.industries.map(industryLabel), "") || oneOf(countryNames(spec.market.countries), "");
  const note = (spec: IcpSpec, i: number) => {
    if (!marketIsNarrow(spec.market)) return "Needs an industry, company size or location";
    if (object === "contact") return buyersPhrase(spec.persona);
    const fresh = loading ? null : missing(sizes[i]);
    return loading ? "Counting…" : fresh !== null ? `${plural(fresh, "company", "companies")} you don't have yet` : market(spec) || "Companies that fit";
  };
  const row = (key: string, name: string, detail: string, search: Search) => (
    <button key={key} type="button" onClick={() => onSearch(search)} className="flex min-h-15 w-full items-center justify-between gap-3 py-3 text-left">
      <span className="min-w-0"><span className="block truncate font-display text-base font-semibold">{name}</span><span className={`block ${quiet}`}>{detail}</span></span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
  return (
    <>
      <h3 className={heading}>{icps.length ? "Find more that fit an ICP" : "Find more"}</h3>
      <div className="divide-y divide-border border-y border-border">
        {icps.map((icp, i) => row(icp.key, icp.name, note(icp.spec, i), icp))}
        {row("any", icps.length ? "Another market" : "Describe a market", "Pick industries, sizes, places and buyers", { name: "Another market", spec: icps.length ? emptySpec() : ctx.start.spec })}
      </div>
      <DialogClose asChild><Link href="/dashboard/icps" className={textLink}>{icps.length ? "Manage ICPs" : "Set up your ICPs"}</Link></DialogClose>
    </>
  );
}

/** Letting Canon look for them: the searches it can run, how to turn that on, or what works without it. */
function FindMore({ object, ctx, importable, onSearch }: { object: AddProps["object"]; ctx: AddProps["ctx"]; importable: boolean; onSearch: (search: Search) => void }) {
  if (canSearch(ctx)) return !ctx.canChoose ? <p className={quiet}>{WHO_CAN_SEARCH}</p> : (
    <>
      <Searches object={object} ctx={ctx} onSearch={onSearch} />
      {onPlan(ctx) && <><h3 className={heading}>Runs on your ChatGPT plan</h3><PlanSearch />{ctx.mayTurnOn && <LargerLists />}</>}
    </>
  );
  if (ctx.canChoose && mayTurnOnSearch(ctx)) return <TurnOnSearch />;
  return (
    <>
      <p className={quiet} role="status">Search is off here, so Canon can&apos;t find new records for you. Type or paste them above{importable ? ", or choose an Excel or CSV file" : ""}. An admin can say whether search can be turned on.</p>
      <WithoutKey />
    </>
  );
}

export function AddBox({ text, onSearch, onDone, ...rest }: Omit<AddProps, "importable"> & { text: string; onSearch: (search: Search) => void }) {
  const { object, ctx, onText, onImport } = rest;
  const session = useViewerSession();
  const importable = Boolean(useQuery(api.csvImports.permissions, rest.picker ? "skip" : { object }));
  const files = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [buyers, setBuyers] = useState<Buyers>({ on: true, spec: null });
  const entry = useMemo(() => readEntry(text, object), [text, object]);
  const props: AddProps = { ...rest, importable, onDone };
  const copy = COPY[object];
  const lists = importable || (!rest.picker && ctx.canRun);
  const lines = text.split("\n").length;
  const take = (file: File | undefined) => {
    if (!file || !importable) return;
    const refusal = refusedByName(file, true);
    if (refusal) void viewerToast(session).error(refusal);
    else onImport(file);
  };
  const size = entry.kind === "companies" ? entry.accounts.length + entry.names.length : entry.kind === "people" ? entry.people.length : 0;

  return (
    <>
      <div className="px-5 pt-1"
        onDragOver={(e) => { if (importable && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setOver(true); } }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); setOver(false); take(e.dataTransfer.files[0]); }}>
        <textarea value={text} onChange={(e) => onText(e.target.value)} rows={Math.min(ROWS_MAX, lines)} data-add-box
          placeholder={over ? "Drop the file here" : lists ? copy.many : copy.one} aria-label={copy.label} autoCapitalize="none" autoCorrect="off" spellCheck={false}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
            e.preventDefault();
            e.currentTarget.closest("[data-add-screen]")?.querySelector<HTMLButtonElement>("[data-go]")?.click();
          }}
          className={`${field} block min-h-13 resize-none py-3 sm:min-h-11 sm:py-2.5 ${over ? "border-dashed border-primary" : ""}`} />
        <div className="flex min-h-11 items-center justify-between gap-3 text-sm text-muted-foreground sm:min-h-9">
          <span>{size > 1 ? (entry.kind === "people" ? plural(size, "person", "people") : plural(size, "company", "companies")) : lists && !text.trim() && "Paste as many as you like"}</span>
          {text.trim() ? <button type="button" onClick={() => onText("")} className={textLink}>Clear</button>
            : importable && <span className="flex items-center gap-4">
              {!rest.picker && <DialogClose asChild><Link href="/dashboard/imports" className={textLink}>Past imports</Link></DialogClose>}
              <button type="button" onClick={() => files.current?.click()} className={textLink}>Choose a file</button>
            </span>}
          <input ref={files} type="file" accept={PEOPLE_ACCEPT} aria-label="Spreadsheet or contacts file" className="hidden" onChange={(e) => { take(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
      </div>
      {rest.picker && entry.kind !== "empty" && (size !== 1 || ("unread" in entry && entry.unread.length > 0) || (object === "contact" && entry.kind !== "people")) ? (
        <p className={pad}>Enter one {object === "account" ? "company" : "person"} to select here.</p>
      ) : <>
        {!rest.picker && entry.kind === "empty" && (
          <div className={pad}>
            {object === "contact" && ctx.canAddPerson === false && <p className={`${quiet} mb-3`}>{CANT_ADD}</p>}
            {importable && <p className={`${quiet} mb-3`}>A file can be Excel or CSV. From Google Sheets, copy the cells and paste them above, or download the sheet as Excel.</p>}
            {importable && <ContactsHelp className="mb-3" />}
            {ctx.mayConnectCrm && <p className={`${quiet} mb-3`}>Use HubSpot or Salesforce now? <DialogClose asChild><Link href="/dashboard/integrations" className={textLink}>Connect it</Link></DialogClose> and Canon brings in what is there.</p>}
            {importable && <p className={`${quiet} mb-3`}>Leaving another CRM? <DialogClose asChild><Link href="/dashboard/integrations/move" className={textLink}>Bring in the files it exports</Link></DialogClose></p>}
            <FindMore object={object} ctx={ctx} importable={importable} onSearch={onSearch} />
          </div>
        )}
        {entry.kind === "companies" && <CompanyEntry {...props} entry={entry} buyers={buyers} setBuyers={setBuyers} />}
        {entry.kind === "people" && <PeopleEntry {...props} entry={entry} />}
        {entry.kind === "csv" && (
          <>
            <p className={`${pad} ${quiet}`}>{importable ? `A table with ${count(entry.rows)} ${entry.rows === 1 ? "row" : "rows"}. Next, match its columns to fields.` : "Ask an admin or manager to import a table."}</p>
            {importable && <Foot label="Match columns" onClick={() => onImport(new File([text.replace(/^\s*\n/, "")], "Pasted table.csv", { type: "text/csv" }))} />}
          </>
        )}
      </>}
    </>
  );
}
