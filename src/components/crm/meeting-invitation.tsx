"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Loader2, Send } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { InvitationLook, InvitationStep } from "../../../convex/meetingInvitations";
import { announceRecordsSaved } from "@/components/records/record-context";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { SelectField } from "@/components/ui/select";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { announceDealEmail } from "./email-extras";
import { PlaceField, useUsualPlace } from "./meeting-place";
import { sentOn } from "./unanswered";

const SEND: Record<InvitationStep["kind"], { button: string; done: string }> = {
  invite: { button: "Send the invitation", done: "Invitation sent" },
  update: { button: "Send the change", done: "Change sent" },
  cancel: { button: "Send the cancellation", done: "Cancellation sent" },
};

/**
 * Tell the person a planned meeting is with, from the viewer's linked mailbox (convex/meetingInvitations.ts): each email
 * due is shown whole before it goes, and nothing goes until Send is pressed. `otherwise` shows when nothing about it was
 * or can be sent from Canon; `children` follow when something was or can be.
 */
export function MeetingInvitation({ meetingId, name, otherwise, children }: { meetingId: string; name: string; otherwise: ReactNode; children?: ReactNode }) {
  const { busy, run, session } = useViewerTask();
  const [accountId, setAccount] = useState<Id<"emailAccounts">>();
  const [round, setRound] = useState(0);
  const [look, setLook] = useState<InvitationLook | { failed: string }>();
  const [zone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const asked = { meetingId: meetingId as Id<"canonEntities">, zone };
  useEffect(() => {
    let live = true;
    void session.run((client) => client.action(api.meetingInvitations.look, { meetingId: meetingId as Id<"canonEntities">, zone, ...(accountId ? { accountId } : {}) }),
      (found) => { if (live) setLook(found); }, (cause) => { if (live) setLook({ failed: getErrorMessage(cause) }); });
    return () => { live = false; };
  }, [session, meetingId, zone, accountId, round]);
  const [place, setPlace] = useState<string | null>(null);
  const usual = useUsualPlace();
  const again = () => { setRound((n) => n + 1); announceDealEmail(session); announceRecordsSaved(session, []); };

  if (!look) return <p className="text-muted-foreground">Looking at what {name} has been told…</p>;
  if ("failed" in look) return <><p className="text-muted-foreground">{look.failed} <button type="button" className="underline" onClick={() => setRound((n) => n + 1)}>Try again</button></p>{otherwise}</>;
  const { held, off, unsettled, steps, accounts } = look;
  if (!held.length && !off.length && !unsettled && !steps.length) return otherwise;

  const send = (step: InvitationStep) => void run((client) => client.action(api.meetingInvitations.send, { ...asked, accountId: step.from!.accountId, to: step.to, subject: step.subject, body: step.body }),
    () => { void viewerToast(session).success(`${SEND[step.kind].done} to ${step.to} from ${step.from!.address}`); again(); },
    // It may have gone without the mailbox saying so, or the meeting changed: show how it stands now.
    (cause) => { void viewerToast(session).error(getErrorMessage(cause)); again(); });
  const settle = (went: boolean) => void run((client) => client.mutation(api.dealEmails.settle, { sendId: unsettled!.sendId, went }), (r) => {
    if (!went && r.went) void viewerToast(session).success("It did go: your mailbox has it. Nothing to send again.");
    again();
  });
  const where = (place ?? usual).trim();
  const setWhere = () => void run((client) => client.action(api.objects.writeScoped, { object: "meeting", streamId: asked.meetingId, values: { location: where } }), (saved) => {
    if (saved.status === "applied") announceRecordsSaved(session, [{ shard: saved.shard, seq: saved.seq }]);
    else if (saved.status !== "unchanged") void viewerToast(session).error("The place could not be saved on the meeting.");
    again();
  }, (cause) => void viewerToast(session).error(getErrorMessage(cause)));
  const upToDate = held.filter((h) => !steps.some((s) => s.to === h.to));

  return (
    <div className="grid min-w-0 gap-3" data-testid="meeting-invitation">
      {unsettled && (unsettled.sending ? <p>“{unsettled.subject}” is on its way to {unsettled.to}. <button type="button" className="underline" onClick={() => setRound((n) => n + 1)}>Look again</button></p>
        : unsettled.mine ? <div className="grid gap-2">
          <p className="break-words">Did “{unsettled.subject}” reach {unsettled.to}? Your mailbox didn’t confirm it on {sentOn(unsettled.at)}. Look in its Sent folder.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="view-action" disabled={busy} onClick={() => settle(true)}>It went</button>
            <button type="button" className="view-action" disabled={busy} onClick={() => settle(false)}>It didn’t</button>
          </div>
        </div> : <p>A teammate’s mailbox didn’t confirm “{unsettled.subject}” to {unsettled.to}. Ask them to say on Home whether it went.</p>)}
      {!unsettled && upToDate.map((h) => <p key={h.to} className="break-words">{h.accepted ? `${h.name} accepted the invitation.` : `${h.name} has the invitation, sent to ${h.to} on ${sentOn(h.at)}.`}</p>)}
      {!unsettled && off.filter((o) => !steps.some((s) => s.to === o.to)).map((o) => <p key={o.to} className="break-words">{o.name} was told it is canceled, at {o.to} on {sentOn(o.at)}.</p>)}
      {look.place === null && steps.some((s) => s.kind !== "cancel" && s.from) && <div className="grid gap-2 border border-border bg-background p-3" data-testid="invitation-no-place">
        <p className="text-warning">This meeting has no place, so {name} won’t know where to join.</p>
        <PlaceField className="grid min-w-0 gap-1 text-xs text-muted-foreground" label="Where" value={place} who={name} onChange={setPlace} fieldClass="w-full border border-input bg-background px-2 py-1.5 text-sm text-foreground" />
        <div><button type="button" className="view-action" disabled={busy || !where} onClick={setWhere}>Add it to the meeting</button></div>
      </div>}
      {steps.map((step) => (
        <div key={step.to} className="grid min-w-0 gap-2">
          <p className="font-medium">{step.kind === "invite" ? (off.some((o) => o.to === step.to) ? `${step.name} was told it is canceled.` : `${step.name} has not been told yet.`) : step.kind === "update" ? `${step.name} still has it as it was.` : `${step.name} still has it in their calendar.`}</p>
          {step.problem ? <p className="text-muted-foreground">{step.problem}</p> : <>
            <div className="grid min-w-0 gap-2 border border-border bg-background p-3" data-testid="invitation-email">
              <dl className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-x-2 gap-y-1">
                <dt className="text-muted-foreground">From</dt>
                <dd className="min-w-0 break-words">{step.kind === "invite" && accounts.length > 1 && !off.some((o) => o.to === step.to)
                  ? <SelectField aria-label="Send from" className="max-w-full" value={step.from!.accountId} onValueChange={(v) => setAccount(v as Id<"emailAccounts">)} options={accounts.map((a) => ({ value: a.id, label: a.address }))} />
                  : step.from!.address}</dd>
                <dt className="text-muted-foreground">To</dt><dd className="min-w-0 break-words">{step.to}</dd>
                <dt className="text-muted-foreground">Subject</dt><dd className="min-w-0 break-words">{step.subject}</dd>
              </dl>
              <p className="whitespace-pre-wrap break-words border-t border-border pt-2">{step.body}</p>
              <p className="text-xs text-muted-foreground">With it goes invite.ics, which {step.kind === "invite" ? "puts the meeting in their calendar" : step.kind === "update" ? "changes the event they have" : "takes the event out of their calendar"}.</p>
            </div>
            <div><button type="button" className="view-action view-action-primary" disabled={busy} onClick={() => send(step)} data-testid="invitation-send">
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />} {SEND[step.kind].button}
            </button></div>
          </>}
        </div>
      ))}
      {children}
    </div>
  );
}
