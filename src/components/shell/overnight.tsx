"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { Switch } from "@/components/ui/switch";
import { useOutboundAvailable } from "@/hooks/use-outbound-available";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";

/** When a search runs, in the reader's own time. */
export const searchTime = (at: number) =>
  new Date(at).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function Next({ at }: { at?: number }) {
  return at === undefined ? null : <span className="text-muted-foreground">Next search: {searchTime(at)}.</span>;
}

const HIDDEN_KEY = "canon-overnight-hidden";
const HIDDEN_MAX = 30;

/** On every page: the first thing the daily imports or the signup market map left for the reader. Home lists them all. */
export function OvernightBanner() {
  const items = useOptionalQuery(api.shell.overnight, {});
  const [hidden, setHidden] = useState<string[] | null>(null);
  useEffect(() => {
    let saved: unknown = [];
    try { saved = JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? "[]"); } catch { /* No storage: hidden until reload. */ }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHidden(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []);
  }, []);
  if (!items || !hidden) return null;
  const news = items.filter((item) => item.kind !== "scheduled" && !hidden.includes(item.id));
  // That the first search is still to come matters only while there is nothing else to say.
  const shown = news.some((item) => item.kind !== "first") ? news.filter((item) => item.kind !== "first") : news;
  const item = shown[0];
  if (!item) return null;
  function hide(id: string) {
    const next = [id, ...(hidden ?? [])].slice(0, HIDDEN_MAX);
    setHidden(next);
    try { window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(next)); } catch { /* Hidden until reload. */ }
  }
  return (
    <section aria-label="Daily imports" className="mx-4 mt-4 flex items-start gap-3 border border-border bg-muted/30 px-4 py-3 text-sm md:mx-6">
      <p className="min-w-0 flex-1">
        <span className="font-medium">{item.message}</span>{" "}
        <Next at={item.nextAt} />{" "}
        <Link className="underline" href={item.href}>{item.action}</Link>
        {shown.length > 1 && <>{" · "}<Link className="text-muted-foreground underline" href="/dashboard/home#daily-imports">{shown.length - 1} more on Home</Link></>}
      </p>
      <button type="button" aria-label="Hide this message" onClick={() => hide(item.id)} className="shrink-0 p-1 text-muted-foreground hover:text-foreground"><X className="size-4" /></button>
    </section>
  );
}

function EmailSwitch({ choice }: { choice: { moduleId: string; on: boolean } }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  return (
    <label className="flex items-center gap-3 px-4 py-3 text-xs text-muted-foreground">
      <Switch checked={choice.on} disabled={!!mine.preview} aria-label="Email me when an import waits for me" onCheckedChange={(on) => {
        if (mine.preview) return;
        void session.run(
          (client) => client.mutation(api.outbound.setEmailChoice, { moduleId: choice.moduleId, mode: on ? "digest" : "off" }),
          () => {},
          (cause) => { void viewerToast(session).error(getErrorMessage(cause)); },
        );
      }} />
      Email me when an import waits for me, at most once a day
    </label>
  );
}

/** Home's list of the same items, with the choice to get them by email. Someone who gets the email always finds the switch. */
export function DailyImports() {
  const items = useOptionalQuery(api.shell.overnight, {});
  const available = useOutboundAvailable();
  const choice = useOptionalQuery(api.outbound.importEmailChoice, available ? {} : "skip");
  // null: the reader may not see imports, such as an admin previewing a rep.
  if (items === null || (!items?.length && !choice?.on)) return null;
  return (
    <section aria-label="Daily imports" id="daily-imports" className="scroll-mt-4">
      <h2 className="mb-2 text-sm font-medium">Daily imports</h2>
      <div className="divide-y divide-border border border-border">
        {items?.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 text-sm">
            <p className="min-w-0 flex-1 basis-64">{item.message} <Next at={item.nextAt} /></p>
            <Link className="view-action shrink-0" href={item.href}>{item.action}</Link>
          </div>
        ))}
        {choice && <EmailSwitch choice={choice} />}
      </div>
    </section>
  );
}
