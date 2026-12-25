"use client";

/** People named in the box: one gets a form with what the box gave already filled in; a list goes to the importer's review. */
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { emailCompany, peopleCsv, type Entry, type PersonDraft } from "../../../../convex/lib/addEntry";
import { parseAccountList } from "../../../../convex/lib/addRecords";
import { nameFromDomain } from "../../../../convex/lib/peopleSources";
import { recordHref } from "@/components/records/record-target";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import type { AddProps } from "./box";
import { exactMatch, Row, searchNote, Unread } from "./companies";
import { plural } from "@/lib/plural";
import { choice, field, Foot, NOTICE_MS, pad, quiet } from "./shell";
import { entryAsk, useLookup } from "./use-lookup";

type People = Extract<Entry, { kind: "people" }>;
type Props = AddProps & { entry: People };
type Field = "fullName" | "company" | "title" | "email" | "linkedinUrl";

const RecordLink = ({ id }: { id: string }) => <Link href={recordHref("contact", id)} className="font-medium text-primary underline-offset-2 hover:underline">Open the record</Link>;

function PersonForm({ picker, draft, ctx, nouns, details, onDetails, onAdded, onDone }: Props & { draft: PersonDraft }) {
  const router = useRouter();
  const { session, busy, run } = useViewerTask();
  const [error, setError] = useState("");
  const value = (k: Field) => details[k] ?? draft[k] ?? "";
  const set = (k: Field, next: string) => { onDetails({ ...details, [k]: next }); setError(""); };

  const given = value("company").trim();
  const givenSite = parseAccountList(given).accounts[0]?.domain;
  /** The employer a line wrote beside an email that spells it, until a company is typed or picked here. */
  const written = details.company === undefined ? draft.employer : undefined;
  const name = written ?? (givenSite ? "" : given);
  const email = value("email").trim().toLowerCase();
  const linkedinUrl = value("linkedinUrl").trim();
  const known = useLookup({
    domains: givenSite ? [givenSite] : [], names: name.length > 1 ? [name] : [], emails: email ? [email] : [], linkedinUrls: linkedinUrl ? [linkedinUrl] : [],
  });
  const byName = known.matches(name);
  /** That employer is already an account at another domain than the email's: ask, as for a typed name. */
  const elsewhere = written && exactMatch(written, byName)?.id && !byName.some((m) => m.domain === givenSite);
  const typed = elsewhere ? written : given;
  const website = elsewhere ? undefined : givenSite;
  const matches = website ? [] : byName;
  const mail = email ? emailCompany(email) : undefined;
  const exact = exactMatch(typed, matches);
  /** A name is only taken for a company the work email doesn't contradict: two companies can share one, so that is asked. */
  const match = !mail || mail === exact?.domain ? exact : undefined;
  const domain = website ?? match?.domain;
  const choices = [
    ...matches.map((m) => ({ domain: m.domain, label: `${m.name}, ${m.domain}` })),
    ...(mail && !matches.some((m) => m.domain === mail) ? [{ domain: mail, label: `${mail}, from the email` }] : []),
  ];
  const company = domain ? known.company(domain) : undefined;
  /** The employer the box named without a website: the website given for it below is that company's. */
  const employer = draft.employer ?? (draft.company && !parseAccountList(draft.company).accounts.length ? draft.company : undefined);
  const companyName = domain ? company?.name ?? match?.name ?? employer ?? nameFromDomain(domain) : "";
  const named = known.person(draft);
  /** An email or profile typed in the form can be someone else's by mistake, so the form stays to correct it. */
  const here = named ?? known.person({ email, linkedinUrl });
  const fullName = value("fullName").trim();

  function save(e: FormEvent) {
    e.preventDefault();
    if (!domain || !fullName) return;
    setError("");
    void run(async (client) => {
      const title = value("title").trim();
      const saved = await client.action(api.records.upsert, {
        object: "contact", idempotencyKey: crypto.randomUUID(),
        // Added in the same write, so a person the role refuses leaves no company behind.
        ...(company?.id ? {} : { company: { domain, name: companyName } }),
        contacts: [{ fullName, accountDomain: domain, ...(email ? { email } : {}), ...(title ? { title } : {}), ...(linkedinUrl ? { linkedinUrl } : {}) }],
      });
      if (saved.rejected?.length) throw new Error(saved.rejected[0].reason);
      return saved.ids[0];
    }, (id) => {
      void viewerToast(session).success(`Added ${fullName}.`, id ? { duration: NOTICE_MS, action: { label: "Open", onClick: () => router.push(recordHref("contact", id)) } } : undefined);
      onAdded?.();
      onDone(id ? { id, title: fullName } : undefined);
    }, (cause) => { setError(getErrorMessage(cause)); });
  }

  const existing = (person: NonNullable<typeof here>) => picker
    ? <button type="button" className="underline" onClick={() => onDone({ id: person.id, title: person.fullName })}>Select</button>
    : <RecordLink id={person.id} />;
  if (named) {
    return (
      <div className={pad}>
        <p className="pt-4 font-display text-xl leading-snug font-semibold break-words">{named.fullName}</p>
        <p className="mt-1 text-sm" role="status">Already in your {nouns.contact}. {existing(named)}</p>
      </div>
    );
  }
  // An older backend doesn't say, and refuses the save itself.
  if (ctx.canAddPerson === false) return <p className={`${pad} ${quiet}`}>Your role can&apos;t add people directly. Ask an admin or manager to add them.</p>;

  const input = (k: Field, label: string, placeholder: string, props: React.ComponentProps<"input"> = {}) => (
    <label className="grid content-start gap-1 text-sm">
      {label}
      <input value={value(k)} onChange={(e) => set(k, e.target.value)} placeholder={placeholder} className={field} {...props} />
    </label>
  );
  return (
    <form onSubmit={save} className="contents">
      <div className={pad}>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {(!draft.fullName || draft.nameGuessed) && input("fullName", "Name", "Jane Doe", { required: true })}
          <div className="grid content-start gap-1.5">
            {input("company", "Company", "Name or website", { required: true, autoCapitalize: "none", ...(elsewhere ? { value: typed } : {}) })}
            <div role="status" className={quiet}>
              {!typed ? null : known.checking && !domain ? <span className="flex items-center gap-2"><Loader2 className="size-3.5 animate-spin" />Looking it up…</span>
                : domain ? <>{companyName}{website ? "" : `, ${domain}`}{company?.id ? `. Already in your ${nouns.account}.` : known.answered(website ?? typed) && known.seesAll ? ". It will be added too." : "."}</>
                : typed.length > 1 && !known.answered(typed) ? searchNote(ctx, known, typed, nouns.account, choices.length > 0)
                : choices.length ? <>Which {typed}?</>
                : typed.length === 1 ? "Keep typing or enter a website."
                : "Not found. Enter its website instead."}
            </div>
            {typed && !domain && !known.checking && choices.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {choices.map((c) => <button key={c.domain} type="button" className={choice} onClick={() => set("company", c.domain)}>{c.label}</button>)}
              </div>
            )}
          </div>
          {input("title", "Job title", "Optional")}
          {!draft.email && input("email", "Email", "Optional", { type: "email", autoCapitalize: "none" })}
          {!draft.linkedinUrl && input("linkedinUrl", "LinkedIn URL", "Optional", { inputMode: "url", autoCapitalize: "none" })}
        </div>
        {here && <p className="mt-4 text-sm" role="status">{email && known.person({ email }) ? "That email" : "That LinkedIn URL"} is {here.fullName}&apos;s, already in your {nouns.contact}. {existing(here)}</p>}
      </div>
      <Foot label={fullName ? `Add ${fullName}` : "Add person"} busy={busy} error={error} disabled={!fullName || !domain || known.checking || Boolean(here)}
        note={!fullName ? "Add a name first." : !domain && !known.checking ? "Every person needs a company." : undefined} />
    </form>
  );
}

function PeopleList({ entry, nouns, importable, onImport }: Props) {
  const known = useLookup(entryAsk(entry));
  const { people } = entry;
  const answered = (p: PersonDraft) => Boolean((p.email && known.answered(p.email)) || (p.linkedinUrl && known.answered(p.linkedinUrl)));
  const here = people.filter((p) => known.person(p)).length;
  const unlinked = people.filter((p) => !p.email).length;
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
          {unlinked > 0 && <Row label="Without an email" note="They can't be linked to a company by a list. Add an email, or add them one at a time." value={unlinked} />}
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
  return people.length === 1 && !props.entry.unread.length ? <PersonForm key={one.email ?? one.linkedinUrl ?? one.fullName} draft={one} {...props} /> : <PeopleList {...props} />;
}
