"use client";

import Link from "next/link";
import { useEffect, useEffectEvent, useState, type MouseEvent } from "react";
import { Mail, MessageSquare } from "lucide-react";
import type { NextWay } from "../../../convex/reach";
import { recordHref } from "@/components/records/record-target";

/** Where Answer, and Email on Home, land on the person's page: the message box, open, on the reply if one waits (compose-email.tsx). */
export const ANSWER_HASH = "#answer";
/** Where a list sends someone to write on LinkedIn: that box, open. Answer lands there too for someone with no address. */
export const LINKEDIN_HASH = "#linkedin";
/** Where a list sends someone to write a text or a WhatsApp message: that box, open. */
export const TEXT_HASH = "#text";
/** The box for how a list says someone can be written to. Someone who can't be has whom to call, and the look for a way, where the email box is. */
export const WRITE_HASH = { email: ANSWER_HASH, linkedin: LINKEDIN_HASH, text: TEXT_HASH, office: ANSWER_HASH, lookup: ANSWER_HASH, look: ANSWER_HASH } as const;

/** The step a button or a row names for a person, the same on the import, their page and Home. `email` is said by each in its own words. */
export function nextWayLabel(next: Exclude<NextWay, null>, name: string, company = "their company"): string {
  return { email: `Write to ${name}`, linkedin: `Write to ${name} on LinkedIn`, phone: `Call ${name}`, text: `Text ${name}`, lookup: `Find ${name}’s email`, office: `Call ${company} and ask for ${name}`, look: `Find a way to reach ${name}` }[next];
}

/** To the text box on the person's page, from a list that shows their number. `lost`: as in Asked. */
export const TextThem = ({ person, lost }: { person: { id: string; name: string }; lost?: string }) =>
  <Link className="view-action" href={recordHref("contact", person.id) + TEXT_HASH} onClick={lost ? askToWrite({ contactId: person.id, lost, text: true }) : undefined} aria-label={`Text ${person.name}`}><MessageSquare className="size-3" /> Text</Link>;

const ASKED = "canon:write-to";
/** `about`: the call or meeting to follow up on, when they said which by where they pressed. */
export type Asked = { contactId: string; dealId?: string; about?: string; /** The lost deal to go back to them about: someone at its company need not be on it. */ lost?: string; /** In the text box, not the email one. */ text?: true };
/** What was asked for on the page being left, for the box on the next one. */
let carried: Asked | null = null;

/** A link that writes to someone: into a box already on this page, else carried to the one it leads to. */
export const askToWrite = (detail: Asked) => (event: MouseEvent) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey) return;
  // A box that takes it cancels the event. Next opens a link to a part of the same page without telling anyone.
  if (!window.dispatchEvent(new CustomEvent<Asked>(ASKED, { detail, cancelable: true }))) event.preventDefault();
  else carried = detail;
};

/** Write to the person now: in the message box already on this page, theirs or this deal's, else on their page. */
export function WriteTo({ person, dealId, about, text }: { person: { id: string; name: string } } & Omit<Asked, "contactId" | "lost">) {
  return (
    <Link className="view-action" href={recordHref("contact", person.id) + (text ? TEXT_HASH : ANSWER_HASH)} data-testid={text ? "text-them" : "write-to"} onClick={askToWrite({ contactId: person.id, dealId, about, text })}>{text ? <><MessageSquare className="size-3" /> Text {person.name}</> : <><Mail className="size-3" /> Write to {person.name}</>}</Link>
  );
}

/**
 * For a message box: `take` says whether it is the one asked for, and it then comes into view. Answers how often it was
 * asked for, what to write about, and what to call once the message went. `contactId`: a box on that
 * person's page, which also takes what was asked for on the page before.
 */
export function useAskedToWrite(take: (asked: Asked) => boolean, { contactId, box }: { contactId?: string; box?: () => HTMLElement | null } = {}): [number, Pick<Asked, "about" | "lost">, () => void] {
  const [asked, setAsked] = useState(0);
  const [on, setOn] = useState<Pick<Asked, "about" | "lost">>(() => (carried && carried.contactId === contactId ? { about: carried.about, lost: carried.lost } : {}));
  const asks = useEffectEvent((event: Event) => {
    // Another box on the page took it.
    if (event.defaultPrevented) return;
    const { detail } = event as CustomEvent<Asked>;
    if (!take(detail)) return;
    event.preventDefault();
    setOn({ about: detail.about, lost: detail.lost });
    setAsked((n) => n + 1);
  });
  useEffect(() => {
    if (contactId) carried = null;
    const listen = (event: Event) => asks(event);
    window.addEventListener(ASKED, listen);
    return () => window.removeEventListener(ASKED, listen);
  }, [contactId]);
  const show = useEffectEvent(() => {
    (box ? box() : Object.values(WRITE_HASH).map((hash) => document.getElementById(hash.slice(1))).find(Boolean))?.scrollIntoView({ block: box ? "start" : "center" });
  });
  useEffect(() => { if (asked) show(); }, [asked]);
  return [asked, on, () => setOn({})];
}
