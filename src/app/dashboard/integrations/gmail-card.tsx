"use client";

import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { Mail, RefreshCw, Unplug } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { LinkMailbox, mailProgram, useLinkMailbox } from "@/components/crm/link-mailbox";
import { toast } from "@/lib/toast";
import { getErrorMessage } from "@/lib/utils";

const STATUS_LABEL = { ok: "Linked", credentials: "Needs sign-in", paused: "Paused", disconnected: "Unlinked" } as const;

/** The user's own mailboxes, to send email to contacts from: linked through Unipile's hosted login, or on a self-hosted install with an app password. */
export function GmailControls() {
  const mine = useQuery(api.emailAccounts.mine);
  const disconnect = useMutation(api.emailAccounts.disconnect);
  const [working, setBusy] = useState(false);
  const { busy: linking, link } = useLinkMailbox();
  const busy = working || linking;
  /** The mailbox whose app password is being entered again. */
  const [again, setAgain] = useState<string>();
  const [adding, setAdding] = useState(false);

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
        <p className="text-sm text-muted-foreground">Linking Gmail and Outlook isn&apos;t set up on this deployment yet.</p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Canon caps each account at {mine.dailyCap} emails a day. For people already in Canon, it notes the subject and time of each email you send them or get from them in these mailboxes. It keeps the text only of what you send from Canon, unless you turn on Read my messages.</p>
          {mine.accounts.map((account) => (
            <div key={account._id} className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3" data-testid="gmail-account">
              <div className="text-sm">
                <div className="font-medium">{account.address}</div>
                <div className="text-xs text-muted-foreground">
                  {account.provider === "imap" ? "Your own mail server" : mailProgram(account.provider)} · {STATUS_LABEL[account.status]} · {account.sentLastDay} of {mine.dailyCap} sent in the last 24 hours
                </div>
                {account.statusReason && <div className="text-xs text-amber-600 dark:text-amber-400">{account.statusReason}</div>}
              </div>
              <div className="flex gap-2">
                {account.status !== "ok" && (
                  <button type="button" disabled={busy} onClick={() => (mine.link === "password" || account.own || account.provider === "imap" ? setAgain(account.address) : link(account.provider))} className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50">
                    <RefreshCw className="h-4 w-4" /> {mine.link === "password" || account.own ? "Link again" : "Sign in again"}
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
          {mine.link === "password" && mine.accounts.length > 0 && !again && !adding ? (
            <button type="button" onClick={() => setAdding(true)} className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted"><Mail className="h-4 w-4" /> Link another mailbox</button>
          ) : <LinkMailbox disabled={busy} address={again} onLinked={() => { setAgain(undefined); setAdding(false); }} />}
        </div>
      )}
    </div>
  );
}
