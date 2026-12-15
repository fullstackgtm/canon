"use client";

import { useRef, useState, type FormEvent } from "react";
import { useMutation } from "convex/react";
import { Check, Pencil } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import {
  buildStartingPlan,
  type OnboardingAnswers,
  type StartingPlan,
} from "../../../convex/lib/startingPlan";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { ResearchSession } from "./research-content";

const CRM = {
  unknown: "Not sure",
  none: "No CRM",
  hubspot: "HubSpot",
  salesforce: "Salesforce",
  other: "Another CRM",
} satisfies Record<NonNullable<OnboardingAnswers["crm"]>, string>;
const SELLERS = {
  unknown: "Not sure",
  "0-2": "0–2 sellers",
  "3-10": "3–10 sellers",
  "11-49": "11–49 sellers",
  "50+": "50+ sellers",
} satisfies Record<NonNullable<OnboardingAnswers["sellers"]>, string>;

function planFor(session: ResearchSession, answers: OnboardingAnswers) {
  return buildStartingPlan({
    team: session.teamShape ?? undefined,
    company: session.companyFinding ?? undefined,
    segmentId: session.segments?.[0]?.id,
    answers,
  });
}

function PlanSummary({ plan }: { plan: StartingPlan }) {
  const modules = plan.modules.map((item) => item.label).join(" · ");
  return (
    <>
      <p>{modules ? `Modules · ${modules}` : "No extra modules"}</p>
      {plan.tasks[0] && <p className="text-muted-foreground">First task · {plan.tasks[0].label}</p>}
    </>
  );
}

export function ResearchSetup({
  session,
  open,
  onOpenChange,
}: {
  session: ResearchSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const update = useMutation(api.researchSessions.updateOnboarding);
  const [draft, setDraft] = useState<OnboardingAnswers>({});
  const [status, setStatus] = useState<"editing" | "saving" | "failed">("editing");
  const pending = useRef(false);
  const saved = session.onboardingAnswers;
  const crm = saved.crm ?? session.teamShape?.crm.value ?? "unknown";
  const sellers = saved.sellers ?? "unknown";
  const changes = {
    ...(draft.crm && draft.crm !== crm ? { crm: draft.crm } : {}),
    ...(draft.sellers && draft.sellers !== sellers ? { sellers: draft.sellers } : {}),
  };
  const dirty = Boolean(changes.crm || changes.sellers);
  const readOnly = session.claimed || session.status === "failed";
  const saving = status === "saving";
  const plan = session.startingPlan ?? planFor(session, saved);
  const preview = dirty ? planFor(session, { ...saved, ...changes }) : plan;
  const summary = [
    saved.crm && (saved.crm === "unknown" ? "CRM unknown" : CRM[saved.crm]),
    saved.sellers &&
      (saved.sellers === "unknown" ? "Seller count unknown" : SELLERS[saved.sellers]),
  ]
    .filter(Boolean)
    .join(" · ");

  function edit(change: OnboardingAnswers) {
    setDraft((current) => ({ ...current, ...change }));
    setStatus("editing");
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || pending.current || readOnly) return;
    pending.current = true;
    setStatus("saving");
    try {
      await update({ token: session.token, ...changes });
      onOpenChange(false);
      setStatus("editing");
    } catch {
      setStatus("failed");
    } finally {
      pending.current = false;
    }
  }

  return (
    <section className="research-setup">
      <Dialog
        open={open}
        dismissible={!saving}
        closeOnOutsidePress={!dirty}
        onOpenChange={(next) => {
          if (pending.current) return;
          if (next) {
            setDraft({});
            setStatus("editing");
          }
          onOpenChange(next);
        }}
      >
        <div className="research-setup-heading">
          <h3>Suggested setup</h3>
          {!readOnly && (
            <DialogTrigger className="research-text-button">
              <Pencil size={14} aria-hidden />
              Adjust setup
            </DialogTrigger>
          )}
        </div>
        <p role="status" className="research-setup-saved">
          {summary && (
            <>
              <Check size={14} aria-hidden /> Saved · {summary}
            </>
          )}
        </p>
        <PlanSummary plan={plan} />
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain p-4 sm:p-6"
          showCloseButton={!saving}
        >
          <DialogTitle className="pr-6">Adjust your setup</DialogTitle>
          <DialogDescription>
            Both answers are optional. Anyone with this link can see your choices and edit them
            until you claim the research.
          </DialogDescription>
          <form onSubmit={save} aria-busy={saving} className="grid min-w-0 gap-4">
            <fieldset disabled={saving || readOnly} className="grid min-w-0 gap-3 sm:grid-cols-2">
              <label className="grid gap-1 text-sm font-medium">
                CRM
                <select
                  name="crm"
                  value={draft.crm ?? crm}
                  onChange={(event) => edit({ crm: event.target.value as keyof typeof CRM })}
                  className="research-setup-select"
                >
                  {Object.entries(CRM).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1 text-sm font-medium">
                Number of sellers
                <select
                  name="sellers"
                  value={draft.sellers ?? sellers}
                  onChange={(event) =>
                    edit({ sellers: event.target.value as keyof typeof SELLERS })
                  }
                  className="research-setup-select"
                >
                  {Object.entries(SELLERS).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
            <section
              aria-live="polite"
              aria-atomic="true"
              className="grid gap-1 rounded-md bg-muted p-3 text-sm"
            >
              <h3 className="font-medium">Preview for a new workspace</h3>
              <PlanSummary plan={preview} />
            </section>
            {(readOnly || status === "failed") && (
              <p role="alert" className="text-sm text-destructive">
                {readOnly
                  ? "This research can no longer be edited."
                  : "Could not save your setup. Your choices are still here."}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-3 text-sm">
              <button
                type="button"
                disabled={saving}
                className="min-h-11 px-3"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="research-cta"
                disabled={!dirty || saving || readOnly}
              >
                {saving ? "Saving…" : status === "failed" ? "Try again" : "Save setup"}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
