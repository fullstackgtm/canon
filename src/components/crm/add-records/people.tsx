"use client";

/** People named in the box: one gets a form with what the box gave already filled in; a list goes to the importer's review. */
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { emailCompany, peopleCsv, type Entry, type PersonDraft } from "../../../../convex/lib/addEntry";
import { parseAccountList } from "../../../../convex/lib/addRecords";
import { phoneHref, samePhone } from "../../../../convex/lib/dialer/telnyx";
import { nameKey } from "../../../../convex/lib/objects/companyName";
import { nameFromDomain } from "../../../../convex/lib/peopleSources";
import { recordHref } from "@/components/records/record-target";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import type { AddProps } from "./box";
import { exactMatch, Row, Unread } from "./companies";
import { plural } from "@/lib/plural";
import { choice, field, Foot, NOTICE_MS, pad, quiet } from "./shell";
import { entryAsk, useLookup, type KnownPerson } from "./use-lookup";

type People = Extract<Entry, { kind: "people" }>;
type Props = AddProps & { entry: People };
type Field = "fullName" | "phone" | "company" | "title" | "email" | "linkedinUrl";
export const CANT_ADD = "Your role can't add people directly. Ask an admin or manager to add them.";

const RecordLink = ({ id }: { id: string }) => <Link href={recordHref("contact", id)} className="font-medium text-primary underline-offset-2 hover:underline">Open the record</Link>;

function PersonForm({ picker, draft, ctx, nouns, details, onDetails, onAdded, onDone, onMet }: Props & { draft: PersonDraft }) {
  const router = useRouter();
  const { session, busy, run } = useViewerTask();
  const [error, setError] = useState("");
  const value = (k: Field) => details[k] ?? draft[k] ?? "";
  const set = (k: Field, next: string) => { onDetails({ ...details, [k]: next }); setError(""); };
  /** What a typed company was settled on: one of the CRM's with no website, or `alone`, a new one by its name. */
  const setCompany = (company: string, settled: { companyId?: string; alone?: string } = {}) => {
    onDetails({ ...details, company, companyId: settled.companyId ?? "", alone: settled.alone ?? "" }); setError("");
  };

  const given = value("company").trim();
  const givenSite = parseAccountList(given).accounts[0]?.domain;
  /** The employer a line wrote beside an email that spells it, until a company is typed or picked here. */
  const written = details.company === undefined ? draft.employer : undefined;
  const name = written ?? (givenSite ? "" : given);
  const email = value("email").trim().toLowerCase();
  const linkedinUrl = value("linkedinUrl").trim();
  // An older backend doesn't say, and takes no number.
  const mayPhone = ctx.mayPhone === true;
  const number = value("phone").trim();
  /** A role that can't save a number still finds who has it, when it sees numbers. */
  const phone = mayPhone ? number : "";
  const callable = phoneHref(number) !== null;
  const uncallable = phone !== "" && !callable;
  const fullName = value("fullName").trim();
  const known = useLookup({
    domains: givenSite ? [givenSite] : [], names: name ? [name] : [], emails: email ? [email] : [], linkedinUrls: linkedinUrl ? [linkedinUrl] : [],
    people: fullName.length > 1 ? [fullName] : [], phones: callable ? [number] : [],
  });
  const byName = known.matches(name);
  /** That employer is already an account at another domain than the email's, or one with no website: ask, as for a typed name. */
  const elsewhere = written && ((exactMatch(written, byName)?.id && !byName.some((m) => m.domain === givenSite))
    || known.unsited(written).some((m) => nameKey(m.name) !== "" && nameKey(m.name) === nameKey(written)));
  const typed = elsewhere ? written : given;
  const website = elsewhere ? undefined : givenSite;
  const matches = website ? [] : byName;
  const mail = email ? emailCompany(email) : undefined;
  const exact = exactMatch(typed, matches);
  /** A name is only taken for a company the work email doesn't contradict: two companies can share one, so that is asked. */
  const siteless = website ? [] : known.unsited(typed);
  const called = (m: { name: string }) => nameKey(typed) !== "" && nameKey(m.name) === nameKey(typed);
  /** Canon has a company of that name with no website, or at another one, so one found outside is asked about: it may be the same. */
  const match = !siteless.some(called) && (exact?.id || !matches.some((m) => m.id && called(m))) && (!mail || mail === exact?.domain) ? exact : undefined;
  const domain = website ?? match?.domain;
  /** Canon has a company of that name: another one is told apart by its website, never added by the same name. */
  const taken = siteless.some(called) || matches.some((m) => m.id && called(m));
  const choices: Array<{ key: string; label: string; pick: () => void }> = [
    ...matches.map((m) => ({ key: m.domain, label: `${m.name}, ${m.domain}${taken && !m.id ? ", another company" : ""}`, pick: () => setCompany(m.domain) })),
    ...siteless.map((m) => ({ key: m.id, label: `${m.name}, no website`, pick: () => setCompany(m.name, { companyId: m.id }) })),
    ...(mail && !matches.some((m) => m.domain === mail) ? [{ key: mail, label: `${mail}, from the email`, pick: () => setCompany(mail) }] : []),
  ];
  const company = domain ? known.company(domain) : undefined;
  /** The employer the box named without a website: the website given for it below is that company's. */
  const employer = draft.employer ?? (draft.company && !parseAccountList(draft.company).accounts.length ? draft.company : undefined);
  const companyName = domain ? company?.name ?? match?.name ?? employer ?? nameFromDomain(domain) : "";
  const named = known.person(draft);
  /** An email or profile typed in the form can be someone else's by mistake, so the form stays to correct it. */
  const here = named ?? known.person({ email, linkedinUrl });
  const onlySiteless = siteless.length === 1 && choices.length === 1 && called(siteless[0]) ? siteless[0].id : undefined;
  const companyId = domain ? undefined : details.companyId || onlySiteless;
  /** Nothing of that name is known, or the person said it is none of them: the company is added by its name. */
  const alone = !domain && !companyId && Boolean(typed) && !taken && !known.checking && (details.alone === "yes" || !choices.length);
  const isNew = alone || Boolean(domain && !company?.id);
  const unsettled = Boolean(typed) && !domain && !companyId && !alone;
  const refused = isNew && ctx.mayCompany === false && known.seesAll;
  /** People who may be this one: their name starts as typed, or they have the number. */
  const alike = here ? [] : known.namesakes(fullName, callable ? number : "").slice(0, 4);

  function save(e: FormEvent) {
    e.preventDefault();
    if (!fullName || unsettled || uncallable) return;
    setError("");
    const title = value("title").trim();
    const at = companyId ? { id: companyId } : domain ? (company?.id ? { id: company.id } : { domain, name: companyName }) : alone ? { name: typed } : undefined;
    const person = { fullName, ...(phone ? { phone } : {}), ...(email ? { email } : {}), ...(title ? { title } : {}), ...(linkedinUrl ? { linkedinUrl } : {}) };
    // The same try keeps its key, also after the page was dropped while it saved, so nobody is added twice.
    const body = JSON.stringify([person, at]);
    const idempotencyKey = details.triedKey && details.tried === body ? details.triedKey : crypto.randomUUID();
    onDetails({ ...details, tried: body, triedKey: idempotencyKey });
    void run((client) => client.action(api.addPerson.add, { person, ...(at ? { company: at } : {}), idempotencyKey }), (added) => {
      onAdded?.();
      if (onMet?.({ id: added.id, name: fullName, ...(added.accountId ? { accountId: added.accountId } : {}) })) return;
      void viewerToast(session).success(`Added ${fullName}.`, { duration: NOTICE_MS, action: { label: "Open", onClick: () => router.push(recordHref("contact", added.id)) } });
      onDone({ id: added.id, title: fullName });
    }, (cause) => { setError(getErrorMessage(cause)); });
  }

  /** Go on with someone Canon has: a number typed for them is saved on their record first. */
  function choose(person: KnownPerson) {
    if (picker || !onMet) return onDone({ id: person.id, title: person.fullName });
    setError("");
    void run(async (client) => {
      if (phone && !uncallable) await client.action(api.addPerson.savePhone, { contactId: person.id, phone, idempotencyKey: crypto.randomUUID() });
    }, () => {
      if (phone) onAdded?.();
      onMet({ id: person.id, name: person.fullName, known: true, ...(person.accountId ? { accountId: person.accountId } : {}) });
    }, (cause) => { setError(getErrorMessage(cause)); });
  }

  const existing = (person: KnownPerson) => picker
    ? <button type="button" className="underline" onClick={() => choose(person)}>Select</button>
    : <RecordLink id={person.id} />;
  if (named) {
    return (
      <>
        <div className={pad}>
          <p className="pt-4 font-display text-xl leading-snug font-semibold break-words">{named.fullName}</p>
          <p className="mt-1 text-sm" role="status">Already in your {nouns.contact}. {existing(named)}</p>
        </div>
        {!picker && onMet && <Foot label="Write what they said" busy={busy} error={error} onClick={() => choose(named)} />}
      </>
    );
  }
  const others = alike.length > 0 && (
    <div className="mt-4" role="group" aria-label="Already in Canon">
      <p className="text-sm font-medium" role="status">{alike.length === 1 ? "Is this them? They are already in Canon." : "Is it one of these? They are already in Canon."}</p>
      <div className="mt-1 divide-y divide-border border-y border-border">
        {alike.map((p) => {
          const same = callable && (p.phones ?? []).some((known) => samePhone(known, number));
          const about = [p.title, p.company, same ? "has this number" : p.phones?.[0], p.email].filter(Boolean).join(", ");
          return (
            <button key={p.id} type="button" disabled={busy} onClick={() => choose(p)} className="flex min-h-12 w-full items-center justify-between gap-3 py-2 text-left text-sm hover:bg-muted">
              <span className="min-w-0"><span className="block truncate font-medium">{p.fullName}</span>{about && <span className={`block truncate ${quiet}`}>{about}</span>}</span>
              <span className="shrink-0 font-medium text-primary">{picker ? "Select" : "Yes, use them"}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
  if (ctx.canAddPerson === false) return <div className={pad}>{others}<p className={`mt-4 ${quiet}`}>{CANT_ADD}</p>{error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}</div>;

  const input = (k: Field, label: string, placeholder: string, props: React.ComponentProps<"input"> = {}) => (
    <label className="grid content-start gap-1 text-sm">
      {label}
      <input value={value(k)} onChange={(e) => set(k, e.target.value)} placeholder={placeholder} className={field} {...props} />
    </label>
  );
  return (
    <form onSubmit={save} className="contents">
      <div className={pad}>
        {others}
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {(!draft.fullName || draft.nameGuessed) && input("fullName", "Name", "Jane Doe", { required: true })}
          {mayPhone && <div className="grid content-start gap-1.5">
            {input("phone", "Phone", "Optional", { type: "tel", inputMode: "tel", autoComplete: "off", "aria-invalid": uncallable || undefined })}
            {uncallable && <p role="status" className={quiet}>That isn&apos;t a number Canon can call. Check it.</p>}
          </div>}
          <div className="grid content-start gap-1.5">
            {input("company", "Company", "Name or website, if you know it", { autoCapitalize: "words", onChange: (e) => setCompany(e.target.value), ...(elsewhere ? { value: typed } : {}) })}
            <div role="status" className={quiet}>
              {!typed ? null : known.checking && !domain ? <span className="flex items-center gap-2"><Loader2 className="size-3.5 animate-spin" />Looking it up…</span>
                : refused ? <>{companyName || typed} isn&apos;t in your {nouns.account}, and your role can&apos;t add it. Pick one that is, or leave this empty.</>
                : domain ? <>{companyName}{website ? "" : `, ${domain}`}{company?.id ? `. Already in your ${nouns.account}.` : known.answered(website ?? typed) && known.seesAll ? ". It will be added too." : "."}</>
                : companyId ? <>{siteless.find((m) => m.id === companyId)?.name ?? typed}. Already in your {nouns.account}.</>
                : alone ? <>{typed} will be added by its name. You can add its website later.</>
                : choices.length ? <>Which {typed}?{taken && " If it is another one, enter its website."}</>
                : "Keep typing or enter a website."}
            </div>
            {unsettled && !known.checking && choices.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {choices.map((c) => <button key={c.key} type="button" className={choice} onClick={c.pick}>{c.label}</button>)}
                {!taken && <button type="button" className={choice} onClick={() => setCompany(typed, { alone: "yes" })}>None of these, add {typed}</button>}
              </div>
            )}
          </div>
          {input("title", "Job title", "Optional")}
          {!draft.email && input("email", "Email", "Optional", { type: "email", autoCapitalize: "none" })}
          {!draft.linkedinUrl && input("linkedinUrl", "LinkedIn URL", "Optional", { inputMode: "url", autoCapitalize: "none" })}
        </div>
        {ctx.mayPhone === false && <p className={`mt-4 ${quiet}`}>Your role can&apos;t add phone numbers{draft.phone ? ", so this one won't be saved" : ""}. An admin can.</p>}
        {here && <p className="mt-4 text-sm" role="status">{email && known.person({ email }) ? "That email" : "That LinkedIn URL"} is {here.fullName}&apos;s, already in your {nouns.contact}. {onMet ? <button type="button" className="font-medium text-primary underline" disabled={busy} onClick={() => choose(here)}>Use their record</button> : existing(here)}</p>}
      </div>
      <Foot label={fullName ? `Add ${fullName}` : "Add person"} busy={busy} error={error} disabled={!fullName || unsettled || uncallable || refused || known.checking || Boolean(here)}
        note={!fullName ? "Add a name first." : unsettled && !known.checking ? "Say which company it is, or leave it empty." : onMet ? "Next: what they said, and when to follow up." : undefined} />
    </form>
  );
}

function PeopleList({ entry, nouns, importable, onImport }: Props) {
  const known = useLookup(entryAsk(entry));
  const { people } = entry;
  const answered = (p: PersonDraft) => Boolean((p.email && known.answered(p.email)) || (p.linkedinUrl && known.answered(p.linkedinUrl)));
  const here = people.filter((p) => known.person(p)).length;
  const unlinked = people.filter((p) => !p.email && !p.linkedinUrl).length;
  /** A guessed name is only for a person Canon knows is new: an import writes the cells it has. */
  const file = () => new File([peopleCsv(people, (p) => answered(p) && known.seesAll && !known.person(p))], "Pasted people.csv", { type: "text/csv" });
  return (
    <>
      <div className={pad}>
        <div className="mt-2 divide-y divide-border border-b border-border" role="status">
          {known.checking ? <p className={`flex min-h-12 items-center gap-2 ${quiet}`}><Loader2 className="size-3.5 animate-spin" />Checking {plural(people.length, "person", "people")}…</p> : people.length > 0 && <>
            <Row label={people.some(answered) && known.seesAll ? "New" : "People"} value={people.length - here} />
            {here > 0 && <Row label={`Already in your ${nouns.contact}`} value={here} />}
          </>}
          {unlinked > 0 && <Row label="Without an email" note="Canon tells them apart by their name and company." value={unlinked} />}
          <Unread lines={entry.unread} what="a person" />
        </div>
        {!importable && people.length > 0 && <p className={`mt-4 ${quiet}`}>Ask an admin or manager to add a list. You can add one person at a time.</p>}
      </div>
      {importable && people.length > 0 && <Foot label={`Review ${plural(people.length, "person", "people")}`} note="You see what each row does before it's added." disabled={known.checking} onClick={() => onImport(file(), true)} />}
    </>
  );
}

export function PeopleEntry(props: Props) {
  const { people } = props.entry;
  const [one] = people;
  return people.length === 1 && !props.entry.unread.length ? <PersonForm key={one.email ?? one.linkedinUrl ?? "named"} draft={one} {...props} /> : <PeopleList {...props} />;
}
