import Link from "next/link";
import { CRM_NAME } from "@/components/records/crm-note";
import { Panel } from "@/components/salesforce-sync/ui";

const WORDS = {
  hubspot: { records: "Companies, contacts, deals and their owners", deals: "deals", people: "contacts", plan: ", such as one that fills empty fields or corrects an owner," },
  salesforce: { records: "Accounts, contacts, opportunities and their owners", deals: "opportunities", people: "contacts", plan: "" },
} as const;

/** What a connected CRM and Canon give each other: what comes in, what stays here, and what is written there. */
export function CrmBothWays({ provider }: { provider: "hubspot" | "salesforce" }) {
  const crm = CRM_NAME[provider];
  const { records, deals, people, plan } = WORDS[provider];
  return (
    <Panel title="What goes where" testId="crm-both-ways">
      <dl className="grid gap-x-8 gap-y-4 text-sm sm:grid-cols-3">
        <div>
          <dt className="font-medium">Comes in from {crm}</dt>
          <dd className="mt-1 text-muted-foreground">{records}, with each sync. Calls, meetings, notes, emails and tasks too, once their history is brought in.</dd>
        </div>
        <div>
          <dt className="font-medium">Stays in Canon</dt>
          <dd className="mt-1 text-muted-foreground">
            Calls, notes, meetings and tasks you log here. New companies, {people} and {deals}, stage changes and other edits. {crm} doesn’t get them, so colleagues who work there won’t see them.
          </dd>
        </div>
        <div>
          <dt className="font-medium">Written to {crm}</dt>
          <dd className="mt-1 text-muted-foreground">
            Only what someone approves: <Link className="underline hover:text-foreground" href="/dashboard/patch-plans">a plan</Link>{plan} or <Link className="underline hover:text-foreground" href="/dashboard/canon-fields">a Canon field</Link> written to its columns.
          </dd>
        </div>
      </dl>
    </Panel>
  );
}
