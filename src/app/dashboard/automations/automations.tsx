"use client";

import { DiffView } from "../customization/recipe-agent-pane";
import { unifiedDiff } from "../../../../convex/lib/recipeAgentDiff";
import { useState } from "react";
import Link from "next/link";
import { useAction, useMutation, usePaginatedQuery, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { LoadingRows, StatusBadge } from "@/components/dashboard";
import { recordHref } from "@/components/records/list-view";
import { toast } from "@/lib/toast";
import { getErrorMessage } from "@/lib/utils";
import { SelectField } from "@/components/ui/select";
import { FlowCanvas, chain, type FlowNode } from "@/components/flow/flow-canvas";
import {
  todayOffset, relativeDateText, describe, describeConditions, describeParts, importPeopleArgs, matchingIcps, isOnDemand, isRegisterAutomationObject, relatedField, ruleChanges, stepAt, walkSteps,
  type AutomationAction, type Condition, type IfStep, type OwnerChoice, type RuleNames, type RuleShape, type RuleStep, type Trigger,
} from "../../../../modules/kernel/automation";

import { Signals } from "./signals";
import { dateValueControl, dateControlValue, type DateValueKind } from "./date-value";
import { ReasonDialog, useConfirm } from "@/components/ui/confirm-dialog";

const btn = "border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-40";
const input = "border border-border bg-background px-2 py-1 text-sm";
const when = (t: number) => new Date(t).toLocaleString();
const icpHref = (key: string) => `/dashboard/icps?sel=${encodeURIComponent(key)}`;

export type Workspace = NonNullable<FunctionReturnType<typeof api.automations.workspace>>;
type ObjectInfo = Workspace["objects"][number];
type FieldInfo = ObjectInfo["fields"][number];
export type Rule = NonNullable<FunctionReturnType<typeof api.automations.list>>[number];
type Scalar = string | number | boolean;
type Owner = OwnerChoice;
type Action = AutomationAction;

const OPS: Array<[string, string]> = [
  ["eq", "is"], ["neq", "is not"], ["contains", "contains"], ["gt", "is more than"], ["lt", "is less than"], ["empty", "is empty"], ["notEmpty", "is not empty"],
];
const NUMERIC = new Set(["number", "currency", "datetime"]);
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const ACTION_TITLES: Record<Action["kind"], string> = {
  create_record: "Create a record", call_method: "Run an object method",
  set_field: "Set a field", create_task: "Create a task", assign_owner: "Assign an owner", wait: "Wait", if: "If",
  notify_slack: "Post to Slack", notify_email: "Email a member", call_webhook: "Call a webhook",
};
/** How many Ifs deep a step may sit: an If holds one more If, and that one only actions. */
const IF_DEPTH = 2;

/** A typed value from a form's text, as the field stores it: money in cents, as the record filters store it. */
function parseValue(field: FieldInfo | undefined, raw: string): Scalar | null {
  if (raw === "") return null;
  if (todayOffset(raw) !== null) return raw;
  if (field?.type === "currency") return Math.round(Number(raw) * 100);
  if (field && NUMERIC.has(field.type)) return Number(raw);
  if (field?.type === "checkbox") return raw === "true";
  return raw;
}
/** A stored value as the form shows it: money in whole units. */
const formText = (x: unknown, field?: FieldInfo) => (x === null || x === undefined ? "" : field?.type === "currency" && typeof x === "number" ? String(x / 100) : String(x));

/** What the sentence names a rule's references by, from the builder's workspace. */
export function namesFor(ws: Workspace, object: string): RuleNames {
  const o = ws.objects.find((x) => x.apiName === object);
  const related = Object.fromEntries((o?.relations ?? []).map((r) => [r.via, { label: r.label, fields: r.fields }]));
  return {
    object: o ? { label: o.label, fields: o.fields } : undefined, related, members: ws.members, teams: ws.teams, routingRules: ws.routingRules,
    icps: ws.icps, personas: ws.personas, objects: ws.objects, methods: o?.methods, webhooks: ws.webhooks, timezone: ws.timezone, currency: ws.currency,
  };
}

/** A field an If can test: the record's own, or with a dot a related record's (`companyId.industry`). */
const fieldIn = (o: ObjectInfo | undefined, apiName: string): FieldInfo | undefined => {
  const rel = relatedField(apiName, (f) => !o || o.fields.some((x) => x.apiName === f));
  return rel ? o?.relations.find((r) => r.via === rel.via)?.fields.find((f) => f.apiName === rel.field) : o?.fields.find((f) => f.apiName === apiName);
};

/** A run's or a replay's way through the rule's Ifs, in words: each If's conditions and whether they held. */
function pathText(path: ReadonlyArray<{ ref: string; took: "then" | "else" }>, rule: RuleShape, ws: Workspace): string {
  return path.map((p) => {
    const step = stepAt(rule.actions, p.ref);
    const words = step?.kind === "if" ? describeConditions(rule.object, step.conditions, namesFor(ws, rule.object)) : "If";
    return `${words}: ${p.took === "then" ? "yes" : "no"}`;
  }).join("; ");
}
export const sentence = (rule: RuleShape, ws: Workspace) => describe(rule, namesFor(ws, rule.object));

/** What a rule on companies or people sees and doesn't, under its sentence. */
function Reach({ object, ws }: { object: string; ws: Workspace }) {
  const note = ws.objects.find((x) => x.apiName === object)?.reach;
  return note ? <span className="mt-1 block text-xs text-muted-foreground" data-testid="automation-reach">{note}</span> : null;
}

/** A rule as a flow: its trigger, the conditions a record must meet (one node), then each action in order, in the sentence's words. */
function ruleNodes(rule: RuleShape, ws: Workspace): FlowNode[] {
  const parts = describeParts(rule, namesFor(ws, rule.object));
  const text = (s: string) => <p className="line-clamp-3">{s}</p>;
  return chain([
    { id: "trigger", title: rule.trigger.kind === "schedule" ? "On a schedule" : rule.trigger.kind === "manual" ? "When run" : rule.trigger.kind === "webhook" ? "On a webhook" : "When", tone: "active", card: text(parts.trigger), detail: <p>{parts.trigger}</p> },
    ...(parts.conditions.length ? [{ id: "conditions", title: "Only if", action: "check", metric: String(parts.conditions.length), tone: "neutral" as const,
      card: text(parts.conditions.join(" and ")), detail: <ul className="list-disc space-y-1 pl-4">{parts.conditions.map((c) => <li key={c}>{c}</li>)}</ul> }] : []),
    ...rule.actions.map((a, i) => ({ id: `action-${i}`, title: rule.object === "icp" && a.kind === "call_method" ? "Import people" : ACTION_TITLES[a.kind], action: i === 0 ? "then" : "and then", tone: "planned" as const, card: text(parts.actions[i]), detail: <p>{parts.actions[i]}</p> })),
  ]);
}

type PreviewArgs = { object: string; trigger: Trigger; conditions: Condition[] };
type PreviewResult = FunctionReturnType<typeof api.automations.preview>;

/** Dry run: the existing records the rule's conditions match now (a schedule: at its next slot). Nothing runs. */
function DryRun({ args, label }: { args: PreviewArgs; label: string }) {
  const preview = useAction(api.automations.preview);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    try {
      setResult(await preview(args));
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-1 text-xs" data-testid="automation-dry-run">
      <button type="button" className={btn} disabled={busy} onClick={() => void go()}>{label}</button>
      {result && (
        <div className="border border-border/60 p-2">
          <p className="text-muted-foreground">
            {result.nextSlotAt ? `Next run ${when(result.nextSlotAt)}: ` : "Matching now: "}
            {result.total} {args.object === "icp" ? "ICP" : "record"}{result.total === 1 ? "" : "s"}{result.total > result.rows.length ? `, first ${result.rows.length} shown` : ""}.
            {result.capped ? " A run acts on 500 at most; the rest wait for the next one." : ""} Nothing was changed.
          </p>
          <ul className="mt-1 space-y-0.5">
            {result.rows.map((r) => (
              <li key={"icpKey" in r ? r.icpKey : r.streamId}>
                <Link className="underline" href={"icpKey" in r ? icpHref(r.icpKey) : recordHref(args.object, r.streamId)}>{r.title || "Untitled"}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const lastRunText = (r: Rule) => (r.lastRun ? `Last run ${r.lastRun.status}, ${when(r.lastRun.at)}` : "No runs yet");

/**
 * Automation rules (CP17): the list, each rule in words, and one rule's detail. Admins only, as the functions are.
 * `selected` is the open rule's id, `creating` whether the new rule form is open; the page keeps both in its URL.
 */
export function AutomationRules({ selected, creating, onSelect }: { selected: string | null; creating: boolean; onSelect: (id: string | null) => void }) {
  const ws = useQuery(api.automations.workspace);
  const rules = useQuery(api.automations.list);
  if (ws === undefined || rules === undefined) return <LoadingRows count={2} height="h-24" />;
  if (ws === null || rules === null) return <p className="text-sm text-muted-foreground">Only admins manage automation rules.</p>;
  const open = rules.find((r) => r.id === selected);
  if (open) return <RuleDetail rule={open} ws={ws} onClose={() => onSelect(null)} />;
  return (
    <div className="max-w-5xl space-y-4">
      <AskCanon standIn={ws.askStandIn} />
      <Drafts ws={ws} />
      {!creating && <Signals rules={rules} onSelect={onSelect} />}
      {creating && <Builder ws={ws} onDone={() => onSelect(null)} />}
      {rules.length === 0 && !creating && (
        <p className="border border-border p-4 text-sm text-muted-foreground">No rules yet. A rule could create a follow-up task when a deal reaches Proposal, or hand each new lead to the next rep in turn.</p>
      )}
      {rules.length > 0 && (
        <ul className="divide-y divide-border border border-border bg-card" aria-label="Automation rules">
          {rules.map((r) => (
            <li key={r.id} data-testid="automation-rule">
              <button type="button" onClick={() => onSelect(r.id)} className="block w-full p-3 text-left hover:bg-muted/50">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{r.name}</span>
                  <StatusBadge status={r.status} label={r.status === "active" ? "Active" : "Paused"} />
                </span>
                <span className="mt-1 block text-sm">{sentence(r, ws)}</span>
                <Reach object={r.object} ws={ws} />
                <span className="mt-1 block text-xs text-muted-foreground">
                  Acts as {r.actsAs} · {lastRunText(r)}{r.nextSlotAt ? ` · next run ${when(r.nextSlotAt)}` : ""}{r.recipe ? ` · from ${r.recipe.id} v${r.recipe.version}` : ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type Asked = FunctionReturnType<typeof api.automationAgent.ask>;

/**
 * Ask Canon to write a rule: the request goes to a model on the person's own ChatGPT plan (a stand-in on a local
 * stack), Canon checks what it writes, and a rule that passes waits under "Drafts" like any agent's.
 */
function AskCanon({ standIn }: { standIn: boolean }) {
  const ask = useAction(api.automationAgent.ask);
  const publish = useMutation(api.automations.publish);
  const chatgpt = useQuery(api.chatgptAuth.status);
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<Asked | null>(null);
  const [error, setError] = useState<string | null>(null);
  const onPlan = chatgpt?.status === "connected";
  if (chatgpt === undefined) return null;
  async function go() {
    const text = request.trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      const out = await ask({ request: text });
      setAnswer(out);
      if (out.ok) setRequest("");
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-2 border border-border bg-card p-4" aria-label="Ask Canon" data-testid="automation-ask">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium">Ask Canon to write a rule</h2>
        <span className="text-xs text-muted-foreground">
          {standIn ? "Stand-in model on this local stack" : onPlan ? `On your ChatGPT plan${chatgpt?.status === "connected" && chatgpt.email ? ` (${chatgpt.email})` : ""}, no credits` : "Needs your ChatGPT plan"}
        </span>
      </div>
      {!standIn && !onPlan ? (
        <p className="text-sm text-muted-foreground" data-testid="automation-ask-no-plan">
          Ask Canon writes rules on your own ChatGPT plan, and you haven&apos;t connected one. <Link className="text-primary underline" href="/dashboard/integrations">Connect ChatGPT in Integrations</Link>, then ask here. Without it, you can still build a rule yourself on this page, and your rules keep running.
        </p>
      ) : (
        <>
          <textarea aria-label="What the rule should do" className={`${input} min-h-16 w-full`} value={request} maxLength={2000} onChange={(e) => setRequest(e.target.value)}
            placeholder="When a deal moves to Proposal, give its account owner a task to send the security review" />
          <button type="button" className="bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-40" disabled={busy || !request.trim()} onClick={() => void go()}>{busy ? "Writing a rule…" : "Ask"}</button>
        </>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
      {answer?.ok && (
        <p className="text-sm" data-testid="automation-ask-result">Draft saved: {answer.sentence} <span className="text-xs text-muted-foreground">{answer.summary}</span> <button type="button" className={btn} disabled={busy} onClick={() => {
          setBusy(true);
          void publish({ versionId: answer.versionId }).then(() => { setAnswer(null); void toast.success("Published. The rule acts as you."); }).catch(cause => setError(getErrorMessage(cause))).finally(() => setBusy(false));
        }}>Publish</button></p>
      )}
      {answer && !answer.ok && <p className="text-xs text-destructive">Canon couldn&apos;t take what the model wrote after {answer.attempts} tries: {answer.problem}</p>}
    </section>
  );
}

type ProposalRow = NonNullable<FunctionReturnType<typeof api.automations.proposals>>["open"][number];
type ReplayShown = { wouldRun: number; runs: Array<{ streamId: string; recordId?: string | null; at: number; title: string; path?: Array<{ ref: string; took: "then" | "else" }> }>; skipped: Array<{ reason: string; count: number }>; partial: boolean; through: number | null; since: number; notes: string[] };
const day = (t: number) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** A replay's summary: how often the rule would have run over the last two weeks and on what, what it would have skipped and why. */
function ReplaySummary({ replay, rule, ws }: { replay: ReplayShown; rule: RuleShape; ws: Workspace }) {
  const object = rule.object;
  const skipped = replay.skipped.reduce((n, s) => n + s.count, 0);
  return (
    <div className="space-y-1 border border-border/60 p-2 text-xs" data-testid="automation-replay">
      <p>
        <span className="font-medium">Over the last two weeks ({day(replay.since)} on), it would have run {replay.wouldRun} time{replay.wouldRun === 1 ? "" : "s"}</span>
        {skipped ? `, and skipped ${skipped} change${skipped === 1 ? "" : "s"}` : ""}.
        {replay.partial ? ` Partial: it read the history up to ${replay.through ? when(replay.through) : "the start"} and stopped at its read limit.` : ""}
      </p>
      {replay.runs.length > 0 && (
        <ul className="space-y-0.5">
          {replay.runs.map((r) => (
            <li key={`${r.streamId}-${r.at}`}>
              <span className="text-muted-foreground tabular-nums">{day(r.at)}</span> <Link className="underline" href={recordHref(object, r.recordId ?? r.streamId)}>{r.title || "Untitled"}</Link>
              {r.path?.length ? <span className="text-muted-foreground" data-testid="automation-replay-path"> · {pathText(r.path, rule, ws)}</span> : null}
            </li>
          ))}
          {replay.wouldRun > replay.runs.length && <li className="text-muted-foreground">and {replay.wouldRun - replay.runs.length} more</li>}
        </ul>
      )}
      {replay.skipped.length > 0 && <ul className="text-muted-foreground">{replay.skipped.map((s) => <li key={s.reason}>Skipped {s.count}: {s.reason}</li>)}</ul>}
      {replay.notes.map((n) => <p key={n} className="text-muted-foreground">{n}</p>)}
    </div>
  );
}

/** Replay a proposal or a rule over the last two weeks, on request: a proposal keeps the result for its approver. */
function Replay({ args, rule, ws, stored, label }: { args: { versionId: Id<"automationVersions"> | Id<"configEntries"> } | { ruleId: Id<"automationRules"> }; rule: RuleShape; ws: Workspace; stored?: ReplayShown | null; label: string }) {
  const replay = useAction(api.automations.replay);
  const [result, setResult] = useState<ReplayShown | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = result ?? stored ?? null;
  async function go() {
    setBusy(true);
    try {
      const out = await replay(args);
      if ("wouldRun" in out) setResult(out);
      else void toast.message("This rule acts on what matches when it runs: use the dry run instead.");
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-1">
      {shown ? <ReplaySummary replay={shown} rule={rule} ws={ws} /> : null}
      <button type="button" className={btn} disabled={busy} onClick={() => void go()}>{busy ? "Replaying…" : shown ? "Replay again" : label}</button>
    </div>
  );
}

const PART_LABELS: Record<string, string> = { name: "Name", object: "Object", trigger: "When", condition: "Only if", action: "Then" };

/** What a proposal changes against the version in force, part by part, in the sentence's words. */
function Changes({ row, ws }: { row: ProposalRow; ws: Workspace }) {
  const changes = ruleChanges(row.current, row.spec, namesFor(ws, row.spec.object));
  if (!changes.length) return <p className="text-xs text-muted-foreground">No change from the version in force.</p>;
  return (
    <ul className="space-y-1 text-xs" data-testid="automation-changes">
      {changes.map((c, i) => (
        <li key={i} className="grid gap-x-2 sm:grid-cols-[5rem_1fr]">
          <span className="text-muted-foreground">{PART_LABELS[c.part]}</span>
          <span>
            {c.before !== undefined && <del className="text-destructive">{c.before}</del>}
            {c.before !== undefined && c.after !== undefined && <span className="text-muted-foreground"> → </span>}
            {c.after !== undefined && <ins className="text-primary no-underline">{c.after}</ins>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Open drafts: each in a sentence, what it changes, who wrote it and why. Publishing makes the publisher the member the rule acts as. */
function Drafts({ ws }: { ws: Workspace }) {
  const data = useQuery(api.automations.proposals);
  const approve = useMutation(api.automations.publish);
  const reject = useMutation(api.automations.discard);
  const [rejecting, setRejecting] = useState<Id<"automationVersions"> | Id<"configEntries"> | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data?.open.length) return null;
  async function run(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await fn();
      void toast.success(done);
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3" aria-label="Drafts" data-testid="automation-proposals">
      <h2 className="text-xs font-medium text-muted-foreground">Drafts</h2>
      {rejecting && (
        <ReasonDialog title="Discard this draft?" label="Why discard it? The author sees this." confirmLabel="Discard" destructive
          onSubmit={async (reason) => { await reject({ versionId: rejecting, ...(reason ? { reason } : {}) }); void toast.success("Discarded."); }} onClose={() => setRejecting(null)} />
      )}
      {data.open.map((row) => (
        <article key={row.id} className="space-y-2 border border-warning/40 bg-card p-4" data-testid="automation-proposal">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">{row.spec.name} <span className="text-xs font-normal text-muted-foreground">{!row.current ? "new rule" : row.current.name === row.spec.name ? `version ${row.version}` : `version ${row.version} of ${row.current.name}`}</span></h3>
            <StatusBadge status="pending" label="Draft" />
          </div>
          <div><p className="text-sm">{sentence(row.spec, ws)}</p><Reach object={row.spec.object} ws={ws} /></div>
          <p className="text-xs text-muted-foreground">
            Written by {row.author.name}{row.author.agent && <span title={row.author.agent}>, through {row.agentName ?? "an agent"}</span>}, {when(row.createdAt)}
            {row.note ? <>: “{row.note}”</> : null}
          </p>
          <div className="flex flex-wrap gap-2 empty:hidden">
            {walkSteps(row.spec.actions).map(({ ref, step }) => step.kind === "call_method" && step.maxCredits !== undefined ? (
              <StatusBadge key={ref} status="pending" label={`${ws.objects.find((o) => o.apiName === row.spec.object)?.methods.find((m) => m.name === step.method)?.label ?? step.method} · up to ${step.maxCredits} credits per run`} />
            ) : null)}
          </div>
          {row.approvalNotes.map((note) => <p key={note} className="text-xs text-warning">{note}</p>)}
          {row.current && <Changes row={row} ws={ws} />}
          {row.spec.trigger.kind === "schedule" || isOnDemand(row.spec.trigger)
            ? <DryRun label="Dry run: which records it would act on at its next run" args={{ object: row.spec.object, trigger: row.spec.trigger, conditions: row.spec.conditions }} />
            : <Replay args={{ versionId: row.id }} rule={row.spec} ws={ws} stored={row.replay} label="Replay the last two weeks" />}
          {row.stale && <p className="text-xs text-warning">The rule changed since this was written (version {row.current?.version} is in force). Ask for a fresh draft.</p>}
          <p className="text-xs text-muted-foreground">Publishing it makes you the member this rule acts as, with your access.{row.current ? " A running rule keeps running on the new version from now on, never on what happened before." : " It starts at once."}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || row.stale || row.ruleGone} className="bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-40"
              onClick={() => void run(() => approve({ versionId: row.id }), "Published. The rule acts as you.")}>Publish</button>
            <button type="button" disabled={busy} className={btn} onClick={() => setRejecting(row.id)}>Discard</button>
          </div>
        </article>
      ))}
    </section>
  );
}

function RuleDetail({ rule, ws, onClose }: { rule: Rule; ws: Workspace; onClose: () => void }) {
  const setStatus = useMutation(api.automations.setStatus);
  const runNow = useMutation(api.automations.runIcpNow);
  const remove = useMutation(api.automations.remove);
  const [confirmDialog, ask] = useConfirm();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="max-w-5xl space-y-4" data-testid="automation-detail">
      {confirmDialog}
      <button type="button" className="text-xs text-muted-foreground underline underline-offset-2" onClick={onClose}>All rules</button>
      <section className="space-y-3 border border-border bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="min-w-0 font-medium">{rule.name}</h2>
          <div className="flex shrink-0 flex-wrap gap-2">
            {rule.object === "icp" && <button type="button" className={btn} disabled={busy || rule.status !== "active"} onClick={() => void run(async () => {
              const { count } = await runNow({ ruleId: rule.id });
              void toast.success(count ? `Started ${count} ICP ${count === 1 ? "run" : "runs"}.` : "No active ICPs match this rule.");
            })}>Run now</button>}
            <button type="button" className={btn} onClick={() => setEditing(!editing)}>{editing ? "Close editor" : "Edit"}</button>
            <button type="button" disabled={busy} className={btn} onClick={() => void run(() => setStatus({ id: rule.id, status: rule.status === "active" ? "paused" : "active" }))}>
              {rule.status === "active" ? "Pause" : "Resume"}
            </button>
            <button type="button" disabled={busy} className={btn} onClick={() => void ask({ title: "Delete this rule?", description: "It stops acting at once.", confirmLabel: "Delete rule", destructive: true }).then((ok) => { if (ok) void run(async () => { await remove({ id: rule.id }); onClose(); }); })}>Delete</button>
          </div>
        </div>
        <div><p className="text-sm">{sentence(rule, ws)}</p><Reach object={rule.object} ws={ws} /></div>
        <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">Status</dt><dd>{rule.status === "active" ? "Active" : rule.pausedReason ?? "Paused"}</dd>
          <dt className="text-muted-foreground">Acts as</dt><dd>{rule.actsAs}, with their access as it is when the rule runs</dd>
          <dt className="text-muted-foreground">Version</dt><dd>{rule.version || "Before versions"}{rule.createdBy !== rule.actsAs ? ` · written by ${rule.createdBy}` : ""}</dd>
          <dt className="text-muted-foreground">Last run</dt><dd>{lastRunText(rule)}</dd>
          {rule.nextSlotAt ? <><dt className="text-muted-foreground">Next run</dt><dd>{when(rule.nextSlotAt)}</dd></> : null}
          {rule.lastSlot ? <><dt className="text-muted-foreground">Last slot</dt><dd>{when(rule.lastSlot.at)}: {rule.lastSlot.runs} {rule.object === "icp" ? "ICP" : "record"}{rule.lastSlot.runs === 1 ? "" : "s"}{rule.lastSlot.done ? "" : ", in progress"}{rule.lastSlot.note ? ` (${rule.lastSlot.note})` : ""}</dd></> : null}
          {rule.recipe ? <><dt className="text-muted-foreground">From</dt><dd>Customization {rule.recipe.id} v{rule.recipe.version}</dd></> : null}
        </dl>
        <FlowCanvas scenario={{ id: `automation-${rule.id}`, title: rule.name, nodes: ruleNodes(rule, ws) }} height={220} />
        {rule.webhook && <WebhookSecret ruleId={rule.id} url={rule.webhook.url} hasSecret={rule.webhook.hasSecret} match={rule.trigger.kind === "webhook" ? rule.trigger.match : "id"} />}
        {rule.trigger.kind === "schedule" || isOnDemand(rule.trigger)
          ? <DryRun label="Dry run" args={{ object: rule.object, trigger: rule.trigger, conditions: rule.conditions }} />
          : <Replay args={{ ruleId: rule.id }} rule={rule} ws={ws} label="Replay the last two weeks" />}
      </section>
      {editing && <Builder ws={ws} initial={rule} onDone={() => setEditing(false)} />}
      <RuleHistory ruleId={rule.id} ws={ws} />
      <section className="border border-border bg-card p-4">
        <h2 className="text-xs font-medium text-muted-foreground">Runs</h2>
        <Runs ruleId={rule.id} ws={ws} object={rule.object} />
      </section>
    </div>
  );
}

/** How a run's start reads when no field change says it. */
const EVENTS: Record<string, string> = { created: "Created", deleted: "Deleted", manual: "Run on request", webhook: "Webhook" };

/**
 * A webhook rule's URL and signing secret. The secret shows once, when it is made; making a new one replaces it at
 * once. Signed as event agents' webhooks are.
 */
function WebhookSecret({ ruleId, url, hasSecret, match }: { ruleId: Id<"automationRules">; url: string; hasSecret: boolean; match: string }) {
  const rotate = useAction(api.automations.rotateWebhookSecret);
  const [confirmDialog, ask] = useConfirm();
  const [shown, setShown] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function make() {
    if (hasSecret && !(await ask({ title: "Make a new secret?", description: "The old one stops working at once.", confirmLabel: "New secret", destructive: true }))) return;
    setBusy(true);
    try {
      setShown((await rotate({ ruleId })).secret);
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-1 border border-border/60 p-2 text-xs" data-testid="automation-webhook">
      {confirmDialog}
      <p>POST a JSON body naming the record, <code className="font-mono">{`{"${match}": "…"}`}</code>, to <code className="break-all font-mono">{url}</code></p>
      <p className="text-muted-foreground">Sign it: <code className="font-mono">x-canon-timestamp</code> is the Unix time in seconds (within five minutes), and <code className="font-mono">x-canon-signature</code> is <code className="font-mono">v1=</code> and the hex HMAC-SHA256 of <code className="font-mono">{"<timestamp>.<body>"}</code> under the secret. A body with the same <code className="font-mono">id</code>, or the same bytes, starts one run.</p>
      {shown
        ? <p data-testid="automation-webhook-secret">Secret, shown this once: <code className="break-all font-mono">{shown}</code></p>
        : <p className="text-muted-foreground">{hasSecret ? "It has a secret. Canon keeps it encrypted and never shows it again." : "No secret yet, so it takes no request."}</p>}
      <button type="button" className={btn} disabled={busy} onClick={() => void make()}>{hasSecret || shown ? "Make a new secret" : "Make the signing secret"}</button>
    </div>
  );
}

function Runs({ ruleId, ws, object }: { ruleId: Id<"automationRules">; ws: Workspace; object: string }) {
  const rows = useQuery(api.automations.runs, { ruleId });
  const retry = useMutation(api.automations.retryRun);
  const o = ws.objects.find((x) => x.apiName === object);
  const label = (field: string | undefined, value: unknown) => {
    const f = o?.fields.find((x) => x.apiName === field);
    return relativeDateText(value) ?? (typeof value === "boolean" ? (value ? "Yes" : "No") : f?.options?.find((x) => x.value === value)?.label ?? String(value ?? "empty"));
  };
  if (rows === undefined) return <LoadingRows count={1} height="h-8" />;
  if (!rows.length) return <p className="mt-2 text-xs text-muted-foreground">No runs yet.{object !== "icp" && " A run appears when a record changes the way the trigger says."}</p>;
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full min-w-[640px] text-xs" data-testid="automation-runs">
        <thead className="text-left text-muted-foreground">
          <tr><th className="py-1 pr-3">When</th><th className="pr-3">{object === "icp" ? "ICP" : "Record"}</th><th className="pr-3">Trigger</th><th className="pr-3">Conditions</th><th className="pr-3">Actions</th><th>Status</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-border/60 align-top">
              <td className="py-1 pr-3 whitespace-nowrap">{when(r.createdAt)}</td>
              <td className="pr-3">
                {r.icpKey ? <Link className="underline" href={icpHref(r.icpKey)}>{r.title}</Link>
                  : r.title && r.streamId ? <Link className="underline" href={recordHref(r.object, r.recordId ?? r.streamId)}>{r.title}</Link>
                  : "Hidden record"}
              </td>
              <td className="pr-3">{r.change ? `${o?.fields.find((x) => x.apiName === r.change?.field)?.label ?? r.change.field}: ${label(r.change.field, r.change.from)} → ${label(r.change.field, r.change.to)}` : r.event === "schedule" && r.triggeredAt ? `Schedule, ${when(r.triggeredAt)}` : EVENTS[r.event] ?? r.event}{r.depth ? ` (from a rule, depth ${r.depth})` : ""}</td>
              <td className="pr-3">{r.matched ? "Met" : r.reason ?? "Not met"}</td>
              <td className="pr-3">
                {r.steps.map((s, i) => (
                  // A step in an If's branch sits under it: its ref has a branch for each If it is in.
                  <div key={i} style={{ paddingLeft: `${((s.ref ?? "").split(".").length - 1) * 6}px` }} data-testid={s.kind === "if" ? "automation-run-if" : undefined}>
                    {r.icpKey && s.kind === "call_method" ? "Import people" : ACTION_TITLES[s.kind as Action["kind"]] ?? s.kind}{s.branch ? `, ${s.branch === "then" ? "then" : "otherwise"}` : ""}: {s.status}{s.detail ? ` (${s.detail})` : ""}
                    {s.importJobId && <> · <Link className="underline" href={`/dashboard/imports/${s.importJobId}`}>Open import</Link></>}
                    {s.streamId ? <> · <Link className="underline" href={recordHref("task", s.streamId)}>open</Link></> : null}
                  </div>
                ))}
              </td>
              <td>
                {r.status}
                {r.status === "waiting" && r.resumeAt ? <span className="text-muted-foreground"> until {when(r.resumeAt)}</span> : null}
                {r.status === "done" && r.triggeredAt && r.finishedAt ? <span className="text-muted-foreground" data-delay-ms={r.finishedAt - r.triggeredAt}> in {((r.finishedAt - r.triggeredAt) / 1000).toFixed(1)} s</span> : null}
                {r.status === "failed" && (r.object === "icp" || !r.steps.some((s) => s.status === "failed" && s.actionClaimedAt !== undefined)) && (
                  <button type="button" className={`${btn} ml-2`} onClick={() => void retry({ runId: r.id }).catch((e: unknown) => toast.error(getErrorMessage(e)))}>Retry</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ValueInput({ field, value, onChange, label }: { field: FieldInfo | undefined; value: string; onChange: (v: string) => void; label: string }) {
  if (field?.options) {
    return (
      <SelectField aria-label={label} value={value} onValueChange={onChange}
        options={[{ value: "", label: "Choose…" }, ...field.options.map((o) => ({ value: o.value, label: o.label }))]} />
    );
  }
  if (field?.type === "checkbox") {
    return (
      <SelectField aria-label={label} value={value} onValueChange={onChange}
        options={[{ value: "", label: "Choose…" }, { value: "true", label: "Yes" }, { value: "false", label: "No" }]} />
    );
  }
  if (field?.type === "date" || field?.type === "datetime") {
    return <DateValueInput key={field.apiName} field={field} value={value} onChange={onChange} label={label} />;
  }
  return <input aria-label={label} className={`${input} min-w-0`} value={value} onChange={(e) => onChange(e.target.value)} placeholder="Value" />;
}

function DateValueInput({ field, value, onChange, label }: { field: FieldInfo; value: string; onChange: (v: string) => void; label: string }) {
  const { kind, days } = dateValueControl(value);
  const [draft, setDraft] = useState<{ source: string; text: string } | null>(null);
  return (
    <span className="flex flex-wrap items-center gap-1">
      <SelectField aria-label={`${label} kind`} value={kind} onValueChange={(v) => {
        setDraft(null);
        onChange(dateControlValue(v as DateValueKind, String(days)) ?? value);
      }} options={[
        { value: "date", label: "a date" }, { value: "today", label: "today" },
        { value: "future", label: "days from today" }, { value: "past", label: "days ago" },
      ]} />
      {(kind === "future" || kind === "past") && (
        <input aria-label={`${label} days`} type="number" min={1} max={3650} step={1} className={`${input} w-24`}
          value={draft?.source === value ? draft.text : days} onChange={(e) => {
            const raw = e.target.value;
            const next = dateControlValue(kind, raw);
            setDraft({ source: next ?? value, text: raw });
            if (next !== null) onChange(next);
          }} onBlur={() => setDraft(null)} />
      )}
      {kind === "date" && (
        <input aria-label={label} className={input} value={value} onChange={(e) => onChange(e.target.value)} placeholder={field.type === "date" ? "YYYY-MM-DD" : "Value"} />
      )}
    </span>
  );
}

function OwnerPicker({ owner, onChange, ws, allowRecordOwner, companyOwner }: { owner: Owner; onChange: (o: Owner) => void; ws: Workspace; allowRecordOwner: boolean; companyOwner: boolean }) {
  const first = ws.members[0]?.id;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <SelectField aria-label="Owner kind" value={owner.kind} onValueChange={(v) => {
        const k = v as Owner["kind"];
        if (k === "member" && first) onChange({ kind: "member", userId: first });
        if (k === "record_owner") onChange({ kind: "record_owner" });
        if (k === "company_owner") onChange({ kind: "company_owner" });
        if (k === "round_robin") onChange({ kind: "round_robin", userIds: [] });
        if (k === "team" && ws.teams[0]) onChange({ kind: "team", teamId: ws.teams[0].id });
        if (k === "routing_rule" && ws.routingRules[0]) onChange({ kind: "routing_rule", routingRuleId: ws.routingRules[0].id });
      }}
        options={[
          ...(allowRecordOwner ? [{ value: "record_owner", label: "The record’s owner" }] : []),
          ...(companyOwner ? [{ value: "company_owner", label: "The company’s owner" }] : []),
          { value: "member", label: "A member" },
          { value: "round_robin", label: "Round robin over members" },
          ...(ws.teams.length > 0 ? [{ value: "team", label: "Round robin over a team" }] : []),
          ...(ws.routingRules.length > 0 ? [{ value: "routing_rule", label: "A saved routing rule" }] : []),
        ]} />
      {owner.kind === "member" && (
        <SelectField aria-label="Member" value={owner.userId} onValueChange={(v) => onChange({ kind: "member", userId: v as Id<"users"> })}
          options={ws.members.map((m) => ({ value: m.id, label: m.name }))} />
      )}
      {owner.kind === "round_robin" && ws.members.map((m) => (
        <label key={m.id} className="flex items-center gap-1 text-xs">
          <input type="checkbox" checked={owner.userIds.includes(m.id)} onChange={() => onChange({ kind: "round_robin", userIds: owner.userIds.includes(m.id) ? owner.userIds.filter((x) => x !== m.id) : [...owner.userIds, m.id] })} />
          {m.name}
        </label>
      ))}
      {owner.kind === "team" && (
        <SelectField aria-label="Team" value={owner.teamId} onValueChange={(v) => onChange({ kind: "team", teamId: v as Id<"teamGroups"> })}
          options={ws.teams.map((t) => ({ value: t.id, label: `${t.name} (${t.size})` }))} />
      )}
      {owner.kind === "routing_rule" && (
        <SelectField aria-label="Routing rule" value={owner.routingRuleId} onValueChange={(v) => onChange({ kind: "routing_rule", routingRuleId: v as Id<"routingRules"> })}
          options={ws.routingRules.map((r) => ({ value: r.id, label: `${r.name} (${r.size})${r.isActive ? "" : ", off"}` }))} />
      )}
    </span>
  );
}

/** The steps without an If's condition rows that name no field yet: the form adds one, which the sentence and the save leave out. */
const withoutBlankConditions = (steps: readonly RuleStep[]): RuleStep[] => steps.map((s) => (s.kind !== "if" ? s : {
  ...s, conditions: s.conditions.filter((c) => c.field), then: withoutBlankConditions(s.then), ...(s.else ? { else: withoutBlankConditions(s.else) } : {}),
}));

/** An If's conditions: the record's own fields, and each related record's (by lookup), as the If reads them. Values are stored as the field stores them. */
function IfConditions({ conditions, onChange, o }: { conditions: readonly Condition[]; onChange: (c: Condition[]) => void; o: ObjectInfo | undefined }) {
  const options = [
    { value: "", label: "Field…" },
    ...(o?.fields ?? []).map((f) => ({ value: f.apiName, label: f.label })),
    ...(o?.relations ?? []).flatMap((r) => r.fields.map((f) => ({ value: `${r.via}.${f.apiName}`, label: `${r.label}: ${f.label}` }))),
  ];
  const set = (i: number, c: Condition) => onChange(conditions.map((x, j) => (j === i ? c : x)));
  return (
    <div className="space-y-1">
      {conditions.map((c, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <SelectField aria-label="If field" value={c.field} onValueChange={(v) => set(i, { field: v, op: c.op })} options={options} />
          <SelectField aria-label="If operator" value={c.op} onValueChange={(v) => set(i, { field: c.field, op: v, ...(v === "empty" || v === "notEmpty" ? {} : { value: c.value }) })}
            options={[...OPS, ...(OPS.some(([k]) => k === c.op) ? [] : [[c.op, c.op] as [string, string]])].map(([k, label]) => ({ value: k, label }))} />
          {c.op !== "empty" && c.op !== "notEmpty" && (Array.isArray(c.value)
            ? <button type="button" className={btn} aria-label="If value" onClick={() => set(i, { field: c.field, op: c.op })}>{c.value.length} values (replace)</button>
            : <ValueInput label="If value" field={fieldIn(o, c.field)} value={formText(c.value, fieldIn(o, c.field))} onChange={(raw) => set(i, { ...c, value: parseValue(fieldIn(o, c.field), raw) })} />)}
          <button type="button" className={btn} onClick={() => onChange(conditions.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <button type="button" className={btn} onClick={() => onChange([...conditions, { field: "", op: "eq", value: null }])}>Add condition</button>
    </div>
  );
}

function CreateRecordEditor({ step, ws, onChange }: {
  step: Extract<RuleStep, { kind: "create_record" }>;
  ws: Workspace;
  onChange: (step: Extract<RuleStep, { kind: "create_record" }>) => void;
}) {
  const choices = ws.objects.filter((o) => o.canCreate).map((o) => ({ value: o.apiName, label: o.label }));
  const fields = ws.objects.find((o) => o.apiName === step.object)?.createFields ?? [];
  const unused = fields.filter((f) => !Object.hasOwn(step.values, f.apiName));
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2">
        Create
        <SelectField aria-label="Object to create" value={step.object} onValueChange={(object) => onChange({ ...step, object, values: {} })}
          options={choices.some((o) => o.value === step.object) ? choices : [...choices, { value: step.object, label: step.object }]} />
      </label>
      {Object.entries(step.values).map(([name, value]) => {
        const field = fields.find((f) => f.apiName === name);
        const label = `${field?.label ?? name}${field?.required ? " (required)" : ""}`;
        return (
          <div key={name} className="flex flex-wrap items-center gap-2">
            <span>{label}</span>
            <ValueInput label={label} field={field} value={formText(value, field)}
              onChange={(raw) => onChange({ ...step, values: { ...step.values, [name]: field?.type === "datetime" && raw && !/^\d+$/.test(raw) ? raw : parseValue(field, raw) } })} />
            <button type="button" className={btn} onClick={() => onChange({ ...step, values: Object.fromEntries(Object.entries(step.values).filter(([key]) => key !== name)) })}>Remove field</button>
          </div>
        );
      })}
      {unused.length > 0 && <SelectField aria-label="Add a field to the new record" value=""
        onValueChange={(name) => { if (name) onChange({ ...step, values: { ...step.values, [name]: null } }); }}
        options={[{ value: "", label: "Add a field…" }, ...unused.map((f) => ({ value: f.apiName, label: f.required ? `${f.label} (required)` : f.label }))]} />}
    </div>
  );
}

type MethodStep = Extract<RuleStep, { kind: "call_method" }>;

function MethodArgs({ args, onChange }: { args: MethodStep["args"]; onChange: (args: NonNullable<MethodStep["args"]>) => void }) {
  const [draft, setDraft] = useState<{ args: MethodStep["args"]; text: string; error: string }>();
  const current = draft?.args === args ? draft : undefined;
  return (
    <label className="block">
      Arguments (JSON)
      <textarea className={`${input} block w-full font-mono`} value={current?.text ?? JSON.stringify(args ?? {}, (_key, value) => typeof value === "bigint" ? String(value) : value, 2)}
        ref={(el) => { el?.setCustomValidity(current?.error ?? ""); }}
        onChange={(e) => {
          const text = e.target.value;
          try {
            const parsed: unknown = JSON.parse(text);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
            const next = parsed as NonNullable<MethodStep["args"]>;
            setDraft({ args: next, text, error: "" });
            onChange(next);
          } catch {
            setDraft({ args, text, error: "Arguments must be a JSON object." });
          }
        }} />
      {current?.error && <span className="text-destructive">{current.error}</span>}
    </label>
  );
}

function ObjectMethodStep({ step, methods, onChange }: { step: MethodStep; methods: ObjectInfo["methods"]; onChange: (step: MethodStep) => void }) {
  const method = methods.find((m) => m.name === step.method);
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2">
        Run
        <SelectField aria-label="Object method" value={step.method} onValueChange={(name) => onChange({ kind: "call_method", method: name, args: {} })}
          options={[...methods.map((m) => ({ value: m.name, label: m.label })), ...(method ? [] : [{ value: step.method, label: step.method }])]} />
      </label>
      {method?.cost && <p className="text-xs text-muted-foreground">{method.cost}</p>}
      {method?.requiresCreditCap && (
        <label className="flex items-center gap-2">
          Max credits per run
          <input type="number" min={1} max={500} step={1} required className={input} value={step.maxCredits ?? ""}
            onChange={(e) => {
              const next = { ...step };
              if (e.target.value === "") delete next.maxCredits;
              else next.maxCredits = e.target.valueAsNumber;
              onChange(next);
            }} />
        </label>
      )}
      <MethodArgs key={step.method} args={step.args} onChange={(args) => onChange({ ...step, args })} />
    </div>
  );
}

function ImportPeopleStep({ step, ws, icpKeys, onChange }: { step: MethodStep; ws: Workspace; icpKeys: readonly string[]; onChange: (step: MethodStep) => void }) {
  const raw = step.args ?? {};
  const includeBuyer = raw.includeBuyer !== false;
  const review = raw.review === "add" ? "add" : "hold";
  const personas = Array.isArray(raw.personas) ? raw.personas.filter((id): id is string => typeof id === "string") : [];
  const options = ws.personas.filter((p) => icpKeys.includes(p.icp) || personas.includes(p.key));
  const missing = personas.filter((id) => !options.some((p) => p.key === id));
  const change = (patch: { includeBuyer?: boolean; review?: "hold" | "add"; personas?: string[] }) =>
    onChange({ ...step, args: { includeBuyer, review, personas, ...patch } });
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-medium">Import people</legend>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={includeBuyer} onChange={(e) => change({ includeBuyer: e.target.checked })} /> Include the ICP’s buyer
      </label>
      {(options.length > 0 || missing.length > 0) && (
        <fieldset className="space-y-1">
          <legend className="text-xs text-muted-foreground">Personas</legend>
          {[...options.map((p) => ({ key: p.key, label: `${ws.icps.find((i) => i.key === p.icp)?.name ?? p.icp} · ${p.name}` })),
            ...missing.map((key) => ({ key, label: `Deleted persona (${key})` }))].map(({ key, label }) => (
            <label key={key} className="flex items-center gap-2">
              <input type="checkbox" checked={personas.includes(key)} onChange={(e) => change({ personas: e.target.checked ? [...personas, key] : personas.filter((id) => id !== key) })} />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      {!includeBuyer && personas.length === 0 && <p className="text-xs text-muted-foreground">Include the buyer or choose at least one persona.</p>}
      <SelectField aria-label="Review mode" value={review} onValueChange={(value) => change({ review: value === "add" ? "add" : "hold" })}
        options={[{ value: "hold", label: "Hold for review" }, { value: "add", label: "Add directly" }]} />
    </fieldset>
  );
}

/** A rule's steps in order, each editable; an If holds two more lists, Then and Otherwise, down to IF_DEPTH Ifs. */
function StepList({ steps, onChange, ws, o, depth, icpKeys }: { steps: readonly RuleStep[]; onChange: (s: RuleStep[]) => void; ws: Workspace; o: ObjectInfo | undefined; depth: number; icpKeys?: readonly string[] }) {
  const icp = icpKeys !== undefined;
  const fieldOf = (apiName: string) => o?.fields.find((f) => f.apiName === apiName);
  const editable = (o?.fields ?? []).filter((f) => f.apiName !== "ownerId" && f.type !== "formula");
  const createTarget = ws.objects.find((x) => x.canCreate)?.apiName;
  const methods = o?.methods ?? [];
  const dates = (o?.fields ?? []).filter((f) => f.type === "date" || f.type === "datetime");
  const set = (i: number, a: RuleStep) => onChange(steps.map((x, j) => (j === i ? a : x)));
  // A rule doesn't change a company or a person (lib/automations.ts actionProblem).
  const writes = !icp && !isRegisterAutomationObject(o?.apiName ?? "");
  return (
    <div className="space-y-2">
      {steps.map((a, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 border-l-2 border-border pl-2" data-testid={a.kind === "if" ? "automation-if" : undefined}>
          <span className="text-xs text-muted-foreground">{i + 1}.</span>
          {a.kind === "set_field" && (
            <>
              <span>Set</span>
              <SelectField aria-label="Field to set" value={a.field} onValueChange={(v) => set(i, { ...a, field: v, value: null })}
                options={[{ value: "", label: "Field…" }, ...editable.map((f) => ({ value: f.apiName, label: f.label }))]} />
              <span>to</span>
              <ValueInput label="Value to set" field={fieldOf(a.field)} value={formText(a.value, fieldOf(a.field))} onChange={(raw) => set(i, { ...a, value: parseValue(fieldOf(a.field), raw) })} />
            </>
          )}
          {a.kind === "create_record" && <CreateRecordEditor step={a} ws={ws} onChange={(next) => set(i, next)} />}
          {a.kind === "call_method" && (icp
            ? <ImportPeopleStep step={a} ws={ws} icpKeys={icpKeys} onChange={(next) => set(i, next)} />
            : <ObjectMethodStep step={a} methods={methods} onChange={(next) => set(i, next)} />)}
          {a.kind === "create_task" && (
            <>
              <span>Create a task</span>
              <input aria-label="Task subject" className={`${input} min-w-0`} value={a.subject} onChange={(e) => set(i, { ...a, subject: e.target.value })} placeholder="Follow up on {record}" />
              <span>due in</span>
              <input aria-label="Due in days" type="number" min={0} max={365} className={`${input} w-16`} value={a.dueInDays} onChange={(e) => set(i, { ...a, dueInDays: Number(e.target.value) })} />
              <span>days for</span>
              <OwnerPicker ws={ws} allowRecordOwner companyOwner={!!o?.companyOwner && o.apiName !== "account"} owner={a.owner} onChange={(owner) => set(i, { ...a, owner })} />
            </>
          )}
          {a.kind === "assign_owner" && (
            <>
              <span>Assign the owner:</span>
              <OwnerPicker ws={ws} allowRecordOwner={false} companyOwner={!!o?.companyOwner} owner={a.owner} onChange={(owner) => set(i, { ...a, owner })} />
            </>
          )}
          {a.kind === "wait" && (
            <>
              <span>Wait</span>
              <SelectField aria-label="Wait for" value={a.until !== undefined ? "until" : "days"}
                onValueChange={(v) => set(i, v === "until" ? { kind: "wait", until: dates[0]?.apiName ?? "" } : { kind: "wait", days: 2 })}
                options={[{ value: "days", label: "a number of days" }, ...(dates.length ? [{ value: "until", label: "until a date on the record" }] : [])]} />
              {a.until !== undefined
                ? <SelectField aria-label="Wait until" value={a.until} onValueChange={(v) => set(i, { kind: "wait", until: v })} options={dates.map((f) => ({ value: f.apiName, label: f.label }))} />
                : <input aria-label="Days to wait" type="number" min={1} max={365} className={`${input} w-16`} value={a.days ?? 1} onChange={(e) => set(i, { kind: "wait", days: Number(e.target.value) })} />}
            </>
          )}
          {a.kind === "notify_slack" && (
            <>
              <span>Post to Slack</span>
              <SelectField aria-label="Slack channel" value={a.channel} onValueChange={(v) => set(i, { ...a, channel: v })}
                options={[{ value: "", label: "Channel…" }, ...ws.slackChannels.map((c) => ({ value: c, label: `#${c}` }))]} />
              <input aria-label="Slack message" className={`${input} min-w-0 flex-1`} value={a.message} onChange={(e) => set(i, { ...a, message: e.target.value })} placeholder={icp ? "{record} import started" : "{record} moved to {stage}"} />
            </>
          )}
          {a.kind === "notify_email" && (
            <>
              <span>Email</span>
              <SelectField aria-label="Email to" value={a.to.kind === "member" ? a.to.userId : ""} onValueChange={(v) => set(i, { ...a, to: v ? { kind: "member", userId: v as Id<"users"> } : { kind: "record_owner" } })}
                options={[{ value: "", label: icp ? "Choose a member" : "The record’s owner" }, ...ws.members.map((m) => ({ value: m.id, label: m.name }))]} />
              <input aria-label="Email subject" className={`${input} min-w-0`} value={a.subject} onChange={(e) => set(i, { ...a, subject: e.target.value })} placeholder="Subject" />
              <input aria-label="Email message" className={`${input} min-w-0 flex-1`} value={a.message} onChange={(e) => set(i, { ...a, message: e.target.value })} placeholder="{record} needs you" />
            </>
          )}
          {a.kind === "call_webhook" && (
            <>
              <span>Send the record to</span>
              <SelectField aria-label="Webhook" value={a.endpointId ?? ""} onValueChange={(v) => set(i, v ? { kind: "call_webhook", endpointId: v as Id<"recordWebhookEndpoints"> } : { kind: "call_webhook" })}
                options={[{ value: "", label: "Webhook…" }, ...ws.webhooks.map((w) => ({ value: w.id, label: `${w.name}${w.enabled ? "" : " (off)"}` }))]} />
            </>
          )}
          {a.kind === "if" && <IfEditor step={a} onChange={(x) => set(i, x)} ws={ws} o={o} depth={depth} />}
          <button type="button" className={btn} onClick={() => onChange(steps.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        {writes && <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "set_field", field: "", value: null }])}>Set a field</button>}
        {!icp && <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "create_task", subject: "Follow up on {record}", dueInDays: 2, owner: { kind: "record_owner" } }])}>Create a task</button>}
        {!icp && createTarget && <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "create_record", object: o?.canCreate ? o.apiName : createTarget, values: {} }])}>Create a record</button>}
        {icp && !steps.some((a) => a.kind === "call_method") && (
          <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "call_method", method: "importPeople" }])}>Import people</button>
        )}
        {!icp && methods.length > 0 && <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "call_method", method: methods[0].name, args: {} }])}>Run an object method</button>}
        {writes && o?.fields.some((f) => f.apiName === "ownerId") && ws.members.length > 0 && (
          <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "assign_owner", owner: { kind: "round_robin", userIds: [] } }])}>Assign an owner</button>
        )}
        {!icp && <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "wait", days: 2 }])}>Wait</button>}
        {ws.slackChannels.length > 0 && (
          <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "notify_slack", channel: ws.slackChannels[0], message: "{record}" }])}>Post to Slack</button>
        )}
        {(!icp || ws.members.length > 0) && <button type="button" className={btn} onClick={() => onChange([...steps, {
          kind: "notify_email", to: icp ? { kind: "member", userId: ws.members[0].id } : { kind: "record_owner" }, subject: "{record}", message: "",
        }])}>Email a member</button>}
        {!icp && ws.webhooks.length > 0 && (
          <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "call_webhook", endpointId: ws.webhooks[0].id }])}>Call a webhook</button>
        )}
        {!icp && depth < IF_DEPTH && (
          <button type="button" className={btn} onClick={() => onChange([...steps, { kind: "if", conditions: [{ field: "", op: "eq", value: null }], then: [] }])}>If…</button>
        )}
      </div>
    </div>
  );
}

function IfEditor({ step, onChange, ws, o, depth }: { step: IfStep; onChange: (s: IfStep) => void; ws: Workspace; o: ObjectInfo | undefined; depth: number }) {
  return (
    <div className="w-full space-y-2">
      <div className="text-xs text-muted-foreground">If the record, when the run gets here, matches</div>
      <IfConditions conditions={step.conditions} onChange={(conditions) => onChange({ ...step, conditions })} o={o} />
      <div className="text-xs text-muted-foreground">Then</div>
      <StepList steps={step.then} onChange={(then) => onChange({ ...step, then })} ws={ws} o={o} depth={depth + 1} />
      <div className="text-xs text-muted-foreground">Otherwise</div>
      <StepList steps={step.else ?? []} onChange={(next) => {
        const rest: IfStep = { ...step };
        delete rest.else;
        onChange(next.length ? { ...rest, else: next } : rest);
      }} ws={ws} o={o} depth={depth + 1} />
    </div>
  );
}

/** The new rule form, or with `initial` the form for changing that rule. A value list the form cannot show (a trigger's several values, a condition's list) is kept until it is replaced. */
function Builder({ ws, initial, onDone }: { ws: Workspace; initial?: Rule; onDone: () => void }) {
  const propose = useMutation(api.automations.save);
  const t0 = initial?.trigger;
  /** A field of the rule being changed, for reading its stored values into the form. */
  const fieldIn = (apiName: string) => ws.objects.find((x) => x.apiName === initial?.object)?.fields.find((f) => f.apiName === apiName);
  const [name, setName] = useState(initial?.name ?? "");
  const [object, setObject] = useState(initial?.object ?? ws.objects[0]?.apiName ?? "deal");
  const [kind, setKind] = useState<Trigger["kind"]>(t0?.kind ?? "updated");
  const [field, setField] = useState(t0?.kind === "updated" ? t0.field ?? "" : "");
  const triggerField = t0?.kind === "updated" && t0.field ? fieldIn(t0.field) : undefined;
  const [from, setFrom] = useState<string | Scalar[]>(t0?.kind === "updated" && t0.from?.length ? (t0.from.length > 1 ? t0.from : formText(t0.from[0], triggerField)) : "");
  const [to, setTo] = useState<string | Scalar[]>(t0?.kind === "updated" && t0.to?.length ? (t0.to.length > 1 ? t0.to : formText(t0.to[0], triggerField)) : "");
  const [cadence, setCadence] = useState<"daily" | "weekly">(t0?.kind === "schedule" ? t0.cadence : "daily");
  const [match, setMatch] = useState(t0?.kind === "webhook" ? t0.match : "id");
  const [weekday, setWeekday] = useState(t0?.kind === "schedule" ? t0.weekday ?? 1 : 1);
  const [time, setTime] = useState(t0?.kind === "schedule" ? clock(t0.minute) : "09:00");
  // A list value (`in`, `hasAny`, `hasAll`) the form can't show is kept as it is until it is replaced.
  const [conditions, setConditions] = useState<Array<{ field: string; op: string; value: string | Scalar[] }>>(
    initial?.conditions.map((c) => ({ field: c.field, op: c.op, value: Array.isArray(c.value) ? (c.value as Scalar[]) : formText(c.value, fieldIn(c.field)) })) ?? [],
  );
  const [actions, setActions] = useState<Action[]>(initial?.actions ?? []);
  const [busy, setBusy] = useState(false);
  const o = ws.objects.find((x) => x.apiName === object);
  const fieldOf = (apiName: string) => o?.fields.find((f) => f.apiName === apiName);

  const register = isRegisterAutomationObject(object);
  const icp = object === "icp";
  const reset = (next: string) => {
    setObject(next);
    setMatch("id");
    if (next === "icp") {
      setKind("schedule");
      setTime("06:00");
    } else if (isRegisterAutomationObject(next) && (kind === "created" || kind === "schedule")) setKind("updated");
    setField("");
    setFrom("");
    setTo("");
    setConditions([]);
    setActions(next === "icp" ? [{ kind: "call_method", method: "importPeople" }] : []);
  };

  const minute = (() => {
    const [h, m] = time.split(":").map(Number);
    return Number.isInteger(h) && Number.isInteger(m) ? h * 60 + m : -1;
  })();
  const f = fieldOf(field);
  const valueList = (x: string | Scalar[]) => (Array.isArray(x) ? x : x ? [parseValue(f, x)!] : []);
  const trigger: Trigger = kind === "updated"
    ? { kind, ...(field ? { field } : {}), ...(valueList(from).length ? { from: valueList(from) } : {}), ...(valueList(to).length ? { to: valueList(to) } : {}) }
    : kind === "schedule" ? { kind, cadence, minute, ...(cadence === "weekly" ? { weekday } : {}) }
    : kind === "webhook" ? { kind, match }
    : { kind };
  const conditionList: Condition[] = conditions.filter((c) => c.field).map((c) => ({
    field: c.field, op: c.op, ...(c.op === "empty" || c.op === "notEmpty" ? {} : { value: Array.isArray(c.value) ? c.value : parseValue(fieldOf(c.field), c.value) }),
  }));
  const icpKeys = icp ? matchingIcps(ws.icps.map((i) => ({ ...i, active: true })), conditionList).map((i) => i.key) : undefined;
  const validImport = !icp || !actions.some((a) => a.kind === "call_method" && !importPeopleArgs(a.args));
  const draft: RuleShape = { object, trigger, conditions: conditionList, actions: withoutBlankConditions(actions) as Action[] };

  async function save() {
    setBusy(true);
    try {
      // The editor keeps its direct live-save behavior.
      await propose({ live: true, ...(initial ? { ruleId: initial.id } : {}), name, ...draft, conditions: conditionList, actions: draft.actions as Action[] });
      void toast.success(initial || icp ? "Rule saved." : "Rule saved. It acts on changes from now on.");
      onDone();
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  const listInput = (label: string, x: string | Scalar[], set: (v: string) => void) => Array.isArray(x)
    ? <button type="button" className={btn} aria-label={label} onClick={() => set("")}>{x.length} values (replace)</button>
    : <ValueInput label={label} field={fieldOf(field)} value={x} onChange={set} />;

  return (
    <form className="space-y-3 border border-border bg-card p-4" data-testid="automation-builder" onSubmit={(e) => { e.preventDefault(); if (!busy && name.trim() && actions.length && validImport) void save(); }}>
      <h2 className="font-medium">{initial ? `Change ${initial.name}` : "New rule"}</h2>
      <input aria-label="Rule name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Proposal follow-up" className={`${input} w-full`} />

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">When a</span>
        <SelectField aria-label="Object" value={object} onValueChange={reset}
          options={[...ws.objects.map((x) => ({ value: x.apiName, label: x.label })), { value: "icp", label: "ICP" }]} />
        <SelectField aria-label="Trigger" value={kind} onValueChange={(v) => setKind(v as Trigger["kind"])}
          options={[
            // Canon doesn't record a company or a person being added, nor lists them for a schedule (convex/automations.ts checkRule).
            ...(register || icp ? [] : [{ value: "created", label: "is created" }]),
            ...(icp ? [] : [{ value: "updated", label: "has a field change" }, { value: "deleted", label: "is deleted" }]),
            ...(register ? [] : [{ value: "schedule", label: "matches, on a schedule" }]),
            { value: "manual", label: icp ? "runs on request" : "is run by someone, from its page" },
            ...(icp ? [] : [{ value: "webhook", label: "is named by a signed webhook" }]),
          ]} />
        {kind === "webhook" && (
          <>
            <span className="text-muted-foreground">by its</span>
            <SelectField aria-label="Webhook names it by" value={match} onValueChange={setMatch}
              options={(o?.matchable ?? ["id"]).map((m) => ({ value: m, label: m === "id" ? "id" : o?.fields.find((f) => f.apiName === m)?.label ?? m }))} />
          </>
        )}
        {kind === "schedule" && (
          <>
            <SelectField aria-label="Cadence" value={cadence} onValueChange={(v) => setCadence(v as "daily" | "weekly")}
              options={[{ value: "daily", label: "every day" }, { value: "weekly", label: "every week on" }]} />
            {cadence === "weekly" && (
              <SelectField aria-label="Weekday" value={String(weekday)} onValueChange={(v) => setWeekday(Number(v))}
                options={DAYS.map((d, i) => ({ value: String(i), label: d }))} />
            )}
            <span className="text-muted-foreground">at</span>
            <input aria-label="Time" type="time" className={input} value={time} onChange={(e) => setTime(e.target.value)} />
            <span className="text-xs text-muted-foreground">({ws.timezone})</span>
          </>
        )}
        {kind === "updated" && (
          <>
            <SelectField aria-label="Trigger field" value={field} onValueChange={(v) => { setField(v); setFrom(""); setTo(""); }}
              options={[{ value: "", label: "Any field" }, ...(o?.fields ?? []).map((f) => ({ value: f.apiName, label: f.label }))]} />
            {field && (
              <>
                <span className="text-muted-foreground">from</span>
                {listInput("From value", from, setFrom)}
                <span className="text-muted-foreground">to</span>
                {listInput("To value", to, setTo)}
                <span className="text-xs text-muted-foreground">(blank: any)</span>
              </>
            )}
          </>
        )}
      </div>

      {icp ? (
        <div className="space-y-2 text-sm">
          <p className="text-xs text-muted-foreground">Runs on each matching active ICP. With no conditions it runs on every active ICP.</p>
          {conditions.map((c, i) => {
            const ids = Array.isArray(c.value) ? c.value.map(String) : c.value ? [c.value] : [];
            const options = [...ws.icps.map(({ key, name }) => ({ value: key, label: name })),
              ...ids.filter((id) => !ws.icps.some((icp) => icp.key === id)).map((id) => ({ value: id, label: `Deleted ICP (${id})` }))];
            const set = (op: string, value: string | string[]) => setConditions(conditions.map((x, j) => i === j ? { field: "id", op, value } : x));
            return (
              <div key={i} className="flex flex-wrap items-start gap-2">
                <SelectField aria-label="ICP condition operator" value={c.op}
                  options={[{ value: "eq", label: "ICP is" }, { value: "in", label: "ICP is one of" }]}
                  onValueChange={(op) => set(op, op === "eq" ? ids[0] ?? "" : ids)} />
                {c.op === "eq"
                  ? <SelectField aria-label="ICP" value={ids[0] ?? ""} onValueChange={(key) => set("eq", key)} options={[{ value: "", label: "Choose an ICP" }, ...options]} />
                  : <fieldset className="space-y-1">
                    <legend className="sr-only">Matching ICPs</legend>
                    {options.map(({ value, label }) => <label key={value} className="flex items-center gap-2">
                      <input type="checkbox" checked={ids.includes(value)} onChange={(e) => set("in", e.target.checked ? [...ids, value] : ids.filter((id) => id !== value))} />{label}
                    </label>)}
                  </fieldset>}
                <button type="button" className={btn} onClick={() => setConditions(conditions.filter((_, j) => j !== i))}>Remove</button>
              </div>
            );
          })}
          {ws.icps.length > 0 && <button type="button" className={btn} onClick={() => setConditions([...conditions, { field: "id", op: "eq", value: "" }])}>Add ICP condition</button>}
        </div>
      ) : <div className="space-y-2 text-sm">
        <div className="text-xs text-muted-foreground">{kind === "schedule" ? "Each time, for every record that matches (at most 500 a run)" : kind === "manual" || kind === "webhook" ? "Only if the record matches" : "Only if the record (after the change) matches"}</div>
        {conditions.map((c, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <SelectField aria-label="Condition field" value={c.field} onValueChange={(v) => setConditions(conditions.map((x, j) => (j === i ? { ...x, field: v, value: "" } : x)))}
              options={[{ value: "", label: "Field…" }, ...(o?.fields ?? []).map((f) => ({ value: f.apiName, label: f.label }))]} />
            <SelectField aria-label="Condition operator" value={c.op} onValueChange={(v) => setConditions(conditions.map((x, j) => (j === i ? { ...x, op: v } : x)))}
              options={[...OPS, ...(OPS.some(([k]) => k === c.op) ? [] : [[c.op, c.op] as [string, string]])].map(([k, label]) => ({ value: k, label }))} />
            {c.op !== "empty" && c.op !== "notEmpty" && (Array.isArray(c.value)
              ? <button type="button" className={btn} aria-label="Condition value" onClick={() => setConditions(conditions.map((x, j) => (j === i ? { ...x, value: "" } : x)))}>{c.value.length} values (replace)</button>
              : <ValueInput label="Condition value" field={fieldOf(c.field)} value={c.value} onChange={(value) => setConditions(conditions.map((x, j) => (j === i ? { ...x, value } : x)))} />)}
            <button type="button" className={btn} onClick={() => setConditions(conditions.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
        <button type="button" className={btn} onClick={() => setConditions([...conditions, { field: "", op: "eq", value: "" }])}>Add condition</button>
      </div>}

      <div className="space-y-2 text-sm">
        <div className="text-xs text-muted-foreground">Then, in order</div>
        <StepList steps={actions} onChange={(next) => setActions(next as Action[])} ws={ws} o={o} depth={0} icpKeys={icpKeys} />
      </div>

      <div className="border-l-2 border-primary pl-2"><p className="text-sm" data-testid="automation-sentence">{sentence(draft, ws)}</p><Reach object={object} ws={ws} /></div>
      <FlowCanvas scenario={{ id: initial ? `automation-edit-${initial.id}` : "automation-draft", title: name || "New rule", nodes: ruleNodes(draft, ws) }} height={220} />
      <DryRun label={icp ? "Dry run: which ICPs match now" : "Dry run: which records match now"} args={{ object, trigger, conditions: conditionList }} />
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !name.trim() || !actions.length || !validImport} className="bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-40">Save rule</button>
        <button type="button" className={btn} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

function RuleHistory({ ruleId, ws }: { ruleId: Id<"automationRules">; ws: Workspace }) {
  const detail = useQuery(api.automations.get, { id: ruleId });
  const history = usePaginatedQuery(api.automations.historyPage, { id: ruleId }, { initialNumItems: 20 });
  const revert = useMutation(api.automations.revert);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  if (!detail) return null;
  const versions = history.results;
  const before = versions.find(v => String(v.version) === from) ?? versions[1] ?? versions[0];
  const after = versions.find(v => String(v.version) === to) ?? versions[0];
  return <section className="space-y-3 border border-border bg-card p-4" aria-label="History">
    <h2 className="font-medium">History</h2>
    {versions.map(v => <div key={v.id} className="flex flex-wrap items-center gap-2 text-xs">
      <span>Version {v.version} · {v.author.name}{typeof v.via === "object" && <span title={v.via.agent}>, through {v.agentName ?? "an agent"}</span>} · {when(v.createdAt)} · {v.status === "approved" ? "live" : v.status === "proposed" ? "draft" : v.status === "rejected" ? "discarded" : "superseded"}</span>
      <span>{v.note}</span>
      {v.status !== "proposed" && v.version !== detail.version && <button className={btn} disabled={busy} onClick={async () => {
        setBusy(true);
        try { await revert({ id: ruleId, version: v.version, parent: detail.version }); void toast.success("Earlier version restored as a new version."); }
        catch (cause) { void toast.error(getErrorMessage(cause)); } finally { setBusy(false); }
      }}>Revert to version {v.version}</button>}
    </div>)}
    {history.status === "CanLoadMore" && <button className={btn} onClick={() => history.loadMore(20)}>Load older versions</button>}
    {before && after && <>
      <div className="flex gap-2">
        <SelectField aria-label="Compare from version" value={String(before.version)} onValueChange={setFrom} options={versions.map(v => ({ value: String(v.version), label: `Version ${v.version}` }))} />
        <SelectField aria-label="Compare to version" value={String(after.version)} onValueChange={setTo} options={versions.map(v => ({ value: String(v.version), label: `Version ${v.version}` }))} />
      </div>
      <DiffView text={unifiedDiff(JSON.stringify(before.spec, null, 2), JSON.stringify(after.spec, null, 2), { file: "rule.json" })} />
    </>}
    <RuleDrafts ruleId={ruleId} ws={ws} />
  </section>;
}
function RuleDrafts({ ruleId, ws }: { ruleId: Id<"automationRules">; ws: Workspace }) {
  const proposals = useQuery(api.automations.proposals);
  return <>{proposals?.open.filter(p => p.ruleId === ruleId).map(p => <div key={p.id} className="border-t border-border pt-2"><p className="text-xs">Draft version {p.version} · {p.author.name}{typeof p.via === "object" && <span title={p.via.agent}>, through {p.agentName ?? "an agent"}</span>}</p><Changes row={p} ws={ws} /></div>)}</>;
}
