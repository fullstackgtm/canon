"use client";

import Link from "next/link";
import { useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { CRM_NAME } from "@/components/records/crm-note";
import { formatValue, type FieldDescription } from "@/components/records/fields";
import type { Money } from "@/components/records/money";
import { useDealStageSaved } from "@/components/records/record-context";
import { storedGet, storedSet } from "@/lib/safeStorage";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { api } from "../../../convex/_generated/api";
import type { DealField, SaidValue } from "../../../convex/lib/crmDeals";
import { and } from "./stays-in-canon";

export type DealInCrm = FunctionReturnType<typeof api.crmDeals.status>;
type Said = { field: DealField; value: SaidValue };
const NOUN: Record<DealField, string> = { stage: "stage", amount: "amount", closeDate: "close date" };
export const isDealField = (field: string): field is DealField => field in NOUN;

/** Put a deal in line for HubSpot: again as it waits, or with Canon's value over the one the person was shown (convex/crmDeals.ts). */
export function useSendDeal(streamId: string) {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  const send = (over?: Array<{ field: DealField; seen: SaidValue }>) => {
    setBusy(true);
    void session.run((client) => client.mutation(api.crmDeals.send, { streamId, ...(over ? { over } : {}) }), () => { setBusy(false); return undefined; }, (error) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(error));
    });
  };
  return { busy, send };
}

/** Where the deal's stage, amount and close date are with HubSpot. Nothing while none of them is written there. */
export function DealCrmStatus({ streamId, status, fields, money }: { streamId: string; status: DealInCrm | undefined; fields: readonly FieldDescription[]; money: Money }) {
  const { busy, send } = useSendDeal(streamId);
  if (!status) return null;
  const said = (list: readonly Said[]) => and.format(list.map(({ field, value }) => {
    const known = fields.find((f) => f.apiName === field);
    const text = value === null ? "" : known ? formatValue(known, value, undefined, money) : String(value);
    return text ? `the ${NOUN[field]} ${text}` : `no ${NOUN[field]}`;
  }));
  const { state, reason, apart, replaced, unsent, choose, maySend } = status;
  const over = unsent || choose;
  return (
    <div className="border-l-2 border-border pl-3 text-xs text-muted-foreground" data-testid="deal-crm-status" role="status">
      {state === "in" ? "In HubSpot." : state === "waiting" ? "Waiting for HubSpot. A change goes there a few minutes after it is made."
        : unsent ? `Not in HubSpot: it has ${said(apart)}.` : <>Not in HubSpot: {reason}.{apart.length > 0 && <> HubSpot has {said(apart)}.</>}</>}
      {maySend && <>{" "}
        <button type="button" className="underline hover:text-foreground disabled:opacity-50" disabled={busy} onClick={() => send(over ? apart.map(({ field, value }) => ({ field, seen: value })) : undefined)}>
          {over ? "Send Canon’s to HubSpot" : "Try again"}
        </button>{choose && apart.some((a) => a.value !== null) && ", or use HubSpot’s beside the field in the record details below."}</>}
      {replaced.length > 0 && <span className="block">Someone changed it in HubSpot just before Canon’s was written. It had {said(replaced)}.</span>}
    </div>
  );
}

/**
 * Said once to each person, after they first change a deal its CRM doesn't get: on the deal's page, the board, Home or
 * a review alike, since each announces what it saved (announceDealStage).
 */
export function DealStays() {
  const session = useViewerSession();
  const { me } = useViewerSnapshot();
  useDealStageSaved(({ streamId }) => {
    if (!me) return;
    void session.run((client) => client.query(api.crmDeals.staysHere, { streamId }), (stays) => {
      if (!stays) return;
      const key = `canon-deal-stays:${me.orgId}:${me._id}:${stays.crm}:${stays.since ?? ""}`;
      if (storedGet(key) !== null) return;
      const told = () => { storedSet(key, "1"); };
      const crm = CRM_NAME[stays.crm];
      void viewerToast(session).message(`${crm} doesn’t get this change`, {
        id: "deal-stays", duration: Infinity, onDismiss: told, action: { label: "Got it", onClick: told },
        description: <span data-testid="deal-stays">
          The stage, amount and close date you change here stay in Canon, so colleagues who work in {crm} won’t see them.{" "}
          {stays.crm === "salesforce" ? "Canon can’t write deals to Salesforce yet."
            : stays.stopped ? `It is allowed, but not written now: ${stays.stopped}.`
            : <>{stays.mayAllow ? "You can allow it on" : `${stays.admins.length ? `${new Intl.ListFormat("en", { type: "disjunction" }).format(stays.admins)}, as an admin,` : "An admin"} can allow it on`} <Link className="underline" href="/dashboard/integrations/hubspot">the HubSpot page</Link>.</>}
        </span>,
      });
      // The change is saved either way.
    }, () => undefined);
  });
  return null;
}
