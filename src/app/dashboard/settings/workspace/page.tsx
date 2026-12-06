"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { SettingsPage } from "../settings-ui";
import { WorkspaceForm } from "../workspace-form";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openNewWorkspaceDialog, useCanCreateWorkspace } from "@/components/shell/org-switcher";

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
      <NewWorkspaceSection />
    </SettingsPage>
  );
}

/** Starts a separate workspace through the switcher's dialog; hidden where workspaces can't be created. */
function NewWorkspaceSection() {
  const canCreate = useCanCreateWorkspace();
  if (!canCreate) return null;
  return (
    <section className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-card p-6">
      <div>
        <h2 className="text-lg font-semibold">Another workspace</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          A separate workspace with its own records and settings. Name it after a company domain to research that company.
        </p>
      </div>
      <Button variant="outline" onClick={openNewWorkspaceDialog}>
        <Plus className="size-4" />
        New workspace
      </Button>
    </section>
  );
}
