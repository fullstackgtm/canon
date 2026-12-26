"use client";

/** Companies named in the box: one gets a card and is added at once; a list is checked, then held for review. */
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight, Loader2 } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { companiesCsv, companiesText, type Entry } from "../../../../convex/lib/addEntry";
import { MAX_PLAN_COMPANIES, MAX_TARGET_ACCOUNTS, parseAccountList, type NamedAccount } from "../../../../convex/lib/addRecords";
import { nameFromDomain } from "../../../../convex/lib/peopleSources";
import { SIZE_BANDS } from "../../../../modules/kernel/dimensions";
import { industryLabel } from "../../../../modules/kernel/industries";
import type { IcpSpec } from "../../../../modules/kernel/icpSpec";
import { recordHref } from "@/components/records/record-target";
import { Switch } from "@/components/ui/switch";
import { canSearch, mayTurnOnSearch, onPlan, PLAN_LIMIT, PLAN_NOTE } from "@/lib/fill-prefill";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { TurnOnSearch } from "../turn-on-search";
import type { AddContext, AddProps } from "./box";
import { useReview } from "./market";
import { countryNames } from "./phrases";
import { count, plural } from "@/lib/plural";
import { SearchSentence } from "./sentence";
import { choice, field, Foot, heading, NOTICE_MS, pad, quiet, textLink } from "./shell";
import { entryAsk, NAMES_MAX, useLookup, type Known, type KnownCompany, type NameMatch } from "./use-lookup";

type Companies = Extract<Entry, { kind: "companies" }>;
/** Who to find at the companies: `spec` once the person changed it, else the ICP the company is in, else the default. */
export type Buyers = { on: boolean; spec: IcpSpec | null };
type Props = AddProps & { entry: Companies; buyers: Buyers; setBuyers: (next: Buyers) => void };

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** The one match with exactly this name, if there is one. */
export const exactMatch = (name: string, matches: readonly NameMatch[]) => {
  const exact = matches.filter((m) => sameName(m.name, name));
  return exact.length === 1 ? exact[0] : undefined;
};

/** What happened to an outside company search that gave no answer: it was never set up here, or the request failed. */
const searchProblem = (ctx: AddContext, known: Known, names: readonly string[], noun: string) => (!ctx.configured && names.every(known.crmOnly)
  ? { title: "Company search isn’t set up", detail: `Canon only checked your ${noun}.` } : { title: "Company search didn’t work", detail: "" });

/** The same for one name, with what the person can do next. */
export function searchNote(ctx: AddContext, known: Known, name: string, noun: string, choices: boolean) {
  const { title, detail } = searchProblem(ctx, known, [name], noun);
  return [`${title}.`, detail, choices ? "Pick one or enter a website." : "Enter the website to continue."].filter(Boolean).join(" ");
}

const icpSpec = (ctx: AddContext, key: string | undefined) => ctx.icps.find((i) => i.key === key)?.spec;

function BuyersChoice({ object, ctx, buyers, setBuyers, icp, many }: Pick<Props, "object" | "ctx" | "buyers" | "setBuyers"> & { icp?: string; many: boolean }) {
  const spec = buyers.spec ?? icpSpec(ctx, icp) ?? ctx.start.spec;
  const sentence = <SearchSentence spec={spec} onChange={(next) => setBuyers({ ...buyers, spec: next })} lead="buyers" />;
  if (object === "contact") return <><h3 className={heading}>Who to find</h3>{sentence}</>;
  return (
    <>
      <label className="mt-3 flex min-h-12 cursor-pointer items-center justify-between gap-4 text-base font-medium sm:min-h-10 sm:text-sm">
        {many ? "Find their buyers too" : "Find its buyers too"}
        <Switch checked={buyers.on} onCheckedChange={(on) => setBuyers({ ...buyers, on })} />
      </label>
      {buyers.on && sentence}
    </>
  );
}

const detail = (c: KnownCompany) => [
  c.industry && industryLabel(c.industry),
  c.size && `${SIZE_BANDS.find((b) => b.key === c.size)?.label ?? c.size} people`,
  c.country && countryNames([c.country])[0],
].filter(Boolean).join(", ");

function CompanyCard({ name, domain, known, ctx, noun }: { name: string; domain: string; known: Known; ctx: AddContext; noun: string }) {
  const company = known.company(domain);
  const icp = ctx.icps.find((i) => i.key === company?.icp)?.name;
  const details = company ? detail(company) : "";
  return (
    <div className="border-b border-border pt-4 pb-4">
      <p className="font-display text-xl leading-snug font-semibold break-words">{name}</p>
      <p className={quiet}>{details ? `${domain} · ${details}` : domain}</p>
      <p className="mt-1 min-h-5 text-sm" role="status">
        {known.checking ? <span className="text-muted-foreground">Checking…</span>
          : company?.id ? <>Already in your {noun}. <Link href={recordHref("account", company.id)} className="font-medium text-primary underline-offset-2 hover:underline">Open it</Link></>
          : known.answered(domain) ? <><span className="font-medium text-primary">New</span>{known.seesAll ? "" : " as far as you can see"}{icp ? `, in your ${icp} market` : ""}</> : null}
      </p>
    </div>
  );
}

function OneCompany(props: Props & { search: boolean; noun: string }) {
  const { entry, object, ctx, search, noun, buyers, setBuyers, details, onDetails, onText, onAdded, onDone } = props;
  const router = useRouter();
  const website = details.website ?? "";
  const [elsewhere, setElsewhere] = useState(false);
  const [error, setError] = useState("");
  const typed = entry.names[0];
  const given: NamedAccount | undefined = entry.accounts[0] ?? parseAccountList(website).accounts[0];
  const known = useLookup({ ...entryAsk(entry), domains: given ? [given.domain] : [] });
  const { session, busy, run, open } = useReview(onDone);
  const matches = typed ? known.matches(typed) : [];
  const failed = typed && typed.length > 1 && !known.checking && !known.answered(typed);
  const company = given && known.company(given.domain);
  const name = company?.id ? company.name! : typed ?? given?.name ?? company?.name ?? (given ? nameFromDomain(given.domain) : "");
  const find = search && (object === "contact" || buyers.on);
  const spec = buyers.spec ?? icpSpec(ctx, company?.icp) ?? ctx.start.spec;

  function go() {
    if (!given) return;
    setError("");
    const account = { domain: given.domain, name };
    void run(async (client) => {
      if (!company?.id && object === "account") {
        const saved = await client.action(api.records.upsert, { object: "account", accounts: [account], idempotencyKey: crypto.randomUUID() });
        if (saved.rejected?.length) throw new Error(saved.rejected[0].reason);
        if (!find) return { id: saved.ids[0], jobId: null };
        // The company is saved: a search that can't start must not read as a failed add.
        return client.action(api.addRecords.startAccounts, { text: companiesText([account]), persona: spec.persona, exclude: spec.exclude })
          .then(({ jobId }) => ({ id: saved.ids[0], jobId, refused: "" }), (cause: unknown) => ({ id: saved.ids[0], jobId: null, refused: getErrorMessage(cause) }));
      }
      const { jobId } = await client.action(api.addRecords.startAccounts, { text: companiesText([account]), persona: spec.persona, exclude: spec.exclude });
      return { id: company?.id, jobId };
    }, (done) => {
      if (company?.id || object === "contact") {
        if (done.jobId) open(done.jobId, `Finding buyers at ${name}. Review them before they're added.`);
        return;
      }
      onAdded?.();
      const { id, jobId } = done;
      if ("refused" in done && done.refused) void viewerToast(session).warning(`Added ${name}, but the search for its buyers didn't start. ${done.refused}`);
      else void viewerToast(session).success(jobId ? `Added ${name}. Its buyers are being found.` : `Added ${name}.`, {
        duration: NOTICE_MS, action: { label: jobId ? "Review" : "Open", onClick: () => router.push(jobId ? `/dashboard/imports/${jobId}` : recordHref("account", id!)) },
      });
      onDone(id ? { id, title: name, domain: given.domain } : undefined);
    }, (cause) => { setError(getErrorMessage(cause)); });
  }

  const pickWebsite = !given && !known.checking && (elsewhere || failed || !matches.length);
  return (
    <>
      <div className={pad}>
        {typed && !given && known.checking && <p role="status" className={`mt-4 flex items-center gap-2 ${quiet}`}><Loader2 className="size-3.5 animate-spin" />Looking up {typed}…</p>}
        {typed && !given && !known.checking && matches.length > 0 && (
          <>
            <h3 className={heading}>Which {typed}?</h3>
            <div className="divide-y divide-border border-y border-border">
              {matches.map((m) => (
                <button key={m.domain} type="button" onClick={() => onText(companiesText([m]))} className="flex min-h-14 w-full items-center justify-between gap-3 py-2.5 text-left">
                  <span className="min-w-0"><span className="block truncate font-display text-base font-semibold">{m.name}</span><span className={`block truncate ${quiet}`}>{m.domain}{m.id ? `, already in your ${noun}` : ""}</span></span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              ))}
            </div>
            {!pickWebsite && <button type="button" onClick={() => setElsewhere(true)} className={textLink}>None of these</button>}
          </>
        )}
        {typed && failed && !given && <p role="status" className={`mt-4 ${quiet}`}>{searchNote(ctx, known, typed, noun, matches.length > 0)}</p>}
        {typed && (pickWebsite || (given && website)) && (
          <label className="mt-4 grid gap-1 text-sm">
            {matches.length && !given ? `Or enter ${typed}'s website` : matches.length || !known.answered(typed) ? `${typed}'s website` : `No company found for "${typed}". What's its website?`}
            <input value={website} onChange={(e) => onDetails({ website: e.target.value })} placeholder="acme.com" inputMode="url" autoCapitalize="none" className={field} />
          </label>
        )}
        {given && <CompanyCard name={name} domain={given.domain} known={known} ctx={ctx} noun={noun} />}
        {given && search && <BuyersChoice object={object} ctx={ctx} buyers={buyers} setBuyers={setBuyers} icp={company?.icp} many={false} />}
        {given && object === "contact" && !search && <p className={`mt-4 ${quiet}`}>{noSearch(ctx)}</p>}
        {given && !search && <TurnOn ctx={ctx} picker={props.picker} />}
      </div>
      {props.picker && company?.id && given && <Foot label={`Select ${name}`} onClick={() => onDone({ id: company.id!, title: name, domain: given.domain })} />}
      {given && (find
        ? <Foot label={object === "account" && !company?.id ? `Add ${name} and find buyers` : `Find buyers at ${name}`} busy={busy} error={error} disabled={known.checking} onClick={go}
            note={object === "account" && !company?.id ? "The company is added now. You review the people first." : onPlan(ctx) ? PLAN_NOTE : "Free. You review them before they're added."} />
        : object === "account" && !company?.id && <Foot label={`Add ${name}`} busy={busy} error={error} disabled={known.checking} onClick={go} />)}
    </>
  );
}

/** Why the people at a company can't be searched for here, and what can be done instead. */
const noSearch = (ctx: AddContext) => (canSearch(ctx)
  ? "Ask an admin or manager to find people at a company. You can add one person by name, email or LinkedIn URL."
  : "Search is off here, so Canon can't find people at a company. You can add one person by name, email or LinkedIn URL.");

/** Under a line that says search is off, for whoever can turn it on. */
const TurnOn = ({ ctx, picker }: { ctx: AddContext; picker?: boolean }) => (!picker && ctx.canChoose && mayTurnOnSearch(ctx) ? <TurnOnSearch folded /> : null);

export const Row = ({ label, note, value }: { label: string; note?: ReactNode; value: number }) => (
  <div className="flex min-h-12 items-center justify-between gap-4 py-2.5">
    <span className="min-w-0 text-base sm:text-sm">{label}{note && <span className={`block ${quiet}`}>{note}</span>}</span>
    <span className="text-base tabular-nums sm:text-sm">{count(value)}</span>
  </div>
);

/** Lines the box couldn't read, with one to go by. */
export const Unread = ({ lines, what }: { lines: readonly string[]; what: string }) => (lines.length
  ? <Row label={`Can't read as ${what}`} note={`For example "${lines[0]}"`} value={lines.length} /> : null);

function CompanyList(props: Props & { search: boolean; noun: string }) {
  const { entry, object, ctx, search, noun, buyers, setBuyers, onImport, onDone } = props;
  const known = useLookup(entryAsk(entry));
  const { busy, run, open } = useReview(onDone);
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const [error, setError] = useState("");

  /** A name with one exact match is that company; any other is asked about, and left out until it's answered. */
  const names = entry.names.slice(0, NAMES_MAX).map((name) => {
    const matches = known.matches(name);
    const domain = picked[name] ?? exactMatch(name, matches)?.domain;
    return { name, matches, domain, match: matches.find((m) => m.domain === domain) };
  });
  const byDomain = new Map<string, NamedAccount>(entry.accounts.map((a) => [a.domain, a]));
  for (const { match } of names) if (match && !byDomain.has(match.domain)) byDomain.set(match.domain, { domain: match.domain, name: match.name });
  const all = [...byDomain.values()];
  const isHere = (domain: string) => Boolean(known.company(domain)?.id);
  const here = all.filter((a) => isHere(a.domain)).length;
  const checked = all.every((a) => known.answered(a.domain) || names.some((n) => n.domain === a.domain));
  const ask = names.filter((n) => n.matches.length && n.domain === undefined);
  const missing = known.checking ? [] : names.filter((n) => !n.matches.length).map((n) => n.name);
  const failed = (list: readonly string[]) => (known.checking ? [] : list.filter((name) => name.length > 1 && !known.answered(name)));
  const [toPick, toType] = [failed(ask.map((n) => n.name)), failed(missing)];
  const problem = searchProblem(ctx, known, [...toPick, ...toType], noun);
  const spec = buyers.spec ?? ctx.start.spec;
  const find = object === "contact" || buyers.on;
  // On a plan there is only a search for buyers: companies alone go through the importer, as where search is off.
  const plan = search && onPlan(ctx);
  const importing = !search || (plan && !find);
  const most = plan && find ? MAX_PLAN_COMPANIES : MAX_TARGET_ACCOUNTS;
  const tooMany = all.length > most;

  function go() {
    setError("");
    if (importing) {
      onImport(new File([companiesCsv(all.map((a) => ({
        domain: a.domain,
        // An import writes the cells it has, so a name Canon guessed is only for a company it knows is new.
        name: isHere(a.domain) ? undefined : a.name ?? (known.answered(a.domain) && known.seesAll ? known.company(a.domain)?.name ?? nameFromDomain(a.domain) : undefined),
      })))], "Pasted companies.csv", { type: "text/csv" }));
      return;
    }
    void run((client) => client.action(api.addRecords.startAccounts, {
      text: companiesText(all), persona: spec.persona, exclude: spec.exclude, ...(find ? {} : { buyers: false }),
    }), ({ jobId, accounts }) => open(jobId, `${find ? "Finding the buyers at" : "Checking"} ${plural(accounts, "company", "companies")}. Review them before anything is added.`),
    (cause) => { setError(getErrorMessage(cause)); });
  }

  const companies = plural(all.length, "company", "companies");
  const allowed = search || (object === "account" && props.importable);
  return (
    <>
      <div className={pad}>
        <div className="mt-2 divide-y divide-border border-b border-border" role="status">
          {known.checking ? <p className={`flex min-h-12 items-center gap-2 ${quiet}`}><Loader2 className="size-3.5 animate-spin" />Checking {companies}…</p>
            : !all.length ? null
            : !checked ? <Row label="Companies" value={all.length} />
            : <>
              <Row label={known.seesAll ? "New" : "New as far as you can see"} value={all.length - here} />
              {here > 0 && <Row label={`Already in your ${noun}`} note="Only their empty fields are filled" value={here} />}
            </>}
          {toPick.length + toType.length > 0 && <Row label={problem.title} value={toPick.length + toType.length} note={[
            problem.detail, toPick.length > 0 && `Pick a match below or add a website for ${toPick.join(", ")}.`, toType.length > 0 && `Add a website for ${toType.join(", ")}.`,
          ].filter(Boolean).join(" ")} />}
          <Unread lines={missing.filter((name) => name.length === 1 || known.answered(name))} what="a known company, so add a website" />
          {entry.names.length > NAMES_MAX && <Row label="Not looked up" note={`Only the first ${NAMES_MAX} names are. Add a website to the rest.`} value={entry.names.length - NAMES_MAX} />}
          <Unread lines={entry.unread} what="a company" />
        </div>
        {ask.map((n) => (
          <div key={n.name} className="mt-4">
            <p className="text-base text-warning sm:text-sm">Which {n.name}?</p>
            <div className="mt-1.5 flex flex-wrap gap-2">
              {n.matches.map((m) => <button key={m.domain} type="button" className={choice} onClick={() => setPicked({ ...picked, [n.name]: m.domain })}>{sameName(m.name, n.name) ? m.domain : `${m.name}, ${m.domain}`}</button>)}
              <button type="button" className={`${choice} text-muted-foreground`} onClick={() => setPicked({ ...picked, [n.name]: "" })}>Leave out</button>
            </div>
          </div>
        ))}
        {!all.length && !ask.length ? null : search ? <BuyersChoice object={object} ctx={ctx} buyers={buyers} setBuyers={setBuyers} many />
          : <p className={`mt-4 ${quiet}`}>{object === "contact" ? noSearch(ctx) : allowed ? "Search is off here, so their buyers aren't searched for. Add the people you know there from a spreadsheet with their names, titles and company website." : "Ask an admin or manager to add a list. You can add one company at a time."}</p>}
        {(all.length > 0 || ask.length > 0) && !search && <TurnOn ctx={ctx} picker={props.picker} />}
      </div>
      {allowed && (all.length > 0 || ask.length > 0) && <Foot busy={busy} error={error} disabled={known.checking || !all.length || tooMany} onClick={go}
        label={object === "contact" ? `Find buyers at ${companies}` : importing ? `Review ${companies}` : `Add ${companies}${find ? " and find buyers" : ""}`}
        note={tooMany ? plan && find ? `${PLAN_LIMIT} ${object === "contact" ? "Take some out." : "Switch buyers off to add them all."}` : `At most ${count(most)} companies at a time.` : ask.length ? `${plural(ask.length, "name is", "names are")} left out until you choose.` : plan && find ? PLAN_NOTE : "You review everything before it's added."} />}
    </>
  );
}

export function CompanyEntry(props: Props) {
  const search = !props.picker && props.ctx.canChoose && canSearch(props.ctx);
  const shared = { ...props, search, noun: props.nouns.account };
  return props.entry.accounts.length + props.entry.names.length === 1 && !props.entry.unread.length
    ? <OneCompany key={props.entry.accounts[0]?.domain ?? props.entry.names[0]} {...shared} /> : <CompanyList {...shared} />;
}
