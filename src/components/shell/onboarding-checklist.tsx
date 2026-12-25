"use client";

import { AgentPermissions } from "@/components/agent-permissions";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useViewerSession } from "./viewer-session";
import { CheckCircle2, ChevronDown, ChevronUp, Circle, Copy } from "lucide-react";
import { viewerToast } from "@/lib/viewer-toast";
import { cn } from "@/lib/utils";
import { CreditsMeter } from "@/components/shell/credits-meter";
import { api } from "../../../convex/_generated/api";
import { searchTime } from "@/components/shell/overnight";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { copyText } from "@/lib/clipboard";

export type OnboardingStep = {
  id: string;
  label: string;
  href?: string;
  hint?: string;
  prompt?: string;
  /** Optional steps get a Skip button. */
  skippable?: boolean;
  /** Not suggested as the next step. */
  optional?: boolean;
  completable?: boolean;
  done: boolean;
};

function SignupImport() {
  const search = useOptionalQuery(api.icpAutoImport.signupImport, {});
  if (!search) return null;
  return (
    <p className="px-2 py-1 text-[11px] text-sidebar-foreground/75">
      Canon searches for new companies and people that match your ICP every day and holds them for your review.{" "}
      Next search: {searchTime(search.nextSlotAt)}, unless a review is still open.{" "}
      <Link className="underline" href={`/dashboard/icps?sel=${encodeURIComponent(search.icpKey)}`}>Auto-import</Link>
    </p>
  );
}

const EXPANDED_KEY = "fsgtm-onboarding-expanded";

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = window.localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // storage unavailable (private mode); state stays in memory
  }
}

/**
 * Setup checklist: steps can be completed or skipped in any order so users
 * without an agent are never blocked. Agent-driven steps copy a prompt for the
 * user's agent. Data comes entirely from `steps`; the shell feeds it from
 * `useOnboardingSteps()`. Once every step is done or skipped, the same slot
 * shows the workspace's credits.
 */
export function OnboardingChecklist({
  steps,
  collapsed = false,
}: {
  steps: OnboardingStep[];
  collapsed?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  const [showPermissions, setShowPermissions] = useState(false);
  const session = useViewerSession();
  const toast = viewerToast(session);

  useEffect(() => {
    // Read persisted UI prefs after mount to avoid hydration mismatches.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setExpanded(readFlag(EXPANDED_KEY, true));
  }, []);

  const total = steps.length;
  const completed = steps.filter((s) => s.done).length;
  if (completed === total) return <CreditsMeter collapsed={collapsed} />;

  const next = steps.find((step) => !step.done && !step.optional);
  const pct = (completed / total) * 100;

  if (collapsed) {
    return (
      <div
        className="flex justify-center border-t border-sidebar-border py-2 font-mono text-[10px] text-sidebar-foreground/60"
        title={`Setup ${completed}/${total}`}
      >
        {completed}/{total}
      </div>
    );
  }

  return (
    <div className="max-h-[38dvh] overflow-y-auto border-t border-sidebar-border px-2 py-2">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() =>
          setExpanded((e) => {
            writeFlag(EXPANDED_KEY, !e);
            return !e;
          })
        }
        className="flex w-full items-center gap-2 px-2 py-1 text-xs font-medium text-sidebar-foreground/70 hover:text-sidebar-foreground"
      >
        {expanded ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
        <span>{next ? "Getting started" : "Optional setup"}</span>
        <span className="ml-auto text-sidebar-foreground/70">
          {completed}/{total}
        </span>
      </button>
      <div className="mx-2 mt-1 h-[3px] bg-sidebar-border">
        <div className="h-[3px] bg-sidebar-primary transition-all" style={{ width: `${pct}%` }} />
      </div>

      {expanded && (
        <div className="mt-2 flex flex-col gap-0.5">
          <SignupImport />
          {steps.some((step) => !step.done && (step.skippable || step.completable)) && (
            <p className="px-2 pb-1 text-[11px] text-sidebar-foreground/75">
              Skip and Mark done apply to the whole workspace.
            </p>
          )}
          {steps.map((step) => (
            <div key={step.id} className={cn("flex items-center gap-2 px-2 py-1", step === next && "bg-sidebar-accent font-medium")} aria-current={step === next ? "step" : undefined}>
              {/* One status mark per step: done, open, or open with a click that marks it done. */}
              {step.done ? (
                <CheckCircle2 className="size-3.5 shrink-0 text-sidebar-primary" />
              ) : step.completable ? (
                <button
                  type="button"
                  aria-label={`Complete ${step.label} for the workspace`}
                  title="Mark done for the workspace"
                  onClick={() =>
                    void session.run(
                      (client) => client.mutation(api.onboarding.completePlanTask, { stepId: step.id }),
                      () => {},
                      () => { void toast.error("Could not save the task. Try again."); },
                    )
                  }
                  className="group shrink-0 text-sidebar-primary"
                >
                  <Circle className="size-3.5 group-hover:hidden group-focus-visible:hidden" />
                  <CheckCircle2 className="hidden size-3.5 group-hover:block group-focus-visible:block" />
                </button>
              ) : (
                <Circle className="size-3.5 shrink-0 text-sidebar-primary" />
              )}
              {step.href ? (
                <Link href={step.href} className={cn("min-w-0 flex-1 text-xs hover:underline", step.done && "text-sidebar-foreground/65 line-through")}>
                  {step.label}
                  {step.hint && !step.done && <span className="mt-0.5 block font-normal text-sidebar-foreground/80">{step.hint}</span>}
                </Link>
              ) : (
                <span className={cn("min-w-0 flex-1 text-xs", step.done && "text-sidebar-foreground/65 line-through")}>{step.label}</span>
              )}
              {step.prompt && !step.done && (
                <button type="button" title="Copy agent prompt" aria-label={`Copy agent prompt for ${step.label}`}
                  onClick={() => void session.run(
                    (client) => client.step(() => copyText(step.prompt ?? "", { success: null, failure: null })),
                    (ok) => {
                      if (ok) void toast.success("Prompt copied. Paste it into your agent.");
                      else void toast.error("Couldn't copy. Select the text and copy it by hand.");
                    },
                    () => { void toast.error("Couldn't copy the prompt."); },
                  )}
                  className="flex min-h-7 min-w-7 shrink-0 items-center justify-center gap-1 text-xs hover:bg-sidebar-accent">
                  <Copy className="size-3.5" />
                  {!step.href && "Copy"}
                </button>
              )}
              {step.skippable && !step.done && (
                <button
                  type="button"
                  aria-label={`Skip ${step.label} for the workspace`}
                  title="Skip for the workspace"
                  onClick={() =>
                    void session.run(
                      (client) => client.mutation(api.onboarding.skipStep, { stepId: step.id }),
                      () => {},
                      () => { void toast.error("Couldn't skip this step. Try again."); },
                    )
                  }
                  className="ml-auto shrink-0 text-[11px] text-sidebar-foreground/70 hover:text-sidebar-foreground"
                >
                  Skip
                </button>
              )}
            </div>
          ))}
          {steps.some((step) => step.id === "connect_agent" && !step.done) && (
            <details className="px-2 py-1 text-xs" onToggle={(e) => setShowPermissions(e.currentTarget.open)}>
              <summary className="cursor-pointer">What can my agent do?</summary>
              {showPermissions && <AgentPermissions />}
            </details>
          )}
        </div>
      )}
    </div>
  );
}
