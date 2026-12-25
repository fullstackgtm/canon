"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../convex/_generated/api";
import { publicIdentifierOf } from "../../../convex/lib/linkedin/cadence";
import { dispatchSaveEvent, isCurrentSave } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerSession } from "@/lib/viewer-session";

/** By email also `asked`: they unsubscribed, so a person may still write by hand, and `bounced`: the address failed, which is no wish of theirs (failed-address.tsx says what to do). */
export type MayWrite = "open" | "asked" | "barred" | "bounced" | "failed";

const RULES_CHANGED = "canon:contact-rules-changed";
/** Someone may or may not be contacted from now on, so every box and list on the page asks again. What is recorded elsewhere, or by a reply that comes in, is heard of by itself. */
export const announceContactRules = (session: ViewerSession, contactId: string) => dispatchSaveEvent(session, new CustomEvent(RULES_CHANGED, { detail: contactId }));
export function useContactRulesChanged(contactId: string, onChange: () => void) {
  const session = useViewerSession();
  useEffect(() => {
    const listener = (event: Event) => { if (isCurrentSave(session, event) && (event as CustomEvent<string>).detail === contactId) onChange(); };
    window.addEventListener(RULES_CHANGED, listener);
    return () => window.removeEventListener(RULES_CHANGED, listener);
  }, [session, contactId, onChange]);
  const stamp = useOptionalQuery(api.suppressions.changed, { contactId });
  const known = useRef<{ contactId: string; stamp: number } | null>(null);
  useEffect(() => {
    if (typeof stamp !== "number") return;
    const had = known.current;
    known.current = { contactId, stamp };
    if (had?.contactId === contactId && had.stamp !== stamp) onChange();
  }, [contactId, stamp, onChange]);
}

/**
 * Whether this person may be written to by hand, null until known: on LinkedIn, or by `email` from the member's own mail
 * program. Nothing else checks those: the message goes from there, not from Canon.
 */
export function useMayWrite(contactId: string, /** Their profile or address. Null: not asked yet. */ to: string | null, /** The record's version, to ask again once an edit is saved. */ version = 0, channel: "linkedin" | "email" = "linkedin"): [MayWrite | null, () => void] {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ about: string; may: MayWrite } | null>(null);
  const same = channel === "linkedin" ? publicIdentifierOf(to) : to?.trim().toLowerCase() || null;
  const about = `${contactId} ${channel} ${same} ${version}`;
  const check = useCallback(() => void session.run((client) => client.action(api.suppressions.mayContact, { contactId }), (ways) => {
    const way = ways[channel];
    if (way.may === "barred") setAnswer({ about, may: channel === "email" && way.why?.every((w) => w === "bounce") ? "bounced" : "barred" });
    // An edit on the page may not be saved yet: a yes to the address before it says nothing about this one.
    else if ((channel === "linkedin" ? publicIdentifierOf(way.to) : way.to?.toLowerCase()) === same) setAnswer({ about, may: channel === "email" && way.why?.includes("unsubscribe") ? "asked" : "open" });
  }, () => { setAnswer({ about, may: "failed" }); }), [session, contactId, channel, same, about]);
  useEffect(() => { if (same) check(); }, [same, check]);
  useContactRulesChanged(contactId, useCallback(() => { if (same) check(); }, [same, check]));
  return [answer?.about === about ? answer.may : null, check];
}
