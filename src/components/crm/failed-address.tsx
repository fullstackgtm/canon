"use client";

/** What to do about a person whose address an email failed at (convex/failedEmails.ts): find another one, or reach them or their colleagues another way. */
import { useCallback, useEffect, useState, type Ref } from "react";
import { Check, Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { FailedAddress } from "../../../convex/failedEmails";
import { useCapability } from "@/components/integration-gate";
import { PhoneLink } from "@/components/records/fields";
import { announceRecordsSaved, RecordLink } from "@/components/records/record-context";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { BuyersAtAccounts } from "./buyers-at-accounts";
import { FindContactInfo } from "./find-contact-info";
import { CallWays, LookForWays, useReach } from "./reach-person";
import { announceContactRules, useContactRulesChanged } from "./use-may-write";

/** Null while their address is not known to have failed, and what to call once someone said whether it works: every box on the page asks again. */
export function useFailedAddress(contactId: string, email: string | null): [FailedAddress | null, () => void] {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ contactId: string; email: string; failed: FailedAddress | null } | null>(null);
  const read = useCallback(() => {
    // A send checks the address again, so a failed read shows the message box as it was.
    if (email) void session.run((client) => client.action(api.failedEmails.instead, { contactId }), (failed) => { setAnswer({ contactId, email, failed }); }, () => undefined);
  }, [session, contactId, email]);
  useEffect(read, [read]);
  useContactRulesChanged(contactId, read);
  const changed = useCallback(() => announceContactRules(session, contactId), [session, contactId]);
  return [answer?.contactId === contactId && answer.email === email ? answer.failed : null, changed];
}

type Fix = {
  contactId: string; name: string;
  /** They have another address now. */
  onFixed: () => unknown;
  /** Someone said the failed address works. */
  onWorks: () => void;
};

/** In place of the message box, on a person's page or a deal's: what failed, one step to another address, and the other ways. */
export function FailedAddressBox({ failed, title, onDeal, ref, id, ...fix }: Fix & { failed: FailedAddress; title: string; onDeal: boolean; ref: Ref<HTMLElement>; id: string }) {
  const { contactId, name, onFixed } = fix;
  const canLookUp = useCapability("email.find");
  const [missed, setMissed] = useState(false);
  return (
    <section ref={ref} id={id} className="space-y-3 border border-border bg-card p-4 text-sm" data-testid="failed-address">
      <h2 className="text-xs font-medium text-muted-foreground">{title}</h2>
      <p className="break-words"><span className="text-destructive">An email to {failed.address} was not delivered: the address failed.</span> Canon won’t send there again.</p>
      {onDeal ? <p><RecordLink object="contact" id={contactId} className="underline underline-offset-2">Open {name} to find another address</RecordLink></p> : <>
        {failed.mayFix && failed.company && canLookUp && !missed && (
          <FindContactInfo kind="email" label="Find another address" className="px-3 py-1.5" accountId={failed.company.id} contactId={contactId} name={name} onFound={onFixed} onMiss={() => setMissed(true)} />
        )}
        <Ways {...fix} failed={failed} missed={missed} />
      </>}
    </section>
  );
}

/** The same ways under a row on Home, read when someone opens them. */
export function OtherWays({ missed, ...fix }: Fix & { missed: boolean }) {
  const session = useViewerSession();
  const { contactId } = fix;
  const [read, setRead] = useState<{ failed: FailedAddress | null } | { problem: string } | null>(null);
  useEffect(() => {
    let live = true;
    void session.run((client) => client.action(api.failedEmails.instead, { contactId }),
      (failed) => { if (live) setRead({ failed }); }, (cause) => { if (live) setRead({ problem: getErrorMessage(cause) }); });
    return () => { live = false; };
  }, [session, contactId]);
  return (
    <div className="space-y-3 border border-border bg-muted/30 p-3" data-testid="other-ways">
      {read === null ? <p role="status" className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />Looking at what Canon has…</p>
        : "problem" in read ? <p role="alert" className="text-destructive">{read.problem}</p>
          : read.failed ? <Ways {...fix} failed={read.failed} missed={missed} />
            : <p>Their address has changed since. Open them to write again.</p>}
    </div>
  );
}

const field = "min-w-0 flex-1 border border-input bg-background px-2 py-1.5 text-sm";

/** Put an address someone knows on the person, or their number with its country. */
export function useSaveAddress(contactId: string, onSaved: () => unknown, field: "email" | "phone" = "email") {
  const { busy, run, session } = useViewerTask();
  const say = (cause: unknown): undefined => { void viewerToast(session).error(getErrorMessage(cause)); };
  const save = (value: string) => void run(async (client) => {
    const out = await client.action(api.objects.writeScoped, { object: "contact", id: contactId, values: { [field]: value.trim() }, idempotencyKey: crypto.randomUUID() });
    if (out.status === "invalid") throw new Error(out.errors.map((e) => e.message).join("; "));
    if (out.status !== "applied" && out.status !== "unchanged") throw new Error("Someone else changed this person. Reload to see their current details.");
    // The open page follows a person nobody had worked on from this save on.
    if (out.status === "applied" && "shard" in out) announceRecordsSaved(session, [{ shard: out.shard, seq: out.seq }], undefined, [{ object: "contact", id: contactId, key: crypto.randomUUID(), values: { [field]: value.trim() }, version: out.version, stream: out.streamId }]);
    await client.step(async () => onSaved());
  }, () => undefined, say);
  return { busy, run, session, say, save };
}

export function TypeAddress({ contactId, busy, save }: { contactId: string; busy: boolean; save: (email: string) => void }) {
  const [typed, setTyped] = useState("");
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (typed.trim()) save(typed); }}>
      <label htmlFor={`other-address-${contactId}`} className="w-full sm:w-auto">Type an address you know</label>
      <input id={`other-address-${contactId}`} type="email" autoComplete="off" className={field} value={typed} onChange={(e) => setTyped(e.target.value)} />
      <button type="submit" className="view-action" disabled={busy || !typed.trim()}>{busy && <Loader2 className="size-3.5 animate-spin" />}Save</button>
    </form>
  );
}

function Ways({ failed, missed, contactId, name, onFixed, onWorks }: Fix & { failed: FailedAddress; missed: boolean }) {
  const canLookUp = useCapability("email.find");
  const { busy, run, session, say, save } = useSaveAddress(contactId, onFixed);
  const { company, people, more } = failed;
  // Where an email lookup is set up, that is what looks for another address.
  const { reach, look } = useReach(contactId, failed.address, canLookUp === false);
  function use(email: string) {
    if (email.trim().toLowerCase() === failed.address.toLowerCase()) { say(new Error("That is the address that failed. Type another one.")); return; }
    save(email);
  }
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted-foreground">
        {!failed.mayFix ? "Ask someone who can edit this person for another address."
          : missed ? `Canon looked and found no other address for ${name}.`
            : canLookUp === false ? null
              : canLookUp && !company ? "Add their company so Canon can look for another address." : null}
        {" "}What you can still do:
      </p>
      <ul className="space-y-3">
        {reach?.linkedinUrl && <li>Write to them on <a href={reach.linkedinUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">LinkedIn</a></li>}
        {reach?.phone || reach?.office ? <li><CallWays name={name} reach={reach} /></li> : failed.phone && <li>Call them on <PhoneLink number={failed.phone} className="font-medium tabular-nums" /></li>}
        {failed.mayFix && failed.others.map((email) => (
          <li key={email} className="flex flex-wrap items-center gap-2"><span className="min-w-0 break-all">Their record also has {email}</span>
            <button type="button" className="view-action" disabled={busy} onClick={() => use(email)}>Use this one</button></li>
        ))}
        {failed.mayFix && reach && (reach.guess || reach.look || look) && <li className="space-y-3"><LookForWays contactId={contactId} name={name} reach={reach} look={look} onFound={onFixed} /></li>}
        {failed.mayFix && <li><TypeAddress contactId={contactId} busy={busy} save={use} /></li>}
        {company && <li className="space-y-2">
          <p>{people.length ? `Others at ${company.name}` : `Canon has nobody else at ${company.name} you can write to or call.`}</p>
          {people.length > 0 && <ul className="space-y-1">
            {people.map((p) => <li key={p.id} className="break-words">
              <RecordLink object="contact" id={p.id} recordName={p.name} className="underline underline-offset-2">{p.name}</RecordLink>
              <span className="text-muted-foreground">{p.title && ` · ${p.title}`} · {p.by.map((way) => (way === "email" ? "email" : "phone")).join(" and ")}</span>
            </li>)}
            {more > 0 && <li><RecordLink object="account" id={company.id} recordName={company.name} className="underline underline-offset-2">{more} more at {company.name}</RecordLink></li>}
          </ul>}
          <BuyersAtAccounts ids={[company.id]} label={`Find buyers at ${company.name}`} />
        </li>}
      </ul>
      {failed.mayFix && <button type="button" className="inline-flex items-center gap-1 text-left text-xs text-muted-foreground underline underline-offset-2 disabled:opacity-50" disabled={busy} data-testid="address-works"
        onClick={() => void run((client) => client.action(api.failedEmails.works, { contactId, address: failed.address }), ({ address }) => { void viewerToast(session).success(`Canon can write to ${address} again.`); onWorks(); }, say)}>
        <Check className="size-3" /> {failed.address} does work: let Canon write to it again
      </button>}
    </div>
  );
}
