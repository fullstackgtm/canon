"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { applyCsvStages, chooseCsvFile } from "./csv-operations";
import { openSpreadsheet, tableOf, type SheetChoice, type SheetTable, type Spreadsheet } from "@/lib/spreadsheet-file";
import { contactsCsv, KEPT_COLUMNS, readContacts, type Contact, type ContactsFile, type HeldPerson } from "@/lib/contacts-file";
import { SheetReading, TabChoice } from "./sheet-choices";
import { ContactsHelp } from "./contacts-help";
import { ContactsPick, pickedOf } from "./contacts-pick";

import Link from "next/link";
import { Fragment, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { Check, CircleAlert, FileText } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { SelectField } from "@/components/ui/select";
import { isArchivedDealWarning, JOINED, nameOrPerson, type ValueMap } from "../../../convex/lib/objects/csvImport.ts";
import { FIND_BUYERS_HREF, useBuyerSearch } from "@/components/icps/find-buyers";
import { WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { useObjectLabels } from "./object-labels";
import { columnKey, fieldTypeName, MadeFieldLinks, useMadeColumns, NewFieldEditor, newColumns, proposed, UnknownColumns, type KeptColumn, type KeptColumns, type MadeFields } from "./csv-new-fields";
import { customColumnsHref } from "./list-links";
import { announceRecordsSaved } from "./record-context";
import { DropZone, Steps } from "./csv-drop-zone";
import { LeftBehind } from "./csv-left-behind";
import { ImportResult } from "./import-undo";
import { CsvFormats, type CsvFormatChoice } from "./csv-formats";

const btn = "inline-flex items-center justify-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const n = (x: number) => x.toLocaleString("en-US");

type Preview = FunctionReturnType<typeof api.csvImports.preview>;
/** What a preview was asked for, and so what its import runs with. */
type Request = Omit<FunctionArgs<typeof api.csvImports.preview>, "storageId" | "mapping" | "valueMap" | "stageMap" | "newFields" | "formats"> & { formats?: CsvFormatChoice[]; mapping: (string | null)[]; valueMap: { field: string; from: string; to: string }[]; newFields: { column: number; label: string; type: KeptColumn["type"] }[] };

const MATCH_RULES: Record<string, string> = {
  account: "Companies match by domain.",
  contact: "People match by email, then by LinkedIn profile. A Companies column (separated by ;) links a person to several companies, the first primary.",
  deal: "Deals match by name and company. A Contacts column (email:role, separated by ;) puts people on the deal; an Owner column (a member's email or name) sets who owns it. Amounts read as written: 48000, $48,000 or 48k (k, m and b).",
  activity: "Each row lands on the timelines of the company (domain or name), person (email) and deal (name or id) it names, with its own Date and Owner (member email or name).",
};
const RECORD_RULE = "Each row adds a record. Importing the same file again changes nothing.";
/** The columns an import of the object asks the file to map. A deal's close date and stage can come from the wizard instead. */
const REQUIRED: Record<string, readonly string[]> = { account: ["name"], contact: ["fullName"], deal: ["name", "amount"] };
/** The order one spreadsheet's imports run in: people link to the companies before them, and deals to both. */
const ORDER = ["account", "contact", "deal"];
/** How far ahead a new deal closes when the file has no close date and nobody picks one. */
const CLOSE_DAYS = 90;
/** The steps of an address book: its columns are Canon's to match, and who comes in is the person's to say. */
/** Who was left out because their address is someone else's in Canon, the first few by name. */
const notSure = (people: ReadonlyArray<{ name: string; as: string }>) =>
  `Left out, because Canon has their email under another name: ${people.slice(0, 5).map((p) => `${p.name} (${p.as})`).join(", ")}${people.length > 5 ? ` and ${n(people.length - 5)} more` : ""}.`;
const PEOPLE_STEPS = ["Upload", "Pick people", "Review", "Import"] as const;
/** Addresses one lookup takes (addRecords.lookup). */
const LOOKUP = 1000;
/** What a deal row whose Owner names no member does: the importer owns it, the owner is added first, or it is skipped. */
type UnknownOwners = "mine" | "add" | "skip";

/** A file of the shape an import reads, to start from: its header and one row. */
const SAMPLES: Record<string, string> = {
  account: "Name,Domain,Industry,Employees\nAcme,acme.com,Software,120\n",
  contact: "Full name,Email,Title,Company\nJane Doe,jane@acme.com,VP Sales,acme.com\n",
  deal: "Deal name,Amount,Close date,Stage,Company,Owner,Contacts\nAcme expansion,25000,2026-12-15,Qualification,acme.com,rep@yourcompany.com,jane@acme.com:champion\n",
};
const sampleHref = (object: string) => `data:text/csv;charset=utf-8,${encodeURIComponent(SAMPLES[object] ?? "")}`;

/** The review step's choice that adds an unknown stage to the pipeline rather than mapping it to one. */
const ADD_STAGE = "__add_stage__";
/** A Field choice that keeps the column as a new field on a record: `new:account`. */
const NEW_FIELD = "new:";
/** The choice that leaves a value out: a blank field, or no deal for a stage. */
const LEAVE_OUT = "__leave_out__";
const choiceKey = (field: string, value: string) => `${field}\u0000${value.toLowerCase()}`;

/**
 * A file to start from. `review` opens it at the review step, for one whose columns Canon wrote and that may name new
 * companies. `table`: the file as an import before this one read it, its tab and header row chosen, with
 * the answers given there that hold for this import too: how a column is written, and what a cell in words becomes.
 */
export type CsvStart = { file: File; review?: boolean; table?: SheetTable; formats?: CsvFormatChoice[]; valueMap?: ValueMap };

/** The CRM a file was exported from (convex/lib/objects/csvMove.ts), and the answers its earlier files gave. */
export type CsvMove = { source: string; label: string; choices: ValueMap; cents?: boolean };

type DialogProps = { object: string; label: string; kind?: string; start?: CsvStart; move?: CsvMove; onStarted?: () => void; onClose: () => void };

/**
 * The import itself, from the file step, or from a file already chosen. `onStarted` runs when the rows start importing.
 * A file that also lists people or deals goes on to those, one import after the other, without choosing it again.
 */
export function CsvImportDialog({ object, label, start, ...rest }: DialogProps) {
  const [now, setNow] = useState<{ object: string; label: string; start?: CsvStart; done: string[] }>({ object, label, start, done: [] });
  // A column is asked about once: what it was kept as, and that it was passed over, hold for every import of the file.
  const [kept, setKept] = useState<KeptColumns>({});
  const [made, setMade] = useState<MadeFields>([]);
  return <CsvImportOf key={now.object} {...rest} {...now} kept={kept} onKeep={setKept} made={made} onMade={(next) => setMade((cur) => [...cur.filter((m) => m.object !== next.object), next])}
    onGo={(next) => setNow({ ...next, done: next.imported ? [...now.done, now.object] : now.done })} />;
}

function CsvImportOf({ object, label, kind, start, move, done: imported, kept: keptColumns, onKeep, made, onMade, onStarted, onClose, onGo }: DialogProps & {
  kept: KeptColumns;
  onKeep: (next: KeptColumns) => void;
  made: MadeFields;
  onMade: (next: MadeFields[number]) => void;
  /** The objects this file has already brought in. */
  done: string[];
  onGo: (next: { object: string; label: string; start: CsvStart; imported: boolean }) => void;
}) {
  const permissions = useQuery(api.csvImports.permissions, { object });
  const session = useViewerSession();
  const router = useRouter();
  const search = useBuyerSearch();
  const names = useObjectLabels();
  const plural = (o: string) => (names(o)?.pluralLabel ?? o).toLowerCase();
  // Once started, the dialog follows the import to its end and says what it did.
  const [jobId, setJobId] = useState<Id<"backgroundJobs"> | null>(null);
  const [file, setFile] = useState<{ name: string; storageId: Id<"_storage"> } | null>(null);
  // The file as it was read, and the workbook whose tab is still to be chosen.
  const [table, setTable] = useState<SheetTable | null>(start?.table ?? null);
  const [asking, setAsking] = useState<Spreadsheet | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  /** An address book, and who in it was picked, by place. Only they go into the file the import reads. */
  const [book, setBook] = useState<{ file: File; read: ContactsFile } | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  /** Those picked whose address Canon has under another name. They stay out of the file. */
  const [unsure, setUnsure] = useState<Array<{ name: string; as: string }>>([]);
  const job = useQuery(api.csvImports.job, jobId && file ? { jobId, storageId: file.storageId } : "skip");
  const [result, setResult] = useState<Preview | null>(null);
  // The first values of each column, read from the file here, so a mapping can be checked against what it holds.
  const [samples, setSamples] = useState<string[][]>([]);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  // The fields there were when the file was read: a review's own list also holds the ones the import would make.
  const [fields, setFields] = useState<Preview["fields"]>([]);
  // A corrected copy of the file keeps the choices made for the columns it still has.
  const kept = useRef<Map<string, string | null>>(new Map());
  // Read another way, the file keeps them by column: which row names a column doesn't move it. `found` is what no one chose.
  const chosen = useRef<Map<number, string | null>>(new Map());
  const found = useRef<(string | null)[]>([]);
  const [createCompanies, setCreateCompanies] = useState(start?.review === true);
  const [restoreArchived, setRestoreArchived] = useState(false);
  const [allowUntargeted, setAllowUntargeted] = useState(false);
  const [ownerChoice, setUnknownOwners] = useState<UnknownOwners>("mine");
  const unknownOwners = ownerChoice === "add" && !permissions?.canAddMembers ? "mine" : ownerChoice;
  const skipUnknownOwners = unknownOwners === "skip";
  const [busy, setBusy] = useState(start !== undefined);
  /** Mapping and review are separate steps once a file is read; a started import is the last step. */
  const [step, setStep] = useState<"map" | "review">("map");
  const at = jobId ? 4 : !file || !result ? 1 : step === "map" ? 2 : 3;
  // Cells that are no option of their picklist, or a stage no pipeline has: the review step maps each (valueMap), or adds the stage.
  const pipelines = useQuery(api.pipelines.list, object === "deal" ? {} : "skip");
  const [valueMap, setValueMap] = useState<ValueMap>(move?.choices ?? start?.valueMap ?? []);
  const members = useQuery(api.users.list, move ? {} : "skip");
  const [cents, setCents] = useState(false);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [formats, setFormats] = useState<CsvFormatChoice[]>(start?.formats ?? []);
  // The pipeline new stages go into: the default one, as a deal with no Pipeline cell imports into it.
  const target = pipelines?.find((p) => p.isDefault) ?? pipelines?.[0];
  const stageOptions = (target?.stages ?? []).filter((st) => st.active).map((st) => ({ value: st.label, label: st.label }));
  const has = (field: string) => mapping.includes(field);
  // A list of prospects rarely has a close date or a stage. New deals need both, so the wizard offers them.
  const [closeDate, setCloseDate] = useState<string | null>(null);
  const [firstStage, setFirstStage] = useState<string | null>(null);
  const [soon] = useState(() => new Date(Date.now() + CLOSE_DAYS * 86_400_000).toISOString().slice(0, 10));
  const defaults = {
    closeDate: closeDate ?? (has("closeDate") && !move ? "" : soon),
    stage: firstStage ?? (has("stage") && !move ? "" : target?.stages.find((st) => st.active)?.value ?? ""),
  };
  const missing = (REQUIRED[object] ?? []).filter((f) => !has(f) && !(object === "deal" && f === "name" && has("company")) && !(f === "fullName" && (has("firstName") || has("lastName")))).map((f) => result?.fields.find((x) => x.apiName === f)?.label ?? f);
  // The first rows as the mapping reads them: one column per mapped field.
  const newFields = newColumns(keptColumns, result?.header ?? [], mapping, object);
  const mapped = mapping.flatMap((m, i) => {
    const label = m ? fields.find((f) => f.apiName === m)?.label ?? m : newFields.find((f) => f.column === i)?.label;
    return label ? [{ i, label }] : [];
  });
  // A bare Name can be the deal's or its person's. The matching step says which it was read as, and changes it.
  const eitherName = object === "deal" && !move && has("company") ? nameOrPerson(result?.header ?? [])[0] : undefined;
  const readAs = eitherName === undefined ? null : mapping[eitherName] === "contactName" && !has("name") ? "person" : mapping[eitherName] === "name" && !has("contactName") ? "deal" : null;
  const isActivity = object === "activity";
  const takesPeople = !move && ORDER.includes(object);
  const companyMapped = !isActivity && (has("company") || has("companies"));
  // What else the file holds: imports to run before this one, and the one to go on to.
  // A file closed halfway and chosen again goes on where it was: what came in then counts.
  const earlier = result?.cameIn ?? [];
  const cameIn = ORDER.filter((o) => imported.includes(o) || earlier.includes(o));
  // A later object that came in before this one is offered again: its links to these records are still to be made.
  const linked = (o: string) => imported.includes(o) || (earlier.includes(o) && (ORDER.indexOf(o) <= ORDER.indexOf(object) || (earlier.includes(object) && earlier.lastIndexOf(o) > earlier.indexOf(object))));
  const also = (result?.also ?? []).filter((o) => !linked(o.object));
  const before = also.filter((o) => ORDER.indexOf(o.object) < ORDER.indexOf(object))[0];
  const after = also.filter((o) => ORDER.indexOf(o.object) > ORDER.indexOf(object))[0];
  // The records a column can be kept on: this import's, and those the file goes on to.
  const homes = [object, ...also.filter((o) => ORDER.indexOf(o.object) > ORDER.indexOf(object)).map((o) => o.object)];
  const keptOf = (i: number) => (result ? keptColumns[columnKey(result.header, i)] : undefined);
  const keep = (columns: Array<[number, KeptColumn | null]>) => {
    if (!result) return;
    const next = { ...keptColumns };
    for (const [i, k] of columns) {
      if (k) next[columnKey(result.header, i)] = k;
      else delete next[columnKey(result.header, i)];
    }
    onKeep(next);
    // What a kept column's values were matched to was for the type it had.
    setValueMap((map) => map.filter((m) => !result.kept.includes(m.field)));
  };
  const unknown = imported.length ? [] : (result?.columns ?? []).filter((c) => c.unknown && mapping[c.column] === null && !keptOf(c.column));
  const unnamed = newFields.some((f) => !f.label.trim());
  const keptFor = (o: string) => (result?.columns ?? []).filter((c) => mapping[c.column] === null && (keptOf(c.column)?.object ?? (c.unknown ? c.object : null)) === o).map((c) => c.column);
  const columnNames = (columns: readonly number[]) => columns.map((i) => result?.header[i] || `Column ${i + 1}`).join(", ");

  const options = { object, createCompanies, allowUntargeted, skipUnknownOwners, restoreArchived, ...(kind ? { kind } : {}), ...(object === "deal" ? { defaults } : {}), ...(move ? { source: move.source } : {}), ...(cents ? { cents } : {}) };
  const request: Request = { ...options, mapping, valueMap: [...valueMap], newFields, ...(formats.length ? { formats } : {}) };
  const [reviewed, setReviewed] = useState<Request | null>(null);
  const stale = JSON.stringify(request) !== JSON.stringify(reviewed);
  function failed(cause: unknown): undefined {
    setBusy(false);
    void viewerToast(session).error(getErrorMessage(cause));
  }
  function showPreview(next: Preview, asked: Request) {
    setBusy(false);
    // While a deploy is under way the server can still be the one before these.
    setResult({ ...next, formats: next.formats ?? [], notes: next.notes ?? [], cameIn: next.cameIn ?? [] });
    setReviewed(asked);
  }
  /** A file that can't be read says why in the dialog, where it stays until another is chosen. */
  const refused = (cause: unknown): undefined => {
    setBusy(false);
    setRefusal(getErrorMessage(cause));
  };
  const read = (sheet: SheetTable, next: "map" | "review" = "map") => {
    // The import before this one read the same columns. Another tab or header row has its own.
    const written = sheet === start?.table ? formats : [];
    const asked = { ...options, valueMap: [...valueMap], ...(book ? { createCompanies: true } : {}), ...(written.length ? { formats: written } : {}) };
    return chooseCsvFile(session, sheet.file, asked, ({ file, preview, samples, newFields: asNew }) => {
      setTable(sheet);
      setAsking(null);
      setSamples(samples);
      setFile(file);
      setFields(preview.fields);
      setFormats(written);
      showPreview(preview, { ...asked, mapping: [...preview.mapping], newFields: asNew });
      if (asNew.length) onKeep(Object.fromEntries(asNew.map(({ column, label, type }) => [columnKey(preview.header, column), { object, label, type }])));
      const known = new Set(preview.header.flatMap((h) => kept.current.get(h) ?? []));
      setStep(next);
      const again = table?.sheet === sheet.sheet;
      if (again && result?.header.join("\0") === preview.header.join("\0")) return;
      if (!again) chosen.current.clear();
      const taken = new Set(chosen.current.values());
      found.current = preview.header.map((h, i) => (kept.current.has(h) ? kept.current.get(h)! : known.has(preview.mapping[i] ?? "") ? null : preview.mapping[i]));
      setMapping(found.current.map((m, i) => (chosen.current.has(i) ? chosen.current.get(i)! : m && taken.has(m) && !JOINED.has(m) ? null : m)));
    }, refused, book && permissions?.canCreateFields ? ({ header, mapping, columns }) => header.flatMap((name, column) => (KEPT_COLUMNS.includes(name) && !mapping[column] ? [{ column, label: columns.find((c) => c.column === column)?.labels.contact ?? name, type: "text" as const }] : [])) : undefined);
  };
  const take = (sheet: Spreadsheet, choice: SheetChoice, next?: "map" | "review"): undefined => {
    let table: SheetTable;
    try { table = tableOf(sheet, choice); } catch (cause) { return refused(cause); }
    setBusy(true);
    setRefusal(null);
    void read(table, next);
  };
  const choose = (chosen: File, next?: "map" | "review") => {
    if (!session.isActive()) return;
    setBusy(true);
    setRefusal(null);
    void session.run((client) => client.step(async () => {
      const people = takesPeople ? await readContacts(chosen) : null;
      return people ?? await openSpreadsheet(chosen);
    }), (sheet) => {
      if ("contacts" in sheet) {
        // An address book holds people, whichever import it was dropped on.
        if (object !== "contact") {
          onGo({ object: "contact", label: plural("contact"), start: { file: chosen }, imported: false });
          return;
        }
        setBusy(false);
        setBook({ file: chosen, read: sheet });
        setPicked(new Set());
        return;
      }
      if (sheet.tabs.length === 1) return take(sheet, { tab: 0 }, next);
      setBusy(false);
      setAsking(sheet);
    }, refused);
  };
  /** On to the review with who was picked. Only their addresses are looked up, to find each by the one Canon has. */
  const reviewPicked = (people: Contact[]) => {
    if (!book || !session.isActive()) return;
    setBusy(true);
    setRefusal(null);
    const addresses = [...new Set(people.flatMap((p) => p.emails))];
    void session.run(async (client) => {
      const held: HeldPerson[] = [];
      for (let i = 0; i < addresses.length; i += LOOKUP) held.push(...(await client.action(api.addRecords.lookup, { domains: [], names: [], emails: addresses.slice(i, i + LOOKUP), linkedinUrls: [] })).people);
      const made = contactsCsv(people, held);
      if (!made.people) throw new Error(`${notSure(made.unsure)} Pick someone else, or change them in Canon.`);
      const file = new File([made.csv], `${book.file.name}, ${made.people} picked`, { type: "text/csv" });
      return { sheet: await client.step(() => openSpreadsheet(file)), unsure: made.unsure };
    }, ({ sheet, unsure }) => {
      setUnsure(unsure);
      setCreateCompanies(true);
      void read(tableOf(sheet, { tab: 0 }), "review");
    }, refused);
  };
  /** Read the same file another way. Its columns keep the choices made for them. */
  const reread = (choice: SheetChoice) => {
    if (!table || !session.isActive()) return;
    mapping.forEach((m, i) => { if (m === found.current[i]) chosen.current.delete(i); else chosen.current.set(i, m); });
    take(table.sheet, choice);
  };
  // The file this opened with is read once, on opening.
  const opened = useRef(false);
  useEffect(() => {
    if (!start || opened.current) return;
    opened.current = true;
    if (start.table) void read(start.table);
    else choose(start.file, start.review ? "review" : "map");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => {
    if (job?.status === "completed") announceRecordsSaved(session, []);
    discard();
    onClose();
  };

  const [question, confirm] = useConfirm();
  // Each step replaces the one before it, and whatever had focus in it. A question answered gives it back.
  const title = useRef<HTMLHeadingElement>(null);
  const asked = question !== null;
  useEffect(() => { if (document.activeElement === document.body) title.current?.focus(); }, [at, asked]);

  /** Escape, the cross, Cancel or a click beside the dialog: nothing chosen is lost, and nothing of the file left out, without a question. */
  const leave = async () => {
    const running = jobId !== null && job?.status !== "completed" && job?.status !== "failed";
    const unsaved = jobId === null && (file !== null || picked.size > 0 || imported.length > 0);
    const rest = [...(unsaved && !cameIn.includes(object) ? [label] : []), ...also.filter((o) => (unsaved || ORDER.indexOf(o.object) > ORDER.indexOf(object)) && !cameIn.includes(o.object)).map((o) => plural(o.object))];
    if ((unsaved || rest.length > 0) && !(await confirm({
      title: "Stop importing this file?",
      description: [
        running && `The ${label} go on coming in.`,
        rest.length > 0 && `Its ${new Intl.ListFormat("en-GB").format(rest)} haven't come in yet. To bring them in later, import the same file again.`,
        unsaved && "What you chose here is lost.",
      ].filter(Boolean).join(" "),
      confirmLabel: "Stop importing", cancelLabel: "Keep going", destructive: true,
    }))) return;
    close();
  };

  /** On to another import of this file. */
  const go = (next: string, held = jobId !== null) => {
    if (!table) return;
    if (job?.status === "completed") announceRecordsSaved(session, []);
    onGo({ object: next, label: plural(next), start: { file: table.sheet.file, table, formats, valueMap: valueMap.filter((v) => v.field === "lastContactedOn") }, imported: held });
  };

  /** Picked people nobody imports don't stay on the server. */
  const discard = () => {
    if (book && file && !jobId) void session.run((client) => client.mutation(api.csvImports.discardUpload, { storageId: file.storageId }), () => undefined, () => undefined);
  };

  /** Back to the drop zone to pick another file, or a corrected copy of this one: the choices made so far stay. */
  const replace = () => {
    // Only what someone chose: another file's columns are matched for what they are there.
    result?.header.forEach((h, i) => { if (mapping[i] !== found.current[i]) kept.current.set(h, mapping[i]); });
    if (book) { discard(); onKeep({}); }
    setBook(null);
    setFile(null);
    setTable(null);
    setRefusal(null);
    setResult(null);
    setSamples([]);
    setMapping([]);
    setStep("map");
    setChoices({});
    setFormats([]);
  };

  /** Back to who is picked, with the same people ticked. */
  const repick = () => {
    discard();
    setFile(null);
    setTable(null);
    setResult(null);
    setStep("map");
  };

  const check = (asked: Request, then?: () => void) => {
    if (!file || !session.isActive()) return;
    setBusy(true);
    return session.run((client) => client.action(api.csvImports.preview, { ...asked, storageId: file.storageId }), (next) => {
      showPreview(next, asked);
      then?.();
    }, failed);
  };
  const review = (retry = false) => {
    if (!retry && !stale) { setStep("review"); return; }
    return check(request, () => {
      if (retry) setJobId(null);
      setStep("review");
    });
  };

  const applyChoices = () => {
    if (!file || !result || !session.isActive()) return;
    let pipeline: FunctionArgs<typeof api.pipelines.save> | null = null;
    const chosen = [...result.unknownValues, ...ownersHere].flatMap(({ field, value }) => {
      const to = choices[choiceKey(field, value)];
      return to ? [{ field, from: value, to: to === LEAVE_OUT ? "" : to }] : [];
    });
    const added = chosen.filter((c) => c.to === ADD_STAGE).map((c) => c.from);
    if (added.length && target) {
      // New stages go before the first closed one, so they read as open stages of the pipeline.
      const stages: { value: string | null; label: string; probability: number; forecastCategory: (typeof target.stages)[number]["forecastCategory"] }[] = target.stages.map((st) => ({ value: st.value, label: st.label, probability: st.probability, forecastCategory: st.forecastCategory }));
      const closedAt = stages.findIndex((st) => st.forecastCategory === "closed_won" || st.forecastCategory === "closed_lost");
      const at = closedAt < 0 ? stages.length : closedAt;
      const probability = at > 0 ? stages[at - 1].probability : 10;
      stages.splice(at, 0, ...added.map((label) => ({ value: null, label, probability, forecastCategory: "pipeline" as const })));
      pipeline = { pipelineId: target.id === null ? "default" : (target.id as Id<"dealPipelines">), name: target.name, stages };
    }
    const mapped = chosen.filter((c) => c.to !== ADD_STAGE);
    const next = [...valueMap.filter((v) => !mapped.some((c) => c.field === v.field && c.from === v.from)), ...mapped];
    const asked: Request = { ...request, valueMap: next };
    setBusy(true);
    void applyCsvStages(session, pipeline, { ...asked, storageId: file.storageId }, {
      saved: () => {
        if (pipeline) void viewerToast(session).success(`Added ${added.join(", ")} to ${pipeline.name}`);
        setValueMap(next);
        setChoices({});
      },
      refreshed: (preview) => { showPreview(preview, asked); },
      saveFailed: (cause) => { failed(new Error(`${getErrorMessage(cause)}. Map the stage to one you have instead.`)); },
      refreshFailed: failed,
    });
  };
  // Owners of a moved file no member is: the person names who takes over, once for every file of the move.
  const ownersHere = move ? (result?.owners.unknown ?? []).map((value) => ({ field: "owner", value })) : [];
  // A choice that is picked but not applied would be lost by importing now, so it holds the Import button.
  const unapplied = !!result && [...result.unknownValues, ...ownersHere].some((u) => choices[choiceKey(u.field, u.value)]);
  /** An amount or a date column Canon can't read without being told how it is written. */
  const unanswered = !!result?.formats.some((f) => f.as === null);
  // Canon already has everything this step would bring in, so the file goes on to the next one.
  const nothingNew = !!result && result.counts.skip > 0 && result.counts.create + result.counts.update + result.counts.error === 0;
  const optionsOf = (field: string) => (field === "pipeline" ? (pipelines ?? []).map((p) => ({ value: p.name, label: p.name })) : result?.fields.find((f) => f.apiName === field)?.options ?? []);
  const optionLabel = (field: string, value: string) =>
    (field === "owner" ? (members ?? []).map((m) => ({ value: m.email, label: m.name })) : object === "deal" && field === "stage" ? stageOptions : optionsOf(field)).find((o) => o.value === value)?.label ?? value;
  const rows = result ? result.counts.create + result.counts.update + result.counts.skip + result.counts.error : 0;
  const additions = new Set(unknownOwners === "add" && permissions?.canAddMembers ? result?.newOwners : []);
  const ownerWarning = (message: string) => {
    const email = /^No active member is (.+); /.exec(message)?.[1];
    return !!email && additions.has(email.toLowerCase());
  };
  const problems = result ? result.problems.filter((p) => !(unknownOwners === "add" && p.kind === "warn" && ownerWarning(p.message)) && !p.unmapped && !(move && /^No active member is /.test(p.message))) : [];
  const done = job?.status === "completed";
  const madeHere = useMadeColumns(made.find((m) => m.object === object));
  /** A file of companies alone leaves nobody to write to: the next step is their people. */
  const toBuyers = done && object === "account" && !after;
  const pct = job?.total ? Math.min(100, Math.round(((job.done ?? 0) / job.total) * 100)) : null;

  if (permissions === null && !jobId) return null;
  return (
    <Dialog open onOpenChange={(next) => { if (!next) void leave(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle ref={title} tabIndex={-1} className="outline-none">Import {label}{move && ` from ${move.label}`}</DialogTitle>
          <DialogDescription className="max-w-none!">{move ? `The IDs in ${move.label}'s files say which rows are the same record and which belong together. Importing a file again adds nothing twice.` : book ? "Someone already in Canon, by email or by the same name and number, isn't added again." : MATCH_RULES[object] ?? RECORD_RULE} Empty cells never clear a value.</DialogDescription>
        </DialogHeader>
        <Steps at={book && at === 1 ? 2 : at} labels={book ? PEOPLE_STEPS : undefined} />

        {at === 1 && book && (
          <>
            <ContactsPick book={book.read} fileName={book.file.name} picked={picked} disabled={busy} mayAddFields={permissions?.canCreateFields !== false} onPick={setPicked} />
            {refusal && <p role="alert" className="border-l-2 border-destructive bg-destructive/5 px-2 py-1 text-xs">{refusal}</p>}
          </>
        )}
        {at === 1 && !book && (
          <div className="space-y-2">
            {asking ? <TabChoice sheet={asking} disabled={busy} onPick={(tab) => take(asking, { tab })} /> : <DropZone busy={busy} onFile={choose} people={takesPeople} />}
            {!asking && takesPeople && <ContactsHelp />}
            {refusal && <p role="alert" className="border-l-2 border-destructive bg-destructive/5 px-2 py-1 text-xs">{refusal}</p>}
            <p className="flex flex-wrap gap-x-4 text-xs">
              {asking && <button type="button" className="underline" disabled={busy} onClick={() => { setAsking(null); setRefusal(null); }}>Choose another file</button>}
              {!asking && SAMPLES[object] && !move && <a className="underline" href={sampleHref(object)} download={`${object}-sample.csv`}>Download a sample file</a>}
              <Link className="underline" href="/dashboard/imports" onClick={close}>Past imports and undo</Link>
            </p>
            {!move && ORDER.includes(object) && <p className="text-xs text-muted-foreground">Leaving another CRM? <Link href="/dashboard/integrations/move" className="underline">Bring in all its files</Link>, linked by their IDs.</p>}
          </div>
        )}

        {(at === 2 || at === 3) && file && result && (
          <div className="flex items-center gap-2 border border-border px-3 py-2 text-xs">
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium">{file.name}</span>
            <span className="shrink-0 text-muted-foreground">{n(rows)} {rows === 1 ? "row" : "rows"} · {n(result.header.length)} columns</span>
            <button type="button" className="shrink-0 underline" disabled={busy} onClick={replace}>Replace</button>
          </div>
        )}

        {(at === 2 || at === 3) && table && <SheetReading table={table} disabled={busy} onChange={at === 2 ? reread : undefined} />}
        {(at === 2 || at === 3) && refusal && <p role="alert" className="border-l-2 border-destructive bg-destructive/5 px-2 py-1 text-xs">{refusal}</p>}

        {at === 3 && book && unsure.length > 0 && <p role="status" className="border-l-2 border-border bg-muted/50 px-2 py-1 text-xs">{notSure(unsure)}</p>}

        {(at === 2 || at === 3) && result?.encodingWarning && (
          <p role="status" className="text-sm">{result.encodingWarning}</p>
        )}

        {at === 2 && before && (
          <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-muted/50 px-3 py-2 text-xs">
            <p className="min-w-0 flex-1">This file also lists {plural(before.object)} ({columnNames([...new Set([...before.columns, ...keptFor(before.object)])])}). Bring them in first, so these {label} link to them.</p>
            <button type="button" className={btn} disabled={busy} onClick={() => go(before.object)}>Start with {plural(before.object)}</button>
          </div>
        )}

        {at === 2 && !before && after && cameIn.includes(object) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-muted/50 px-3 py-2 text-xs">
            <p className="min-w-0 flex-1">You already brought in the {label} in this file. {cameIn.includes(after.object) ? `Bring in its ${plural(after.object)} again, so they link to them.` : `Its ${plural(after.object)} haven't come in yet.`}</p>
            <button type="button" className={btn} disabled={busy} onClick={() => go(after.object)}>Go on with {plural(after.object)}</button>
          </div>
        )}

        {at === 2 && result && (
          <>
            <UnknownColumns names={unknown.map((c) => result.header[c.column] || `Column ${c.column + 1}`)} mayCreate={!!permissions?.canCreateFields} admins={permissions?.fieldAdmins ?? []}
              disabled={busy} onKeep={() => keep(unknown.map((c) => [c.column, proposed(c, object, homes)]))} />
            <table className="w-full text-xs">
              <thead className="text-left text-xs font-medium text-muted-foreground">
                <tr><th className="py-1">Column</th><th className="hidden py-1 sm:table-cell">First values</th><th className="py-1">Field</th></tr>
              </thead>
              <tbody>
                {result.header.map((h, i) => {
                  const values = samples.map((r) => r[i] ?? "").filter(Boolean).join(" · ") || "Empty";
                  const proposal = result.columns.find((c) => c.column === i);
                  const kept = mapping[i] === null ? keptOf(i) : undefined;
                  // A column with no values has nothing to keep, and one an earlier import of this file brought in is settled.
                  const mayKeep = permissions?.canCreateFields && proposal?.type && !(kept && imported.includes(kept.object));
                  const choose = (v: string) => {
                    const on = v.startsWith(NEW_FIELD) ? v.slice(NEW_FIELD.length) : null;
                    setMapping((cur) => cur.map((m, j) => (j === i ? (on ? null : v || null) : m)));
                    const p = proposal && on ? proposed(proposal, on, [on]) : null;
                    // Moving a field to another record keeps the name and type already chosen for it.
                    if (!kept || on !== kept.object) keep([[i, p && kept ? { ...kept, object: p.object } : p]]);
                  };
                  return <Fragment key={i}><tr className="border-t border-border">
                    <td className="py-1 pr-2">
                      {h || `Column ${i + 1}`}
                      <span className="block max-w-36 truncate font-mono text-muted-foreground sm:hidden">{values}</span>
                    </td>
                    <td className="hidden max-w-48 truncate py-1 pr-2 font-mono text-muted-foreground sm:table-cell" title={samples.map((r) => r[i] ?? "").join("\n")}>{values}</td>
                    <td className="w-full max-w-0 py-1 sm:w-auto sm:max-w-none">
                      <SelectField
                        className="max-w-full"
                        aria-label={`Field for ${h}`}
                        value={mapping[i] ?? (kept && mayKeep ? `${NEW_FIELD}${kept.object}` : "")}
                        onValueChange={choose}
                        options={[{ value: "", label: "Skip" }, ...(mayKeep ? homes.map((o) => ({ value: `${NEW_FIELD}${o}`, label: homes.length > 1 ? `New field on ${plural(o)}` : "New field" })) : []), ...fields.map((f) => ({ value: f.apiName, label: f.label }))]}
                      />
                    </td>
                  </tr>
                  {kept && mayKeep && proposal && (
                    <tr><td colSpan={3}><NewFieldEditor header={h || `Column ${i + 1}`} kept={kept} proposal={proposal} where={kept.object === object ? null : plural(kept.object)} onChange={(next) => keep([[i, next]])} /></td></tr>
                  )}</Fragment>;
                })}
              </tbody>
            </table>
            {missing.length > 0 && (
              <p role="alert" className="border-l-2 border-destructive bg-destructive/5 px-2 py-1 text-xs">
                No column is mapped to {missing.join(" or ")}, so new {label} would come in without {missing.length === 1 ? "it" : "them"}.
              </p>
            )}
            {object === "deal" && (
              <div className="space-y-2 border border-border p-3 text-xs">
                {readAs ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="min-w-0 flex-1 basis-60">{readAs === "person"
                      ? `Canon reads ${result.header[eitherName!]} as the person on the deal. Each deal is named after its company, and rows with the same company become one deal.`
                      : `Canon reads ${result.header[eitherName!]} as the name of the deal, not of a person.`}</p>
                    <button type="button" className={`${btn} max-sm:min-h-11 max-sm:px-3`} disabled={busy} onClick={() => setMapping((cur) => cur.map((m, i) => (i === eitherName ? (readAs === "person" ? "name" : "contactName") : m)))}>
                      {readAs === "person" ? "It names the deal" : "It names a person"}
                    </button>
                  </div>
                ) : !has("name") && has("company") && <p>Your file has no deal names, so each deal is named after its company.</p>}
                <div className="flex flex-wrap items-end gap-3">
                  <label className="grid gap-1">
                    {has("closeDate") ? "Close date for new deals without one" : "Your file has no close date. New deals get"}
                    <input type="date" value={defaults.closeDate} onChange={(e) => setCloseDate(e.target.value)} className="h-8 border border-border bg-background px-2" />
                  </label>
                  <div className="grid gap-1">
                    <span>{has("stage") ? "Stage for new deals without one" : "Your file has no stage. New deals get"}</span>
                    <SelectField aria-label="Stage for new deals without one" value={defaults.stage} onValueChange={setFirstStage}
                      options={[{ value: "", label: "None" }, ...(target?.stages ?? []).filter((st) => st.active).map((st) => ({ value: st.value, label: st.label }))]} />
                  </div>
                </div>
              </div>
            )}
            {mapped.length > 0 && samples.length > 0 && (
              <div className="min-w-0 max-w-full overflow-x-auto border border-border">
                <table className="w-full text-xs" aria-label="First rows">
                  <caption className="px-2 py-1 text-left text-muted-foreground">The first {samples.length} {samples.length === 1 ? "row" : "rows"}, as mapped</caption>
                  <thead className="bg-muted/50 text-left text-muted-foreground"><tr>{mapped.map((c) => <th key={c.i} className="whitespace-nowrap px-2 py-1 font-medium">{c.label}</th>)}</tr></thead>
                  <tbody>
                    {samples.map((r, j) => (
                      <tr key={j} className="border-t border-border">{mapped.map((c) => <td key={c.i} className="max-w-40 truncate px-2 py-1 font-mono">{r[c.i] || <span className="text-muted-foreground">—</span>}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <LeftOut result={result} mapping={mapping} kept={keptColumns} object={object} imported={cameIn} plural={plural} />
            {companyMapped && (
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={createCompanies} onChange={(e) => setCreateCompanies(e.target.checked)} />
                Create companies that match none
              </label>
            )}
            {move && !has("sourceId") && (
              <p role="status" className="border-l-2 border-warning px-2 py-1 text-xs">
                No column is mapped to ID in the old CRM. {isActivity ? "Canon tells these rows apart by what they say, so a changed row comes in as a new one." : `Export the file again with its ID column if you can. Without it, ${label} with the same name can't be told apart.`}
              </p>
            )}
            {move?.cents && has("amount") && (
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={cents} onChange={(e) => setCents(e.target.checked)} />
                Amounts are in cents (480000 means 4,800)
              </label>
            )}
            {object === "deal" && !move && mapping.includes("owner") && (result.owners.unknown.length > 0 || unknownOwners !== "mine") && (
              <fieldset className="grid gap-1 text-xs">
                <legend className="mb-1 font-medium">Owners no member has{result.owners.unknown.length ? `: ${result.owners.unknown.slice(0, 3).join(", ")}${result.owners.unknown.length > 3 ? ` and ${n(result.owners.unknown.length - 3)} more` : ""}` : ""}</legend>
                {([["mine", "Import their deals, owned by you"], ["add", "Add as team members (no login), then import"], ["skip", "Skip their deals"]] as const).filter(([v]) => v !== "add" || (permissions?.canAddMembers && result.newOwners.length > 0)).map(([v, text]) => (
                  <label key={v} className="flex items-center gap-2">
                    <input type="radio" name="unknown-owners" checked={unknownOwners === v} onChange={() => setUnknownOwners(v)} />{text}
                  </label>
                ))}
              </fieldset>
            )}
            {isActivity && (
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={allowUntargeted} onChange={(e) => setAllowUntargeted(e.target.checked)} />
                Import rows that match no company, person or deal (they will not appear on a timeline)
              </label>
            )}
          </>
        )}

        {at === 3 && result && (
          <div className="flex flex-col gap-2">
            {move && result.owners.unknown.length > 0 && (
              <div className="space-y-2 border border-border p-3 text-xs">
                <p className="font-medium">People in {move.label} who aren&apos;t members here</p>
                <p className="text-muted-foreground">Choose who takes over what each one owned. The next files use the same answers. To keep an owner, <Link href="/dashboard/settings/team" className="underline">add them to your team</Link> first.</p>
                {result.owners.unknown.map((name) => (
                  <div key={name} className="flex flex-wrap items-center gap-2">
                    <span className="min-w-28 flex-1 break-words font-medium">{name}</span>
                    <SelectField aria-label={`Owner for ${name}`} value={choices[choiceKey("owner", name)] ?? LEAVE_OUT} onValueChange={(v) => setChoices((c) => ({ ...c, [choiceKey("owner", name)]: v }))}
                      options={[{ value: LEAVE_OUT, label: object === "deal" ? "Nobody (deals become yours)" : "Nobody" }, ...(members ?? []).filter((m) => m.email).map((m) => ({ value: m.email!, label: m.name }))]} />
                  </div>
                ))}
              </div>
            )}
            <CsvFormats formats={result.formats} disabled={busy} label={(field) => result.fields.find((f) => f.apiName === field)?.label ?? field} onChoose={(choice) => {
              const next = [...formats.filter((f) => f.column !== choice.column), choice];
              void check({ ...request, formats: next }, () => setFormats(next));
            }} />
            {result.notes.map((note) => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
            {[...new Set(result.unknownValues.map((u) => u.field))].map((field) => {
              const isStage = object === "deal" && field === "stage";
              const column = result.fields.find((f) => f.apiName === field);
              const values = result.unknownValues.filter((u) => u.field === field);
              const pick = (value: string, to: string) => setChoices((c) => ({ ...c, [choiceKey(field, value)]: to }));
              const options = isStage ? stageOptions : optionsOf(field);
              // A new or custom field that is no list: its misfits can only be left blank.
              const typed = !isStage && !options.length;
              const targets = options.map((o) => ({ value: o.value, label: `Map to ${o.label}` }));
              const leave = { value: LEAVE_OUT, label: isStage || (move && field === "type") ? "Don't import these rows" : `Leave ${column?.label ?? field} blank` };
              const canAdd = isStage && permissions?.canEditPipeline;
              const picked = new Set(values.map((u) => choices[choiceKey(field, u.value)] ?? ""));
              return (
                <div key={field} className="space-y-2 border border-border p-3 text-xs">
                  <p className="font-medium">{isStage ? "Stages your pipeline doesn't have" : typed ? `${column?.label ?? field} values that don't fit the field` : `${column?.label ?? field} values Canon doesn't have`}</p>
                  <p className="text-muted-foreground">Rows with these can&apos;t import yet. {typed ? "Leave them blank, or go back and keep the column as text" : "Choose what each one becomes"}{canAdd ? `, or add it to ${target?.name ?? "your pipeline"}` : ""}.</p>
                  {values.length > 1 && (
                    <div className="flex flex-wrap items-center gap-2 border-b border-border pb-2">
                      <span className="min-w-28 flex-1">All {n(values.length)} at once</span>
                      <SelectField aria-label={`${column?.label ?? field} for all of them`} value={picked.size === 1 ? [...picked][0] : ""} onValueChange={(v) => { for (const u of values) pick(u.value, v); }}
                        options={[{ value: "", label: "Choose…" }, ...(canAdd ? [{ value: ADD_STAGE, label: "Add each as a new stage" }] : []), ...targets, leave]} />
                    </div>
                  )}
                  {values.map((u) => (
                    <div key={u.value} className="flex flex-wrap items-center gap-2">
                      <span className="min-w-28 flex-1 break-words"><span className="font-medium">{u.value}</span> <span className="text-muted-foreground">{n(u.rows)} {u.rows === 1 ? "row" : "rows"}</span></span>
                      <SelectField
                        aria-label={`${column?.label ?? field} for ${u.value}`}
                        value={choices[choiceKey(field, u.value)] ?? ""}
                        onValueChange={(v) => pick(u.value, v)}
                        options={[{ value: "", label: "Choose…" }, ...(canAdd ? [{ value: ADD_STAGE, label: `Add "${u.value}" as a new stage` }] : []), ...targets, leave]}
                      />
                    </div>
                  ))}
                </div>
              );
            })}
            {result.unknownValues.length + ownersHere.length > 0 && (
              <button type="button" className={cn(btn, "self-start")} disabled={busy || !unapplied} onClick={applyChoices}>{busy ? "Updating…" : "Apply"}</button>
            )}
            {valueMap.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Mapped: {valueMap.map((m) => `${m.from} → ${m.to ? optionLabel(m.field, m.to) : ((m.field === "stage" && object === "deal") || (move && m.field === "type") ? "not imported" : "blank")}`).join(", ")}.{" "}
                <button type="button" className="underline" disabled={busy} onClick={() => void check({ ...request, valueMap: [] }, () => setValueMap([]))}>Change</button>
              </p>
            )}
            <div className="grid grid-cols-4 gap-2 font-mono text-xs">
              {(["create", "update", "skip", "error"] as const).map((k) => (
                <div key={k} className={cn("border border-border px-2 py-1", k === "error" && result.counts.error > 0 && "border-destructive text-destructive")}>
                  <div className="text-xs font-medium text-muted-foreground">{{ create: "Create", update: "Update", skip: "Skip", error: "Fail" }[k]}</div>
                  <div className="text-base">{n(result.counts[k])}</div>
                </div>
              ))}
            </div>
            {result.archived.count > 0 && (
              <div className="space-y-2 border border-border p-3 text-xs">
                <p>This file names {n(result.archived.count)} archived {result.archived.count === 1 ? "record" : "records"}: {result.archived.names.join(", ")}{result.archived.count > result.archived.names.length ? ` and ${n(result.archived.count - result.archived.names.length)} more` : ""}. {restoreArchived ? "Importing restores " : "Rows can't import into "}{result.archived.count === 1 ? "it" : "them"}{restoreArchived ? "." : " while archived."}</p>
                {result.archived.mayRestore ? (
                  <button type="button" className={`${btn} max-sm:min-h-11 max-sm:px-3`} disabled={busy} onClick={() => void check({ ...request, restoreArchived: !restoreArchived }, () => setRestoreArchived(!restoreArchived))}>
                    {restoreArchived ? `Leave ${result.archived.count === 1 ? "it" : "them"} archived` : `Restore ${result.archived.count === 1 ? "it" : "them"} and import`}
                  </button>
                ) : <p className="text-muted-foreground">Ask an admin or manager to restore them.</p>}
              </div>
            )}
            {companyMapped && (
              <p className="font-mono text-xs text-muted-foreground">
                Company: {n(result.companies.linked)} linked · {n(result.companies.created)} new · {n(result.companies.unmatched + result.companies.ambiguous)} unmatched
              </p>
            )}
            {companyMapped && !createCompanies && result.companies.unmatched > 0 && (
              <button type="button" className={cn(btn, "self-start")} disabled={busy} onClick={() => void check({ ...request, createCompanies: true }, () => setCreateCompanies(true))}>
                Create the companies Canon doesn&apos;t have
              </button>
            )}
            {newFields.length > 0 && <p className="break-words text-xs">New fields on {plural(object)}: {newFields.map((f) => `${f.label} (${fieldTypeName(f.type)})`).join(", ")}. Canon adds each with the first row that fills it.</p>}
            {mapping.includes("owner") && (
              <div className="space-y-1 text-xs">
                {!isActivity && <p>Owner matches on {n(result.owners.matched)} rows.</p>}
                {additions.size > 0 && (
                  <details>
                    <summary className="cursor-pointer">Add {n(additions.size)} team {additions.size === 1 ? "member" : "members"} before importing deals. No login or invitation. Members stay if the import stops.</summary>
                    <p className="max-h-32 overflow-auto break-words">{[...additions].join(", ")}</p>
                  </details>
                )}
                {!move && result.owners.unknown.some(owner => !additions.has(owner.toLowerCase())) && (
                  <p>Unmatched owners include {result.owners.unknown.filter(owner => !additions.has(owner.toLowerCase())).slice(0, 5).join(", ")}.
                    {object === "deal" && (skipUnknownOwners ? " These rows will be skipped." : " Existing deals keep their owners. You own new deals.")}</p>
                )}
              </div>
            )}
            {isActivity && (
              <p className="font-mono text-xs text-muted-foreground">
                Targets: {n(result.targets.matched)} matched · {n(result.targets.unmatched)} unmatched
              </p>
            )}
            {problems.length > 0 && (
              <ul className="max-h-48 overflow-y-auto border border-border text-xs">
                {problems.map((p, i) => (
                  <li key={i} className="border-t border-border px-2 py-1 first:border-t-0">
                    <span className="font-mono">Row {p.row}</span> {p.name && <span className="font-medium">{p.name}</span>} <span className={p.kind === "error" ? "text-destructive" : "text-muted-foreground"}>{p.kind === "warn" && !move && !isArchivedDealWarning(p.message) ? "Imports without this link: " : ""}{p.message}</span>
                  </li>
                ))}
              </ul>
            )}
            <LeftOut result={result} mapping={mapping} kept={keptColumns} object={object} imported={cameIn} plural={plural} />
          </div>
        )}

        {at === 4 && (
          <div role="status" className="space-y-3 text-sm">
            {job?.sync === "processing" ? (
              <>
                <p>{job.detail}</p>
                <p>You can close this dialog and follow progress in the activity tray.</p>
              </>
            ) : job === undefined || job === null || job.status === "pending" || job.status === "processing" ? (
              <>
                <p>Importing{job?.total ? ` ${n(job.done ?? 0)} of ${n(job.total)} rows` : ""}… You can close this; progress stays in the activity tray.</p>
                {job?.detail && <p>{job.detail}</p>}
                <div className="h-1.5 bg-muted" role="progressbar" aria-label="Import progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
                  <div className={cn("h-full bg-primary transition-[width]", pct === null && "w-1/3 animate-pulse")} style={pct === null ? undefined : { width: `${pct}%` }} />
                </div>
              </>
            ) : job.status === "failed" ? (
              <>
                <p className="text-destructive">Import stopped. {job.error}</p>
                <p>{job.detail}</p>
                {object === "deal" && <p>Completed changes remain. Review the file again to match existing members and deals before retrying.</p>}
              </>
            ) : job.sync === "failed" ? (
              <>
                <p className="flex items-center gap-2 font-medium"><CircleAlert className="size-4 text-warning" aria-hidden /> Rows processed</p>
                <p>{job.detail}</p>
              </>
            ) : (
              <>
                <p className="flex items-center gap-2 font-medium"><Check className="size-4 text-primary" aria-hidden /> Import done</p>
                <p className="font-mono text-xs text-muted-foreground">{job.detail}</p>
              </>
            )}
            {job && job.status !== "pending" && job.status !== "processing" && job.failures.length > 0 && (move && jobId ? <LeftBehind jobId={jobId} /> : (
              <div className="text-xs">
                <p className="mb-1 font-medium">Not imported</p>
                <ul className="max-h-48 overflow-y-auto border border-border">
                  {job.failures.map((f, i) => (
                    <li key={i} className="border-t border-border px-2 py-1 first:border-t-0">
                      <span className="font-mono">Row {f.row}</span> {f.name && <span className="font-medium">{f.name}</span>} <span className="text-destructive">{f.message}</span>
                    </li>
                  ))}
                </ul>
                {job.nextPage !== null && <p className="mt-1">These are the first {n(job.failures.length)}.</p>}
              </div>
            ))}
            {done && <MadeFieldLinks made={made} plural={plural} onOpen={close} />}
            {jobId && job && job.status !== "pending" && job.status !== "processing" && <ImportResult jobId={jobId} />}
            {done && result && <LeftOut result={result} mapping={mapping} kept={keptColumns} object={object} imported={cameIn} plural={plural} />}
            {toBuyers && <p>{search.mayRun ? "Next: the people to contact at these companies. Canon can look for them, and you choose who to add."
              : search.on ? `Next: the people to contact at these companies. ${WHO_CAN_SEARCH}` : "Next: add the people you know at these companies, by hand or from a file."}</p>}
            {done && book && <p>Next: Home says who to call first, with the number to call.</p>}
            {done && after && <p>Next in this file: {plural(after.object)} ({columnNames([...new Set([...after.columns, ...keptFor(after.object)])])}).</p>}
          </div>
        )}

        <DialogFooter className={cn("max-sm:[&>button]:min-h-11 max-sm:[&>button]:text-sm", at === 1 && book && "sticky -bottom-6 z-10 -mx-6 -mb-6 border-t border-border bg-background px-6 py-3")}>
          {at === 4 ? (
            <>
              {object === "deal" && job?.status === "failed" && (
                <button type="button" disabled={busy} className={btn} onClick={() => void review(true)}>Review and retry</button>
              )}
              <button type="button" onClick={close} className={btn}>{done ? "Done" : "Close"}</button>
              {toBuyers && (search.mayRun || (!search.on && search.mayAdd)) && (
                <button type="button" onClick={() => { close(); router.push(FIND_BUYERS_HREF); }} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>{search.mayRun ? "Find their buyers" : "Add their people"}</button>
              )}
              {done && book && (
                <button type="button" onClick={() => { close(); router.push("/dashboard/home"); }} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>See who to call first</button>
              )}
              {done && !book && !after && !toBuyers && madeHere.length > 0 && (
                <button type="button" onClick={() => { close(); router.push(customColumnsHref(object, madeHere.map((c) => c.apiName))); }} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>See {madeHere.length === 1 ? "it" : "them"} in {plural(object)}</button>
              )}
              {done && after && (
                <button type="button" onClick={() => go(after.object)} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>Next: {plural(after.object)}</button>
              )}
            </>
          ) : (
            <>
              {at === 3 ? <button type="button" disabled={busy} onClick={book ? repick : () => setStep("map")} className={btn}>Back</button> : <button type="button" onClick={() => void leave()} className={cn(btn, book && "max-sm:hidden")}>Cancel</button>}
              {at === 1 && book && (
                <>
                  <button type="button" disabled={busy} onClick={replace} className={btn}>Choose another file</button>
                  <button type="button" disabled={busy || !picked.size} onClick={() => reviewPicked(pickedOf(book.read, picked))} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>
                    {busy ? "Checking…" : picked.size ? `Next: review ${n(picked.size)} ${picked.size === 1 ? "person" : "people"}` : "Pick who you sell to"}
                  </button>
                </>
              )}
              {at === 2 && (
                <button
                  type="button"
                  disabled={busy || unnamed}
                  className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}
                  onClick={() => void review()}
                >
                  {busy ? "Checking rows…" : "Next: review"}
                </button>
              )}
              {at === 3 && nothingNew && after ? (
                <button type="button" disabled={busy} onClick={() => go(after.object, true)} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>Next: {plural(after.object)}</button>
              ) : at === 3 && result && (
                <button
                  type="button"
                  disabled={busy || unapplied || unanswered || result.counts.create + result.counts.update === 0}
                  className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}
                  onClick={() => {
                    if (!file || !reviewed || !session.isActive()) return;
                    setBusy(true);
                    void session.run((client) => client.action(api.csvImports.start, {
                      ...reviewed, storageId: file.storageId, fileName: file.name,
                      // An owner nobody took over is an answer too, so the next file doesn't ask again.
                      ...(move ? { sourceLabel: move.label, valueMap: [...reviewed.valueMap, ...ownersHere.map(({ field, value }) => ({ field, from: value, to: "" }))] } : {}),
                      ...(additions.size ? { addOwners: [...additions] } : {}),
                    }), (started) => {
                      setBusy(false);
                      setJobId(started.jobId);
                      if (result.kept.length) onMade({ object, columns: result.kept.map((apiName) => ({ apiName, label: result.fields.find((f) => f.apiName === apiName)?.label ?? apiName })) });
                      onStarted?.();
                    }, failed);
                  }}
                >
                  {busy ? "Working…" : unapplied ? "Apply your choices first" : unanswered ? "Say how to read the file first" : `Import ${n(result.counts.create + result.counts.update)} ${result.counts.create + result.counts.update === 1 ? "row" : "rows"}`}
                </button>
              )}
            </>
          )}
        </DialogFooter>
        {question}
      </DialogContent>
    </Dialog>
  );
}

/** The file's columns this import does not take: those another import of the same file does, and those none will. */
function LeftOut({ result, mapping, kept, object, imported, plural }: { result: Preview; mapping: readonly (string | null)[]; kept: KeptColumns; object: string; imported: readonly string[]; plural: (object: string) => string }) {
  const left = result.header.flatMap((h, i) => {
    const on = kept[columnKey(result.header, i)]?.object;
    return mapping[i] === null && h && on !== object ? [{ h, by: on ?? result.also.find((o) => o.columns.includes(i))?.object }] : [];
  });
  if (!left.length) return null;
  const named = (by: string | undefined) => left.filter((c) => c.by === by).map((c) => c.h).join(", ");
  return (
    <div className="border border-border px-3 py-2 text-xs">
      <p className="font-medium">Columns this import leaves out</p>
      <ul>
        {result.also.filter((o) => named(o.object)).map((o) => (
          <li key={o.object}><span className="text-muted-foreground">{imported.includes(o.object) ? "Came in with" : "For"} {plural(o.object)}:</span> {named(o.object)}</li>
        ))}
        {named(undefined) && <li><span className="text-muted-foreground">Not imported:</span> {named(undefined)}</li>}
      </ul>
    </div>
  );
}
