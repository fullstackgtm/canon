"use client";

import { useQuery } from "convex/react";
import type { OnboardingStep } from "@/components/shell/onboarding-checklist";
import { useOrigin } from "@/components/shell/agent-onboarding";
import { starterPrompt, stepPrompt } from "@/lib/agentOnboarding";
import { api } from "../../convex/_generated/api";

const STEP_META: Record<string, { label: string; href?: string; skippable?: boolean }> = {
  connect_agent: { label: "Connect your agent", skippable: true },
  review_icp: { label: "Review your ideal customers", href: "/dashboard/icps" },
  research_accounts: { label: "Research accounts and people", href: "/dashboard/accounts" },
  connect_crm: { label: "Connect your CRM", href: "/dashboard/integrations", skippable: true },
  invite_team: { label: "Invite your team", href: "/dashboard/settings/team", skippable: true },
};

/** Onboarding checklist state, backed by `api.onboarding.getSteps`. */
export function useOnboardingSteps(): OnboardingStep[] {
  const steps = useQuery(api.onboarding.getSteps, {});
  const plan = useQuery(api.onboarding.getStartingPlan, {});
  const agent = useQuery(api.agentConnections.mine, {});
  const domain = agent?.domain ?? null;
  const origin = useOrigin();
  // Nothing while loading, so a finished workspace never flashes the checklist.
  if (!steps || plan === undefined) return [];

  const defaults = steps
    .filter((step) => step.id in STEP_META)
    .map((step) => ({
      id: step.id,
      ...STEP_META[step.id],
      prompt: (step.id === "connect_agent" ? starterPrompt(origin, domain) : agent?.connected ? stepPrompt(step.id, domain) : null) ?? undefined,
      done: step.done,
    }));
  const planned = (plan?.tasks ?? []).map((task) => ({
    ...task,
    prompt: defaults.find((step) => step.id === task.id)?.prompt,
    done: steps.some((step) => step.id === task.id && step.done),
    completable: true,
  }));
  const remaining = defaults.filter((step) => !planned.some((task) => task.id === step.id));
  return [
    ...planned,
    ...remaining.filter((step) => !step.skippable && !plan),
    ...remaining.filter((step) => step.skippable),
  ];
}
