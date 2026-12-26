"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import { publicIdentifierOf } from "../../../convex/lib/linkedin/cadence";
import { dispatchSaveEvent, isCurrentSave } from "@/components/records/record-context";
import type { TextWay } from "../../../convex/suppressions";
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
  const same = channel === "linkedin" ? publicIdentifierOf(to) : to?.trim().toLowerCase() || null;
  return useWays<MayWrite>(contactId, same && `${channel} ${same} ${version}`, useCallback((ways) => {
    const way = ways[channel];
    if (way.may === "barred") return channel === "email" && way.why?.every((w) => w === "bounce") ? "bounced" : "barred";
    // An edit on the page may not be saved yet: a yes to the address before it says nothing about this one.
    if ((channel === "linkedin" ? publicIdentifierOf(way.to) : way.to?.toLowerCase()) !== same) return null;
    return channel === "email" && way.why?.includes("unsubscribe") ? "asked" : "open";
  }, [channel, same]));
}

/** Whether, and at which full number, this person may be texted by hand, null until known. `phone`: the number the page shows, undefined for whatever is on their record, null not to ask. */
export function useTextWay(contactId: string, phone: string | null | undefined, version = 0, /** Where the caller says it is. */ country = ""): [TextWay | "failed" | null, () => void] {
  return useWays<TextWay | "failed">(contactId, phone === null ? null : `text ${phone ?? ""} ${version} ${country}`, useCallback(({ text, phone: { to } }) => (
    // As above: the answer may be about the number before an edit.
    text.may === "barred" || phone === undefined || to === phone ? text : null), [phone]), country);
}

type Ways = FunctionReturnType<typeof api.suppressions.mayContact>;
/** How often it asks again, a little later each time, while the answer is about the record before an edit. */
const ASK_AGAIN = 5;
/** What `read` makes of how this person may be reached, null until it can tell, asked again when `about` or their rules change. Nothing is asked without `about`. */
function useWays<T>(contactId: string, about: string | null, read: (ways: Ways) => T | null, country = ""): [T | "failed" | null, () => void] {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ about: string; is: T | "failed" } | null>(null);
  const asked = about && `${contactId} ${about}`;
  const tries = useRef(0);
  const [early, setEarly] = useState<{ after: number } | null>(null);
  // Asked again after a change of rules, an answer from before it may come last.
  const latest = useRef(0);
  const check = useCallback(() => {
    const turn = ++latest.current;
    if (asked) void session.run((client) => client.action(api.suppressions.mayContact, { contactId, ...(country && { country }) }), (ways) => {
      if (turn !== latest.current) return;
      const is = read(ways);
      if (is !== null) setAnswer({ about: asked, is });
      else if (++tries.current > ASK_AGAIN) setAnswer({ about: asked, is: "failed" });
      else setEarly({ after: 1000 * tries.current });
    }, () => { if (turn === latest.current) setAnswer({ about: asked, is: "failed" }); });
  }, [session, contactId, asked, read, country]);
  useEffect(() => { tries.current = 0; check(); }, [check]);
  // The save this page shows may not have reached the lists yet.
  useEffect(() => {
    if (!early) return;
    const timer = setTimeout(check, early.after);
    return () => clearTimeout(timer);
  }, [early, check]);
  useContactRulesChanged(contactId, check);
  return [answer?.about === asked ? answer.is : null, check];
}
