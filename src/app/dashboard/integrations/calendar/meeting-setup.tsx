"use client";

import Link from "next/link";
import { useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../../convex/_generated/api";
import { Panel } from "@/components/salesforce-sync/ui";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { viewerToast } from "@/lib/viewer-toast";

type Setup = NonNullable<FunctionReturnType<typeof api.ownCalendar.setup>>;

/** Where the member meets, and whether what they plan goes to their own calendar (convex/ownCalendar.ts). */
export function MeetingSetup() {
  const setup = useOptionalQuery(api.ownCalendar.setup, {});
  const { mine } = useViewerSnapshot();
  if (!setup || mine.preview) return null;
  return <Panel title="Your meetings" testId="meeting-setup"><Edit key={setup.place} setup={setup} /></Panel>;
}

function Edit({ setup: { place, ownCalendar, to } }: { setup: Setup }) {
  const { busy, run, session } = useViewerTask();
  const [typed, setTyped] = useState(place);
  const save = (set: { place?: string; ownCalendar?: boolean }) => void run((client) => client.mutation(api.ownCalendar.saveSetup, set), () => void viewerToast(session).success("Saved"));
  return (
    <form className="grid max-w-prose gap-4 text-sm" onSubmit={(event) => { event.preventDefault(); save({ place: typed }); }}>
      <fieldset disabled={busy} className="grid gap-4">
        <div className="grid gap-1">
          <label htmlFor="usual-place">Where you always meet</label>
          <div className="flex flex-wrap gap-2">
            <input id="usual-place" value={typed} maxLength={500} onChange={(e) => setTyped(e.target.value)} placeholder="Your Meet, Zoom or Teams link, or an address" className="min-w-0 flex-1 basis-56 border border-input bg-background px-3 py-2 text-foreground" />
            <button type="submit" disabled={typed.trim() === place} className="inline-flex items-center gap-2 border border-input px-3 py-2 hover:bg-muted disabled:opacity-50">Save</button>
          </div>
          <p className="text-xs text-muted-foreground">Every meeting you plan, offer or take through your booking link starts with it. You can change it for one meeting.</p>
        </div>
        {to ? <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={ownCalendar} onChange={(e) => save({ ownCalendar: e.target.checked })} />
          <span className="min-w-0 break-words">Put meetings I plan in my own calendar<span className="mt-1 block text-xs text-muted-foreground">Canon emails each one to {to} as a calendar invitation, and again when it moves or is canceled in Canon. The first time, your calendar may ask you to accept it or say that you know the sender. Turned off, meetings already there still follow.</span></span></label>
          : <p className="text-muted-foreground">Canon can’t email you here yet, so it can’t put meetings in your own calendar. <Link className="underline hover:text-foreground" href="/dashboard/integrations/gmail">Link your mailbox</Link> and it can.</p>}
      </fieldset>
    </form>
  );
}
