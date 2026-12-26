"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useHandover } from "@/components/shell/use-handover";
import { HOME_HREF } from "@/components/shell/nav";
import { useNav } from "@/components/shell/use-nav-sections";

/** The dashboard opens on Home, or on the page the workspace picked (workspace.nav), except for someone just given accounts: Home says so. */
export default function DashboardIndex() {
  const { home } = useNav();
  const handover = useHandover();
  const router = useRouter();
  useEffect(() => {
    if (home && handover !== undefined) router.replace(handover ? HOME_HREF : home);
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
