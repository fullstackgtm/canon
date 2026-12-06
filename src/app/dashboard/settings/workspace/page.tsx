"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { SettingsPage } from "../settings-ui";
import { WorkspaceForm } from "../workspace-form";

/** The workspace's operating defaults. Agent approvals and import/export have their own pages. */
export default function WorkspaceSettingsPage() {
  const router = useRouter();
  // Approval links sent before approvals moved to their own page ended in #agent-approvals here.
  useEffect(() => {
    if (window.location.hash === "#agent-approvals") router.replace("/dashboard/settings/approvals");
  }, [router]);
  return (
    <SettingsPage area="workspace">
      <WorkspaceForm />
    </SettingsPage>
  );
}
