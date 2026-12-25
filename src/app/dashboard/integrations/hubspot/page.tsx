"use client";

import { LoadingRows } from "@/components/dashboard";
import { CrmSyncPanel, CrmSyncRunsPanel, HubspotConnectPanel, useCrm, useStopped } from "../crm-panels";

export default function HubspotPage() {
  const { connection } = useCrm("hubspot");
  const stop = useStopped("hubspot");
  if (connection === undefined) return <LoadingRows count={3} />;
  if (!connection?.isActive) return <HubspotConnectPanel />;
  return (
    <div>
      {stop && <HubspotConnectPanel since={stop.since} />}
      <CrmSyncPanel provider="hubspot" canDisconnect />
      <CrmSyncRunsPanel provider="hubspot" />
    </div>
  );
}
