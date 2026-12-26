"use client";

import { useQuery } from "convex/react";
import { Loader2 } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import { useMailboxReturn } from "@/components/crm/link-mailbox";
import { Panel } from "@/components/salesforce-sync/ui";
import { calendarSignInOf, OfferCalendar } from "@/components/crm/link-sign-in";
import { IntegrationPage } from "../integration-ui";
import { GmailControls } from "../gmail-card";
import { ReadingResults, ReadMyMessages, UnlinkedReads } from "../intake-settings";

export default function GmailIntegrationPage() {
  const mine = useQuery(api.emailAccounts.mine);
  const { returned, why } = useMailboxReturn();
  const linked = returned === "connected";
  const reading = mine?.accounts.some((account) => account.intake.on);
  const signedIn = mine?.accounts.find((account) => account.status === "ok" && calendarSignInOf(account));
  const provider = signedIn && calendarSignInOf(signedIn);
  return (
    <IntegrationPage integration="gmail">
      {signedIn && provider && <OfferCalendar provider={provider} address={signedIn.address} />}
      {linked && mine && (
        <p role="status" className="mb-4 flex items-center gap-2 border border-border bg-muted/30 px-4 py-3 text-sm">
          {mine.accounts.length ? `Your linked mailboxes are below.${reading ? "" : " Turn on Read my messages to see who you write back and forth with, and pick who you sell to."} If the one you just signed in to isn't there within a minute, link it again, and sign in with your whole email address.`
            : <><Loader2 className="size-4 shrink-0 animate-spin" /> Waiting for your mailbox to be confirmed. It shows here by itself, usually within a minute. If it doesn&apos;t, link it again, and sign in with your whole email address.</>}
        </p>
      )}
      <Panel title="Linked accounts">
        <GmailControls why={why} />
      </Panel>
      {mine && mine.accounts.length > 0 && <ReadingResults channel="email" />}
      {mine?.accounts.map((account) => (
        <ReadMyMessages key={account._id} accountId={account._id} intake={account.intake} channel="email" subject={account.address} />
      ))}
      <UnlinkedReads channel="email" />
    </IntegrationPage>
  );
}
