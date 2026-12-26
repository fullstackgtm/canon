"use client";

import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { Mail, RefreshCw, Unplug } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { LinkMailbox, mailProgram, useLinkMailbox, type MailboxProvider } from "@/components/crm/link-mailbox";
import { ChangeApp, NotLinked, useMailboxSignIn } from "@/components/crm/link-sign-in";
import { SIGN_IN, SIGN_IN_PROVIDERS } from "../../../../convex/lib/email/signIn";
import type { SignInProvider } from "../../../../convex/lib/email/ownMailbox";
import { useNoticeEmail } from "@/components/shell/email-switch";
import { toast } from "@/lib/toast";
import { getErrorMessage } from "@/lib/utils";

const STATUS_LABEL = { ok: "Linked", credentials: "Needs sign-in", paused: "Paused", disconnected: "Unlinked" } as const;

/** The user's own mailboxes, to send email to contacts from: linked through Unipile's hosted login, or directly on a self-hosted install. `why`: what kept the sign-in they just came back from from linking one. */
export function GmailControls({ why }: { why: string | null }) {
  const mine = useQuery(api.emailAccounts.mine);
  const reminders = useNoticeEmail()?.through;
  const disconnect = useMutation(api.emailAccounts.disconnect);
  const [working, setBusy] = useState(false);
  const { busy: linking, link } = useLinkMailbox();
  const { busy: signingIn, signIn } = useMailboxSignIn();
  const busy = working || linking || signingIn;
  /** The mailbox of their own being linked again with an app password, or by a sign-in that isn't set up any more. */
  const [again, setAgain] = useState<{ address: string; provider: MailboxProvider; signIn: SignInProvider | null }>();
  const apps = { google: useQuery(api.mailboxSignIn.setup, { provider: "google" }), microsoft: useQuery(api.mailboxSignIn.setup, { provider: "microsoft" }) };
  const [adding, setAdding] = useState(false);
  const [changed, setChanging] = useState<SignInProvider | null>();
  // An app stopped working and the reader can enter it anew: that is what they came for.
  const changing = changed !== undefined ? changed : mine?.accounts.find((account) => account.fix === "app")?.signIn;

  async function run(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!mine) return null;

  return (
    <div data-testid="gmail-card">
      {!mine.configured ? (
        <p className="text-sm text-muted-foreground">Linking a mailbox isn&apos;t set up on this deployment yet.</p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Canon caps each account at {mine.dailyCap} emails a day. For people already in Canon, it notes the subject and time of each email you send them or get from them in these mailboxes. It keeps the text only of what you send from Canon, unless you turn on Read my messages.</p>
          <NotLinked why={why} />
          {mine.accounts.map((account) => (
            <div key={account._id} className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3" data-testid="gmail-account">
              <div className="text-sm">
                <div className="font-medium">{account.address}</div>
                <div className="text-xs text-muted-foreground">
                  {account.provider === "imap" ? (account.own ? "Your own mail server" : "Another mail host") : mailProgram(account.provider)} · {account.fix ? "Stopped" : STATUS_LABEL[account.status]} · {account.sentLastDay} of {mine.dailyCap} sent in the last 24 hours
                </div>
                {account.own && account.address === reminders && <div className="text-xs text-muted-foreground">Canon also sends you your own reminders through it, such as tasks due that day. Turn them off in My work.</div>}
                {!account.own && account.provider === "imap" && <div className="text-xs text-muted-foreground">Sends what you write yourself. Sequences need Gmail or Outlook.</div>}
                {account.statusReason && <div className="text-xs text-amber-600 dark:text-amber-400">{account.statusReason}</div>}
              </div>
              <div className="flex gap-2">
                {account.fix === "app" && account.signIn !== changing && <button type="button" onClick={() => setChanging(account.signIn)} className="rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted">Enter a new secret</button>}
                {/* One an administrator blocked may be let in by now. */}
                {account.status !== "ok" && account.fix !== "app" && account.fix !== "admin" && (
                  <button type="button" disabled={busy} onClick={() => {
                    if (mine.link !== "own" && !account.own) link(account.provider);
                    else if (account.signIn && apps[account.signIn]?.ready) signIn(account.signIn, account.address);
                    else { setChanging(null); setAgain(account); }
                  }} className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50">
                    <RefreshCw className="h-4 w-4" /> {mine.link === "own" || account.own ? "Link again" : "Sign in again"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(async () => { await disconnect({ accountId: account._id }); void toast.success(`${account.address} unlinked`); })}
                  className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
                >
                  <Unplug className="h-4 w-4" /> Unlink
                </button>
              </div>
            </div>
          ))}
          {changing ? <ChangeApp key={changing} provider={changing} onDone={() => setChanging(null)} /> : mine.link === "own" && mine.accounts.length > 0 && !again && !adding ? (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" onClick={() => setAdding(true)} className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted"><Mail className="h-4 w-4" /> Link another mailbox</button>
              {SIGN_IN_PROVIDERS.map((provider) => apps[provider]?.ready && apps[provider].app && <button key={provider} type="button" onClick={() => setChanging(provider)} className="text-sm underline underline-offset-2">Change this install&apos;s {SIGN_IN[provider].name} app</button>)}
            </div>
          ) : <LinkMailbox disabled={busy} again={again} onLinked={() => { setAgain(undefined); setAdding(false); }} />}
        </div>
      )}
    </div>
  );
}
