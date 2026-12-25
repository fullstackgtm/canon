"use client";

import { api } from "../../../../convex/_generated/api";
import { can } from "../../../../convex/lib/capabilities";
import { isAmerican } from "../../../../convex/lib/region";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { lazyPart } from "@/lib/lazy-part";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";

export type Region = { defaultCurrency?: string; timezone?: string };
// The searchable lists are a download of their own, for the few visits with something to ask.
const questionPart = lazyPart(() => import("./region-question"));

/**
 * The currency and clock Canon chose for a new workspace (convex/lib/region.ts), to check or change here, once. Any
 * workspace hears, once, that a CRM it connected keeps money in another currency.
 */
export function RegionNotice() {
  const org = useOptionalQuery(api.shell.organization);
  const crmCurrency = useOptionalQuery(api.organizations.otherCurrency);
  const { me, mine } = useViewerSnapshot();
  const { busy, run, session } = useViewerTask();
  const mayEdit = !mine.preview && can(me, "workspace.edit");
  const source = org?.regionSource;
  const asks = Boolean(org && source && mayEdit && !crmCurrency && source.currency !== "default" && (source.currency !== "person" || source.timezone !== "person")
    && (source.timezone === "default" || !isAmerican(org.defaultCurrency, org.timezone)));
  const { part: question } = questionPart.usePart(asks);
  if (!org || !mayEdit) return null;
  const save = (values: Region & { kept?: Region }) =>
    void run((client) => client.mutation(api.organizations.updateSettings, values), () => undefined, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  const row = "flex flex-wrap items-end justify-between gap-3 border border-border bg-muted/30 px-3 py-3 text-sm";

  if (crmCurrency) {
    return (
      <section aria-label="Currency" className={row}>
        <div className="min-w-0 flex-1 basis-60">
          <p className="font-medium">Your CRM is in {crmCurrency}. Canon adds up money in {org.defaultCurrency}.</p>
          <p className="text-muted-foreground">Totals and new deals use Canon’s currency. No amount is converted.</p>
        </div>
        <button type="button" className="view-action bg-background" disabled={busy} onClick={() => save({ kept: { defaultCurrency: org.defaultCurrency } })}>Keep {org.defaultCurrency}</button>
        <button type="button" className="view-action view-action-primary" disabled={busy} onClick={() => save({ defaultCurrency: crmCurrency })}>Use {crmCurrency}</button>
      </section>
    );
  }

  if (!asks || !question) return null;
  return (
    <section aria-label="Currency and time zone" className={row}>
      <question.RegionQuestion shown={{ defaultCurrency: org.defaultCurrency, timezone: org.timezone }} fromCrm={source?.currency === "crm"} busy={busy} save={save} />
    </section>
  );
}
