"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useHandover } from "@/components/shell/use-handover";
import { useNav } from "@/components/shell/use-nav-sections";

/** The dashboard opens on the workspace's landing page (workspace.nav), or on Home for someone just given accounts, which says so. */
export default function DashboardIndex() {
  const { home } = useNav();
  const handover = useHandover();
  const router = useRouter();
  useEffect(() => {
    if (home && handover !== undefined) router.replace(handover ? "/dashboard/home" : home);
  }, [home, handover, router]);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="space-y-3 p-6 text-sm text-muted-foreground">
      <p role="status">{slow ? "Your workspace is taking longer than usual to load." : "Opening your workspace…"}</p>
      {slow && <button className="view-action" onClick={() => window.location.reload()}>Retry</button>}
    </div>
  );
}
