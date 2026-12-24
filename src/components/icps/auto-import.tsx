"use client";

/**
 * An ICP's auto-import (docs/icp-auto-import.md): a switch that creates, pauses or resumes the automation that
 * imports the ICP's buyers on a schedule, its schedule, and Run now. Everything else about it is edited on the
 * Automations page, like any rule.
 */
import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "convex/react";
import { Loader2, Play } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/lib/toast";
import { getErrorMessage } from "@/lib/utils";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

export function AutoImport({ icpKey, icpName, icpActive }: { icpKey: string; icpName: string; icpActive: boolean }) {
  const states = useQuery(api.icpAutoImport.states);
  const set = useMutation(api.icpAutoImport.set);
  const runNow = useMutation(api.automations.runIcpNow);
  // It finds people through data search, so there is nothing to switch on where that is off.
  const available = useIntegrationAvailable("treg");
  const [busy, setBusy] = useState<"switch" | "run" | null>(null);
  if (!states || !available) return null;
  const rule = states.rules.find((r) => r.key === icpKey);
  const broader = states.broader.find((r) => r.key === icpKey);
  const on = rule?.status === "active";
  const t = rule?.trigger;
  const review = rule?.review ?? "hold";
  const when = t?.kind === "schedule"
    ? `${t.cadence === "weekly" ? `Every ${DAYS[t.weekday ?? 1]}` : "Every day"} at ${clock(t.minute)} (${states.timezone})`
    : rule ? "When someone runs it" : null;

  async function act(kind: "switch" | "run", next?: boolean) {
    setBusy(kind);
    try {
      if (kind === "switch") {
        await set({ icpKey, enabled: next! });
        void toast.success(next ? `${icpName} now imports new people on its schedule.` : `Paused auto-import for ${icpName}.`);
      } else if (rule) {
        const { count } = await runNow({ ruleId: rule.id });
        void toast.success(count ? (review === "hold" ? "Importing now. What it finds waits for your review." : "Importing now.") : "Nothing to start: the ICP is off, or its import is already running.");
      }
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  if (!rule && broader) {
    return (
      <div className="grid gap-2 border border-primary/40 bg-primary/5 p-3" data-testid="icp-auto-import">
        <span className="text-sm font-medium">Auto-import</span>
        <p className="text-xs text-muted-foreground">
          {`"${broader.name}" imports new people for this ICP, ${broader.review === "hold" ? "held for your review" : "added straight in"}.`}
        </p>
        {states.canEditRule && <Link href={`/dashboard/automations?rule=${broader.id}`} className="text-xs underline underline-offset-2">Edit that automation</Link>}
      </div>
    );
  }

  return (
    <div className="grid gap-2 border border-primary/40 bg-primary/5 p-3" data-testid="icp-auto-import">
      <div className="flex items-center gap-2">
        {states.canToggle ? (
          <Switch aria-label={`Auto-import for ${icpName}`} checked={on} disabled={busy !== null} onCheckedChange={(next) => void act("switch", next)} />
        ) : null}
        <span className="text-sm font-medium">Auto-import</span>
        <span className="text-xs text-muted-foreground" title={rule?.pausedReason ?? undefined}>
          {on ? (icpActive ? "On" : "On, but this ICP is off") : rule ? "Paused" : "Off"}
        </span>
        {busy === "switch" && <Loader2 className="size-3 animate-spin" />}
      </div>
      <p className="text-xs text-muted-foreground">
        {on
          ? `${when}: finds new people who fit this ICP, at companies in and outside your CRM, and ${review === "hold" ? "holds them for your review" : "adds them straight in"}.`
          : `Keep bringing in new people who fit this ICP, at companies in and outside your CRM. Free sources; ${review === "add" ? "they are added straight in" : "nothing is added until you review it"}.`}
      </p>
      {on && icpActive && rule.nextSlotAt && (
        <p className="text-xs text-muted-foreground">
          Next run {new Date(rule.nextSlotAt).toLocaleString("en-US", { timeZone: states.timezone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })} ({states.timezone})
        </p>
      )}
      {rule && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {on && states.canToggle && (
            <button type="button" disabled={busy !== null} onClick={() => void act("run")} className="inline-flex items-center gap-1 underline-offset-2 hover:underline disabled:opacity-60">
              {busy === "run" ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />} Run now
            </button>
          )}
          {states.canEditRule && (
            <Link href={`/dashboard/automations?rule=${rule.id}`} className="underline underline-offset-2">Edit schedule and who it imports</Link>
          )}
        </div>
      )}
      {!rule && !states.canToggle && <p className="text-xs text-muted-foreground">An admin can turn it on.</p>}
    </div>
  );
}
