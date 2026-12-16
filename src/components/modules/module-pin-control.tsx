"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useState } from "react";
import { useQuery } from "convex/react";
import { viewerToast } from "@/lib/viewer-toast";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { SelectField } from "@/components/ui/select";
import { getErrorMessage } from "@/lib/utils";
import type { ReportEnv } from "./module-report";

const control = "border border-border bg-background px-2 py-1 text-sm";

export function ModulePinControl({ reportId, env }: { reportId: Id<"reports">; env: ReportEnv }) {
  const boards = useQuery(api.modules.dashboards, { module: env.module });
  const session = useViewerSession();
  const [name, setName] = useState<string | null>(null);
  const editable = boards?.filter((d) => d.canChange) ?? [];
  const pin = (target: { name: string } | { dashboardId: Id<"dashboards"> }) => {
    if (env.readOnly) return;
    void session.run((client) => client.mutation(api.modules.pinReport, { module: env.module, reportId, ...target }), (id) => {
      setName(null);
      void viewerToast(session).success("Pinned to dashboard", { action: { label: "Open", onClick: () => { if (session.isActive()) window.location.href = `/dashboard/m/${env.module}/${env.dashboards}?d=${id}`; } } });
    }, (e) => { void viewerToast(session).error(getErrorMessage(e)); });
  };
  if (name !== null) return <form className="flex items-center gap-2" onSubmit={(e) => {
    e.preventDefault();
    pin({ name });
  }}>
    <input aria-label="New dashboard name" placeholder="Dashboard name" autoFocus className={control} value={name} onChange={(e) => setName(e.target.value)} />
    <button type="submit" className={control} disabled={env.readOnly}>Pin</button>
    <button type="button" onClick={() => setName(null)}>Cancel</button>
  </form>;
  return <SelectField aria-label="Pin to dashboard" value="" disabled={env.readOnly} onValueChange={(id) => {
    if (id === "new") setName("");
    else if (id) pin({ dashboardId: id as Id<"dashboards"> });
  }} options={[{ value: "", label: "Pin to dashboard" }, ...editable.map((d) => ({ value: d._id, label: d.name })), { value: "new", label: "New dashboard…" }]} />;
}

