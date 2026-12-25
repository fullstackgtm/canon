"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "../../../convex/_generated/api";
import { publicIdentifierOf } from "../../../convex/lib/linkedin/cadence";
import { useViewerSession } from "@/components/shell/viewer-session";

export type MayWrite = "open" | "barred" | "failed";

/**
 * Whether this person may be written to on LinkedIn by hand, null until known. Nothing else checks it: the message goes
 * from there, not from Canon.
 */
export function useMayWrite(contactId: string, /** Null: not asked yet. */ linkedinUrl: string | null, /** The record's version, to ask again once an edit is saved. */ version = 0): [MayWrite | null, () => void] {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ about: string; may: MayWrite } | null>(null);
  const slug = publicIdentifierOf(linkedinUrl);
  const about = `${contactId} ${slug} ${version}`;
  const check = useCallback(() => void session.run((client) => client.action(api.suppressions.mayContact, { contactId }), ({ linkedin }) => {
    if (linkedin.may === "barred") setAnswer({ about, may: "barred" });
    // An edit on the page may not be saved yet: a yes to the profile before it says nothing about this one.
    else if (publicIdentifierOf(linkedin.to) === slug) setAnswer({ about, may: "open" });
  }, () => { setAnswer({ about, may: "failed" }); }), [session, contactId, slug, about]);
  useEffect(() => { if (slug) check(); }, [slug, check]);
  return [answer?.about === about ? answer.may : null, check];
}
