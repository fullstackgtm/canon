"use client";

import Link from "next/link";
import { api } from "../../../convex/_generated/api";
import { CRM_NAME } from "@/components/records/crm-note";
import { and, entriesOf } from "./stays-in-canon";
import { Panel } from "@/components/salesforce-sync/ui";
import { useOptionalQuery } from "@/lib/use-optional-query";

const WORDS = {
  hubspot: { records: "Companies, contacts, deals and their owners", also: "", deals: "deals", people: "contacts", plan: ", such as one that fills empty fields or corrects an owner," },
  salesforce: { records: "Accounts, contacts, opportunities and their owners", also: "Open leads come in as people. ", deals: "opportunities", people: "contacts", plan: "" },
} as const;

/** What a connected CRM and Canon give each other: what comes in, what stays here, and what is written there. */
export function CrmBothWays({ provider }: { provider: "hubspot" | "salesforce" }) {
  const crm = CRM_NAME[provider];
  const writes = useOptionalQuery(api.crmEntries.keptFrom, {})?.find((c) => c.crm === provider)?.writes ?? [];
  const dealsGo = writes.includes("deal");
  const stays = and.format([...entriesOf(writes, false), "tasks"]);
  const { records, also, deals, people, plan } = WORDS[provider];
  return (
    <Panel title="What goes where" testId="crm-both-ways">
      <dl className="grid gap-x-8 gap-y-4 text-sm sm:grid-cols-3">
        <div>
          <dt className="font-medium">Comes in from {crm}</dt>
          <dd className="mt-1 text-muted-foreground">{records}, with each sync. {also}Calls, meetings, notes, emails and tasks too, once their history is brought in.</dd>
        </div>
        <div>
          <dt className="font-medium">Stays in Canon</dt>
          <dd className="mt-1 text-muted-foreground">
            {stays[0].toUpperCase() + stays.slice(1)} you log here. New companies, {people} and {deals}, and {dealsGo ? "every other edit, whoever makes it" : "edits, a deal’s stage, amount and close date included"}. {crm} doesn’t get them, so colleagues who work there won’t see them.
          </dd>
        </div>
        <div>
          <dt className="font-medium">Written to {crm}</dt>
          <dd className="mt-1 text-muted-foreground">
            Only what someone approves: {writes.some((w) => w !== "deal") && <>the {and.format(entriesOf(writes, true))} people log here, as an admin allowed below; </>}{dealsGo && <>the stage, amount and close date people change on a deal from {crm}, as an admin allowed below; </>}<Link className="underline hover:text-foreground" href="/dashboard/patch-plans">a plan</Link>{plan} or <Link className="underline hover:text-foreground" href="/dashboard/canon-fields">a Canon field</Link> written to its columns.
          </dd>
        </div>
      </dl>
    </Panel>
  );
}
