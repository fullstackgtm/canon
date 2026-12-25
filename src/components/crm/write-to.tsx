"use client";

import Link from "next/link";
import { useEffect, useEffectEvent, useState } from "react";
import { Mail } from "lucide-react";
import { recordHref } from "@/components/records/record-target";

/** Where Answer, and Email on Home, land on the person's page: the message box, open, on the reply if one waits (compose-email.tsx). */
export const ANSWER_HASH = "#answer";
/** Where a list sends someone to write on LinkedIn: that box, open. Answer lands there too for someone with no address. */
export const LINKEDIN_HASH = "#linkedin";
/** The box for how a list says someone can be written to. */
export const WRITE_HASH = { email: ANSWER_HASH, linkedin: LINKEDIN_HASH } as const;

const ASKED = "canon:write-to";
/** `about`: the call or meeting to follow up on, when they said which by where they pressed. */
export type Asked = { contactId: string; dealId?: string; about?: string };
/** What was asked for on the page being left, for the box on the next one. */
let carried: Asked | null = null;

/** Write to the person now: in the message box already on this page, theirs or this deal's, else on their page. */
export function WriteTo({ person, dealId, about }: { person: { id: string; name: string }; dealId?: string; about?: string }) {
  return (
    <Link className="view-action" href={recordHref("contact", person.id) + ANSWER_HASH} data-testid="write-to" onClick={(event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      const detail: Asked = { contactId: person.id, dealId, about };
      // A box that takes it cancels the event. Next opens a link to a part of the same page without telling anyone.
      if (!window.dispatchEvent(new CustomEvent<Asked>(ASKED, { detail, cancelable: true }))) event.preventDefault();
      else carried = detail;
    }}><Mail className="size-3" /> Write to {person.name}</Link>
  );
}

/**
 * For a message box: `take` says whether it is the one asked for, and it then comes into view. Answers how often it was
 * asked for, the call or meeting to write about, and what to call once the message went. `contactId`: a box on that
 * person's page, which also takes what was asked for on the page before.
 */
export function useAskedToWrite(take: (asked: Asked) => boolean, { contactId, box }: { contactId?: string; box?: () => HTMLElement | null } = {}): [number, string | undefined, () => void] {
  const [asked, setAsked] = useState(0);
  const [about, setAbout] = useState(() => (carried && carried.contactId === contactId ? carried.about : undefined));
  const on = useEffectEvent((event: Event) => {
    // Another box on the page took it.
    if (event.defaultPrevented) return;
    const { detail } = event as CustomEvent<Asked>;
    if (!take(detail)) return;
    event.preventDefault();
    setAbout(detail.about);
    setAsked((n) => n + 1);
  });
  useEffect(() => {
    if (contactId) carried = null;
    const listen = (event: Event) => on(event);
    window.addEventListener(ASKED, listen);
    return () => window.removeEventListener(ASKED, listen);
  }, [contactId]);
  const show = useEffectEvent(() => {
    (box ? box() : document.getElementById(ANSWER_HASH.slice(1)) ?? document.getElementById(LINKEDIN_HASH.slice(1)))?.scrollIntoView({ block: box ? "start" : "center" });
  });
  useEffect(() => { if (asked) show(); }, [asked]);
  return [asked, about, () => setAbout(undefined)];
}
