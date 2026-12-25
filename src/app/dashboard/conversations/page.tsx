"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, MessagesSquare } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { BringCall } from "@/components/crm/bring-call";
import { CallSuggestions } from "@/components/crm/call-suggestions";
import { MAILBOX_FEATURES } from "../../../../convex/lib/integrationsAvailable";
import { countsOf, FindingsText, useFindings } from "@/components/crm/conversation-findings";
import { EmptyState, LoadingRows, ViewFrame } from "@/components/dashboard";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { ChatgptConnect } from "../integrations/chatgpt-card";

const NONE = { companies: 0, people: 0, deals: 0 };

/** What the caller's conversations suggest adding, how far Canon got, and where to go once some are accepted. */
export default function ConversationsPage() {
  const findings = useFindings();
  const suggestions = useQuery(api.callSuggestions.mine);
  const linkable = useIntegrationAvailable(MAILBOX_FEATURES);
  const chatgpt = useIntegrationAvailable("chatgpt");
  const mailboxes = linkable && chatgpt;
  const [added, setAdded] = useState(NONE);
  const done = countsOf(added);
  const next = [
    ...(added.deals ? [{ href: "/dashboard/deals", label: "Work your open deals" }] : []),
    ...(added.people ? [{ href: "/dashboard/home", label: "See who to call first" }] : []),
    { href: "/dashboard/accounts", label: "See your companies" },
  ];
  return (
    <ViewFrame title="From your conversations" description="Companies, people and deals to add. Nothing is added until you accept it." secondaryActions={<BringCall label="Add a call transcript" />}>
      <div className="space-y-6">
        {done && (
          <section aria-label="Next" className="border border-border bg-muted/30 p-4" data-testid="conversations-next">
            <h2 className="text-sm font-medium">Added {done}</h2>
            <ul className="mt-2 flex flex-wrap gap-x-6 gap-y-2 text-sm">
              {next.map(({ href, label }) => <li key={href}><Link href={href} className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">{label} <ArrowRight className="size-3.5" /></Link></li>)}
            </ul>
          </section>
        )}
        {findings === undefined || suggestions === undefined ? <LoadingRows count={3} /> : <>
          {findings && <FindingsText findings={findings} review={false}>{!findings.connected && <ChatgptConnect />}</FindingsText>}
          {!findings && !suggestions.groups.length && !done && (
            <EmptyState icon={MessagesSquare} title="Canon isn't reading your messages"
              description={mailboxes ? "Let it read your mailbox, and it suggests the companies, people and deals in it. Or add the transcript of a call you just had." : "Add the transcript or notes of a call, and what it suggests shows here."}
              action={mailboxes ? { label: "Choose a mailbox", href: "/dashboard/integrations/gmail" } : undefined} />
          )}
        </>}
        <CallSuggestions defaultOpen onAccepted={(t) => setAdded((a) => ({ companies: a.companies + t.companies, people: a.people + t.people, deals: a.deals + t.deals }))} />
      </div>
    </ViewFrame>
  );
}
