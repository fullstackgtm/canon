/**
 * What Ask Canon tells the model (the rule vocabulary and the workspace), and its stand-in on a local stack, where a
 * local check must never spend the dev user's real ChatGPT plan (lib/recipeAgentStandIn.ts decides when). The
 * stand-in answers as a model would, with a rule document and a summary, and Canon's check then reads it for real.
 * Free of database and Node-only imports.
 */
import { AUTOMATION_DOC } from "../../modules/kernel/automation.ts";

export const STAND_IN_MODEL = "local:stand-in";

/** The rule vocabulary, as the agent tool documents it. */
export const vocabulary = () => `A rule document: ${AUTOMATION_DOC}`;

export type Ws = {
  objects: ReadonlyArray<{
    apiName: string; label: string; pluralLabel: string; fields: readonly WsField[];
    canCreate: boolean; createFields: readonly WsField[];
    methods: ReadonlyArray<{ name: string; label: string; description: string; latency?: "sync" | "job"; cost?: string; requiresCreditCap?: boolean; args?: Record<string, unknown> }>;
  }>;
  members: ReadonlyArray<{ id: string; name: string }>;
  teams: ReadonlyArray<{ id: string; name: string }>;
  routingRules: ReadonlyArray<{ id: string; name: string }>;
  slackChannels: readonly string[];
  webhooks: ReadonlyArray<{ id: string; name: string }>;
  timezone: string;
};

type WsField = { apiName: string; label: string; type: string; lookupTo?: string; required?: boolean; options?: ReadonlyArray<{ value: string; label: string }> };

const fieldText = (f: WsField) => `${f.apiName} ${f.type}${f.required ? " (required)" : ""}${f.lookupTo ? ` to ${f.lookupTo}` : ""}${f.options?.length ? ` [${f.options.map((x) => x.value).join("|")}]` : ""}`;

/** The workspace as the model needs it: each object's fields (with their options' values), and the ids a rule may name. */
export function workspaceText(ws: Ws): string {
  const objects = ws.objects.flatMap((o) => [
    `- ${o.apiName} (${o.label}): ${o.fields.map(fieldText).join(", ")}`,
    ...(o.canCreate ? [`  create_record writable fields: ${o.createFields.map(fieldText).join(", ")}`] : []),
    ...o.methods.map((m) => `  call_method ${m.name}: ${m.description}${m.latency === "job" ? " Runs in the background." : ""}${m.cost ? ` ${m.cost}` : ""}${m.requiresCreditCap ? " Requires maxCredits on the step." : ""} Args: ${JSON.stringify(m.args ?? {})}`),
  ]);
  const ids = (label: string, xs: ReadonlyArray<{ id: string; name: string }>) => (xs.length ? `${label}: ${xs.map((x) => `${x.name} = ${x.id}`).join("; ")}` : `${label}: none`);
  return [
    "Objects and their fields (apiName type [option values]):", ...objects,
    ids("Members", ws.members), ids("Teams", ws.teams), ids("Routing rules", ws.routingRules), ids("Record webhooks", ws.webhooks),
    `Slack channels mapped: ${ws.slackChannels.join(", ") || "none"}`, `Time zone: ${ws.timezone}`,
  ].join("\n");
}

/**
 * A fixed answer: a rule on the object the request names first (its label or plural), else the first object; "changes" or "moves"
 * makes it a field change, else a new record (a change on companies and people, where Canon records no creation);
 * It recognizes a renewal deal or a note request and otherwise creates a follow-up task.
 */
export function standInRule(ws: Ws, request: string): { rule: unknown; summary: string } {
  const text = request.toLowerCase();
  const at = (x: Ws["objects"][number]) => Math.min(...[x.label, x.pluralLabel].map((l) => text.indexOf(l.toLowerCase())).filter((i) => i >= 0), Infinity);
  const o = [...ws.objects].sort((x, y) => at(x) - at(y)).find((x) => at(x) < Infinity) ?? ws.objects[0];
  const party = o.apiName === "account" || o.apiName === "contact";
  const changes = party || /\bchang|\bmove/.test(text);
  const deal = ws.objects.find((x) => x.apiName === "deal");
  const stage = deal?.fields.find((f) => f.apiName === "stage");
  const won = stage?.options?.find((x) => /^closed[ _-]won$/i.test(x.value) || /^closed won$/i.test(x.label));
  const open = stage?.options?.find((x) => !/^closed/i.test(x.label));
  if (deal?.canCreate && won && open && /closed won/.test(text) && /renewal/.test(text)) {
    const predecessor = deal.createFields.find((f) => f.lookupTo === "deal" && /renew/i.test(f.label));
    return {
      rule: {
        name: "Create a renewal deal", object: "deal", trigger: { kind: "updated", field: "stage", to: [won.value] }, conditions: [],
        actions: [{ kind: "create_record", object: "deal", values: { name: "Renewal for {record}", stage: open.value, closeDate: "{today+330}", dealType: "renewal", ...(predecessor ? { [predecessor.apiName]: "{id}" } : {}) } }],
      },
      summary: "Create a renewal deal due in 330 days when a deal moves to Closed Won.",
    };
  }
  const body = request.match(/log (?:an? )?note\s+["“](.+?)["”]/i)?.[1];
  if (body && o.methods.some((m) => m.name === "logActivity")) {
    return {
      rule: {
        name: "Log a note", object: o.apiName, trigger: { kind: changes ? "updated" : "created" }, conditions: [],
        actions: [{ kind: "call_method", method: "logActivity", args: { kind: "note", values: { body } } }],
      },
      summary: `Log a note when a ${o.label.toLowerCase()} ${changes ? "changes" : "is created"}.`,
    };
  }
  return {
    rule: {
      name: `Follow up: ${request.slice(0, 60)}`, object: o.apiName, trigger: changes ? { kind: "updated" } : { kind: "created" }, conditions: [],
      actions: [{ kind: "create_task", subject: "Follow up on {record}", dueInDays: 2, owner: { kind: "record_owner" } }],
    },
    summary: `A follow-up task for the ${o.label.toLowerCase()}'s owner when one ${changes ? "changes" : "is created"}. (Local stand-in model.)`,
  };
}
