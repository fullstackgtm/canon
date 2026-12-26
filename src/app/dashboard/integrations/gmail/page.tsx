"use client";

import { useQuery } from "convex/react";
import { Loader2 } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import { useMailboxReturn } from "@/components/crm/link-mailbox";
import { Panel } from "@/components/salesforce-sync/ui";
import { IntegrationPage } from "../integration-ui";
import { GmailControls } from "../gmail-card";
import { ReadingResults, ReadMyMessages, UnlinkedReads } from "../intake-settings";

export default function GmailIntegrationPage() {
  const mine = useQuery(api.emailAccounts.mine);
  const { returned, why } = useMailboxReturn();
  const linked = returned === "connected";
  const reading = mine?.accounts.some((account) => account.intake.on);
  return (
    <IntegrationPage integration="gmail">
      {linked && mine && !reading && (
        <p role="status" className="mb-4 flex items-center gap-2 border border-border bg-muted/30 px-4 py-3 text-sm">
          {mine.accounts.length ? "Mailbox linked. Turn on Read my messages below to see who you write back and forth with, and pick who you sell to."
            : <><Loader2 className="size-4 shrink-0 animate-spin" /> Waiting for Google or Microsoft to confirm your mailbox. It shows here by itself.</>}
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
