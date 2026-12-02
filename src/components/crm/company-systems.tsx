"use client";

import { useEffect, useState } from "react";
import { useAction } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { CompanySystemsRead } from "../../../convex/companySystems";

const VERDICT = { confirmed: "Confirmed", likely: "Likely", none: "Not found", unknown: "Couldn't check" } as const;
const KIND: Record<string, string> = {
  salesforce_my_domain: "Salesforce sign-in address",
  salesforce_spf: "Salesforce in the email sender list (SPF)",
  salesforce_dkim: "Salesforce email signing key (DKIM)",
  pardot_spf: "Pardot in the email sender list (SPF)",
  marketing_cloud_spf: "Marketing Cloud in the email sender list (SPF)",
  hubspot_spf: "HubSpot in the email sender list (SPF)",
  hubspot_dkim: "HubSpot email signing key (DKIM)",
  hubspot_site_cname: "Website hosted on HubSpot",
};

export function CompanySystems({ accountId }: { accountId: string }) {
  const read = useAction(api.companySystems.forAccount);
  const [state, setState] = useState<CompanySystemsRead | null>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    read({ accountId }).then((next) => { if (current) setState(next); }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [read, accountId]);
  const systems = state?.systems;
  return (
    <section aria-label="CRM in use" className="mt-4 border border-border bg-card p-4">
      <h2 className="mb-2 text-sm font-medium">CRM in use</h2>
      {state?.limitReached && <p role="status" className="mb-2 text-sm text-muted-foreground">Daily CRM check limit reached. Try again tomorrow.</p>}
      {failed ? <p className="text-sm text-muted-foreground">We couldn&apos;t check this company&apos;s CRM. Reopen it to try again.</p>
        : state === undefined ? <p role="status" className="text-sm text-muted-foreground">Checking public DNS and sign-in pages…</p>
        : !state ? <p className="text-sm text-muted-foreground">No domain to check for this company.</p>
        : !systems ? <p className="text-sm text-muted-foreground">Not checked yet.</p>
        : <>
          <dl className="space-y-3 text-sm">
            {(["salesforce", "hubspot"] as const).map((vendor) => {
              const result = systems[vendor];
              return <div key={vendor}>
                <dt className="font-medium">{vendor === "salesforce" ? "Salesforce" : "HubSpot"}: <span data-verdict={result.verdict}>{VERDICT[result.verdict]}</span></dt>
                <dd className="mt-1 text-muted-foreground">
                  {"orgId" in result && result.orgId && <p>Org ID {result.orgId}</p>}
                  {"portalId" in result && result.portalId && <p>Portal ID {result.portalId}</p>}
                  <ul className="space-y-1">
                    {result.signals.map((s, i) => <li key={i}>{KIND[s.kind] ?? s.kind}{s.ssoToOwnDomain ? ", signs in through the company's own domain" : ""} · <code className="text-xs break-all">{s.source}</code></li>)}
                  </ul>
                </dd>
              </div>;
            })}
          </dl>
          <p className="mt-3 text-xs text-muted-foreground">Checked {new Date(systems.probedAt).toLocaleDateString()} · Public DNS and sign-in pages. Likely means one clue; confirmed means two, or a sign-in page that sends people to the company&apos;s own login.</p>
        </>}
    </section>
  );
}
