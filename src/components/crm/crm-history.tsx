"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { cn } from "@/lib/utils";

type Provider = "hubspot" | "salesforce";
type History = NonNullable<FunctionReturnType<typeof api.crmHistory.status>>;

const NAME: Record<Provider, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };
/** What comes in, each with the part of the read it is in (convex/crmHistory.ts status `skipped`). */
const WHAT: Record<Provider, ReadonlyArray<readonly [what: string, part: string]>> = {
  hubspot: [["calls", "calls"], ["meetings", "meetings"], ["notes", "notes"], ["emails", "emails"], ["tasks", "tasks"], ["the people on each deal", "dealContacts"]],
  salesforce: [["open leads", "Lead"], ["calls", "Task"], ["meetings", "Event"], ["notes", "ContentDocument"], ["emails", "Task"], ["tasks", "Task"], ["the people on each opportunity", "OpportunityContactRole"]],
};
/** What stays with Import: it adds fields and records a workspace may not want. */
const ONLY_IMPORT: Record<Provider, string> = {
  hubspot: "Custom properties and field history come from Import.",
  salesforce: "Custom fields, custom objects and field history come from Import.",
};
/** The counts shown, by what each CRM's run counts (convex/crmHistory.ts status). */
const COUNTED: Record<Provider, ReadonlyArray<readonly [label: string, objects: readonly string[]]>> = {
  hubspot: [["calls", ["calls"]], ["meetings", ["meetings"]], ["notes", ["notes"]], ["emails", ["emails"]], ["tasks", ["tasks"]]],
  salesforce: [["leads", ["Lead"]], ["tasks, calls and emails", ["Task"]], ["meetings", ["Event"]], ["notes and files", ["Note", "ContentDocument"]], ["people on opportunities", ["OpportunityContactRole"]]],
};
const SALESFORCE_PART: Record<string, string> = { Lead: "leads", Task: "tasks, calls and emails", Event: "meetings", Note: "classic notes", ContentDocument: "notes and files", OpportunityContactRole: "the people on each opportunity" };

/** One of them, where dropping the s is not enough. */
const ONE: Record<string, string> = { "tasks, calls and emails": "task, call or email", "notes and files": "note or file", "people on opportunities": "person on an opportunity" };

const list = (items: readonly string[]) => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(items);

function countsText({ provider, counts }: History) {
  const parts = COUNTED[provider].flatMap(([label, objects]) => {
    const n = counts.filter((c) => objects.includes(c.object)).reduce((sum, c) => sum + c.count, 0);
    return n ? [`${n.toLocaleString()} ${n === 1 ? ONE[label] ?? label.replace(/s$/, "") : label}`] : [];
  });
  return parts.length ? list(parts) : null;
}

/** What the connection could not read, and what lets it. */
function skippedText(provider: Provider, part: string) {
  if (provider === "salesforce") return `Left out: ${SALESFORCE_PART[part] ?? part}. The connected Salesforce user can't read ${part} records. Give that user access, and the next sync brings them in.`;
  if (part === "files") return "Files attached to notes show only their HubSpot id, because the connection can't read files. Allow files in HubSpot (files.read and files.ui_hidden.read on a service key), then disconnect and connect again to get their names and links.";
  const what = part === "dealContacts" ? "the people on each deal" : part === "contactCompanies" ? "people's other companies" : part === "parents" ? "parent companies" : part;
  return `Left out: ${what}. The HubSpot connection can't read them. Allow ${part === "emails" ? "sales-email-read" : "them"} in HubSpot (Edit on a service key), or connect again to be asked for it, and they come in with the next sync.`;
}

const at = (time: number) => new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Whether a CRM's calls, meetings, notes, emails, tasks and deal people are in Canon, how fresh they are, and the way to bring them in. */
export function CrmHistory({ provider, onImport, className }: { provider: Provider; onImport?: boolean; className?: string }) {
  const history = useQuery(api.crmHistory.status, { provider });
  const { busy, run } = useViewerTask();
  if (!history) return null;
  const { state, keeps, refreshing, canBring, whoCan } = history;
  const crm = NAME[provider];
  const read = WHAT[provider].flatMap(([name, part]) => (history.skipped.includes(part) || (part === "Lead" && history.leadsNext) ? [] : [name]));
  const what = `${crm}’s ${list(read)}`;
  const counted = countsText(history);
  const syncNow = onImport ? "Choose Sync now under Connection" : "Choose Sync now";
  const idle = state === "none" || state === "stopped" || (state === "done" && !keeps && !refreshing);

  return (
    <div className={cn("space-y-2 text-sm text-muted-foreground", className)} data-testid="crm-history" data-state={state}>
      <p role="status">
        {state === "none" && `Not in Canon yet: ${what}. They come in on the records already here, with their dates and owners.`}
        {state === "unsynced" && `Not in Canon yet: ${what}. They come in after a sync that finishes, and the last one failed. ${syncNow} to try again.`}
        {state === "waiting" && `${what} come in next, once the sync finishes. You can leave this page.`}
        {state === "running" && `Bringing in ${what}. ${counted ? `So far: ${counted}. ` : ""}You can leave this page. It carries on by itself.`}
        {state === "stopped" && `Bringing in ${what} stopped. ${history.error ?? ""} What came in stays, and nothing is added twice.`}
        {state === "done" && <>
          {read.length > 0 && `${what} are in${history.asOf ? `, up to ${at(history.asOf)}` : ""}. `}
          {refreshing ? "What changed since is coming in now." : keeps ? `Each sync brings what changed. ${syncNow} to bring it sooner.` : "They are not kept up to date yet."}
          {counted && ` The last full read had ${counted}.`}
          {` What is deleted in ${crm} stays in Canon.`}
        </>}
      </p>
      {state === "done" && history.error && !refreshing && <p className="text-warning">The last update stopped. {history.error} {keeps && "The next sync tries again."}</p>}
      {history.leadsNext && <p>{refreshing ? "Your open leads are coming in now." : keeps ? `Your open leads come in with the next sync. ${syncNow} to bring them sooner.` : "Your open leads are not in Canon yet."}</p>}
      {history.leadsLeft && <p data-testid="leads-left">
        {history.leadsLeft.count.toLocaleString()} open {history.leadsLeft.count === 1 ? "lead" : "leads"} made before {new Date(history.leadsLeft.since).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}, with no activity since, stayed in Salesforce.{" "}
        {canBring && !refreshing && <button type="button" onClick={() => void run((client) => client.mutation(api.crmHistory.bring, { provider, allLeads: true }))} disabled={busy} className="view-action">Bring those in too</button>}
      </p>}
      {history.leadsRefused && <div data-testid="leads-refused">
        <p>{history.leadsRefused.count.toLocaleString()} {history.leadsRefused.count === 1 ? "lead" : "leads"} did not come in:</p>
        <ul className="list-disc pl-5">{history.leadsRefused.reasons.map((why, i) => <li key={i} className="break-words">{why}</li>)}</ul>
        {history.leadsRefused.count > history.leadsRefused.reasons.length && <p>And {(history.leadsRefused.count - history.leadsRefused.reasons.length).toLocaleString()} more.</p>}
      </div>}
      {history.skipped.map((part) => <p key={part} className="text-warning">{skippedText(provider, part)}</p>)}
      {idle && (canBring ? (
        <p>
          <button type="button" onClick={() => void run((client) => client.mutation(api.crmHistory.bring, { provider }))} disabled={busy} className="view-action">
            {state === "stopped" ? "Carry on" : state === "done" ? "Bring in what changed, and keep it up to date" : "Bring them in"}
          </button>{" "}
          Nothing is written to {crm}.
        </p>
      ) : (
        <p>{whoCan.length ? `${list(whoCan)} can bring them in.` : "An admin can bring them in."}</p>
      ))}
      {!onImport && (
        <p>
          {ONLY_IMPORT[provider]}{" "}
          <Link href={`/dashboard/integrations/${provider}/import`} className="text-primary underline-offset-2 hover:underline">Open Import</Link>
        </p>
      )}
    </div>
  );
}

/** What of a CRM's history says who was spoken to, and could not be read. */
const unread = ({ provider, state, skipped }: History) => (state !== "done" ? [] : WHAT[provider].flatMap(([name, part]) => (["calls", "meetings", "emails"].includes(name) && skipped.includes(part) ? [name] : [])));

/** Each connected CRM whose calls, meetings or emails are not in Canon. Undefined while loading. */
export function useMissingHistory(): History[] | undefined {
  const hubspot = useQuery(api.crmHistory.status, { provider: "hubspot" });
  const salesforce = useQuery(api.crmHistory.status, { provider: "salesforce" });
  if (hubspot === undefined || salesforce === undefined) return undefined;
  return [hubspot, salesforce].filter((h): h is History => h !== null && (h.state !== "done" || unread(h).length > 0));
}

/** A sentence where leads would be listed, when the connected Salesforce user may not read them. */
export function MissingLeads() {
  const salesforce = useQuery(api.crmHistory.status, { provider: "salesforce" });
  return salesforce?.skipped.includes("Lead") ? (
    <p className="mt-2 text-xs text-warning" data-testid="missing-leads">
      Canon can’t read Salesforce’s leads, so none come in from there. <Link className="underline" href="/dashboard/integrations/salesforce">See how to allow it</Link>
    </p>
  ) : null;
}

/** Why advice on who to call can't count what was said before Canon. */
export function MissingHistory({ missing }: { missing: readonly History[] }) {
  return missing.map((history) => {
    const { provider, state, canBring, whoCan } = history;
    const left = unread(history);
    if (left.length) return (
      <p key={provider} className="mb-2 text-xs text-warning" data-testid="missing-history">
        {`Canon can’t read ${NAME[provider]}’s ${list(left)}, so this may miss people you already spoke to. `}
        <Link className="underline" href={`/dashboard/integrations/${provider}`}>See how to allow it</Link>
      </p>
    );
    const coming = state === "waiting" || state === "running";
    return (
      <p key={provider} className="mb-2 text-xs text-warning" data-testid="missing-history">
        {coming ? `${NAME[provider]}’s calls, meetings and emails are still coming in, so this can’t say yet who you already spoke to.`
          : `${NAME[provider]}’s calls, meetings and emails are not in Canon yet, so this can’t say who you already spoke to. `}
        {state === "unsynced" ? <>The last sync failed. <Link className="underline" href={`/dashboard/integrations/${provider}`}>See why</Link></>
          : !coming && (canBring ? <Link className="underline" href={`/dashboard/integrations/${provider}`}>Bring them in</Link> : `${whoCan.length ? list(whoCan) : "An admin"} can bring them in.`)}
      </p>
    );
  });
}
