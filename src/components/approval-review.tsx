"use client";

/**
 * A change an agent asks a person to approve. The steps from an empty workspace to a first email say in plain sentences
 * what will happen, to how many, what it costs and what still waits for the person; any other action shows its fields.
 */
import { useEffect, useEffectEvent, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { MAX_PLAN_COMPANIES, parseAccountList } from "../../convex/lib/addRecords";
import { copiesOf } from "../../convex/lib/email/deal";
import { needsCount, readSelection, selectionOf, totalsOf } from "../../convex/lib/staging";
import { buyersPhrase, countryNames, industryNames, oneOf, sizesPhrase } from "@/components/crm/add-records/phrases";
import { useViewerSession } from "@/components/shell/viewer-session";
import { plural } from "@/lib/plural";
import { useOptionalQuery } from "@/lib/use-optional-query";

type Args = Record<string, unknown>;
type Call = { tool: string; action?: string; args: Args };

const FIRST_STEPS = {
  "canon_tam.preview_market": "Count who matches a search",
  "canon_tam.start_market": "Search for companies and buyers",
  "canon_tam.start_accounts": "Find buyers at companies you name",
  "canon_tam.approve_fill": "Add what a search found",
  "canon_call.account_find_buyers": "Find buyers at companies in Canon",
  "canon_call.contact_find_email": "Find a work email",
  "canon_email.send": "Send an email",
} as const;
type FirstStep = keyof typeof FIRST_STEPS;
const isFirstStep = (key: string): key is FirstStep => Object.hasOwn(FIRST_STEPS, key);

// The arguments are the agent's and are checked only when the call runs, so nothing here trusts their shape.
const object = (value: unknown): Args => (value && typeof value === "object" && !Array.isArray(value) ? value as Args : {});
const list = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");

function buyers(of: Args) {
  const persona = { levels: list(of.levels), departments: list(of.departments), titles: list(of.titles) };
  const from = list(of.countries);
  return `${buyersPhrase(persona)}${from.length ? ` based in ${oneOf(countryNames(from), "")}` : ""}`;
}
function companies(of: Args) {
  const industries = industryNames(list(of.industries)), sizes = list(of.employeeBands), countries = list(of.countries);
  return `companies${industries.length ? ` in ${oneOf(industries, "")}` : ""}${sizes.length ? ` with ${sizesPhrase(sizes)} employees` : ""}${countries.length ? `, in ${oneOf(countryNames(countries), "")}` : ""}`;
}

/** What a search costs this person: the free sources, or their own ChatGPT plan where the workspace has none. */
function useSearchCost() {
  const setup = useOptionalQuery(api.addRecords.context);
  const onPlan = Boolean(setup?.plan);
  return { onPlan, cost: !setup ? "It spends no credits." : onPlan ? "It uses your ChatGPT plan and spends no credits." : "It is free." };
}
const HELD = "What it finds waits for you to look through. Nothing is added to Canon until you pick.";

function MarketSearch({ args, sample }: { args: Args; sample?: boolean }) {
  const { onPlan, cost } = useSearchCost();
  const who = `${buyers(object(args.persona))} at ${companies(object(args.market))}`;
  if (sample) return <p>Count how many people match, and show your agent five of them: {who}. It is free, and nothing is saved or added.</p>;
  return <>
    <p>Search for {who}. {onPlan ? `It looks for up to ${MAX_PLAN_COMPANIES} companies.` : "It finds everyone who matches, which can be thousands."} {cost}</p>
    <p>{HELD}</p>
  </>;
}

function BuyersAtCompanies({ count, who, where }: { count: number; who: string; where: string }) {
  const { cost } = useSearchCost();
  return <>
    <p>Look for {who} at {plural(count, "company", "companies")} {where}. {cost}</p>
    <p>{HELD}</p>
  </>;
}

function AddFound({ args }: { args: Args }) {
  const run = useOptionalQuery(api.staging.run, { jobId: text(args.jobId) as Id<"backgroundJobs"> });
  if (run === undefined) return <p>Reading what the search found…</p>;
  if (!run) return <p>Add companies and people a search found. Canon can’t show you that search, so it can’t say how many this adds: ask your agent, or deny it.</p>;
  const asked = readSelection(args.selection);
  if (!asked) return <p>Your agent’s choice can’t be read, so approving adds nothing. Tell your agent to ask again.</p>;
  if ((run.state === "ready" || run.open) && (args.choices ?? 0) !== run.choices) return <p>What is picked from this search changed after your agent asked, so approving adds nothing. Tell your agent to ask again.</p>;
  const selection = selectionOf(run, asked);
  const counted = object(args.counted);
  const cells = totalsOf(run.cells, selection);
  // Words in a title or name are counted by the agent, not here: say so rather than promise its number.
  const narrowed = needsCount(selection);
  const what = [!run.companies && cells.accounts && plural(cells.accounts, "company", "companies"), cells.contacts && plural(cells.contacts, "person", "people")].filter(Boolean).join(" and ");
  if (!what) return <p>Nothing in “{run.title}” matches what your agent chose, so approving adds nothing.</p>;
  const existing = cells.existingAccounts + cells.existingContacts;
  const skips = [run.icp && `daily imports for ${run.icp.name}`, run.web && "later searches on a ChatGPT plan"].filter(Boolean).join(" and ");
  const theirs = typeof counted.accounts === "number" && typeof counted.contacts === "number"
    ? ` Your agent counted ${plural(counted.accounts, "company", "companies")} and ${plural(counted.contacts, "person", "people")}.` : "";
  return <>
    <p>Add {run.truncated ? narrowed ? "about " : "at least " : narrowed ? "up to " : ""}{what} from “{run.title}” to Canon.{narrowed && theirs}{run.truncated && " The search is too large to count exactly here."} It is free, and nobody is written to.</p>
    <p>
      {cells.contacts > 0 && !run.companies && "Each person’s company is added with them if it is not in Canon yet. "}
      {existing > 0 && `${plural(existing, "of them is", "of them are")} in Canon already: only blank fields are filled. `}
      {selection.only === "picked" ? `Everyone else the search found stays there for you to pick from.${skips ? ` After this, ${skips} skip anyone marked as left out for 90 days.` : ""}`
        : `Everyone else the search found is left out${skips ? `, and ${skips} skip them for 90 days` : ""}.`}
    </p>
  </>;
}

type Person = { name: string; email: string };
/** The person a call is about; null when they can't be read. */
function usePerson(id: string) {
  const session = useViewerSession();
  const [person, setPerson] = useState<Person | null>();
  const read = useEffectEvent(() => {
    void session.run(
      (client) => client.action(api.objects.list, { object: "contact", filter: [{ field: "id", op: "eq", value: id }], limit: 1 }),
      (page: FunctionReturnType<typeof api.objects.list>) => { const row = page.rows[0]; setPerson(row ? { name: row.title, email: text(row.values.email) } : null); },
      () => { setPerson(null); },
    );
  });
  useEffect(() => { read(); }, [id]);
  return person;
}

function FindEmail({ id }: { id: string }) {
  const person = usePerson(id);
  return <>
    <p>{person?.email ? `Look for another work email address for ${person.name}, who has ${person.email}. This runs only if an email to that address failed, and what it finds replaces it. Otherwise nothing happens.`
      : `Look up a work email address for ${person?.name || "one person"} and save it on their page.${person ? "" : " Nothing happens if they have one that works."}`} Nothing is sent to them.</p>
    <p>It spends no credits. Free sources are tried first, and only a hit from the paid one uses your monthly allowance. Your own Deepline account, if you connected one, is asked before those and bills you itself.</p>
  </>;
}

function SendEmail({ args }: { args: Args }) {
  const person = usePerson(text(args.contactId));
  const mailbox = useOptionalQuery(api.emailAccounts.mine)?.accounts.find((a) => a._id === args.accountId);
  const lists = (from: Args) => ({ cc: list(from.cc), files: list(from.files) });
  const { cc, files } = copiesOf({ ...lists(args), ...(args.deal ? { deal: lists(object(args.deal)) } : {}) });
  return <>
    <p>
      Send this email now to {person ? `${person.name}${person.email ? ` (${person.email})` : ", who has no email address yet"}` : person === null ? "a person Canon can’t show you" : "…"}
      {mailbox && ` from ${mailbox.address}`}{cc.length > 0 && `, with ${cc.join(", ")} in copy`}{files.length > 0 && ` and ${plural(files.length, "file", "files")} attached`}. It is free, and it can’t be taken back.
    </p>
    <div className="max-h-60 overflow-auto whitespace-pre-wrap border border-border p-2">
      <p className="font-medium">{text(args.subject)}</p>
      {text(args.body)}
    </div>
  </>;
}

function Plainly({ step, args }: { step: FirstStep; args: Args }) {
  switch (step) {
    case "canon_tam.preview_market": return <MarketSearch args={object(args.args)} sample />;
    case "canon_tam.start_market": return <MarketSearch args={object(args.args)} />;
    case "canon_tam.start_accounts": {
      const asked = object(args.args);
      const count = parseAccountList(text(asked.text)).accounts.length;
      return asked.buyers === false
        ? <><p>Look up {plural(count, "company", "companies")} your agent named, without looking for people there. It spends no credits.</p><p>{HELD}</p></>
        : <BuyersAtCompanies count={count} who={buyers(object(asked.persona))} where="your agent named" />;
    }
    case "canon_tam.approve_fill": return <AddFound args={object(args.args)} />;
    case "canon_call.account_find_buyers": {
      const { levels, departments, titles } = object(args.args);
      const named = list(levels).length + list(departments).length + list(titles).length > 0;
      return <BuyersAtCompanies count={new Set(list(args.ids)).size} who={named ? buyers({ levels, departments, titles }) : "the buyers you sell to"} where="already in Canon" />;
    }
    case "canon_call.contact_find_email": return <FindEmail id={text(args.id)} />;
    case "canon_email.send": return <SendEmail args={object(args.args)} />;
  }
}

const words = (key: string) => key.replace(/^canon_/, "").replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

export function actionLabel(key: string) {
  if (isFirstStep(key)) return FIRST_STEPS[key];
  if (key === "canon_call") return "Record methods (can only tighten linked rules)";
  if (key === "canon_call.account_merge") return "Merge accounts";
  if (key === "canon_call.contact_merge") return "Merge contacts";
  if (key === "canon_call.deal_replace_line_items") return "Replace deal line items";
  if (key === "canon_delete_record") return "Archive or restore a record";
  if (key === "canon_records.archive") return "Archive or restore records";
  if (key === "canon_automations.save") return "Save and publish a live automation";
  if (key === "canon_call.manual_rule") return "Run a manual rule";
  const label = words(key.replace(/^canon_call\./, "").replace(".", " · "));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function display(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} items (${value.slice(0, 3).map(display).join(", ")}${value.length > 3 ? ", …" : ""})`;
  const text = JSON.stringify(value) ?? "—";
  return text.length > 140 ? text.slice(0, 140) + "… (see details)" : text;
}

export function ApprovalReview({ call }: { call: Call }) {
  const { tool, action, args } = call;
  const key = action ? `${tool}.${action}` : tool;
  const label = tool === "canon_delete_record" ? args.restore === true ? "Restore record" : "Archive record"
    : key === "canon_records.archive" ? "Archive records" : key === "canon_records.restore" ? "Restore records" : actionLabel(key);
  const request = <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all bg-muted p-2 font-mono text-[11px]">{JSON.stringify(args, null, 2)}</pre>;
  if (isFirstStep(key)) return <div className="space-y-2 break-words text-sm">
    <p className="font-medium">{label}</p>
    <Plainly step={key} args={args} />
    <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">Details</summary>
      {request}
    </details>
  </div>;
  const fields = Object.entries(args).filter(([name]) => !["args", "action", "idempotencyKey"].includes(name));
  if (args.args && typeof args.args === "object") fields.push(...Object.entries(args.args));
  const target = (name: string) => /^(object|id|ids|key|module|slug)$|Ids?$/.test(name);
  const describe = (items: typeof fields) => items.map(([name, value]) => `${words(name)} ${display(value)}`).join(" · ");
  const changes = fields.filter(([name]) => !target(name));
  const impact = (() => {
    switch (key) {
      case "canon_delete_record": return args.restore === true ? "Return this record to active lists and search." : "Remove this record from active lists and search. It can be restored.";
      case "canon_call.account_merge":
      case "canon_call.contact_merge": return `Keep ${display(args.id)} and remove the duplicates listed as loser ids.`;
      case "canon_call.deal_replace_line_items": return "Archive every existing line omitted from the replacement list.";
      case "canon_records.archive": return "Remove these records from active lists and search.";
      case "canon_records.restore": return "Return these records to active lists and search.";
      case "canon_automations.publish":
      case "canon_automations.save": return "Make this rule live so it can run automatically.";
    }
  })();
  return <div className="space-y-1 break-words text-xs">
    <p className="font-medium">{label}</p>
    <p>Target · {describe(fields.filter(([name]) => target(name))) || words(tool)}</p>
    {impact && <p>{impact}</p>}
    {changes.length > 0 && <p>{describe(changes.slice(0, 5))}{changes.length > 5 && " More fields in details."}</p>}
    <details open={changes.length > 5 || fields.some(([, value]) =>
      (Array.isArray(value) && value.length > 3) || (JSON.stringify(value)?.length ?? 0) > 140)}>
      <summary className="cursor-pointer text-muted-foreground">Full request · {key}</summary>
      {request}
    </details>
  </div>;
}
