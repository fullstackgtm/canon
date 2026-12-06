"use client";

import { ReportSharingSettings } from "@/components/reports/share-report";
import { PermissionsTab } from "../permissions-tab";
import { SettingsPage } from "../settings-ui";

export default function PermissionsSettingsPage() {
  return (
    <SettingsPage area="permissions">
      <ReportSharingSettings />
      <PermissionsTab />
    </SettingsPage>
  );
}
