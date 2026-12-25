"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { FileText } from "lucide-react";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

const BringCallDialog = dynamic(() => import("./bring-call-dialog").then((m) => m.BringCallDialog), { ssr: false });

/** Where a call is brought in from: its people are the first ones looked at, and a meeting is the one it was. */
export type CallAbout = { object: "contact" | "account" | "deal" | "meeting"; id: string };

const Bring = createContext<((about?: CallAbout) => void) | null>(null);

/** The one dialog, here and not beside its button: saving a call can take the row its button stands in off the page. */
export function BringCallProvider({ children }: { children: ReactNode }) {
  const path = usePathname();
  const [asked, setAsked] = useState<{ about?: CallAbout; path: string } | null>(null);
  const open = useMemo(() => (about?: CallAbout) => setAsked({ about, path }), [path]);
  return (
    <Bring.Provider value={open}>
      {children}
      {/* A link in it leads to the record, so it goes with the page it was opened on. */}
      {asked?.path === path && <BringCallDialog about={asked.about} onClose={() => setAsked(null)} />}
    </Bring.Provider>
  );
}

/** Bring in the transcript or notes of a call recorded elsewhere, for whoever may log a meeting. */
export function BringCall({ about, label = "Add transcript", className = "view-action", named }: { about?: CallAbout; label?: string; className?: string; /** What it is of, for a list that shows the button more than once. */ named?: string }) {
  const { mine } = useViewerSnapshot();
  const open = useContext(Bring);
  if (!open || mine.preview || !mine.objects.meeting?.create) return null;
  return <button type="button" className={className} aria-label={named ? `${label}: ${named}` : undefined} onClick={() => open(about)}><FileText className="size-3.5" /> {label}</button>;
}
