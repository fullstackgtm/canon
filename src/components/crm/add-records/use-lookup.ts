"use client";

/** What Canon already knows about the box's text (addRecords.lookup), asked a short pause after typing and once per value. */
import { useEffect, useMemo, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import { MAX_TARGET_ACCOUNTS } from "../../../../convex/lib/addRecords";
import { samePhone } from "../../../../convex/lib/dialer/telnyx";
import type { Entry } from "../../../../convex/lib/addEntry";
import { useViewerSession } from "@/components/shell/viewer-session";

type Lookup = FunctionReturnType<typeof api.addRecords.lookup>;
export type KnownCompany = Lookup["companies"][number];
export type NameMatch = Lookup["names"][number]["matches"][number];
export type KnownPerson = Lookup["people"][number];
type Ask = { domains: string[]; names: string[]; emails: string[]; linkedinUrls: string[]; /** One person's name and number, to find them by. */ people?: string[]; phones?: string[] };

export type Known = {
  company: (domain: string) => KnownCompany | undefined;
  matches: (name: string) => readonly NameMatch[];
  /** The companies of that name the CRM has with no website. */
  unsited: (name: string) => ReadonlyArray<{ id: string; name: string }>;
  /** Who may be the one being added: their name starts as typed, or they have that number. */
  namesakes: (name: string, phone: string) => KnownPerson[];
  person: (p: { email?: string; linkedinUrl?: string }) => KnownPerson | undefined;
  /** Whether the answer for a value is in. A failed lookup answers nothing, so it stays false. */
  answered: (value: string) => boolean;
  /** Whether the CRM was checked for a name but the outside company search gave no answer. */
  crmOnly: (name: string) => boolean;
  /** The caller sees every record, so one Canon doesn't return is new. */
  seesAll: boolean;
  checking: boolean;
};

/** Names one lookup takes (addRecords.lookup), and the most a list has looked up: each name is a call to a source shared with other customers. */
const NAMES = 25;
export const NAMES_MAX = 100;
const PAUSE_MS = 400;
const slug = (url: string) => /linkedin\.com\/in\/([^/?#\s]+)/i.exec(url)?.[1].toLowerCase();

/** A person's name is asked apart from a company's, which can be the same words. */
const PERSON = "person:";
const asPerson = (name: string) => PERSON + name;
export function entryAsk(entry: Entry): Ask {
  const none: Ask = { domains: [], names: [], emails: [], linkedinUrls: [] };
  if (entry.kind === "companies") return { ...none, domains: entry.accounts.map((a) => a.domain), names: entry.names.slice(0, NAMES_MAX).filter((n) => n.length > 1) };
  if (entry.kind !== "people") return none;
  return {
    ...none,
    emails: entry.people.flatMap((p) => p.email ?? []),
    linkedinUrls: entry.people.flatMap((p) => p.linkedinUrl ?? []),
  };
}

export function useLookup(ask: Ask): Known {
  const session = useViewerSession();
  const [found, setFound] = useState<Lookup>({ companies: [], names: [], people: [], seesAll: false });
  const [asked, setAsked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const todo = (values: string[]) => [...new Set(values)].filter((v) => !asked.has(v)).slice(0, MAX_TARGET_ACCOUNTS);
  const next: Ask = { domains: todo(ask.domains), names: todo(ask.names).slice(0, NAMES), emails: todo(ask.emails), linkedinUrls: todo(ask.linkedinUrls),
    ...(ask.people ? { people: todo(ask.people.map(asPerson)).map((v) => v.slice(PERSON.length)) } : {}), ...(ask.phones ? { phones: todo(ask.phones) } : {}) };
  const values = [...next.domains, ...next.names, ...next.emails, ...next.linkedinUrls, ...(next.people ?? []), ...(next.phones ?? [])];
  const key = values.length ? JSON.stringify(next) : null;

  useEffect(() => {
    if (!key) return;
    const request = JSON.parse(key) as Ask;
    const settle = (ok: boolean) => setAsked((prior) => new Map([...prior, ...Object.entries(request).flatMap(([kind, asked]) => (kind === "people" ? asked.map(asPerson) : asked)).map((v): [string, boolean] => [v, ok])]));
    const timer = setTimeout(() => void session.run((client) => client.action(api.addRecords.lookup, request), (result) => {
      setFound((prior) => ({
        companies: [...prior.companies, ...result.companies], names: [...prior.names, ...result.names],
        people: [...prior.people, ...result.people], seesAll: result.seesAll,
      }));
      settle(true);
    }, () => { settle(false); }), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [key, session]);

  const index = useMemo(() => ({
    companies: new Map(found.companies.map((c) => [c.domain, c])),
    names: new Map(found.names.map((n) => [n.name, n])),
    // Any of a person's addresses names them, as it does to the importer. An older backend sends only the main one.
    emails: new Map(found.people.flatMap((p) => (p.emails ?? [p.email]).flatMap((email) => (email ? [[email, p] as const] : [])))),
    profiles: new Map(found.people.flatMap((p) => { const s = p.linkedinUrl && slug(p.linkedinUrl); return s ? [[s, p] as const] : []; })),
  }), [found]);

  return {
    company: (domain) => index.companies.get(domain),
    matches: (name) => index.names.get(name)?.matches ?? [],
    unsited: (name) => index.names.get(name)?.unsited ?? [],
    namesakes: (name, phone) => [...new Map(found.people.map((p) => [p.id, p])).values()].filter((p) =>
      (name.length > 1 && p.fullName.toLowerCase().startsWith(name.toLowerCase())) || (phone !== "" && (p.phones ?? []).some((known) => samePhone(known, phone)))),
    person: (p) => (p.email ? index.emails.get(p.email) : undefined) ?? index.profiles.get((p.linkedinUrl && slug(p.linkedinUrl)) || ""),
    answered: (value) => asked.get(value) === true && !index.names.get(value)?.failed,
    crmOnly: (name) => asked.get(name) === true && index.names.get(name)?.failed === true,
    seesAll: found.seesAll,
    checking: key !== null,
  };
}
