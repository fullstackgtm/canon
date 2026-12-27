"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { FunctionReturnType } from "convex/server";
import { CalendarPlus } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { meetingTime } from "./meeting-time";

type Own = NonNullable<FunctionReturnType<typeof api.ownCalendar.mine>>;
export type OwnCopy = Own["copies"][number] & Pick<Own, "to" | "watched"> & { sentTo: string | null };

/** What the viewer's own calendar has of this meeting, as Canon knows it now. Undefined until it is known, and while they look as somebody else. */
export function useOwnCopy(meetingId: string): OwnCopy | undefined {
  const { mine: { preview } } = useViewerSnapshot();
  const own = useOptionalQuery(api.ownCalendar.mine, { meetingIds: [meetingId] });
  const [copy] = own?.copies ?? [];
  return own && copy && !preview ? { ...copy, sentTo: copy.to, to: own.to, watched: own.watched } : undefined;
}

/** Whether it is in the viewer's own calendar, or how to get it there. `children`: the ways by hand, for when Canon can't send it. */
export function InOwnCalendar({ meetingId, children }: { meetingId: string; children?: ReactNode }) {
  const own = useOwnCopy(meetingId);
  const { busy, run, session } = useViewerTask();
  const [byHand, setByHand] = useState(false);
  if (!own) return null;
  const { state, sentTo, to, watched, shows } = own;
  const says = {
    in: "It is in your own calendar.",
    old: `Your calendar still shows ${shows === null ? "the old time" : meetingTime(shows)}.${sentTo ? ` The change went to ${sentTo} by email.` : ""}`,
    sending: `On its way to your own calendar, by email to ${sentTo ?? to}.`,
    sent: !sentTo ? "You changed it in your own calendar." : watched ? `Sent to ${sentTo} for your own calendar. Canon hasn’t seen it there yet.` : `Sent to ${sentTo} for your own calendar. If it isn’t there, accept it in that email.`,
    unsure: "Canon couldn’t confirm the email that puts it in your own calendar.",
    failed: "Canon couldn’t send it to your own calendar.",
    off: "Canon took its own copy out of your calendar.",
    none: watched ? "Canon doesn’t see it in your own calendar." : "Canon hasn’t put it in your own calendar.",
  }[state];
  const missing = state === "failed" || state === "none";
  const send = () => void run((client) => client.mutation(api.ownCalendar.send, { meetingId }), () => {}, (cause) => void viewerToast(session).error(getErrorMessage(cause)));
  return (
    <div className="grid min-w-0 gap-2" data-testid="own-calendar" data-state={state}>
      <p className="break-words">
        {says}{to && !missing && state !== "in" && state !== "sending" && <> <button type="button" className="underline" disabled={busy} onClick={send}>Send it again</button></>}
        {!to && missing && !children && <> <Link className="underline" href="/dashboard/integrations/calendar">Let Canon put it there</Link></>}
        {children && !missing && state !== "in" && state !== "sending" && <> <button type="button" className="underline" aria-expanded={byHand} onClick={() => setByHand(!byHand)}>Get the file</button></>}
      </p>
      {missing && to && <div><button type="button" className="view-action" disabled={busy} onClick={send}><CalendarPlus className="size-3.5" /> Put it in my calendar</button></div>}
      {children && ((missing && (!to || state === "failed")) || (byHand && !missing && state !== "in")) && children}
    </div>
  );
}

/** After a meeting was called off: whether it leaves the viewer's own calendar too. */
export function OutOfOwnCalendar({ meetingId, className }: { meetingId: string; className?: string }) {
  const own = useOwnCopy(meetingId);
  if (!own) return null;
  const { state, leaving, sentTo } = own;
  return <p className={cn("break-words text-muted-foreground", className)} data-testid="own-calendar-off">{state === "none" || (state === "failed" && !leaving) ? "If it is in your own calendar, take it out there."
    : !leaving ? "Canon takes it out of your own calendar too, by email."
      : state === "failed" || state === "unsure" ? "Canon couldn’t confirm taking it out of your own calendar. Take it out there if it still shows."
        : !sentTo ? "You took it out of your own calendar."
          : state === "sending" ? `Canon is taking it out of your own calendar, by email to ${sentTo}.`
            : `Canon sent the cancellation for your own calendar to ${sentTo}.`}</p>;
}
