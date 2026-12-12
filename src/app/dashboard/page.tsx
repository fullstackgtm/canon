"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useNav } from "@/components/shell/use-nav-sections";

/** The dashboard opens on the workspace's landing page (workspace.nav). */
export default function DashboardIndex() {
  const { home } = useNav();
  const router = useRouter();
  useEffect(() => {
    if (home) router.replace(home);
  }, [home, router]);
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
