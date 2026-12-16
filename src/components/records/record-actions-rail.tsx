"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useState } from "react";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import Link from "next/link";
import { Plus, Zap } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { ActionMethod } from "../../../recipes/methodActions";
import { describe, type RuleNames, type RuleShape } from "../../../modules/kernel/automation";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useScopeRecord } from "@/components/customize/customize-mode";
import { openAskCanon } from "@/lib/open-ask-canon";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { cn } from "@/lib/utils";
import { MethodAction } from "./method-action";
import { methodBadge, newRulePrompt, railHasContent, recordRail } from "./record-actions";
import { btn } from "./record-parts";

type Workspace = NonNullable<FunctionReturnType<typeof api.automations.workspace>>;

/** The words a rule's sentence names its fields, members, teams and routing rules by, as the Automations page reads them. */
function ruleNames(ws: Workspace, object: string): RuleNames {
  const o = ws.objects.find((x) => x.apiName === object);
  const related = Object.fromEntries((o?.relations ?? []).map((r) => [r.via, { label: r.label, fields: r.fields }]));
  return {
    object: o ? { label: o.label, fields: o.fields } : undefined, related, members: ws.members, teams: ws.teams,
    routingRules: ws.routingRules, webhooks: ws.webhooks, timezone: ws.timezone, currency: ws.currency,
  };
}

/**
 * A record page's Actions & rules: one button in the header opens a rail listing what can run on this record now (the
 * object's methods and manual automation rules, each run through objects.callScoped like a pinned method button) and,
 * for an admin, the automatic When… rules on this object. New ones start in Ask Canon. Shows nothing when there is
 * neither. It also names the record to the pencil, whose "This record" tier acts on it.
 */
export function RecordActionsRail({ object, id, title, deleted, companyId }: { object: string; id: string; title?: string; deleted?: boolean; companyId?: string | null }) {
  const session = useViewerSession();
  const desc = useQuery(api.objects.describe, { object });
  const rules = useQuery(api.automations.list);
  const available = useIntegrationAvailable("chatgpt");
  const permissions = useQuery(api.permissions.mine);
  const canAsk = available && permissions && !permissions.preview;
  const [open, setOpen] = useState(false);
  useScopeRecord(desc ? { object, id, title, label: desc.label } : { object, id, title });
  const rail = recordRail(object, desc?.methods as readonly ActionMethod[] | undefined, rules, { deleted });
  // The sentences name fields and members as the Automations page does, read only once the rail opens on rules to show.
  const ws = useQuery(api.automations.workspace, open && (rail.automatic?.length ?? 0) > 0 ? {} : "skip");
  if (!desc || deleted || !railHasContent(rail)) return null;
  const label = desc.label;
  const ask = (kind: "action" | "automation") => { setOpen(false); openAskCanon(session, { mode: "act", draft: newRulePrompt(kind, label) }); };
  return <>
    <button type="button" className={btn} onClick={() => setOpen(true)} data-testid="record-actions-rail"><Zap className="h-3 w-3" /> Actions &amp; rules</button>
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent side="right" className="w-full gap-0 overflow-y-auto sm:max-w-md">
        <SheetHeader className="border-b border-border">
          <SheetTitle>Actions &amp; rules</SheetTitle>
          <SheetDescription className="record-meta">{title?.trim() || label}: what you can run on it now, and what runs on its own.</SheetDescription>
        </SheetHeader>
        <section aria-labelledby={`${id}-actions`} className="space-y-2 border-b border-border p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 id={`${id}-actions`} className="record-section-title">Actions on {label}</h2>
            {canAsk && <button type="button" className={btn} onClick={() => ask("action")}><Plus className="h-3 w-3" /> New action</button>}
          </div>
          {rail.actions.length === 0
            ? <p className="record-value text-muted-foreground">Nothing you can run on this {label.toLowerCase()} right now.</p>
            : <ul className="space-y-2">{rail.actions.map((m) => (
              <li key={m.name} className="flex items-start gap-3 border border-border p-2" data-rail-method={m.name}>
                <div className="min-w-0 flex-1">
                  <p className="record-value"><strong>{m.label}</strong> <span className={cn("ml-1 inline-block rounded border px-1 record-meta", m.source === "rule" ? "border-amber-500/40 text-amber-700 dark:text-amber-300" : "border-border text-muted-foreground")}>{methodBadge(m)}</span></p>
                  <p className="record-meta text-muted-foreground">{m.description}</p>
                </div>
                <MethodAction record={{ object, id, companyId }} method={m} trigger="Run" />
              </li>
            ))}</ul>}
        </section>
        <section aria-labelledby={`${id}-when`} className="space-y-2 p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 id={`${id}-when`} className="record-section-title">When… on {label}</h2>
            {canAsk && rail.automatic && <button type="button" className={btn} onClick={() => ask("automation")}><Plus className="h-3 w-3" /> Automation</button>}
          </div>
          {rail.automatic === null
            ? <p className="record-value text-muted-foreground">Admins manage the rules that run on their own.</p>
            : rail.automatic.length === 0
              ? <p className="record-value text-muted-foreground">No rules run on their own for {desc.pluralLabel?.toLowerCase() ?? label.toLowerCase()} yet.</p>
              : <ul className="space-y-2">{rail.automatic.map((r) => (
                <li key={r.id} className="border border-border p-2" data-rail-rule={r.id}>
                  <p className="record-value"><strong>{r.name}</strong> <span className={cn("ml-1 inline-block rounded border px-1 record-meta", r.status === "active" ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-300" : "border-border text-muted-foreground")}>{r.status}</span></p>
                  <p className="record-meta text-muted-foreground">{ws ? describe(r as RuleShape, ruleNames(ws, object)) : describe(r as RuleShape)}</p>
                </li>
              ))}</ul>}
          {rail.automatic && rail.automatic.length > 0 && <Link href="/dashboard/automations" className="record-meta record-link hover:underline" onClick={() => setOpen(false)}>Open Automations</Link>}
        </section>
      </SheetContent>
    </Sheet>
  </>;
}
