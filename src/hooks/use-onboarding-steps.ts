"use client";

import { useEffect, useState } from "react";
import { useAction } from "convex/react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { FunctionReturnType } from "convex/server";
import type { OnboardingStep } from "@/components/shell/onboarding-checklist";
import type { NavItem } from "@/components/shell/nav";
import { useNav } from "@/components/shell/use-nav-sections";
import { api } from "../../convex/_generated/api";

type Steps = FunctionReturnType<typeof api.onboarding.getSteps>;
/**
 * What the pages offer a new person: the way to a first email, and the other ways to get people in. Everything else the
 * server can list (an AI plan, an agent, teammates, signals, AI fields) is asked for where it is used. A new feature
 * doesn't get a row here.
 */
const LABELS = {
  add_records: "Add your first account",
  link_mailbox: "Start from your mailbox",
  review_icp: "Review your ideal customers",
  send_email: "Send your first email",
  connect_crm: "Connect your CRM",
} satisfies Partial<Record<Steps[number]["id"], string>>;
type StepId = keyof typeof LABELS;
const isOffered = (id: string): id is StepId => Object.hasOwn(LABELS, id);

const HINTS: Partial<Record<StepId, string>> = {
  link_mailbox: "Canon lists the people you write back and forth with, and you pick who you sell to. This needs no AI plan.",
  connect_crm: "Use HubSpot or Salesforce now? Start here. Canon brings in its companies, people and deals, and shows who to call first.",
  send_email: "Open an account, find a person there, then email them from their page.",
};
const HANDOFF = { label: "Write your first email", hint: "Open an account, open or add a person there, then draft the email on their page and send it from your own mail program." };
/** Where Canon can search for companies, that is the first step: from an ICP, or by saying who it is. */
const FIND = {
  icp: { label: "Say who you sell to", hint: "Your website or a sentence is enough. Then Canon finds companies and buyers that fit." },
  records: { label: "Find your first companies and buyers", hint: "Canon looks for ones that fit your ideal customer, and you choose who to keep. Or add your own by name, website, spreadsheet or your phone's contacts." },
  turnOn: "First turn on search: with your ChatGPT plan where this Canon offers it, or a key from treg, a separate data service. Then Canon looks for ones that fit, and you choose who to keep. Or add your own by name, website, spreadsheet or your phone's contacts.",
};
const entryHint = ({ manual, csv }: { manual: boolean; csv: boolean }) => (!manual ? "Choose a spreadsheet, or contacts from your phone, Google or Outlook." : csv ? "Type its name or website, or choose a file: a spreadsheet of the companies, people and deals you have, or contacts from your phone, Google or Outlook." : "Type its name or website.");

/** A register-only account can predate checklist marks. Never carry its count into another workspace. */
function useExistingAccounts(scope?: string) {
  const count = useAction(api.records.count);
  const [result, setResult] = useState<{ scope: string; present: boolean | null }>();
  useEffect(() => {
    if (!scope) return;
    let current = true;
    void count({ filter: {} }).then(
      ({ total }) => { if (current) setResult({ scope, present: total > 0 }); },
      () => { if (current) setResult({ scope, present: null }); },
    );
    return () => { current = false; };
  }, [count, scope]);
  return !scope ? false : result?.scope === scope ? result.present : undefined;
}

/** The way to a first email, for the sidebar: three steps at most. */
export const useOnboardingSteps = (): OnboardingStep[] => (useSetup() ?? []).filter((step) => !step.optional);

/** The steps for this person, none if setup isn't theirs; undefined while they load. */
export function useSetup(): OnboardingStep[] | undefined {
  const steps = useOptionalQuery(api.onboarding.getSteps, {});
  const permissions = useOptionalQuery(api.permissions.mine);
  const { sections, tools, home } = useNav();
  const items = [...sections.flatMap((section) => section.items), ...(tools?.items ?? [])];
  const writable = permissions && !permissions.preview;
  const entry = steps?.find((step) => step.entry && !step.done)?.entry;
  const hasAccounts = useExistingAccounts(writable && home && items.some((item) => item.href === "/dashboard/accounts") ? entry?.scope : undefined);
  if (steps === undefined || permissions === undefined || (writable && steps?.length && (!home || hasAccounts === undefined))) return undefined;
  if (!writable || !steps?.length) return [];
  return checklistSteps({ steps, items, hasAccounts: hasAccounts ?? null });
}

/** Only steps whose page this person can open. */
export function checklistSteps({ steps, items, hasAccounts }: {
  steps: Steps;
  items: Pick<NavItem, "id" | "href">[];
  hasAccounts: boolean | null;
}): OnboardingStep[] {
  const visible = (href: string) => items.some((item) => item.href === href);
  const accounts = visible("/dashboard/accounts");
  // The accounts setup picked for them, where the first email starts.
  const chosen = steps.find((step) => step.id === "triage_tam")?.task?.href;
  const links = {
    // Opens the box to add them in, not only the list.
    add_records: accounts && "/dashboard/accounts?fill=new",
    link_mailbox: visible("/dashboard/integrations") && "/dashboard/integrations/gmail",
    review_icp: items.find((item) => item.id === "icps")?.href,
    send_email: accounts && (chosen && /^\/dashboard\/accounts\?segment=[^&#]+$/.test(chosen) ? chosen : "/dashboard/accounts"),
    connect_crm: visible("/dashboard/integrations") && "/dashboard/integrations",
  };

  const result: OnboardingStep[] = [];
  // They told setup they use HubSpot or Salesforce: connecting it is their first step, and takes the place of describing who they sell to.
  const fromCrm = steps.some((step) => step.id === "connect_crm" && step.crmProvider) && visible("/dashboard/integrations");
  for (const { id, done, skippable, entry, task, crmProvider, handoff } of steps) {
    if (!isOffered(id)) continue;
    // A previous backend returns unfiltered steps without the permission-aware action flags.
    if (typeof skippable !== "boolean") continue;
    let href = links[id];
    if (!href) continue;
    // They told setup they use a CRM Canon doesn't connect to.
    const moving = entry?.csv && links.connect_crm && task?.href.startsWith("/dashboard/integrations/") ? task.href : null;
    let label = (id !== "add_records" || moving ? task?.label : null) ?? (entry?.csv ? entry.manual ? "Add your first account or a spreadsheet" : "Add your spreadsheet" : LABELS[id]);
    const find = steps.find((step) => step.entry)?.entry?.find;
    if (id === "review_icp" && find && !find.icp && !done) label = FIND.icp.label;
    if (moving) href = moving;
    else if (entry && hasAccounts === null) label = "Add an account";
    else if (entry && !done && entry.find?.icp) {
      label = FIND.records.label;
      href = `/dashboard/accounts?fill=${encodeURIComponent(entry.find.icp)}`;
    }
    if (handoff) label = HANDOFF.label;
    if (id === "connect_crm") {
      label = LABELS[id];
      if (crmProvider === "salesforce" || crmProvider === "hubspot") {
        href = `/dashboard/integrations?selected=${crmProvider}`;
        label = crmProvider === "salesforce" ? "Connect Salesforce" : "Connect HubSpot";
      }
    }

    result.push({
      id, label,
      href, done: done || (id === "add_records" && hasAccounts === true), skippable,
      optional: id === "link_mailbox" || (id === "connect_crm" && !fromCrm) || (id === "review_icp" && fromCrm),
      hint: moving ? "Canon shows which files to export from it, and links the companies, people, deals and notes in them." : label === FIND.icp.label ? FIND.icp.hint : label === FIND.records.label ? entry?.find?.turnOn ? FIND.turnOn : FIND.records.hint : entry ? entryHint(entry) : handoff ? HANDOFF.hint : HINTS[id],
      completable: Boolean(task && !skippable && !entry),
    });
  }
  return fromCrm ? result.sort((a, b) => Number(b.id === "connect_crm") - Number(a.id === "connect_crm")) : result;
}
