"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import type { ViewerClient } from "@/lib/viewer-session";
import { readRegisterRow } from "./list-operations";
import { recentSaved, rememberSaved } from "./remembered-saves";

/**
 * An account's or a contact's page, laid out by the workspace's account.page or contact.page recipe (docs/recipes.md,
 * "Record pages"): its sections in the recipe's order, each drawn by its kernel component, with the recipe's actions.
 * A company's or person's edit commits in one transaction (party-edit.ts) and shows from the moment the person commits
 * it (record-edits.ts): the page lays the record's live hot row over the register row, which trails until the projector
 * writes the edit back, and the edit over both until they show it (pending-edits.ts). A first edit of a row nobody has worked puts it on the ledger
 * in that same transaction, and the page follows the stream it started. History exists once the row is on the ledger.
 */
import { RecordActionControl } from "@/components/ui/record-action-control";
import { useRecordBlockRenderers, type RecordActionHost } from "./record-blocks";
import { dataRenderers } from "./data-section";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ModulePanels } from "../modules/module-panels";
import { useRouter } from "next/navigation";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Archive, ExternalLink, Undo2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { RegisterListRow } from "../../../convex/lib/objects/listSpec";
import type { AccountStatus, GetResponse } from "../../../convex/lib/recordContract";
import { isCustomerRow } from "../../../convex/lib/customers";
import { explainFit, explainGates } from "../../../convex/lib/fitExplain";
import { groupOf } from "../../../convex/lib/canon/personHold";
import { ReadFailure } from "@/components/dashboard";
import { citationOf, CustomerSelect, FitBar, StatusSelect, WhyThisFit, type FitCitation } from "@/components/crm/crm-ui";
import { AccountTimeline, ContactTimeline, ScoreHistory, SignalsStatus, TopSignals, useActivities } from "@/components/crm/signals-ui";
import { CompanyDeals } from "@/components/crm/company-deals";
import { CompanyWebFacts } from "@/components/crm/company-web-facts";
import { CompanySystems } from "@/components/crm/company-systems";
import { PeopleAcrossDeals } from "@/components/crm/people-across-deals";
import { CallContact } from "@/components/crm/call-contact";
import { BuyerReplies, useReplies } from "@/components/crm/buyer-replies";
import { OfferedTimes } from "@/components/crm/offer-times";
import { EnquiryList, useEnquiries } from "@/components/crm/enquiries";
import { ComposeEmail, WriteLead } from "@/components/crm/compose-email";
import { FoundAddress, useReach } from "@/components/crm/reach-person";
import type { Restored } from "@/components/crm/deal-email";
import { UnconfirmedEmails } from "@/components/crm/email-extras";
import { ContactRules } from "@/components/crm/do-not-contact";
import { TaskEmailNote, useTaskEmail } from "@/components/crm/task-email";
import { FindContactInfo } from "@/components/crm/find-contact-info";
import { AiFieldsPanel, useContactAiFields, useContactAnswers } from "@/components/research/ai-cell";
import { KIND_LABEL } from "@/components/crm/log-activity";
import type { ActivityObject } from "../../../convex/lib/activities";
import { SelectField } from "@/components/ui/select";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { useScopedQuery } from "@/lib/use-scoped-query";
import type { ComponentOf, Context, PageSection, PageSpec } from "../../../recipes";
import { offered, type ActionId, type PageAction } from "../../../recipes/actions";
import { groupFields, sectionActions } from "../../../recipes/page";
import { fieldPatch, hasOwnRow, InlineField, primaryListOf, typedValue, type CellValue, type FieldDescription, type FieldSave, type ObjectDescription, type TeamMember } from "./fields";
import { LookupField } from "./lookup-field";
import { CRM_NAME, CrmFieldNote } from "./crm-note";
import { MergeWith, type Merged } from "./merge-dialog";
import { useShapeMode } from "./shape/shape-mode";
import { useCustomizeEngaged } from "@/components/customize/customize-mode";
import { PageSections, type Renderers } from "./page-sections";
import { CompanyRelations, ContactRelations } from "./related-lists";
import { FieldGroups, Frame, History, btn, type InDialog } from "./record-parts";
import { useRecordInspection, useRecordsSaved } from "./record-context";
import { recordHref } from "./record-target";
import { RecordMissing, RecordOpening } from "./record-opening";
import { RunRule } from "./run-rule";
import { overlaid } from "./hot-overlay";
import { addPending, afterRead, nextExpiry, releaseTagged, type Moved, type SavedEdit } from "./pending-edits";
import { retired, useRecordEdits } from "./record-edits";
import { useSettledRead } from "./use-settled-read";
import { useDueReads } from "./use-due-reads";
import { editParty, type Patch } from "./party-edit";
import { safeDomainUrl } from "@/lib/safeUrl";

type Party = "account" | "contact";
/** The tag of the values a merge gave the record, which its undo releases. */
const MERGE_HOLD = "merge";

/** A field's value on the row, by api name. */
function valueOf(fields: readonly FieldDescription[], values: Readonly<Record<string, unknown>>, apiName: string): unknown {
  const field = fields.find((f) => f.apiName === apiName);
  return field ? values[field.fieldId] : undefined;
}

/** The contact's phone number, when it has one. */
function phoneOf(fields: readonly FieldDescription[], values: Readonly<Record<string, unknown>>): string | null {
  const value = valueOf(fields, values, "phone");
  return typeof value === "string" && /\d/.test(value) ? value.trim() : null;
}

/** The contact's email address, when it has one. */
function emailOf(fields: readonly FieldDescription[], values: Readonly<Record<string, unknown>>): string | null {
  const value = valueOf(fields, values, "email");
  return typeof value === "string" && value.includes("@") ? value : null;
}

/**
 * What every section of the page is drawn from: the row, its object's fields and what the person may do. `row` holds
 * what is saved, so everything read by it waits for the save; `shown` is `row` with the edits still saving, which the
 * fields, the title and the header's pickers draw.
 */
type Page = {
  object: Party; id: string; desc: ObjectDescription; row: RegisterListRow; shown: RegisterListRow; listedVersion: number | null; settling: boolean; hasPending: boolean; deleted: boolean; team: TeamMember[] | undefined; seesSome: boolean;
  ctx: Context; page: PageSpec; refresh: (moved?: Moved) => Promise<void>; inDialog?: InDialog;
  /** Show values a merge gave the record until its reads have them (the merge answers no version: they retire by value). */
  hold: (values: Readonly<Record<string, unknown>>) => void;
  /** Drop what `hold` laid over: the merge was undone. */
  release: () => void;
  saveField: (field: FieldDescription, value: CellValue, startedAt?: number) => Promise<FieldSave>;
  /** Whether this member may run the page's Find people; null until that block has loaded. */
  mayFindPeople: boolean | null;
  /** What a CRM says about the record's fields where a person's value held (lib/canon/personHold.ts), and the fields that always follow a CRM. */
  crm: { claims: FunctionReturnType<typeof api.fieldClaims.forRecord> | undefined; follows: FunctionReturnType<typeof api.crmDisagreements.follows> | undefined };
};

/** `preview` lays the page out from a recipe draft instead of the recipe in force (the recipe editor's preview). */
export function RegisterRecordPage({ object, id, inDialog, layout: preview, layoutTree }: { object: Party; id: string; inDialog?: InDialog; layout?: PageSpec; layoutTree?: import("../../../recipes/layout").LayoutTree }) {
  const desc = useQuery(api.objects.describe, { object });
  const inForce = useQuery(api.recipeViews.recordPage, preview ? "skip" : { object });
  const layout = preview ? { sections: preview } : inForce;
  const shapeRecipeId = !preview && !inDialog && inForce?.canEdit ? inForce.recipeId : null;
  // The editable recipe.md only once the pencil is engaged: at rest the page draws `inForce`, already layered.
  const engaged = useCustomizeEngaged();
  const recipeMarkdown = useQuery(api.workspaceRecipes.markdown, shapeRecipeId && engaged ? { recipeId: shapeRecipeId } : "skip");
  const shape = useShapeMode({ object, base: layout?.sections ?? [], layoutTree: layoutTree ?? inForce?.layoutTree, markdown: shapeRecipeId ? recipeMarkdown?.markdown ?? null : null,
    recipeId: shapeRecipeId, revision: recipeMarkdown?.revision ?? null, recipeTitle: inForce?.title });
  const team = useQuery(api.users.list) as TeamMember[] | undefined;
  // A role that sees only some of these records reads their history through the action that admits them (CP14).
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const seesSome = mine.objects[object]?.visibility !== "all";
  const [listed, setRow] = useState<RegisterListRow | null | undefined>(undefined);
  // A row in the recycle bin: shown read-only, with Restore, instead of as missing.
  const [deleted, setDeleted] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [readError, setReadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  // The stream a save of this page wrote for a row it read with none: followed until a read of the row links it.
  const [adopted, setAdopted] = useState<{ id: string; stream: string } | null>(null);
  const stream = listed?.stream ?? (adopted?.id === id ? adopted.stream : null);
  // A save made elsewhere on the page (a call's notes) can be the first of a row nobody worked.
  useRecordsSaved((saves) => {
    const first = listed && !listed.stream ? saves.edits?.find((e) => e.object === object && e.id === id && e.stream) : undefined;
    if (first?.stream) setAdopted({ id, stream: first.stream });
  }, { object });
  // The record as it stands, live: its own saves and other people's show before the projector writes them back.
  const hot = useQuery(api.objects.hotRows, stream ? { streamIds: [stream as Id<"canonEntities">] } : "skip");
  const live = useMemo(() => {
    if (!listed) return listed;
    const linked = listed.stream || !stream ? listed : { ...listed, stream };
    return overlaid(linked, hot?.[0], deleted) ?? linked;
  }, [listed, stream, hot, deleted]);
  // Edits shown before the live row or a re-read has them: `saving` until their save answers, `saved` after it.
  const { edits, confirmed: pending, setEdits: setPending, draw, save } = useRecordEdits(object, id);
  const saving = useMemo(() => edits.filter((e) => e.inFlight), [edits]);
  const [mayFindPeople, setMayFindPeople] = useState<boolean | null>(null);
  const titleField = object === "account" ? "name" : "fullName";
  const row = useMemo(() => (live ? draw(live, pending, titleField) : live), [live, pending, titleField, draw]);
  const edited = useMemo(() => (row ? draw(row, saving, titleField) : row), [row, saving, titleField, draw]);
  const claims = useQuery(api.fieldClaims.forRecord, row?.stream ? { streamId: row.stream as Id<"canonEntities"> } : "skip");
  const follows = useQuery(api.crmDisagreements.follows, {});

  /** The row, live or else from the recycle bin, and whether it was binned. */
  const readRow = useCallback((client: ViewerClient) => readRegisterRow(client, object, id), [object, id]);
  const show = useCallback((read: { row: RegisterListRow | null; binned: boolean }) => {
    setRow(read.row);
    setDeleted(read.binned);
    setReadError("");
  }, []);
  // Every read of the row it shows, the first one included, is followed until the register has caught up with it
  // (use-settled-read.ts): a merge's survivor opened next reads ahead of the register, whose fit comes after.
  const { applyRead, settling } = useSettledRead(`${object}:${id}`, readRow, show);
  useEffect(() => {
    let current = true;
    void session.run(readRow, (read) => {
      if (current) applyRead(read);
    }, (cause) => { if (current) setReadError(getErrorMessage(cause)); });
    return () => {
      current = false;
    };
  }, [session, readRow, attempt, applyRead]);
  // A save retires once the row as read shows it.
  useEffect(() => {
    if (live && edits.length) setPending((all) => retired(all, live));
  }, [live, edits, setPending]);
  // A save the live row has not shown is read again when due; a read that trails it or fails keeps it and backs off
  // (use-due-reads.ts: a read sent for another record than the one on screen is dropped).
  useDueReads(nextExpiry(pending), `${object}:${id}`, readRow,
    (read, now) => {
      setRow(read.row);
      setDeleted(read.binned);
      setPending((p) => afterRead(p, (rid) => (rid === id && read.row ? read.row : undefined), now));
    },
    (now) => setPending((p) => afterRead(p, () => undefined, now)));
  // A save another page made just before this one opened (a merge into this record, from the record it merged): shown
  // until the reads have it, as if made here.
  const fieldIds = desc ? (desc as ObjectDescription).fields : null;
  const seeded = useRef<string | null>(null);
  useEffect(() => {
    if (!fieldIds || seeded.current === `${object}:${id}`) return;
    seeded.current = `${object}:${id}`;
    const recent = recentSaved(session, object, id).map((e) => ({ ...e, values: Object.fromEntries(Object.entries(e.values).map(([name, value]) => [fieldIds.find((f) => f.apiName === name)?.fieldId ?? name, value])) }));
    // At the version the other page knew, by value, and with its tag, so an undo here releases it as one made here.
    const at = performance.now();
    if (recent.length) setPending((p) => recent.reduce((all, e) => addPending(all, { id, values: e.values, version: e.version, at, from: e.version, ...(e.tag ? { tag: e.tag } : {}) }), p));
  }, [session, fieldIds, object, id, setPending]);

  if (readError && row === undefined) return <div className="p-4 sm:p-8"><ReadFailure message={readError} retry={() => { setReadError(""); setAttempt((n) => n + 1); }} /></div>;
  // A refusal comes before any wait, as in record-page.tsx.
  if (desc === null || row === null || layout === null) return <RecordMissing object={object} id={id} />;
  if (desc === undefined || row === undefined || layout === undefined) return <RecordOpening object={object} id={id} inDialog={inDialog} />;
  const shown = edited ?? row;
  const fields = (desc as ObjectDescription).fields;

  // A merge or its undo changes the related lists and timeline too: they remount and read again.
  // `moved`: records a merge took off or its undo brought back, for the list under a quick view.
  async function refresh(moved?: Moved) {
    await session.run(readRow, (read) => {
      applyRead(read);
      setGeneration((g) => g + 1);
      inDialog?.onSaved([], undefined, undefined, false, moved);
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  }
  const byFieldId = (values: Readonly<Record<string, unknown>>) => Object.fromEntries(Object.entries(values).map(([name, next]) => [fields.find((f) => f.apiName === name)?.fieldId ?? name, next]));
  async function saveField(field: FieldDescription, value: CellValue, startedAt?: number): Promise<FieldSave> {
    if (!session.isActive()) return { problem: null };
    function refused(problem: string): FieldSave {
      // Said wherever the person is by now: the page may have closed since they made the edit.
      void viewerToast(session).error(`${field.label} wasn't saved: ${problem}`);
      return { problem };
    }
    const patch: Patch = {};
    for (const [name, next] of Object.entries(fieldPatch(object, field, value))) {
      if (next !== null && typeof next === "object") {
        if (!next.every((v): v is string => typeof v === "string")) return refused("Credit splits belong to deals");
        patch[name] = next;
      } else patch[name] = next;
    }
    const typed = fieldPatch(object, field, typedValue(field, value));
    const key = crypto.randomUUID();
    const started: SavedEdit = { object, id, key, values: typed, version: shown.version, inFlight: true };
    inDialog?.onSaved([], [object], [started], true);
    const out = await save({ key, values: byFieldId(typed), shownAt: shown.version, ...(startedAt !== undefined ? { startedAt } : {}) },
      (client, expectedVersion) => editParty({ write: (args) => client.action(api.objects.writeScoped, args) },
        { object, id, values: patch, idempotencyKey: key, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }));
    if (!out) return { problem: null };
    if (out.status === "applied" || out.status === "unchanged") {
      // A first save of a row nobody worked names the stream it started, which the page and the list under it follow from now on.
      inDialog?.onSaved(out.saves, [object], [{ object, id, key, values: typed, version: out.version, ...(out.stream ? { stream: out.stream } : {}) }]);
      if (out.stream && !listed?.stream) setAdopted({ id, stream: out.stream });
      return { problem: null };
    }
    inDialog?.onSaved([], [object], [{ ...started, withdrawn: true }], true);
    if (out.status === "failed") return refused(getErrorMessage(out.cause));
    if (out.status === "invalid") return refused(out.errors.map((e) => e.message).join("; ") || "Invalid value");
    void session.run(readRow, (read) => { show(read); }, () => undefined);
    return refused("someone else changed this record after you started editing.");
  }

  const ctx: Context = {
    canEdit: desc.writable && !deleted, canDelete: desc.canDelete, deleted,
    "contact.email": Boolean(emailOf(fields, row.values)), "contact.phone": Boolean(phoneOf(fields, row.values)), "contact.company": Boolean(row.accountId),
  };
  function hold(values: Readonly<Record<string, unknown>>) {
    const byField = byFieldId(values);
    if (!Object.keys(byField).length) return;
    // At the version the page shows, by value: a newer write (the merge's own, once the live row has it) or the values retire it.
    const from = row?.version ?? 0;
    setPending((p) => addPending(p, { id, values: byField, version: from, at: performance.now(), from, tag: MERGE_HOLD }));
  }
  function release() {
    setPending((p) => releaseTagged(p, MERGE_HOLD));
  }
  const page: Page = { object, id, desc, row, shown, listedVersion: listed?.version ?? null, settling, hasPending: pending.length > 0, deleted, team, seesSome, ctx, page: shape.page, refresh, inDialog, saveField, hold, release, mayFindPeople, crm: { claims, follows } };
  return (
    shape.provider(<Frame object={object} id={id} plural={desc.pluralLabel} inDialog={inDialog}>
      {readError && <ReadFailure message={readError} retry={() => { setReadError(""); setAttempt((n) => n + 1); }} retained />}
      <ModulePanels revision={`${generation}:${row.version}`} page={object === "account" ? "company" : "person"} record={id} enabled={!inDialog}
        fallback={(kind) => {
          const original = { ...page, page: page.page.filter((s) => s.component === kind) };
          return original.page.length ? (object === "account" ? <AccountSections {...original} /> : <ContactSections {...original} />) : undefined;
        }}
        renderSections={(replaced) => {
          const visible = { ...page, page: page.page.filter((s) => !replaced.has(s.component)) };
          return <div key={generation}>{object === "account" ? <AccountSections {...visible} /> : <ContactSections {...visible} />}</div>;
        }} />
      {object === "account" && !deleted && <CompanySystems key={`systems:${id}:${String(valueOf(fields, row.values, "domain") ?? "")}`} accountId={id} />}
      {object === "account" && !deleted && <CompanyWebFacts key={`${id}:${String(valueOf(fields, row.values, "domain") ?? "")}`} accountId={id} onPeopleAdded={refresh} onPeopleAccess={setMayFindPeople} />}
    </Frame>)
  );
}

/** The first action the page offers for `runs` in `host`, or null when the recipe leaves it out. */
const offerOf = (p: Page, section: PageSection, host: "fields", runs: ActionId, here: Context = {}) =>
  offered(sectionActions(section), host, [runs], { ...p.ctx, ...here }, {}, p.object)[0] ?? null;

const userName = (team: TeamMember[] | undefined) => (uid: string) => team?.find((u) => u._id === uid)?.name ?? "A teammate";
/** How a timeline names each kind of activity it logs, from the recipe's logActivity, or null when it logs none. */
function logLabel(p: Page, section: PageSection) {
  const action = sectionActions(section).find((a) => a.runs === "kernel.logActivity");
  // A timeline has nothing to show for a disabled log button, so a recipe's false `enabled` hides it.
  const offer = action && offered([action], "timeline", [action.runs], p.ctx, {}, p.object)[0];
  if (!action || !offer || offer.disabled) return null;
  return (kind: ActivityObject) => offered([action], "timeline", [action.runs], p.ctx, { kind: KIND_LABEL[kind] }, p.object)[0]?.label ?? KIND_LABEL[kind];
}

function partyHeaderControls(p: Page, actions: readonly PageAction[], host: "header" | RecordActionHost, menu?: boolean) {
  const { object, id, row, shown, desc: { fields }, team } = p;
  const statusField = fields.find((f) => f.apiName === "status"), ownerField = fields.find((f) => f.apiName === "ownerId");
  const lookupAccountId = object === "contact" && row.accountId ? row.accountId : undefined;
  const controls = actions.flatMap((a): ReactNode[] => {
    const matches = host === "actionBar" || a.runs === "kernel.findEmail" || a.runs === "kernel.findPhone" ? [a] : actions;
    const [control] = offered(matches, host, [a.runs], p.ctx, {}, object);
    if (control?.action.id !== a.id) return [];
    const { label, disabled } = control;
    if (a.runs === "kernel.setStatus" && statusField) {
      return [<StatusSelect key={a.id} label={label} disabled={disabled} value={(valueOf(fields, shown.values, "status") as AccountStatus | undefined) ?? "new"} onChange={(next) => void p.saveField(statusField, next)} />];
    }
    if (a.runs === "kernel.setOwner" && ownerField) {
      return [<SelectField key={a.id} aria-label={label} disabled={disabled} value={(valueOf(fields, shown.values, "ownerId") as string | undefined) ?? ""}
        onValueChange={(v) => void p.saveField(ownerField, v || null)}
        options={[{ value: "", label: "Unassigned" }, ...(team ?? []).filter((u) => u.isActive).map((u) => ({ value: u._id, label: u.name }))]} />];
    }
    if ((a.runs === "kernel.findEmail" || a.runs === "kernel.findPhone") && lookupAccountId) {
      const kind = a.runs === "kernel.findEmail" ? "email" : "phone";
      return [<FindContactInfo key={a.id} menu={menu} kind={kind} label={label} disabled={disabled} accountId={lookupAccountId} contactId={id} name={row.title || "this person"} className="py-1.5" onFound={p.refresh} />];
    }
    if (a.runs === "kernel.restore") return [<ArchiveButton key={a.id} menu={menu} page={p} archived={false} label={label} disabled={disabled} />];
    if (a.runs === "kernel.archive") return [<ArchiveButton key={a.id} menu={menu} page={p} archived label={label} disabled={disabled} />];
    if (a.runs === "kernel.merge") return [<MergeButton key={a.id} menu={menu} page={p} label={label} disabled={disabled} />];
    return [];
  });
  return controls;
}

function usePartyRecordBlocks(p: Page) {
  return useRecordBlockRenderers({
    data: { object: p.object, id: p.id, desc: p.desc, title: p.row.title, values: p.row.values, version: p.row.version, team: p.team,
      companyId: p.object === "contact" ? p.row.accountId || undefined : undefined },
    shown: p.shown,
    page: p.page, context: p.ctx,
    actions: (actions, host, control) => partyHeaderControls(p, actions, host, control?.menu),
    refresh: () => p.refresh(),
  });
}

/** The sections an account's page and a contact's page draw the same way. */
function partyRenderers(p: Page, title: { aside?: ReactNode; extra?: ReactNode; citations?: readonly FitCitation[] }): Pick<Renderers<ComponentOf<Party>>, "header" | "fields" | "history"> {
  const { object, id, desc, row, shown, deleted, team } = p;
  const fields = desc.fields;
  // A hidden custom field stays out of Details; its history still reads its label. A person's other emails and phones are edited on their primary's row.
  const shownFields = fields.filter((f) => !f.hidden && hasOwnRow(object, f));
  const groups = groupFields(p.page, shownFields).filter((g) => g.fields.length > 0);
  const lastFields = groups.at(-1)?.section;
  return {
    header: (section, { held }) => {
      const controls = partyHeaderControls(p, sectionActions(section), "header");
      return (
        <div className="record-header">
          <div>
            <div className="text-xs font-medium text-muted-foreground">{desc.label}</div>
            <h1 className="font-display text-3xl font-semibold">{shown.title || "Untitled"}</h1>
            {title.aside}
            {deleted && <p className="mt-1 text-sm text-destructive">Archived. Restore it to edit.</p>}
          </div>
          <div className="record-header-actions">{held}{controls}<RunRule object={object} id={id} title={row.title} deleted={deleted} companyId={object === "contact" ? row.accountId || undefined : undefined} /></div>
        </div>
      );
    },
    fields: (section) => {
      const group = groups.find((g) => g.section === section);
      if (!group) return null;
      const edit = offerOf(p, section, "fields", "kernel.editField");
      const readOnly = (f: FieldDescription) => !edit || edit.disabled || desc.readOnlyFields.includes(f.apiName);
      const followedBy = (f: FieldDescription) => p.crm.follows?.filter((x) => x.object === object && x.field === groupOf(object, f.apiName)).map((x) => CRM_NAME[x.provider]) ?? [];
      const creditOf = (f: FieldDescription) => citationOf(title.citations ?? [], f.fieldId, shown.values[f.fieldId])?.dataset;
      const field = (f: FieldDescription) => (
        <div key={f.fieldId} className="grid grid-cols-[minmax(6rem,10rem)_minmax(0,1fr)] items-center gap-3 border-b border-border py-1.5 last:border-b-0 [&>*]:min-w-0 [&>*]:break-words">
          <dt className="text-xs font-medium text-muted-foreground">
            {f.label}
            {followedBy(f).length > 0 && <span className="mt-0.5 block text-[10px]" title="An admin set this field to always follow the CRM">Follows {followedBy(f).join(" and ")}: an edit here lasts until its next sync</span>}
          </dt>
          <dd>
            {f.apiName === "updatedAt" ? (
              <span className="block px-2 py-1 text-sm">{new Date(row.updatedAt).toLocaleString()}</span>
            ) : f.type === "lookup" ? (
              <LookupField field={f} value={shown.values[f.fieldId] as CellValue | undefined} version={shown.version} readOnly={readOnly(f)} onSave={(next, startedAt) => p.saveField(f, next, startedAt)} />
            ) : (
              <InlineField {...(primaryListOf(object, f, shown.values) ?? { field: f, value: shown.values[f.fieldId] as CellValue | undefined })} version={shown.version} team={team} readOnly={readOnly(f)} onSave={(next, startedAt) => p.saveField(f, next, startedAt)} />
            )}
            {creditOf(f) && <span className="block px-2 text-[10px] text-muted-foreground">{creditOf(f)}</span>}
            {p.crm.claims?.filter((c) => c.field === f.fieldId).map((c) => (
              <CrmFieldNote key={c.id} claim={c} canTake={!readOnly(f)} fields={fields} team={team} noun={object === "account" ? "company" : "person"} onUsed={() => void p.refresh()} />
            ))}
          </dd>
        </div>
      );
      return <><FieldGroups groups={[{ title: section.title, collapsed: Boolean(section.collapsed), fields: group.fields }]} field={field} />{section === lastFields && title.extra}</>;
    },
    history: (section) => row.stream ? (
      <History streamId={row.stream as Id<"canonEntities">} fields={fields} team={team} onUndone={(restored) => { p.release(); void p.refresh({ restored }); }} scoped={p.seesSome} refresh={row} title={section.title} />
    ) : (
      <section className="border border-border bg-card p-4">
        <h2 className="mb-2 text-xs font-medium text-muted-foreground">{section.title ?? "History"}</h2>
        <p className="text-sm text-muted-foreground">No changes yet.</p>
      </section>
    ),
  };
}

/** Archive the record, or restore it. An archived record leaves lists, search, reports and agents; the toast's Undo brings it back. */
function ArchiveButton({ page: p, archived, label, disabled, menu }: { menu?: boolean; page: Page; archived: boolean; label: string; disabled: boolean }) {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  async function setArchived(to: boolean) {
    if (!session.isActive()) return;
    setBusy(true);
    let refresh: Promise<void> | undefined;
    await session.run((client) => client.action(api.records.bulkRegister, {
      object: p.object, op: to ? "delete" : "restore", ids: [p.id], batchKey: crypto.randomUUID(),
    }), (out) => {
      const problem = out.results[0]?.result.errors?.[0]?.message;
      if (problem) void viewerToast(session).error(problem);
      else if (to) void viewerToast(session).success("Archived", { action: { label: "Undo", onClick: () => void setArchived(false) } });
      else void viewerToast(session).success("Restored");
      refresh = p.refresh();
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
    try { await refresh; } finally { if (session.isActive()) setBusy(false); }
  }
  const Icon = archived ? Archive : Undo2;
  return <RecordActionControl menu={menu} disabled={busy || disabled} onClick={() => void setArchived(archived)} className={btn}><Icon className="h-3 w-3" /> {label}</RecordActionControl>;
}

function MergeButton({ page: p, label, disabled, menu }: { menu?: boolean; page: Page; label: string; disabled: boolean }) {
  const session = useViewerSession();
  const router = useRouter();
  const inspection = useRecordInspection();
  function onMerged(survivorId: string, { values, version, loserIds }: Merged) {
    // A list under a quick view takes the losers off at once, as its own merge does.
    const removed = { object: p.object, ids: loserIds };
    if (survivorId === p.id) {
      p.hold(values);
      void p.refresh({ removed });
      return;
    }
    // The survivor's page opens next: it shows the values the merge gave it until its reads have them.
    rememberSaved(session, [{ object: p.object, id: survivorId, values, version, tag: MERGE_HOLD }]);
    if (p.inDialog && inspection) {
      p.inDialog.onSaved([], undefined, undefined, false, { removed });
      inspection.open({ object: p.object, id: survivorId });
    } else router.push(recordHref(p.object, survivorId));
  }
  return <MergeWith menu={menu} object={p.object} id={p.id} title={p.row.title || p.id} label={label} disabled={disabled} onMerged={onMerged} />;
}

/** A company's own reads past its row: its fit, contacts and field history, its activities, and the ICP that scored it. */
/**
 * The company's own snapshot (fit, score history, citations). `rowKey` is the page's row by content: an edit changes
 * it, so the snapshot reads again; a live overlay that leaves the row as it was does not.
 */
function useCompany(id: string, live: boolean, rowKey: string) {
  const session = useViewerSession();
  const [data, setData] = useState<GetResponse | null | undefined>(undefined);
  const { activities, moduleActivityUnavailable } = useActivities({ object: "account", id });
  const versions = useQuery(api.icpVersions.list);
  const icps = useQuery(api.icpsInterface.list)?.icps;
  const citations = useScopedQuery(api.canonEntities.fitCitations, api.canonEntities.fitCitationsScoped, { recordId: id });
  useEffect(() => {
    if (!live) return;
    let on = true;
    void session.run((client) => client.action(api.records.get, { id }), (r) => { if (on) setData(r); }, () => { if (on) setData(null); });
    return () => { on = false; };
  }, [session, id, live, rowKey]);
  const active = versions?.at(-1);
  const icpName = (icpId: string) => icps?.find((i) => i.key === icpId)?.name ?? "an ICP";
  const account = data?.account;
  const explanation = account && active ? (active.gates ? explainGates(account, active.gates, account.fit, icpName) : explainFit(account, active.weights, account.fit)) : null;
  return { data, activities, moduleActivityUnavailable, versions, citations, explanation };
}

/** Whether the company is a customer: what someone said of it, else what the register worked out from its won deals. */
function CompanyCustomer({ page: p, derived }: { page: Page; derived: boolean | undefined }) {
  const field = p.desc.fields.find((f) => f.apiName === "customerStatus");
  if (!field || field.hidden) return null;
  const said = valueOf(p.desc.fields, p.shown.values, "customerStatus");
  const customer = isCustomerRow({ customerStatus: said, isCustomer: derived ?? p.row.values.isCustomer });
  return <CustomerSelect value={customer} onChange={p.ctx.canEdit && !p.desc.readOnlyFields.includes("customerStatus") ? (next) => void p.saveField(field, next) : undefined} />;
}

function AccountSections(p: Page) {
  const { id, row, listedVersion, settling, hasPending, team } = p;
  const registerVersion = (row as { registerVersion?: number }).registerVersion ?? null;
  const rowKey = useMemo(() => JSON.stringify([row.version, registerVersion, listedVersion, settling, hasPending, row.status, row.title, row.values]), [row, registerVersion, listedVersion, settling, hasPending]);
  const company = useCompany(id, !p.deleted, rowKey);
  const { data, explanation } = company;
  const domain = valueOf(p.desc.fields, row.values, "domain");
  const shared = partyRenderers(p, {
    aside: <div className="flex flex-wrap items-center gap-x-3 gap-y-1">{typeof domain === "string" && domain ? (
      safeDomainUrl(domain)
        ? <a href={safeDomainUrl(domain)!} target="_blank" rel="noreferrer noopener" className="mt-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline">{domain} <ExternalLink className="h-3 w-3" /></a>
        : <span className="mt-1 inline-flex text-sm text-muted-foreground">{domain}</span>
    ) : null}<CompanyCustomer page={p} derived={data?.account.isCustomer} /></div>,
    citations: company.citations ?? [],
    extra: data ? <p className="text-xs text-muted-foreground">Source: {data.account.source} · version {data.account.version} · segments: {data.account.segmentIds.join(", ") || "—"}</p> : null,
  });
  const scoreHistory = (title?: string) => data ? (
    <ScoreHistory account={data.account} fieldHistory={data.history} activities={company.activities} contactIds={data.contacts.map((c) => c.id)} versions={company.versions} title={title} />
  ) : null;
  const renderers: Renderers<ComponentOf<"account">> = {
    ...shared,
    ...usePartyRecordBlocks(p),
    ...dataRenderers({ id, values: row.values, ...(data ? { company: { domain: data.account.domain, ...(data.account.stream ? { stream: data.account.stream } : {}) } } : {}) }, p.desc.fields, "account", p.ctx),
    fitBar: () => (data ? <FitBar fit={data.account.fit} explanation={explanation} /> : null),
    whyFit: (section, { held }) => data ? (
      <WhyThisFit title={section.title} explanation={explanation} citations={company.citations ?? []} values={{ industry: data.account.industry, country: data.account.country, employees: data.account.employees }}>
        {held}
      </WhyThisFit>
    ) : null,
    scoreHistory: (section, { within }) => within ? scoreHistory(section.title) : data ? <section className="border border-border bg-card p-4">{scoreHistory(section.title)}</section> : null,
    timeline: (section) => data ? (
      <AccountTimeline accountId={id} domain={data.account.domain} stream={data.account.stream} contacts={data.contacts} fieldHistory={data.history} activities={company.activities}
        moduleActivityUnavailable={company.moduleActivityUnavailable} userName={userName(team)} log={logLabel(p, section)} title={section.title} />
    ) : null,
    topSignals: (section) => data ? (
      <TopSignals domain={data.account.domain} title={section.title}>
        {sectionActions(section).length > 0 && <SignalsStatus actions={sectionActions(section)} ctx={p.ctx} />}
      </TopSignals>
    ) : null,
    companyDeals: (section) => data ? <CompanyDeals companyId={id} name={data.account.name} domain={data.account.domain} stream={data.account.stream} title={section.title} actions={sectionActions(section)} ctx={p.ctx} /> : null,
    peopleAcrossDeals: (section) => data ? <PeopleAcrossDeals companyId={id} domain={data.account.domain} stream={data.account.stream} currentIds={new Set(data.contacts.map((c) => c.id))} title={section.title} /> : null,
    related: (section) => <CompanyRelations accountId={id} domain={data?.account.domain} mayFindPeople={p.mayFindPeople} placed={{ actions: sectionActions(section), ctx: p.ctx }} />,
  };
  return <PageSections object="account" page={p.page} stage={null} renderers={renderers} />;
}

function ContactSections(p: Page) {
  const { id, row, team, desc } = p;
  const replies = useReplies(id);
  const enquiries = useEnquiries({ contactId: id });
  const taskEmail = useTaskEmail(id);
  /** An email of theirs to this person that never went, to write again. */
  const [again, setAgain] = useState<{ id: string; n: number; /** Until it is out. */ restored?: Restored } | null>(null);
  const unsent = again?.id === id ? again : null;
  const aiFields = useContactAiFields();
  const aiAnswers = useContactAnswers([id], aiFields);
  const fields = desc.fields;
  const linkedinUrl = fields.some((f) => f.apiName === "linkedinUrl") && typeof row.values.linkedinUrl === "string" ? row.values.linkedinUrl : null;
  const noAddress = fields.some((f) => f.apiName === "email") && !emailOf(fields, row.values);
  // On after an address came in while this page was open, to say where a look found it.
  const [lacked, setLacked] = useState<string | null>(null);
  if (noAddress && lacked !== id) setLacked(id);
  const reaching = useReach(id, row.version, (noAddress || lacked === id) && !p.deleted);
  const renderers: Renderers<ComponentOf<"contact">> = {
    ...partyRenderers(p, {}),
    ...usePartyRecordBlocks(p),
    ...dataRenderers({ id, values: row.values }, desc.fields, "contact", p.ctx),
    aiFields: (section) => aiFields.length > 0 ? <AiFieldsPanel fields={aiFields} answers={aiAnswers?.[id]} contactId={id} actions={sectionActions(section)} ctx={p.ctx} title={section.title} /> : null,
    related: (section) => <ContactRelations key={JSON.stringify([id, row.accountId, row.values.linkedinUrl])} contactId={id} placed={{ actions: sectionActions(section), ctx: p.ctx }} />,
    callPanel: (section) => <CallContact contactId={id} phone={phoneOf(fields, row.values)} actions={sectionActions(section)} ctx={p.ctx} title={section.title} />,
    // A role that can't see addresses isn't told there is none.
    composeEmail: (section) => <><TaskEmailNote task={taskEmail.task} />{!p.deleted && <div className="mb-3 empty:hidden"><UnconfirmedEmails on={{ contactId: id }} onAgain={(restored) => setAgain((was) => ({ id, n: (was?.n ?? 0) + 1, restored }))} /></div>}{lacked === id && reaching.reach?.alone === false && <FoundAddress look={reaching.look} email={emailOf(fields, row.values)} />}<ComposeEmail key={`${id} ${taskEmail.key} ${unsent?.n ?? 0}`} restored={unsent?.restored} start={taskEmail.task?.start} onSent={() => { taskEmail.sent(); setAgain((was) => was && { ...was, restored: undefined }); }} noEmail={!fields.some((f) => f.apiName === "email")} reply={replies.rows.find((r) => r.wrote)} enquiry={enquiries.rows[0]?.said.find((s) => s.state === "waiting")} contactId={id} name={row.title || "This person"} accountId={row.accountId || null} email={emailOf(fields, row.values)}
      linkedinUrl={linkedinUrl} phone={phoneOf(fields, row.values)} mayFillPhone={Boolean(p.ctx.canEdit) && !desc.readOnlyFields.includes("phone")} version={row.version}
      mayFillEmail={Boolean(p.ctx.canEdit) && !desc.readOnlyFields.includes("email") && !desc.readOnlyFields.includes("emailStatus")} onFound={p.refresh} reaching={noAddress ? reaching : undefined} actions={sectionActions(section)} ctx={p.ctx} title={section.title} /></>,
    timeline: (section) => <ContactTimeline contactId={id} accountId={row.accountId || null} userName={userName(team)} log={logLabel(p, section)} title={section.title} />,
  };
  return <>
    {!p.deleted && <ContactRules person={{ id, name: row.title || "This person" }} onChange={() => void replies.reload()} />}
    {noAddress && <WriteLead reach={reaching.reach} contactId={id} name={row.title || "this person"} linkedinUrl={linkedinUrl} phone={phoneOf(fields, row.values)} version={row.version} actions={p.page.filter((s) => s.component === "composeEmail").flatMap(sectionActions)} ctx={p.ctx} />}
    {!p.deleted && <BuyerReplies askedAbove replies={replies} heading={replies.rows[0]?.wrote === false ? "Someone else answered" : replies.rows[0]?.first ? "They wrote to you" : "They replied"} className="mb-6" />}
    {/* A reply that waits has them in its row. */}
    {!p.deleted && replies.ready && !replies.rows.some((r) => r.wrote) && <div className="mb-6 empty:hidden"><OfferedTimes to={{ person: { id, name: row.title || "This person" } }} /></div>}
    {!p.deleted && <EnquiryList enquiries={enquiries} heading="From your website form" className="mb-6" />}
    <PageSections object="contact" page={p.page} stage={null} renderers={renderers} />
  </>;
}
