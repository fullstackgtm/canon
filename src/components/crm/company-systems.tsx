"use client";

import type { ViewerClient } from "@/lib/viewer-session";
import { api } from "../../../convex/_generated/api";
import { ResearchControls, useCompanyResearch } from "./company-research";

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

const cached = (client: ViewerClient, args: { accountId: string }) => client.action(api.companySystems.cachedForAccount, args);
const research = (client: ViewerClient, args: { accountId: string; expectedDomain: string }) => client.action(api.companySystems.researchForAccount, args);

export function CompanySystems({ accountId }: { accountId: string }) {
  const lookup = useCompanyResearch(accountId, cached, research);
  const systems = lookup.data?.systems;
  return (
    <section aria-label="CRM in use" className="mt-4 border border-border bg-card p-4">
      <h2 className="mb-2 text-sm font-medium">CRM in use</h2>
      <ResearchControls lookup={lookup} checkedAt={systems?.probedAt}
        label={!systems ? "Check public CRM signals" : systems.errors.length ? "Retry public CRM check" : "Refresh public CRM signals"}
        pending="Checking public DNS and Salesforce sign-in pages…">
        This uses one daily CRM check. Canon sends this domain and possible Salesforce addresses based on the company name and domain to Cloudflare DNS.
        It may visit those public Salesforce sign-in pages.
      </ResearchControls>
      {systems && <>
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
        <p className="mt-3 text-xs text-muted-foreground">Likely means one clue. Confirmed means two clues or a sign-in page that redirects to the company’s own login.</p>
      </>}
    </section>
  );
}
