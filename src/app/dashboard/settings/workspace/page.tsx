"use client";

import { ChevronRight } from "lucide-react";
import { AgentApprovals } from "../agent-approvals";
import { SettingsPage, useSettingsAccess } from "../settings-ui";
import { WorkspaceForm } from "../workspace-form";
import { SampleDataSection } from "../sample-data-section";
import { ExportSection } from "../export-section";
import { ArrivedOffLink, ImportSection } from "../import-section";

/**
 * The workspace's defaults up front. Agent approvals show as one line until an admin opens them; moving the workspace
 * in or out (export, import, sample data) is admin-only and stays folded until asked for.
 */
export default function WorkspaceSettingsPage() {
  const { isAdmin } = useSettingsAccess();
  return (
    <SettingsPage area="workspace">
      <WorkspaceForm />
      <AgentApprovals />
      <ArrivedOffLink />
      {isAdmin && (
        <details className="group mt-6 border border-border bg-card" data-testid="workspace-data-transfer">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-6 py-4 text-sm font-medium">
            <ChevronRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" />
            Export, import and sample data
          </summary>
          <div className="space-y-5 px-6 pb-6">
            <SampleDataSection />
            <ExportSection />
            <ImportSection />
          </div>
        </details>
      )}
    </SettingsPage>
  );
}
