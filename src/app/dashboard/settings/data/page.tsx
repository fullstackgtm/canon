"use client";

import { SettingsPage, useSettingsAccess } from "../settings-ui";
import { SampleDataSection } from "../sample-data-section";
import { ExportSection } from "../export-section";
import { ArrivedOffLink, ImportSection } from "../import-section";

/** Moving the workspace's data: an archive out, an archive in, what an import brought switched off, and sample data on test stacks. */
export default function DataSettingsPage() {
  const { loading, isAdmin } = useSettingsAccess();
  return (
    <SettingsPage area="data">
      {loading ? null : !isAdmin ? (
        <p className="text-sm text-muted-foreground">Only admins export or import the workspace.</p>
      ) : (
        <div className="max-w-3xl space-y-5 [&>section:first-child]:border-t-0 [&>section:first-child]:pt-0">
          <ExportSection />
          <ImportSection />
          <ArrivedOffLink />
          <SampleDataSection />
        </div>
      )}
    </SettingsPage>
  );
}
