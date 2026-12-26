"use client";

import { useEffect, useState } from "react";
import { useAction } from "convex/react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { FunctionReturnType } from "convex/server";
import type { OnboardingStep } from "@/components/shell/onboarding-checklist";
import type { NavItem } from "@/components/shell/nav";
import { useOrigin } from "@/components/shell/agent-onboarding";
import { useNav } from "@/components/shell/use-nav-sections";
import { starterPrompt, stepPrompt } from "@/lib/agentOnboarding";
import { api } from "../../convex/_generated/api";

type Steps = FunctionReturnType<typeof api.onboarding.getSteps>;
const LABELS: Record<Steps[number]["id"], string> = {
  add_records: "Add your first account",
  link_mailbox: "Start from your mailbox",
  connect_chatgpt: "Connect your ChatGPT plan",
  review_icp: "Review your ideal customers",
  triage_tam: "Choose your first accounts",
  send_email: "Send your first email",
  watch_signals: "Watch your accounts for signals",
  research_accounts: "Research accounts with AI fields",
  connect_agent: "Connect your agent",
  connect_crm: "Connect your CRM",
  invite_team: "Invite your team",
};

const HINTS: Partial<Record<Steps[number]["id"], string>> = {
  link_mailbox: "Canon lists the people you write back and forth with, and you pick who you sell to. This needs no AI plan.",
  connect_chatgpt: "Canon's AI runs on it: it suggests who to sell to, reads company websites and drafts emails.",
  connect_crm: "Use HubSpot or Salesforce now? Start here. Canon brings in its companies, people and deals, and shows who to call first.",
  triage_tam: "Give the ones you'll go after an owner or a status.",
  connect_agent: "Copy the prompt into Claude, Codex or Cursor. It connects, brings in who you sell to and gets you to a first email or call.",
  send_email: "Open an account, find a person there, then email them from their page.",
};
const HANDOFF = { label: "Write your first email", hint: "Open an account, open or add a person there, then draft the email on their page and send it from your own mail program." };
/** The same step where a Claude plan or a person's own AI key does it too. */
const planStep = (claude: boolean, key: boolean) => ({
  label: `Connect your ${claude ? "ChatGPT or Claude" : "ChatGPT"} plan${key ? ", or an AI key" : ""}`,
  hint: `${HINTS.connect_chatgpt} ChatGPT also works in the background; ${[claude && "Claude", key && "a key"].filter(Boolean).join(" and ")} ${claude && key ? "work" : "works"} when you press a button.`,
});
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

export const useOnboardingSteps = (): OnboardingStep[] => useSetup() ?? [];

/** The steps for this person, none if setup isn't theirs; undefined while they load. */
export function useSetup(): OnboardingStep[] | undefined {
  const steps = useOptionalQuery(api.onboarding.getSteps, {});
  const agent = useOptionalQuery(api.agentConnections.mine, {});
  const permissions = useOptionalQuery(api.permissions.mine);
  const origin = useOrigin();
  const { sections, tools, home } = useNav();
  const items = [...sections.flatMap((section) => section.items), ...(tools?.items ?? [])];
  const writable = permissions && !permissions.preview;
  const entry = steps?.find((step) => step.entry && !step.done)?.entry;
  const hasAccounts = useExistingAccounts(writable && home && items.some((item) => item.href === "/dashboard/accounts") ? entry?.scope : undefined);
  if (steps === undefined || permissions === undefined || (writable && steps?.length && (!home || hasAccounts === undefined))) return undefined;
  if (!writable || !steps?.length) return [];
  return checklistSteps({ steps, agent, origin, items, hasAccounts: hasAccounts ?? null });
}

export function checklistSteps({ steps, agent, origin, items, hasAccounts }: {
  steps: Steps;
  agent: FunctionReturnType<typeof api.agentConnections.mine> | undefined;
  origin: string;
  items: Pick<NavItem, "id" | "href">[];
  hasAccounts: boolean | null;
}): OnboardingStep[] {
  const visible = (href: string) => items.some((item) => item.href === href);
  const accounts = visible("/dashboard/accounts");
  const links = {
    // Opens the box to add them in, not only the list.
    add_records: accounts && "/dashboard/accounts?fill=new",
    link_mailbox: visible("/dashboard/integrations") && "/dashboard/integrations/gmail",
    connect_chatgpt: visible("/dashboard/integrations") && "/dashboard/integrations/chatgpt",
    review_icp: items.find((item) => item.id === "icps")?.href,
    triage_tam: accounts && "/dashboard/accounts",
    send_email: accounts && "/dashboard/accounts",
    watch_signals: visible("/dashboard/automations") && "/dashboard/automations#signals",
    research_accounts: visible("/dashboard/fields") && "/dashboard/fields",
    connect_agent: undefined,
    connect_crm: visible("/dashboard/integrations") && "/dashboard/integrations",
    invite_team: visible("/dashboard/settings") && "/dashboard/settings/team",
  };

  const result: OnboardingStep[] = [];
  const needsAccount = hasAccounts === false && steps.some((step) => step.entry && !step.done);
  for (const { id, done, skippable, entry, task, crmProvider, handoff, orClaude, orKey } of steps) {
    // A previous backend returns unfiltered steps without the permission-aware action flags.
    if (typeof skippable !== "boolean") continue;
    // A saved plan needs the entry link only while its workspace is empty.
    if (entry?.planned && (done || hasAccounts)) continue;
    if ((id === "triage_tam" || id === "send_email") && !done && needsAccount) continue;
    let href = links[id];
    if (id !== "connect_agent" && !href) continue;
    let label = task?.label ?? LABELS[id];
    // They told setup they use a CRM Canon doesn't connect to.
    const moving = entry?.csv && task?.href.startsWith("/dashboard/integrations/") ? task.href : null;
    const find = steps.find((step) => step.entry)?.entry?.find;
    if (id === "review_icp" && find && !find.icp && !done) label = FIND.icp.label;
    if (moving) href = moving;
    else if (entry && hasAccounts === null) label = "Add an account";
    else if (entry && !done && entry.find?.icp) {
      label = FIND.records.label;
      href = `/dashboard/accounts?fill=${encodeURIComponent(entry.find.icp)}`;
    }
    if (handoff) label = HANDOFF.label;
    // A previous backend sends no orKey.
    const eitherPlan = orClaude || orKey ? planStep(orClaude, Boolean(orKey)) : null;
    if (eitherPlan) label = eitherPlan.label;
    if (id === "research_accounts") label = LABELS[id]; // AI fields opens without the saved segment.
    if (id === "connect_crm") {
      label = LABELS[id];
      if (crmProvider === "salesforce" || crmProvider === "hubspot") {
        href = `/dashboard/integrations?selected=${crmProvider}`;
        label = crmProvider === "salesforce" ? "Connect Salesforce" : "Connect HubSpot";
      }
    }
    if (id === "triage_tam" && task && /^\/dashboard\/accounts\?segment=[^&#]+$/.test(task.href)) href = task.href;

    const prompt = id === "connect_agent" ? starterPrompt(origin)
      : id === "research_accounts" && agent?.connected ? stepPrompt(id, agent.domain) : null;
    result.push({
      id, label,
      href: href || undefined, done: done || (id === "add_records" && hasAccounts === true), skippable,
      // Anyone may skip these, but the steps before or after them rest on them.
      optional: skippable && id !== "send_email" && id !== "connect_chatgpt",
      hint: moving ? "Canon shows which files to export from it, and links the companies, people, deals and notes in them." : label === FIND.icp.label ? FIND.icp.hint : label === FIND.records.label ? entry?.find?.turnOn ? FIND.turnOn : FIND.records.hint : entry ? entryHint(entry) : handoff ? HANDOFF.hint : eitherPlan ? eitherPlan.hint : HINTS[id],
      prompt: prompt ?? undefined, completable: Boolean(task && !skippable),
    });
  }
  return result;
}
