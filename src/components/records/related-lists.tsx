"use client";

import { EmploymentCheck } from "@/components/crm/employment-check";
import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerClient, ViewerOutcome } from "@/lib/viewer-session";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { RecordLink, useRecordsSaved } from "./record-context";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Related, RelatedCompany, RelatedPerson } from "../../../convex/associations";
import { DEAL_ROLES, ROLE_LABEL, seniorityLabel, type DealRole } from "../../../convex/lib/committee";
import { DealCommittee } from "@/components/crm/deal-committee";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { RecordPicker, useLookupTarget, type PickedRecord } from "./lookup-field";
import { withChanges, type RelatedChange } from "./pending-edits";
import { useRelatedChanges, type ChangeOf, type RelatedLists } from "./use-related-changes";
import { CRM_NAME, CrmNote, CrmParentNote, CrmRoleNotes } from "./crm-note";
import { EmailOnFile, FindContactInfo } from "@/components/crm/find-contact-info";
import { FIND_PEOPLE_ID } from "@/components/crm/company-people";
import { AiCell, useContactAiFields, useContactAnswers } from "@/components/research/ai-cell";
import { ContactResearchMenu } from "@/components/research/research-menu";
import { AiFieldDialog } from "@/components/research/ai-field-dialog";
import { SelectField } from "@/components/ui/select";
import type { Context } from "../../../recipes";
import { offered, type ActionId, type Offer, type PageAction } from "../../../recipes/actions";

const linkBtn = "py-1 text-xs text-muted-foreground underline hover:text-foreground disabled:opacity-50 sm:py-0";

/** Data a panel loads, reread after every change it makes. */
function useLoaded<T>(load: (client: ViewerClient) => Promise<T>, onChanged: () => void, members?: string) {
  const session = useViewerSession();
  const [value, setValue] = useState<T | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void session.run(load, (r) => { if (live) setValue(r); }, () => { if (live) setValue(null); });
    return () => { live = false; };
  }, [session, load, members]);
  const run = useCallback(async (change: (client: ViewerClient) => Promise<unknown>, done?: string) => {
    if (!session.isActive()) return;
    setBusy(true);
    let reread: Promise<ViewerOutcome> | undefined;
    const complete = () => {
      if (done) void viewerToast(session).success(done);
      setBusy(false);
    };
    await session.run(change, () => {
      onChanged();
      reread = session.run(load, (value) => { setValue(value); complete(); }, (cause) => {
        void viewerToast(session).error(getErrorMessage(cause));
        setValue(null);
        complete();
      });
    }, (cause) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(cause));
    });
    await reread;
  }, [session, load, onChanged]);
  return { value, busy, run };
}

/** An item of a related list as the page draws it: a company or a person, `pending` while only a change of the person's shows it. */
type Shown = { id: string; primary: boolean; name: string; pending?: true } & Partial<Omit<RelatedCompany, "id" | "primary" | "name">> & Partial<Omit<RelatedPerson, "id" | "primary" | "name">>;
/** Run one action, with the change it makes to the lists shown from the click on, then read the lists again. */
type Run = (action: (client: ViewerClient) => Promise<unknown>, change?: ChangeOf<Shown>, done?: string) => Promise<void>;

/** As associations.related orders a company's people: those whose primary company it is first, then by name. */
const byPrimaryThenName = <P extends { primary: boolean; name: string }>(people: P[]) => [...people].sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));

/** How a company's or person's related lists take their pending changes (pending-edits.ts withChanges). */
const RELATED_RULES: RelatedLists<Related, Shown> = {
  lists: (v) => (name) => {
    if (v.object === "contact") return name === "companies" ? v.companies : undefined;
    return name === "people" ? v.people : name === "children" ? v.children : name === "parent" ? (v.parent ? [v.parent] : []) : undefined;
  },
  overlay: (v, changes: readonly RelatedChange<Shown>[]) => {
    if (v.object === "contact") return { ...v, companies: withChanges(v.companies as Shown[], "companies", changes) as RelatedCompany[] };
    return {
      ...v,
      people: byPrimaryThenName(withChanges(v.people as Shown[], "people", changes)) as RelatedPerson[],
      children: withChanges(v.children as Shown[], "children", changes) as RelatedCompany[],
      parent: (withChanges((v.parent ? [v.parent] : []) as Shown[], "parent", changes)[0] as RelatedCompany | undefined) ?? null,
    };
  },
};
/** A company the person picked, drawn until a read brings its own row. */
const pickedCompany = (p: PickedRecord): Shown => ({ id: p.id, name: p.title || p.id, domain: null, primary: false });

/** The recipe's actions in a person's or company's related section, and what the page reads (recipes/actions.ts). */
type Placed = { actions: readonly PageAction[]; ctx: Context };
/** The first of `runs` the page offers in its related section, with what it acts on added to the page's reads. */
const offerIn = (object: "account" | "contact", { actions, ctx }: Placed, runs: ActionId, here: Context = {}): Offer | null =>
  offered(actions, "related", [runs], { ...ctx, ...here }, {}, object)[0] ?? null;

function useRelated(object: "account" | "contact", id: string) {
  const session = useViewerSession();
  const [refresh, setRefresh] = useState(0);
  useRecordsSaved(() => setRefresh((n) => n + 1), { object: object === "account" ? "contact" : "account" });
  const load = useCallback((client: ViewerClient) => client.action(api.associations.related, { object, id }), [object, id]);
  const { related, busy, run } = useRelatedChanges(`${object}:${id}`, load, RELATED_RULES, {
    onError: (cause) => void viewerToast(session).error(getErrorMessage(cause)),
    onDone: (message) => void viewerToast(session).success(message),
  }, refresh);
  return { related, busy, run: run as Run };
}

function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="record-panel record-panel-pad">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="record-block-heading record-section-title">{title}</h2>
        {action}
      </div>
      {/* A related table scrolls inside its panel on a phone rather than widening the page. */}
      <div className="overflow-x-auto">{children}</div>
    </section>
  );
}

/** "Add …": a button that opens a search of one object, and runs `onPick` with the record chosen. Absent when the page leaves it out. */
function AddRecord({ object, offer, disabled, onPick, company }: { company?: string; object: "account" | "contact"; offer: Pick<Offer, "label" | "disabled"> | null; disabled: boolean; onPick: (picked: PickedRecord) => void }) {
  const [open, setOpen] = useState(false);
  if (!offer) return null;
  if (!open) return <button type="button" disabled={disabled || offer.disabled} onClick={() => setOpen(true)} className={linkBtn}>{offer.label}</button>;
  return (
    <div className="w-64">
      <RecordPicker object={object} label={`Search ${object === "account" ? "companies" : "people"}`} autoFocus allowAdd company={company} onCancel={() => setOpen(false)} onPick={(p) => { setOpen(false); onPick(p); }} />
    </div>
  );
}

/** In place of a list the viewer's role hides, which would otherwise read as empty. */
const CompanyHidden = () => <p className="text-sm text-muted-foreground">Your role doesn&apos;t show which company a person works at.</p>;

const PrimaryBadge = () => <span className="border border-border px-1.5 py-0.5 text-xs font-medium">Primary</span>;

/**
 * The records of the org's own objects that point at this company, person or deal through a lookup field (CP7d): one panel per
 * (object, lookup field), newest first. Nothing renders when no custom object looks up this kind of record.
 */
export function CustomObjectLists({ target, id }: { target: "account" | "contact" | "deal"; id: string }) {
  const objects = useQuery(api.customObjects.list);
  const panels = (objects ?? []).filter((o) => !o.archived).flatMap((o) => o.lookups.filter((l) => l.lookupTo === target).map((l) => ({ object: o, lookup: l })));
  if (!panels.length) return null;
  return <>{panels.map(({ object, lookup }) => <LookupPanel key={`${object.apiName}:${lookup.apiName}`} object={object} lookup={lookup} id={id} />)}</>;
}

function LookupPanel({ object, lookup, id }: { object: { apiName: string; pluralLabel: string }; lookup: { apiName: string; label: string }; id: string }) {
  const session = useViewerSession();
  const [rows, setRows] = useState<{ id: string; title: string }[] | null>(null);
  const [total, setTotal] = useState(0);
  useEffect(() => {
    let live = true;
    void session.run((client) => client.action(api.objects.list, { object: object.apiName, filter: [{ field: lookup.apiName, op: "eq", value: id }], sort: { field: "updatedAt", dir: "desc" }, limit: 10 }),
      (page) => { if (live) { setRows(page.rows.map((r) => ({ id: r.id, title: r.title }))); setTotal(page.total); } }, () => { if (live) setRows([]); });
    return () => { live = false; };
  }, [session, object.apiName, lookup.apiName, id]);
  return (
    <Panel title={`${object.pluralLabel} (${total}) · ${lookup.label}`}>
      {rows === null ? <p className="text-sm text-muted-foreground">Loading…</p> : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">None yet.</p>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {rows.map((r) => <li key={r.id} className="py-2"><RecordLink object={object.apiName} id={r.id} className="underline">{r.title || "Untitled"}</RecordLink></li>)}
        </ul>
      )}
    </Panel>
  );
}

const OUTCOME = { open: "Open", won: "Won", lost: "Lost" } as const;

/** A contact's companies and the deals they are on, with their role on each. */
export function ContactRelations({ contactId, placed }: { contactId: string; placed: Placed }) {
  const { related, busy, run } = useRelated("contact", contactId);
  const deals = related?.object === "contact" ? related.deals : [];
  return (
    <>
      <ContactCompanies contactId={contactId} related={related} busy={busy} run={run} placed={placed} />
      <Panel title={`Deals (${deals.length})`}>
        {related === undefined ? <p className="text-sm text-muted-foreground">Loading…</p> : deals.length === 0 ? (
          <p className="text-sm text-muted-foreground">Not on a deal yet. Add people to a deal from its page.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {deals.map((d) => (
              <li key={d.streamId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="flex items-baseline gap-2">
                  <RecordLink object={"deal"} id={d.streamId} recordName={d.name} className="underline">{d.name}</RecordLink>
                  <span className="text-xs text-muted-foreground">{d.outcome === "open" ? d.stage ?? "Open" : OUTCOME[d.outcome]}</span>
                </span>
                <span className="border border-border px-1.5 py-0.5 text-xs font-medium">{ROLE_LABEL[d.role]}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <CustomObjectLists target="contact" id={contactId} />
    </>
  );
}

/** A contact's companies: the primary marked, and the page's add, remove and make primary. */
function ContactCompanies({ contactId, related, busy, run, placed }: { contactId: string; related: Related | null | undefined; busy: boolean; run: Run; placed: Placed }) {
  const companies = related?.object === "contact" ? related.companies : [];
  const hidden = related?.companyHidden, locked = related?.companyLocked;
  const linkOffer = locked ? null : offerIn("contact", placed, "kernel.link");
  return (
    <Panel
      title={hidden ? "Companies" : `Companies (${companies.length})`}
      // Whether it becomes their primary is the server's to say (a company this person is at that the caller cannot see,
      // or one deleted, still counts there): shown without a mark until a read has it.
      action={<AddRecord object="account" offer={linkOffer} disabled={busy} onPick={(p) => void run((client) => client.action(api.associations.link, { contactId, accountId: p.id }),
        { list: "companies", add: { ...pickedCompany(p), pending: true } })} />}
    >
      {related === undefined ? <p className="text-sm text-muted-foreground">Loading…</p> : hidden ? <CompanyHidden /> : companies.length === 0 ? (
        <p className="text-sm text-muted-foreground">Not linked to a company yet.</p>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {(companies as Shown[]).map((c) => {
            const row = { "row.primary": c.primary };
            const fixed = c.pending || locked;
            const primary = fixed ? null : offerIn("contact", placed, "kernel.makePrimary", row), remove = fixed ? null : offerIn("contact", placed, "kernel.unlink", row);
            return (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="flex items-baseline gap-2">
                  <RecordLink object={"account"} id={c.id} className="underline">{c.name}</RecordLink>
                  {c.domain && <span className="text-xs text-muted-foreground">{c.domain}</span>}
                  {c.primary && <PrimaryBadge />}
                </span>
                <span className="flex items-center gap-3">
                  {primary && <button type="button" disabled={busy || primary.disabled} onClick={() => void run((client) => client.action(api.associations.makePrimary, { contactId, accountId: c.id }), { list: "companies", primary: c.id }, `${c.name} is now the primary company`)} className={linkBtn}>{primary.label}</button>}
                  {/* Removing the primary makes the oldest remaining company primary, which may be one the caller cannot see:
                      the new primary is the read's to show. */}
                  {remove && <button type="button" disabled={busy || remove.disabled} onClick={() => void run((client) => client.action(api.associations.unlink, { contactId, accountId: c.id }), { list: "companies", remove: c.id })} className={linkBtn}>{remove.label}</button>}
                </span>
                {c.primary && !c.pending && <EmploymentCheck contactId={contactId} accountId={c.id} />}
              </li>
            );
          })}
        </ul>
      )}
      {linkOffer && related?.object === "contact" && related.crmCompanies.map((c) => {
        const crm = CRM_NAME[c.provider];
        const company = <RecordLink object="account" id={c.company.id} recordName={c.company.name} className="underline">{c.company.name}</RecordLink>;
        return (
          <CrmNote key={c.id} action={c.primary ? `Use ${crm}'s primary company` : `Add ${crm}'s company`} take={(client) => client.action(api.associations.useCrmCompany, { id: c.id })}
            done={`${c.company.name} now follows ${crm}`} onUsed={() => void run(async () => undefined)}>
            {c.primary
              ? <>{crm} has {company} as this person&apos;s primary company. Canon keeps the primary a person chose here.</>
              : <>{crm} has this person at {company}. Canon keeps them off it, as a person left it.</>}
          </CrmNote>
        );
      })}
    </Panel>
  );
}

function CompanyLink({ company }: { company: RelatedCompany }) {
  return (
    <span className="flex items-baseline gap-2">
      <RecordLink object={"account"} id={company.id} className="underline">{company.name}</RecordLink>
      {company.domain && <span className="text-xs text-muted-foreground">{company.domain}</span>}
    </span>
  );
}

/** An empty People list leads to Find people, further down the page, once that block has loaded and said whether this member may run it. */
function NoPeople({ mayFind }: { mayFind: boolean | null }) {
  function show() {
    const block = document.getElementById(FIND_PEOPLE_ID);
    block?.scrollIntoView({ block: "center" });
    block?.focus({ preventScroll: true });
  }
  return (
    <div className="space-y-2 text-sm text-muted-foreground">
      <p>No people at this company yet.{mayFind ? " Canon can look for the people to contact here." : mayFind === false && " An admin or manager can run Find people here."}</p>
      {mayFind && <button type="button" onClick={show} className="border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted" data-testid="show-find-people">Find people</button>}
    </div>
  );
}

/** A company's people (each marked by whether this is their primary company) and its parent and child companies, with the page's actions. */
export function CompanyRelations({ accountId, domain, placed, mayFindPeople }: {
  domain?: string;
  accountId: string; placed: Placed;
  /** What the page's Find people block says of this member; null while it loads or where the page has none. */
  mayFindPeople: boolean | null;
}) {
  const { related, busy, run } = useRelated("account", accountId);
  const account = related?.object === "account" ? related : null;
  const people = account?.people ?? [];
  const offer = (runs: ActionId, here?: Context) => offerIn("account", placed, runs, here);
  const hierarchy = { "parent.exists": Boolean(account?.parent) };
  const setParentOffer = offer("kernel.setParent", hierarchy), removeParent = offer("kernel.removeParent", hierarchy), removeChild = offer("kernel.removeChild");
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] content-start gap-6">
      <Panel
        title={account?.companyHidden ? "People" : `People (${people.length})`}
        action={<AddRecord object="contact" company={domain} offer={account?.companyLocked ? null : offer("kernel.link")} disabled={busy} onPick={(p) => void run((client) => client.action(api.associations.link, { contactId: p.id, accountId }),
          // Whether this becomes their primary company is the read's to say: shown without a mark until then.
          { list: "people", add: { id: p.id, name: p.title || p.id, title: null, email: null, phone: null, linkedinUrl: null, primary: false, pending: true } })} />}
      >
        {related === undefined ? <p className="text-sm text-muted-foreground">Loading…</p> : account?.companyHidden ? <CompanyHidden /> : people.length === 0 ? (
          <NoPeople mayFind={placed.ctx.deleted ? null : mayFindPeople} />
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs font-medium text-muted-foreground">
              <tr><th className="py-1">Name</th><th className="py-1">Title</th><th className="py-1">Level</th><th className="py-1">Email</th><th className="py-1">Phone</th><th className="py-1">LinkedIn</th><th className="py-1">Company</th><th /></tr>
            </thead>
            <tbody>
              {(people as Shown[]).map((p) => {
                const row = { "row.primary": p.primary, "row.email": Boolean(p.email), "row.phone": Boolean(p.phone) };
                const remove = p.pending || account?.companyLocked ? null : offer("kernel.unlink", row);
                return (
                <tr key={p.id} className="border-t border-border">
                  <td className="py-2"><RecordLink object={"contact"} id={p.id} recordName={p.name} className="underline">{p.name}</RecordLink></td>
                  <td className="py-2">{p.title ?? "—"}</td>
                  <td className="py-2">{seniorityLabel(p.title ?? undefined) || "—"}</td>
                  {(["email", "phone"] as const).map((kind) => {
                    // A lookup reads the person's domain from their primary company, so it runs from that company's page.
                    const find = p.pending ? null : offer(kind === "email" ? "kernel.findEmail" : "kernel.findPhone", row);
                    return (
                      <td key={kind} className="py-2">
                        {kind === "email" && p.email ? <EmailOnFile email={p.email} status={p.emailStatus} /> : p[kind] ?? (find
                          ? <FindContactInfo kind={kind} label={find.label} disabled={find.disabled} accountId={accountId} contactId={p.id} name={p.name} onFound={() => run(async () => undefined)} />
                          : <span className="text-muted-foreground">—</span>)}
                      </td>
                    );
                  })}
                  <td className="py-2">{p.linkedinUrl ? <a href={p.linkedinUrl} target="_blank" rel="noreferrer" className="underline">profile</a> : "—"}</td>
                  <td className="py-2">{p.pending ? null : p.primary ? <PrimaryBadge /> : <span className="text-xs text-muted-foreground">Also here</span>}</td>
                  <td className="py-2 text-right">{remove && <button type="button" disabled={busy || remove.disabled} onClick={() => void run((client) => client.action(api.associations.unlink, { contactId: p.id, accountId }), { list: "people", remove: p.id })} className={linkBtn}>{remove.label}</button>}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>
      <Panel
        title="Parent company"
        action={<AddRecord object="account" offer={setParentOffer} disabled={busy} onPick={(p) => void run((client) => client.action(api.associations.setParent, { accountId, parentId: p.id }), { list: "parent", replace: true, add: pickedCompany(p) })} />}
      >
        {account?.parent ? (
          <div className="flex items-center justify-between gap-2 text-sm">
            <CompanyLink company={account.parent} />
            {removeParent && <button type="button" disabled={busy || removeParent.disabled} onClick={() => void run((client) => client.action(api.associations.setParent, { accountId, parentId: null }), { list: "parent", replace: true })} className={linkBtn}>{removeParent.label}</button>}
          </div>
        ) : <p className="text-sm text-muted-foreground">No parent company.</p>}
        {setParentOffer && account?.crmParents.map((c) => (
          <CrmParentNote
            key={c.ref}
            accountId={accountId}
            provider={c.provider}
            crmRef={c.ref}
            parent={c.parent ? <RecordLink object="account" id={c.parent.id} className="underline">{c.parent.name}</RecordLink> : null}
            canonHasParent={Boolean(account.parent)}
            onUsed={() => void run(async () => undefined)}
          />
        ))}
      </Panel>
      <Panel
        title={`Child companies (${account?.children.length ?? 0})`}
        action={<AddRecord object="account" offer={offer("kernel.addChild")} disabled={busy} onPick={(p) => void run((client) => client.action(api.associations.setParent, { accountId: p.id, parentId: accountId }), { list: "children", add: pickedCompany(p) })} />}
      >
        {account?.children.length ? (
          <ul className="divide-y divide-border text-sm">
            {account.children.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-2 py-2">
                <CompanyLink company={c} />
                {removeChild && <button type="button" disabled={busy || removeChild.disabled} onClick={() => void run((client) => client.action(api.associations.setParent, { accountId: c.id, parentId: null }), { list: "children", remove: c.id })} className={linkBtn}>{removeChild.label}</button>}
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-muted-foreground">No child companies.</p>}
      </Panel>
      <CustomObjectLists target="account" id={accountId} />
    </div>
  );
}

/**
 * A deal's people on its record page: the buying committee by slot, and
 * everyone on the deal with their role, including people with no slot.
 */
export function DealRelations({ streamId, companyId, members, onChanged }: { members?: string; companyId: string | null; streamId: string; onChanged: () => void }) {
  const load = useCallback((client: ViewerClient) => client.action(api.dealCommittee.forDeal, { streamId }), [streamId]);
  const { value: data, busy, run } = useLoaded(load, onChanged, members);
  const [fieldOpen, setFieldOpen] = useState(false);
  // Add person starts with the deal's company, when the viewer may read its website.
  const domain = useLookupTarget("account", data?.canEdit ? companyId : null)?.values.domain;
  const fields = useContactAiFields();
  const contactIds = data?.members.map((m) => m.contactId) ?? [];
  const answers = useContactAnswers(contactIds, fields);
  if (!data) return null;
  const onSet = (role: DealRole, contactId: string, reason?: string) => run((client) => client.action(api.dealCommittee.setRole, { streamId, contactId, role, ...(reason ? { reason } : {}) }));
  const onRemove = (contactId: string) => run((client) => client.action(api.dealCommittee.removeFromDeal, { streamId, contactId }));
  return (
    <div className="mt-6 grid gap-6">
      <DealCommittee data={data} busy={busy} onSet={onSet} onRemove={onRemove} />
      <Panel
        title={`People (${data.members.length})`}
        action={<div className="flex flex-wrap items-center gap-3">
          {contactIds.length > 0 && <ContactResearchMenu selectedIds={contactIds} />}
          <button type="button" className={linkBtn} onClick={() => setFieldOpen(true)}>Add AI column</button>
          {data.canEdit && <AddRecord object="contact" company={typeof domain === "string" ? domain : undefined} offer={{ label: "Add person", disabled: false }} disabled={busy} onPick={(p) => void onSet("involved", p.id)} />}
        </div>}
      >
        {data.members.length === 0 ? <p className="text-sm text-muted-foreground">No one on this deal yet.</p> : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs font-medium text-muted-foreground">
              <tr><th className="py-1">Name</th><th className="py-1">Title</th><th className="py-1">Role</th>
                {fields.map((f) => <th key={f.slug} className="px-3 py-1" title={f.question}>{f.label}</th>)}
                <th /></tr>
            </thead>
            <tbody>
              {data.members.map((m) => (
                <tr key={m.contactId} className="border-t border-border">
                  <td className="py-2"><RecordLink object={"contact"} id={m.contactId} recordName={m.name} className="underline">{m.name}</RecordLink>
                    <EmploymentCheck contactId={m.contactId} /></td>
                  <td className="py-2">{m.title ?? "—"}</td>
                  <td className="py-2">
                    {data.canEdit ? (
                      <SelectField aria-label={`Role of ${m.name}`} value={m.role} disabled={busy} onValueChange={(v) => void onSet(v as DealRole, m.contactId)}
                        options={DEAL_ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }))} />
                    ) : ROLE_LABEL[m.role]}
                  </td>
                  {fields.map((f) => <td key={f.slug} className="min-w-48 max-w-sm px-3 py-2"><AiCell field={f} answer={answers?.[m.contactId]?.[f.slug]} /></td>)}
                  <td className="py-2 text-right">
                    {data.canEdit && <button type="button" disabled={busy} onClick={() => void onRemove(m.contactId)} className={linkBtn}>Remove</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {data.canEdit && <CrmRoleNotes roles={data.crmRoles} roleLabel={(r) => ROLE_LABEL[r as DealRole]} onUsed={() => void run(async () => undefined)}
          personLink={(id, name) => <RecordLink object="contact" id={id} className="underline">{name}</RecordLink>} />}
      </Panel>
      {fieldOpen && <AiFieldDialog open={fieldOpen} onOpenChange={setFieldOpen} defaultEntityType="contact" />}
      <CustomObjectLists target="deal" id={streamId} />
    </div>
  );
}
