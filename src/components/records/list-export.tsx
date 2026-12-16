"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { exportList } from "./list-operations";

import { useState } from "react";
import { Download } from "lucide-react";
import { exportFileName } from "@/lib/list-csv";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { downloadCsv } from "./audience-actions";
import type { ObjectDescription, TeamMember } from "./fields";
import type { ListQuery } from "./use-object-list";
import { useWorkspaceMoney } from "./money";

/** Downloads every row the list's filters match (up to EXPORT_ROWS_MAX), in its order, with its columns. */
export function ExportView({ desc, query, columns, team, className }: { desc: ObjectDescription; query: ListQuery; columns: readonly string[]; team?: readonly TeamMember[]; className: string }) {
  const session = useViewerSession();
  const money = useWorkspaceMoney();
  const [busy, setBusy] = useState(false);

  function run() {
    if (!session.isActive()) return;
    setBusy(true);
    const titleLabel = desc.fields.find((f) => f.fieldId === desc.titleFieldId)?.label ?? "Name";
    const users = new Map((team ?? []).map((u) => [u._id, u.name]));
    return exportList(session, query, { fields: desc.fields, titleLabel, columns, users, currency: money.currency }, ({ csv, count, total }) => {
      setBusy(false);
      try {
        downloadCsv(exportFileName(desc.pluralLabel, new Date()), csv);
        if (total > count) void viewerToast(session).info(`Exported the first ${count.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}. Narrow the filters to export the rest.`);
        else void viewerToast(session).success(`Exported ${count.toLocaleString("en-US")} ${desc.pluralLabel.toLowerCase()}`);
      } catch (cause) {
        void viewerToast(session).error(getErrorMessage(cause));
      }
    }, (cause) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }

  return (
    <button type="button" disabled={busy} onClick={() => void run()} className={className}>
      <Download className="h-3 w-3" /> {busy ? "Exporting…" : "Export view"}
    </button>
  );
}
