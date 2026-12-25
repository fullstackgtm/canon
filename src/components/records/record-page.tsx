"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { waitForList } from "./list-operations";

import { RecordBlocks } from "./record-blocks";
import { pageKind, shows } from "../../../recipes/catalog";
import { RecordActionControl } from "@/components/ui/record-action-control";
import { dataRenderers } from "./data-section";
import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { Archive, Undo2, UserCheck } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { ModulePanels } from "../modules/module-panels";
import type { Id } from "../../../convex/_generated/dataModel";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { FIELD_EDITOR, InlineField, typedValue, type CellValue, type FieldDescription, type FieldSave, type ObjectDescription, type TeamMember } from "./fields";
import { DealFollowUp, DealTimeline, LeadTimeline } from "@/components/crm/signals-ui";
import { DealPlay, NO_PLAY, playPart, type RecordRenderers } from "@/components/crm/deal-play-frame";
import type { PageSection, PageSpec } from "../../../recipes";
import { offered } from "../../../recipes/actions";
import { BASE_PAGES } from "../../../recipes/_basePages.generated";
import { DEAL_FRAME, groupFields, isFieldsSection, sectionActions } from "../../../recipes/page";
import { PageSections, type Inner } from "./page-sections";
import { ConvertLeadDialog } from "./convert-lead";
import { saveOf, saveProblem } from "./board-move";
import { landed, useEditedRow } from "./record-edits";
import { LookupField } from "./lookup-field";
import { useWorkspaceMoney } from "./money";
import { DealRelations } from "./related-lists";
import { DealGaps } from "@/components/crm/deal-gaps";
import { RecordEnquiries } from "@/components/crm/enquiries";
import { FieldGroups, Frame, History, SOURCE_LABEL, btn, type InDialog } from "./record-parts";
import { RecordMissing, RecordOpening } from "./record-opening";
import { RunRule } from "./run-rule";
import { RecordSummary } from "./record-summary";
import { RecordBoundary } from "./record-boundary";
import { CRM_NAME, CrmFieldNote } from "./crm-note";
import { groupOf } from "../../../convex/lib/canon/personHold";
import { announceDealStage, RecordLink, STAGE_FIELDS } from "./record-context";
import { RegisterRecordPage } from "./register-page";
import { DealProducts } from "./deal-products";
import { dealStagePath } from "./deal-stage-path";
import { FoundField } from "./found-entry";
import { DealPipelineRail } from "./deal-pipeline-rail";
import { useShapeMode } from "./shape/shape-mode";
import { useCustomizeEngaged } from "@/components/customize/customize-mode";

/** Any record but a deal: its fields, timeline and history in one block. */
const RECORD_PAGE: PageSpec = [{ component: "fieldGrid" }];
/**
 * A deal page written before its recipe could place the header, products, credit splits and apps (`oldFrame`, from
 * the recipe's version) draws them where they always were. Those aren't the recipe's, so customize mode doesn't offer
 * them. A newer page that leaves them all out shows none.
 */
const framed = (page: PageSpec, old: boolean): PageSpec => !old || page.some((s) => DEAL_FRAME.includes(s.component)) ? page : [
  { component: "header", actions: [{ id: "archive", label: "Archive", runs: "kernel.archive" }, { id: "restore", label: "Restore", runs: "kernel.restore" }] },
  ...page, { component: "products" }, { component: "splits" }, { component: "apps" },
];

type WritableObject = "lead" | "task" | "note" | "call" | "meeting" | "offering" | "product";
type EditableObject = WritableObject | "deal";

/** A page laid out by a recipe draft instead of the workspace's recipe in force: the recipe editor's preview. */
export type PreviewLayout = { layoutTree?: import("../../../recipes/layout").LayoutTree; page: PageSpec; hasPlays: boolean };

export function RecordPage({ object, id, inDialog, layout }: { object: string; id: string; inDialog?: InDialog; layout?: PreviewLayout }) {
  // Accounts and contacts are register rows, named by their record-service id rather than a stream id.
  if (object === "account" || object === "contact") return <RegisterRecordPage object={object} id={id} inDialog={inDialog} layout={layout?.page} layoutTree={layout?.layoutTree} />;
  return <LedgerRecordPage object={object} id={id} inDialog={inDialog} layout={layout} />;
}

/** A record over the page it was opened from. Escape, a click outside or the back button closes it. */
export function RecordDialog({ object, id, onClose, onSaved }: { object: string; id: string; onClose: () => void } & InDialog) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        className="record-dialog rounded-none max-h-[90dvh] gap-0 overflow-hidden p-0 sm:max-w-5xl"
        // Escape in a field being edited cancels that edit only; the field handles it.
        onEscapeKeyDown={(e) => { if (document.activeElement?.closest(FIELD_EDITOR)) e.preventDefault(); }}
      >
        <DialogTitle className="sr-only">Record</DialogTitle>
        <RecordBoundary key={JSON.stringify([object, id])} onClose={onClose}>
          <div className="record-dialog-body"><RecordPage object={object} id={id} inDialog={{ onSaved }} /></div>
        </RecordBoundary>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A ledger record's formula and rollup values (CP7c). The record service computes them as it lists, and the hot row
 * holds none, so they are read by id, again whenever the record's version moves (once the projector has applied it).
 */
function useComputedValues(object: string, id: string, desc: ObjectDescription | null | undefined, version: number | undefined) {
  const session = useViewerSession();
  const [values, setValues] = useState<Readonly<Record<string, CellValue>>>({});
  const computed = Boolean(desc?.fields.some((f) => f.type === "formula"));
  useEffect(() => {
    if (!computed || version === undefined) return;
    let current = true;
    void session.run(async (client) => {
      for (let attempt = 0; attempt < 6 && current; attempt++) {
        const row = (await client.action(api.objects.list, { object, filter: [{ field: "id", op: "eq", value: id }], limit: 1 }).catch(() => null))?.rows[0];
        if (row && row.version >= version) return row.values;
        await waitForList(client, 250);
      }
    }, (next) => { if (current && next) setValues(next as Record<string, CellValue>); }, () => undefined);
    return () => {
      current = false;
    };
  }, [session, object, id, computed, version]);
  return values;
}

function LedgerRecordPage({ object, id, inDialog, layout }: { object: string; id: string; inDialog?: InDialog; layout?: PreviewLayout }) {
  const desc = useQuery(api.objects.describe, { object });
  const streamId = id as Id<"canonEntities">;
  const record = useQuery(api.objects.get, { streamId });
  // `record` is what is saved, so everything read by it waits for the save; `shown` has the edits still saving too.
  const { shown: edited, save } = useEditedRow(object, id, record, desc?.titleFieldId);
  const pipelines = useQuery(api.pipelines.list, object === "deal" ? {} : "skip");
  const computed = useComputedValues(object, id, desc, record?.version);
  const team = useQuery(api.users.list) as TeamMember[] | undefined;
  const workspaceMoney = useWorkspaceMoney();
  const splitTeam = useQuery(api.objects.splitMembers, object === "deal" && record && desc?.fields.some((f) => f.type === "splits") ? { streamId } : "skip");
  const session = useViewerSession();
  // What a CRM says about the deal's fields where a person's value held (lib/canon/personHold.ts).
  const crmClaims = useQuery(api.fieldClaims.forRecord, object === "deal" ? { streamId } : "skip");
  // Deal fields an admin set to always follow a CRM: a person's edit there lasts until the CRM's next write.
  const follows = useQuery(api.crmDisagreements.follows, object === "deal" ? {} : "skip");
  const [busy, setBusy] = useState(false);
  const [roster, setRoster] = useState<{ companyId: string | null; domain: string | null; members: string }>();
  const [peopleRevision, setPeopleRevision] = useState(0);
  const [relationsRevision, setRelationsRevision] = useState(0);
  const [converting, setConverting] = useState(false);
  // The workspace's deal page recipe lays out a deal: its play's sections and the record's, in its order.
  // Just the deal page's own recipe (recipes.dealPage), not forOrg's catalogue of every recipe and point.
  const recipe = useQuery(api.recipeViews.dealPage, object === "deal" && !layout ? {} : "skip");
  // The play's code starts downloading once the page is known to have one, while the record is still being read.
  playPart.usePart(object === "deal" && !inDialog && Boolean(layout ? layout.hasPlays : recipe?.hasPlays));
  // Shape mode (prototype): an admin reshapes the deal page in words and judges it on this page.
  const custom = pageKind(object) === "custom";
  const customLayout = useQuery(api.recipeViews.workspacePage, custom && !layout ? { slug: object } : "skip");
  const shapeRecipeId = !layout && !inDialog ? (object === "deal" ? recipe?.id : custom ? customLayout?.recipeId ?? "canon-base" : null) ?? null : null;
  // The editable recipe.md only once the pencil is engaged: at rest the page draws the layered sections above.
  const engaged = useCustomizeEngaged();
  const recipeMarkdown = useQuery(api.workspaceRecipes.markdown, shapeRecipeId && !custom && engaged ? { recipeId: shapeRecipeId } : "skip");
  const shape = useShapeMode({ object, layoutTree: layout?.layoutTree ?? (custom ? customLayout?.layoutTree : recipe?.layoutTree), base: layout?.page ?? (custom ? customLayout?.sections ?? RECORD_PAGE : recipe?.sections ?? RECORD_PAGE), markdown: shapeRecipeId ? recipeMarkdown?.markdown ?? null : null, recipeId: shapeRecipeId, revision: recipeMarkdown?.revision ?? null, recipeTitle: custom ? customLayout?.recipeTitle ?? desc?.label : recipe?.title });

  // A refusal comes before any wait: the opening page shows the clicked name, which must not outlast it.
  if (desc === null || record === null || (record && record.object !== object)) return <RecordMissing object={object} id={id} />;
  if (desc === undefined || record === undefined || (object === "deal" && !layout && recipe === undefined)) return <RecordOpening object={object} id={id} inDialog={inDialog} />;

  const shown = edited ?? record;
  // A record with no hot row and a stream past the read cap is shown as of an older version: never edit that as if current.
  const writable = desc.writable && record.lifecycle.status === "active" && record.complete;
  const fields = (desc as ObjectDescription).fields;
  const splitField = object === "deal" ? fields.find((f) => f.apiName === "splitAllocations" && !f.hidden) : undefined;
  // Why a deal was lost is a question only for a lost one.
  const noLoss = object === "deal" && !shown.values.lossReason && !(shown.values.isClosed === true && shown.values.isWon !== true);
  const shownFields = fields.filter((f) => !f.hidden && f !== splitField && !(noLoss && f.apiName === "lossReason"));
  // A deal's money is in its own currency; any other record's in the workspace's.
  const money = typeof shown.values.currency === "string" && shown.values.currency && object === "deal" ? { ...workspaceMoney, currency: shown.values.currency } : workspaceMoney;

  function refreshRelations(companyLinked: boolean) {
    setRelationsRevision((value) => value + 1);
    if (companyLinked) void session.run((client) => client.action(api.dealGapActions.checkNow, { streamId }), () => undefined,
      () => undefined);
  }

  async function saveField(field: FieldDescription, value: CellValue, startedAt: number): Promise<FieldSave> {
    function refused(problem: string): FieldSave {
      // Said wherever the person is by now: the page may have closed since they made the edit.
      void viewerToast(session).error(`${field.label} wasn't saved: ${problem}`);
      return { problem };
    }
    const out = await save({ key: crypto.randomUUID(), values: { [field.fieldId]: typedValue(field, value) }, shownAt: shown.version, startedAt },
      (client, expectedVersion) => client.action(api.objects.writeScoped, { object: object as EditableObject, streamId, values: { [field.apiName]: value } as never, expectedVersion }));
    if (!out) return { problem: null };
    if (out.status === "failed") return refused(getErrorMessage(out.cause));
    const problem = saveProblem(out);
    if (problem) return refused(problem);
    if (out.status === "proposed") void viewerToast(session).success(`${field.label} change proposed for review`);
    inDialog?.onSaved(saveOf(out), [object]);
    if (landed(out) && object === "deal" && STAGE_FIELDS.includes(field.apiName)) announceDealStage(session, streamId, "version" in out ? out.version : undefined);
    if (landed(out) && object === "deal" && field.apiName === "companyId") refreshRelations(!!value);
    return { problem: null };
  }

  async function lifecycle(op: "delete" | "restore") {
    if (!session.isActive()) return;
    setBusy(true);
    const args = { object: object as WritableObject, streamId, expectedVersion: record!.version };
    await session.run((client) => op === "delete"
      ? client.mutation(api.objects.remove, args)
      : client.mutation(api.objects.restore, args), (r) => {
      setBusy(false);
      const problem = saveProblem(r);
      if (problem) void viewerToast(session).error(problem);
      else if (r.status === "proposed") void viewerToast(session).success(op === "delete" ? "Archive proposed for review" : "Restore proposed for review");
      else void viewerToast(session).success(op === "delete" ? "Archived" : "Restored");
      inDialog?.onSaved(saveOf(r), [object]);
    }, (cause) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }

  const deleted = record.lifecycle.status === "deleted";
  const active = record.lifecycle.status === "active";
  const dealPage = object === "deal" ? layout ? { sections: layout.page, hasPlays: layout.hasPlays } : recipe ?? undefined : undefined;
  const playMounted = Boolean(dealPage?.hasPlays) && !inDialog && active;
  const page: PageSpec = object === "deal" ? framed(shapeRecipeId ? shape.page : dealPage?.sections ?? [], !layout && Boolean(recipe?.oldFrame)) : layout?.page ?? (custom ? shape.page : RECORD_PAGE);
  const toGroups = (groups: ReturnType<typeof groupFields<FieldDescription>>) =>
    groups.filter((g) => g.fields.length > 0).map((g) => ({ section: g.section, title: g.section.title, collapsed: Boolean(g.section.collapsed), fields: g.fields }));
  const sectionGroups = toGroups(groupFields(page, shownFields));
  const gridGroups = object === "deal" ? toGroups(groupFields(BASE_PAGES.deal, shownFields)) : [{ title: "Details", collapsed: false, fields: shownFields }];
  const lastFields = page.filter(isFieldsSection).at(-1);
  const stage = shown.values.stage;
  const stageSteps = pipelines ? dealStagePath(pipelines, typeof stage === "string" ? stage : undefined).steps : undefined;
  const stageChoices = stageSteps?.filter((step) => step.active);
  const stageNote = stageSteps?.find((step) => step.selected)?.note;
  const renderField = (f: FieldDescription) => {
    const isDealStage = object === "deal" && f.apiName === "stage" && f.type === "picklist";
    const meta = record.meta[f.fieldId];
    return (
      <div key={f.fieldId} className="grid grid-cols-[minmax(6rem,10rem)_minmax(0,1fr)] items-center gap-3 record-field-row border-b border-border last:border-b-0 [&>*]:min-w-0 [&>*]:break-words">
        <dt className="record-label">
          {f.label}
          {meta?.state === "contested" && <span className="ml-1 text-amber-600" title="Sources disagree on this value">· contested</span>}
          {(() => {
            const crms = follows?.filter((x) => x.object === "deal" && x.field === groupOf("deal", f.apiName)).map((x) => CRM_NAME[x.provider]) ?? [];
            return crms.length > 0 && <span className="mt-0.5 block normal-case tracking-normal record-meta" title="An admin set this field to always follow the CRM">Follows {crms.join(" and ")}: an edit here lasts until its next sync</span>;
          })()}
          {meta?.sourceKind && meta.sourceKind !== "user" && (
            // The value shown is another source's: a person's edit wins only while it is the newest fact.
            <span className="mt-0.5 block normal-case tracking-normal record-meta" title="The value shown comes from this source">from {SOURCE_LABEL[meta.sourceKind] ?? meta.sourceKind}</span>
          )}
        </dt>
        <dd className="record-value">
          {f.apiName === "createdAt" || f.apiName === "updatedAt" ? (
            <span className="block px-2 py-1 record-value">{new Date(f.apiName === "createdAt" ? record.createdAt : record.updatedAt).toLocaleString()}</span>
          ) : f.type === "lookup" ? (
            <LookupField field={f} value={shown.values[f.fieldId] as CellValue | undefined} version={shown.version} readOnly={!writable || desc.readOnlyFields.includes(f.apiName)} onSave={(next, expected) => saveField(f, next, expected)} />
          ) : (
            <InlineField field={f} picklistChoices={isDealStage ? stageChoices : undefined} value={(f.type === "formula" ? computed[f.fieldId] : shown.values[f.fieldId]) as CellValue | undefined} version={shown.version} team={f.type === "splits" ? splitTeam : team} money={money} readOnly={!writable || desc.readOnlyFields.includes(f.apiName) || (isDealStage && !stageChoices)} onSave={(next, expected) => saveField(f, next, expected)} />
          )}
          {isDealStage && stageNote && <span className="block px-2 record-meta">{stageNote}</span>}
          {crmClaims?.filter((c) => c.field === f.fieldId).map((c) => <CrmFieldNote key={c.id} claim={c} canTake={writable && !desc.readOnlyFields.includes(f.apiName)} fields={fields} team={team} money={money} />)}
        </dd>
      </div>
    );
  };
  const version = <p className="record-meta">Version {record.version}</p>;
  const dealCompanyId = object === "deal" && typeof record.values.companyId === "string" ? record.values.companyId : null;
  const timeline = object === "deal" ? <DealTimeline dealId={id} companyId={dealCompanyId} userName={(user) => team?.find((u) => u._id === user)?.name ?? "A teammate"} />
    : object === "lead" ? <LeadTimeline leadId={id} userName={(user) => team?.find((u) => u._id === user)?.name ?? "A teammate"} /> : null;
  const history = <History streamId={streamId} fields={fields} team={[...(team ?? []), ...(splitTeam ?? [])]} />;
  const relationsKey = JSON.stringify([streamId, record.values.companyId, relationsRevision]);
  const related = object === "deal" ? <DealRelations key={relationsKey} members={roster?.members} domain={roster && roster.companyId === record.values.companyId ? roster.domain ?? undefined : undefined} streamId={streamId} onChanged={() => setPeopleRevision((n) => n + 1)} /> : null;
  // A merged record is neither archived nor restored; it lives on in the one it merged into.
  const canArchive = Boolean(desc.canDelete && desc.writable && record.complete && record.lifecycle.status !== "merged");
  const archiveButton = (label: string, disabled?: boolean, menu?: boolean, key = "archive") => <RecordActionControl key={key} menu={menu} disabled={busy || disabled} onClick={() => void lifecycle("delete")} className={btn}><Archive className="h-3 w-3" /> {label}</RecordActionControl>;
  const restoreButton = (label: string, disabled?: boolean, menu?: boolean, key = "restore") => <RecordActionControl key={key} menu={menu} disabled={busy || disabled} onClick={() => void lifecycle("restore")} className={btn}><Undo2 className="h-3 w-3" /> {label}</RecordActionControl>;
  function header(actions: ReactNode) {
    return (
      <div className="record-header">
        <div>
          <div className="record-label">{desc!.label}</div>
          <h1 className="record-title">{shown.title || "Untitled"}</h1>
          {deleted && <p className="mt-1 record-value text-destructive">Archived. Restore it to edit.</p>}
          {!record!.complete && (
            <p className="mt-1 record-value text-amber-600">This record&apos;s history is too long to read here, so it shows version {record!.version}, which may not be current. It can&apos;t be edited on this page.</p>
          )}
          {record!.lifecycle.status === "merged" && <p className="mt-1 record-value text-muted-foreground">Merged into another record.</p>}
        </div>
        <div className="record-header-actions">{actions}{!deleted && <RunRule object={object} id={streamId} title={record!.title} companyId={object === "deal" && typeof record!.values.companyId === "string" ? record!.values.companyId : undefined} />}</div>
      </div>
    );
  }
  // A section the recipe folds opens on its title.
  const folded = (section: PageSection, fallback: string, body: ReactNode) => section.collapsed && body ? (
    <details className="record-panel">
      <RecordSummary className="record-panel-pad">{section.title ?? fallback}</RecordSummary>
      <div data-record-fold-body>{body}</div>
    </details>
  ) : body;
  const context = { canEdit: writable, canDelete: canArchive, deleted };
  const stageField = object === "deal" && writable && !desc.readOnlyFields.includes("stage") ? fields.find((f) => f.apiName === "stage") : undefined;
  const stageMove = stageField && pipelines ? { stage: typeof stage === "string" ? stage : null, pipelines, move: (to: string) => saveField(stageField, to, shown.version) } : null;
  const followUp = (stage: Inner["stage"]) => object === "deal" && active && <div className="mb-6 empty:hidden"><DealFollowUp key={id} dealId={id} companyId={dealCompanyId} sections={page.filter((s) => shows(s, stage ?? null))} page={page} context={context} stages={stageMove} /></div>;
  const recordSections: Omit<RecordRenderers, keyof typeof import("../../../recipes/blocks").RECORD_PROPS> = {
    ...dataRenderers({ id, values: record.values }, desc.fields, "deal", { canEdit: writable, deleted, stage: typeof record.values.stage === "string" ? record.values.stage : "in" }),
    // A deal's header offers the archive and restore its recipe lists, in its order.
    header: (section, { stage, loading }) => {
      const drawn = <>
        {header(sectionActions(section).flatMap((a) => offered([a], "header", [a.runs], { canEdit: writable, canDelete: canArchive, deleted, ...(stage ? { stage } : {}) }, {}, "deal").map((o) =>
          a.runs === "kernel.restore" ? restoreButton(o.label, o.disabled) : a.runs === "kernel.archive" ? archiveButton(o.label, o.disabled) : null)))}
        {!loading && followUp(stage)}
        {/* The deal's missing company and people, up front: Canon's proposals to accept or dismiss (convex/dealGaps.ts). */}
        {!inDialog && !deleted && <div className="mb-6"><DealGaps streamId={streamId} onChanged={refreshRelations} /></div>}
      </>;
      // The play draws this header again when it arrives, so until then nothing in it can be typed in or started.
      return loading ? <fieldset disabled className="contents">{drawn}</fieldset> : drawn;
    },
    stageRail: (section) => typeof stage === "string" ? <DealPipelineRail stage={stage} title={section.title ?? "Stage rail"} collapsed={section.collapsed} /> : null,
    products: (section) => folded(section, "Products", <DealProducts deal={streamId} version={record.version} amount={typeof record.values.amount === "number" ? record.values.amount : null} currency={String(record.values.currency ?? "USD")} active={active && record.complete} canEditAmount={writable && !desc.readOnlyFields.includes("amount")} title={section.title ?? "Products"} />),
    splits: (section) => folded(section, "Credit splits", splitField ? (
      <section aria-label={section.title ?? "Credit splits"} className="record-panel record-panel-pad">
        <h2 className="record-block-heading record-section-title mb-2">{section.title ?? "Credit splits"}</h2>
        <InlineField field={splitField} value={shown.values[splitField.fieldId] as CellValue | undefined} version={shown.version} team={splitTeam} readOnly={!writable || desc.readOnlyFields.includes(splitField.apiName)} onSave={(next, expected) => saveField(splitField, next, expected)} />
      </section>
    ) : null),
    apps: (section) => folded(section, "Apps", inDialog ? null : <ModulePanels page="deal" record={id} />),
    fields: (section) => {
      const group = sectionGroups.find((g) => g.section === section);
      return group ? <><FieldGroups groups={[group]} field={renderField} />{section === lastFields && version}</> : null;
    },
    timeline: () => timeline,
    history: () => history,
    related: () => related,
    fieldGrid: (section) => {
      const body = (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="grid grid-cols-[minmax(0,1fr)] content-start gap-4"><FieldGroups groups={gridGroups} field={renderField} />{version}</div>
            <div className="grid grid-cols-[minmax(0,1fr)] content-start gap-6">{timeline}{history}</div>
          </div>
          {related}
        </>
      );
      return section.collapsed && !inDialog && active ? (
        <details>
          <RecordSummary className="mb-4 record-panel record-panel-pad">{section.title ?? "Record details & history"}</RecordSummary>
          {body}
        </details>
      ) : body;
    },
  };
  const converted = typeof record.values.convertedAt === "number" ? record.values.convertedAt : null;
  return (
    <Frame object={object} id={id} plural={desc.pluralLabel} inDialog={inDialog}>
      {object !== "deal" && !page.some((s) => s.component === "highlights") && header(
        <>
          {object === "lead" && !converted && !deleted && writable && (
            <button type="button" onClick={() => setConverting(true)} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}><UserCheck className="h-3 w-3" /> Convert</button>
          )}
          {canArchive && (deleted ? restoreButton("Restore") : archiveButton("Archive"))}
        </>,
      )}
      <FoundField fields={shownFields} values={shown.values} />
      {converted && (
        <p className="mb-4 border border-border bg-muted/40 px-3 py-2 record-value">
          Converted {new Date(converted).toLocaleDateString()}
          {[["account", record.values.convertedAccountId, "company"], ["contact", record.values.convertedContactId, "person"], ["deal", record.values.convertedDealId, "deal"]].flatMap(([o, id, noun]) =>
            typeof id === "string" && id ? [<span key={o as string}> · <RecordLink object={o as string} id={id} className="underline">View {noun as string}</RecordLink></span>] : [])}
        </p>
      )}
      {object === "lead" && (
        <ConvertLeadDialog leadId={id} open={converting} onClose={() => setConverting(false)} onConverted={() => inDialog?.onSaved([])} />
      )}
      {!deleted && <RecordEnquiries object={object} id={id} />}
      {!page.some((s) => s.component === "header") && followUp(null)}
      {shape.provider(<RecordBlocks
        data={{ object, id, title: record.title, values: { ...record.values, ...computed }, desc, version: record.version, team, splitTeam,
          ...(object === "deal" && typeof record.values.companyId === "string" ? { companyId: record.values.companyId } : {}) }}
        shown={{ title: shown.title, values: { ...shown.values, ...computed }, version: shown.version }}
        page={page} context={context} save={saveField}
        actions={(actions, host, control) => offered(actions, host, ["kernel.archive", "kernel.restore"], context, {}, pageKind(object))
          .map(({ action, label, disabled }) => action.runs === "kernel.restore" ? restoreButton(label, disabled, control?.menu, action.id) : archiveButton(label, disabled, control?.menu, action.id))}
      >{(blocks) => {
        const renderers = { ...recordSections, ...blocks };
        return playMounted
          ? <DealPlay onRoster={setRoster} relationsKey={`${relationsKey}:${peopleRevision}`} streamId={id} amount={typeof record.values.amount === "number" ? record.values.amount : null} currency={typeof record.values.currency === "string" ? record.values.currency : null} closeDate={typeof record.values.closeDate === "string" ? record.values.closeDate : null} team={team} page={page} record={renderers} />
          : <PageSections object={custom ? "custom" : "deal"} page={page} stage={null} renderers={{ ...NO_PLAY, ...renderers }} />;
      }}</RecordBlocks>)}
    </Frame>
  );
}
