"use client";

import { useState } from "react";
import { SearchableSelectField } from "@/components/ui/searchable-select";
import { currencyOptions } from "@/lib/currencies";
import { timezoneOptions } from "@/lib/timezones";
import type { Region } from "./region-notice";

/** The currency and time zone Canon chose, each to change or keep. region-notice.tsx loads it when there is something to ask. */
export function RegionQuestion({ shown, fromCrm, busy, save }: { shown: Required<Region>; fromCrm: boolean; busy: boolean; save: (values: Region & { kept: Region }) => void }) {
  const [draft, setDraft] = useState<Region>({});
  const { defaultCurrency, timezone } = { ...shown, ...draft };
  return (
    <>
      <div className="min-w-0 basis-full">
        <p className="font-medium">Is this your currency and time zone?</p>
        <p className="text-muted-foreground">{fromCrm ? "The currency is your CRM’s." : "Canon went by the clock of the browser that opened this workspace."} New deals, totals and reminders use them.</p>
      </div>
      <label className="grid min-w-0 flex-1 basis-48 gap-1 text-xs text-muted-foreground">Currency
        <SearchableSelectField size="default" className="w-full bg-background" value={defaultCurrency} onValueChange={(value) => setDraft({ ...draft, defaultCurrency: value })}
          options={currencyOptions(defaultCurrency)} searchLabel="Search currencies" searchPlaceholder="Search code or name…" emptyText="No currency matches." />
      </label>
      <label className="grid min-w-0 flex-1 basis-48 gap-1 text-xs text-muted-foreground">Time zone
        <SearchableSelectField size="default" className="w-full bg-background" value={timezone} onValueChange={(value) => setDraft({ ...draft, timezone: value })}
          options={timezoneOptions(timezone)} searchLabel="Search time zones" searchPlaceholder="Search city, region or zone name…" emptyText="No time zone matches." />
      </label>
      <button type="button" className="view-action view-action-primary" disabled={busy} onClick={() => save({ ...draft, kept: shown })}>{Object.keys(draft).length ? "Save" : "Looks right"}</button>
    </>
  );
}
