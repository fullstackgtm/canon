"use client";

import { useEffect, useState } from "react";
import { useQuery } from "convex/react";
import { Loader2, Mail } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { isGoogleWorkspace, MAIL_PRESETS, serversFor, type SignInProvider } from "../../../convex/lib/email/ownMailbox";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useNoticeEmail } from "@/components/shell/email-switch";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { viewerToast } from "@/lib/viewer-toast";
import { LinkSignIn } from "./link-sign-in";

export type MailboxProvider = "google" | "microsoft" | "imap";

/** The program a person opens to see a linked mailbox. */
export const mailProgram = (provider: MailboxProvider) => ({ google: "Gmail", microsoft: "Outlook", imap: "your mail program" })[provider];

/** Open the hosted sign-in. With `contactId` or `dealId`, it returns to that person's or deal's page, else to the mailboxes' own. */
export function useLinkMailbox(contactId?: string, dealId?: string) {
  const { busy, run } = useViewerTask();
  const link = (provider: MailboxProvider) => void run(
    (client) => client.action(api.emailActions.startConnect, { provider, ...(contactId ? { contactId } : {}), ...(dealId ? { dealId } : {}) }),
    ({ url }) => { if (url) window.location.assign(url); },
  );
  return { busy, link };
}

/** A sign-in returns to the page it started from with `?gmail=connected` or `failed` (emailActions.startConnect), with `why` for a mailbox that is not Gmail or Outlook; one on a person's own install with `why` as well (mailboxSignInActions.finishLink). A calendar's says `calendar` (its page). */
type Param = "gmail" | "calendar";
const returnedFromLink = (param: Param = "gmail") => new URLSearchParams(window.location.search).get(param);

/** Whether a sign-in just came back to this page, whoever reads its answer. */
export const cameBackFromLink = () => typeof window !== "undefined" && returnedFromLink() !== null;

/** How the sign-in the person just came back from ended, or null, and why it linked nothing where that is known. Use it only in what is drawn after hydration. */
export function useMailboxReturn(param: Param = "gmail"): { returned: string | null; why: string | null } {
  const session = useViewerSession();
  const [returned] = useState(() => returnedFromLink(param));
  const [why] = useState(() => (returnedFromLink(param) === "failed" ? new URLSearchParams(window.location.search).get("why") : null));
  useEffect(() => {
    if (!returnedFromLink(param)) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(param);
    url.searchParams.delete("why");
    window.history.replaceState(null, "", url);
    if (returned === "failed" && !why) void viewerToast(session).error(param === "calendar" ? "Your calendar wasn't connected. Try again." : "The mailbox wasn't linked. Try again.");
  }, [param, returned, session, why]);
  return { returned, why };
}

/** How to link a mailbox here: the hosted sign-ins, or on the person's own install its own, or an app password. */
export function LinkMailbox({ contactId, dealId, disabled, again, onLinked }: { contactId?: string; dealId?: string; disabled?: boolean; /** The mailbox of their own to link again, the way it was. */ again?: { address: string; provider: MailboxProvider; signIn: SignInProvider | null }; /** After an app password was accepted. */ onLinked?: () => void }) {
  const link = useQuery(api.emailAccounts.mine)?.link;
  if (!link) return null;
  // A mailbox linked directly is linked again that way, also after the install added Unipile.
  if (again?.signIn) return <LinkSignIn provider={again.signIn} contactId={contactId} dealId={dealId} address={again.address} />;
  if (again) return <LinkOwnMailbox key={again.address} again={again} contactId={contactId} dealId={dealId} onLinked={onLinked} />;
  if (link === "hosted") return <LinkMailboxButtons contactId={contactId} dealId={dealId} disabled={disabled} />;
  return (
    <div className="space-y-6">
      <LinkSignIn provider="google" contactId={contactId} dealId={dealId} />
      <LinkSignIn provider="microsoft" contactId={contactId} dealId={dealId} />
      <section aria-label="With an app password" className="space-y-3">
        <h3 className="text-sm font-medium text-foreground">With an app password: Gmail and others</h3>
        <LinkOwnMailbox contactId={contactId} dealId={dealId} onLinked={onLinked} />
      </section>
    </div>
  );
}

const OWN_WORKS = MAIL_PRESETS.map((p) => p.name).join(", ");

/** The app password form is tall, so what to do instead, under it, is brought into view once. */
const intoView = (at: HTMLElement | null) => at?.scrollIntoView({ block: "nearest" });

/** Link the person's own mailbox with an app password (convex/ownMailboxActions.ts link). What went wrong shows beside its field. */
function LinkOwnMailbox({ again, contactId, dealId, onLinked }: { again?: { address: string; provider: MailboxProvider }; contactId?: string; dealId?: string; onLinked?: () => void }) {
  const { busy, run, session } = useViewerTask();
  const [address, setAddress] = useState(again?.address ?? "");
  const [password, setPassword] = useState("");
  const [servers, setServers] = useState(false);
  const [imapHost, setImapHost] = useState("");
  const [smtpHost, setSmtpHost] = useState("");
  const [wrong, setWrong] = useState<{ field: "address" | "password" | "servers"; message: string; /** The address it was, where signing in needs no app password and no mail port. */ signIn?: string } | null>(null);
  const reminders = useNoticeEmail()?.through === null;
  const found = serversFor(address.trim(), []);
  const error = (field: "address" | "password" | "servers") => wrong?.field === field && <p id={`own-mailbox-${field}-error`} role="alert" className="text-sm text-destructive">{wrong.message}</p>;
  const described = (field: "address" | "password" | "servers") => (wrong?.field === field ? { "aria-invalid": true, "aria-describedby": `own-mailbox-${field}-error` } : {});

  function submit() {
    setWrong(null);
    void run((client) => client.action(api.ownMailboxActions.link, { address, password, ...(servers ? { imapHost, smtpHost } : {}) }), (result) => {
      if (result.ok) {
        setPassword("");
        onLinked?.();
        void viewerToast(session).success(`${address.trim()} linked. Canon sent it a test email.`);
        return;
      }
      setWrong({ field: result.field, message: result.message, ...(result.signIn ? { signIn: address.trim().toLowerCase() } : {}) });
      if (result.field === "servers") setServers(true);
    });
  }

  // Google's sign-in needs neither an app password nor a mail port, which is what stops these mailboxes.
  const instead = (address: string) => <LinkSignIn provider="google" title="Sign in with Google instead" address={address} contactId={contactId} dealId={dealId} />;
  const first = again?.provider === "google" && isGoogleWorkspace(again.address);
  return (
    <div className="space-y-6">
      {first && instead(again.address)}
      <form className="max-w-md space-y-3 text-foreground" data-testid="link-own-mailbox" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <p className="text-sm text-muted-foreground">
          Works with {OWN_WORKS}, and other mailboxes that offer IMAP and SMTP.
        </p>
        <div className="space-y-1.5">
          <Label htmlFor="own-mailbox-address">Email address</Label>
          <Input id="own-mailbox-address" type="email" autoComplete="email" required value={address} onChange={(e) => setAddress(e.target.value)} {...described("address")} />
          {error("address")}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="own-mailbox-password">App password</Label>
          <Input id="own-mailbox-password" type="password" autoComplete="off" required value={password} onChange={(e) => setPassword(e.target.value)} {...described("password")} />
          {error("password")}
          <p className="text-xs text-muted-foreground">
            {found.kind === "microsoft" ? "Microsoft takes no app password here. Use sign-in with Microsoft above." : found.kind === "preset" ? found.preset.how : "A password your email provider makes for one program. It isn't the one you sign in with."}
          </p>
        </div>
        {servers ? (
          <div className="space-y-1.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="own-mailbox-imap">Incoming server (IMAP)</Label>
                <Input id="own-mailbox-imap" placeholder="imap.example.com" value={imapHost} onChange={(e) => setImapHost(e.target.value)} {...described("servers")} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="own-mailbox-smtp">Outgoing server (SMTP)</Label>
                <Input id="own-mailbox-smtp" placeholder="smtp.example.com" value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} {...described("servers")} />
              </div>
            </div>
            {error("servers")}
          </div>
        ) : (
          <button type="button" className="text-sm underline underline-offset-2" onClick={() => setServers(true)}>Enter the mail servers myself</button>
        )}
        <p className="text-xs text-muted-foreground">
          Canon signs in and sends you one test email before it links the mailbox. It keeps the password encrypted on this install, reads new mail in your inbox to tell you who answered, {reminders && <>sends you your own reminders from it, such as tasks due that day, which you can turn off in My work, </>}and forgets the password when you unlink.
        </p>
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? <Loader2 className="animate-spin" /> : <Mail />} {busy ? "Testing the mailbox…" : "Test and link"}
        </Button>
      </form>
      {!first && wrong?.signIn && <div ref={intoView}>{instead(wrong.signIn)}</div>}
    </div>
  );
}

const HOSTED_LABEL = { google: "Link Gmail", microsoft: "Link Outlook", imap: "Link another mailbox" } as const;
const OTHER_HOSTS = MAIL_PRESETS.filter((p) => p.id !== "google");

function LinkMailboxButtons({ contactId, dealId, disabled }: { contactId?: string; dealId?: string; disabled?: boolean }) {
  const { busy, link } = useLinkMailbox(contactId, dealId);
  return (
    <div className="space-y-3 text-foreground">
      <div className="flex flex-wrap gap-2">
      {(["google", "microsoft", "imap"] as const).map((provider) => (
        <button key={provider} type="button" disabled={busy || disabled} onClick={() => link(provider)} data-testid={`link-${provider}`}
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />} {HOSTED_LABEL[provider]}
        </button>
      ))}
      </div>
      <details className="max-w-xl text-sm text-muted-foreground" data-testid="other-mailbox-help">
        <summary className="cursor-pointer">Mail at {OTHER_HOSTS.map((p) => p.name).join(", ")} or your own domain’s host?</summary>
        <div className="mt-2 space-y-2">
          <p>Choose Link another mailbox. Sign in with your whole email address and an app password, which your email provider makes for one program. You type it on the page of Unipile, the service that reaches your mailbox for Canon. Canon never sees it.</p>
          <dl className="space-y-2 [&_dt]:font-medium [&_dt]:text-foreground">
            {OTHER_HOSTS.map((p) => <div key={p.id}><dt>{p.name}</dt><dd>{p.how} If it asks for servers: {p.imapHost} (IMAP) and {p.smtpHost} (SMTP).</dd></div>)}
            <div><dt>Any other host</dt><dd>It has to offer IMAP and SMTP. Its help pages name both servers.</dd></div>
          </dl>
        </div>
      </details>
    </div>
  );
}
