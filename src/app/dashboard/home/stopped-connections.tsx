"use client";

import Link from "next/link";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import { useLinkMailbox } from "@/components/crm/link-mailbox";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";

type Stop = FunctionReturnType<typeof api.connectionStops.open>[number];

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const NAME = { hubspot: "HubSpot", salesforce: "Salesforce" } as const;

function words(stop: Stop): { title: string; detail: string } {
  const { kind, address } = stop;
  if (stop.missed) {
    const [from, to] = [day(stop.missed.from), day(stop.missed.to)];
    return { title: `Some mail to ${address} was not read`, detail: `Canon could not read what arrived ${from === to ? `on ${from}` : `from ${from} to ${to}`}. Check your mailbox for replies from those days.` };
  }
  const since = day(stop.since);
  if (kind === "mailbox" && stop.reason) return { title: `${{ google: "Gmail", microsoft: "Outlook", imap: "Your mailbox" }[stop.provider ?? "google"]} stopped`, detail: `${stop.reason} Canon has not read ${address} since ${since}. Replies that arrived since then are not on this page yet.` };
  if (kind === "mailbox") return { title: `${{ google: "Gmail", microsoft: "Outlook", imap: "Your mailbox" }[stop.provider ?? "google"]} needs you to sign in again`, detail: `Canon has not read ${address} since ${since}. Replies that arrived since then are not on this page yet.` };
  if (kind === "calendar" && stop.reason) return { title: "Your calendar stopped", detail: `${stop.reason} Canon has not read it since ${since}. Meetings booked, moved or canceled since then are not right on this page.` };
  if (kind === "calendar") return { title: "Your calendar link stopped working", detail: `Canon has not read your calendar since ${since}. Meetings booked, moved or canceled since then are not right on this page.` };
  if (kind === "chatgpt") return { title: "ChatGPT needs you to sign in again", detail: `Your plan stopped on ${since}. Until you sign in again Canon can’t draft, research or read your conversations for you.` };
  return stop.canFix
    ? { title: `${NAME[kind]} needs a new sign-in`, detail: `It no longer lets Canon in. Changes made there since ${since} may be missing here.` }
    : { title: `${NAME[kind]} is not up to date here`, detail: `Changes made there since ${since} may be missing. ${stop.fixers.length ? `${new Intl.ListFormat(undefined, { type: "disjunction" }).format(stop.fixers)} can sign Canon in again.` : "An admin can sign Canon in again."}` };
}

/** Connections that stopped and what is missing because of it, each with the way to the sign-in (convex/connectionStops.ts). Nothing while all work. */
export function StoppedConnections() {
  const stops = useOptionalQuery(api.connectionStops.open, {})?.filter((stop) => stop.shown);
  const { mine } = useViewerSnapshot();
  const { busy: linking, link } = useLinkMailbox();
  const { busy, run, session } = useViewerTask();
  if (!stops?.length) return null;
  const action = (stop: Stop) => {
    const { missed } = stop;
    if (!stop.canFix || mine.preview) return null;
    if (missed) return <button type="button" className="view-action shrink-0 bg-background" disabled={busy}
      onClick={() => void run((client) => client.mutation(api.connectionStops.dismissMissed, { id: stop.id, to: missed.to }), () => undefined, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); })}>Got it</button>;
    // Someone else has to act, as the words say.
    if (stop.fix === "admin" || stop.fix === "blocked") return null;
    if (stop.ownMailbox) return <Link className="view-action view-action-primary shrink-0" href="/dashboard/integrations/gmail">{stop.fix === "app" ? "Enter a new secret" : "Link again"}</Link>;
    if (stop.kind === "mailbox") return <button type="button" className="view-action view-action-primary shrink-0" disabled={linking} onClick={() => link(stop.provider ?? "google")}>Sign in again</button>;
    return <Link className="view-action view-action-primary shrink-0" href={`/dashboard/integrations/${stop.kind}`}>{stop.fix === "app" ? "Enter a new secret" : stop.kind === "calendar" && !stop.reason ? "Paste a new link" : "Sign in again"}</Link>;
  };
  return (
    <section aria-label="Connections that need you">
      <ul className="divide-y divide-warning/40 border border-warning/40 bg-warning/10">
        {stops.map((stop) => {
          const { title, detail } = words(stop);
          return (
            <li key={`${stop.id} ${stop.missed?.to ?? ""}`} className="flex flex-wrap items-center justify-between gap-3 px-3 py-3 text-sm">
              <div className="min-w-0 flex-1 basis-60">
                <p className="font-medium">{title}</p>
                <p className="break-words text-muted-foreground">{detail}</p>
              </div>
              {action(stop)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
