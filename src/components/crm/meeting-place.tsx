"use client";

import { api } from "../../../convex/_generated/api";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

/** Where the viewer always meets (convex/ownCalendar.ts), "" until they said. */
export const useUsualPlace = (): string => useOptionalQuery(api.ownCalendar.setup, {})?.place ?? "";

/**
 * Where one meeting is: it starts as where the viewer always meets, and what they type is for this one until they say
 * otherwise. `value` null: they haven't touched it. `who` won't know where to join when it is empty; null: it is over.
 */
export function PlaceField({ value, onChange, label, who, className, fieldClass, name = "Location" }: {
  value: string | null; onChange: (place: string) => void; label: string; who: string | null; className: string; fieldClass: string; name?: string;
}) {
  const setup = useOptionalQuery(api.ownCalendar.setup, {});
  const { busy, run, session } = useViewerTask();
  const usual = setup?.place ?? "", place = value ?? usual, typed = place.trim();
  const always = () => void run((client) => client.mutation(api.ownCalendar.saveSetup, { place: typed }),
    () => void viewerToast(session).success("Every new meeting starts with this place"), (cause) => void viewerToast(session).error(getErrorMessage(cause)));
  return (
    <div className={className}>
      <label className="grid gap-1">{label}
        <input aria-label={name} placeholder="Your Meet, Zoom or Teams link, or an address" maxLength={500} value={place} onChange={(e) => onChange(e.target.value)} className={fieldClass} />
      </label>
      {setup && who && !typed && <p data-testid="no-place" className="text-warning">With no place, {who} won’t know where to join.</p>}
      {setup && typed && typed !== usual && <p><button type="button" className="underline hover:text-foreground" disabled={busy} onClick={always}>Always meet here</button></p>}
    </div>
  );
}
