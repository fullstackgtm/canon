/**
 * Automation rules: the document a rule is, and the sentence a person reads it as. One trigger, up to ten conditions
 * (the list views' filters) and up to ten ordered actions, where an If step branches on the record (two Ifs deep at
 * most). Canon's executor (convex/automations.ts) runs these;
 * nothing here reads a database. `describe` renders a rule in the words the automations page shows, so an agent can
 * show its user the same sentence before it proposes one.
 */
import { v, type Infer } from "convex/values";
import type { FilterOp } from "./reportLanguage.ts";

/** Rules one workspace keeps, and actions and conditions one rule has. */
export const RULES_MAX = 50;
export const ACTIONS_MAX = 10;
export const CONDITIONS_MAX = 10;
/** Steps one rule has in all: every action, every If and every step in an If's branches. */
export const STEPS_MAX = 25;
/** A rule's write may start another rule's run, down to this depth; an entry written at it starts nothing. */
export const MAX_DEPTH = 3;

/** Registry objects a rule can watch. Companies and people only from their ledger history: see `reachNote`. */
export const AUTOMATION_OBJECTS = ["deal", "lead", "task", "account", "contact"] as const;
export const isAutomationObject = (o: string): boolean => o === "icp" || (AUTOMATION_OBJECTS as readonly string[]).includes(o) || o.startsWith("custom_");

export const CREATE_RECORD_MAX_FIELDS = 30;
export const isCreatableAutomationObject = (object: string) =>
  object === "deal" || object === "lead" || object === "task" || object.startsWith("custom_");

/**
 * Companies and people live in the record service, and reach the ledger only once someone works one in Canon. A rule
 * on them starts on what the ledger records: an edit or a delete in Canon. It has no "is created" or schedule trigger
 * and doesn't change their fields (an edit of one goes through the record service, which a rule's step can't reach).
 */
export const isRegisterAutomationObject = (o: string): o is "account" | "contact" => o === "account" || o === "contact";

/** What a rule on companies or people sees and doesn't, in words, under its sentence; null for every other object. */
export function reachNote(object: string, plural: string): string | null {
  if (!isRegisterAutomationObject(object)) return null;
  return `It starts on a change made in Canon: an edit by a person, the API or an agent, or a delete. ${plural} Canon adds to your market list, and changes a CRM sync or an import brings, never start it.`;
}

/**
 * A condition on a date may compare with `{today}`, the workspace's date when the rule checks it ("close date is
 * less than today"); on a date and time, with now. The list grammar itself has no relative dates.
 */
export const TODAY = "{today}";

/** A relative date's calendar-day offset, or null for a literal value. */
export function todayOffset(value: unknown): number | null {
  if (value === TODAY) return 0;
  if (typeof value !== "string") return null;
  const match = /^\{today([+-])([1-9]\d{0,3})\}$/.exec(value);
  if (!match || Number(match[2]) > 3650) return null;
  return Number(match[2]) * (match[1] === "+" ? 1 : -1);
}

export function relativeDateText(value: unknown): string | null {
  const days = todayOffset(value);
  if (days === null) return null;
  if (days === 0) return "today";
  return `${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} ${days > 0 ? "from today" : "ago"}`;
}

const scalar = v.union(v.string(), v.number(), v.boolean());

export const triggerValidator = v.union(
  v.object({ kind: v.literal("created") }),
  /** A field changed (any field when `field` is absent), optionally from one of `from` and to one of `to`. */
  v.object({ kind: v.literal("updated"), field: v.optional(v.string()), from: v.optional(v.array(scalar)), to: v.optional(v.array(scalar)) }),
  v.object({ kind: v.literal("deleted") }),
  /**
   * Daily, or weekly on `weekday` (0 Sunday to 6 Saturday), at `minute` past local midnight in the workspace's time
   * zone: over the records that match the rule's conditions then.
   */
  v.object({ kind: v.literal("schedule"), cadence: v.union(v.literal("daily"), v.literal("weekly")), minute: v.number(), weekday: v.optional(v.number()) }),
  /** Someone runs it on one record, from its page or an agent's tool: a member who can edit the record. */
  v.object({ kind: v.literal("manual") }),
  /**
   * A signed POST to the rule's own URL names one record: by its id (`match` "id") or by a unique field's value
   * (`match` that field), the body's `match` key holding it.
   */
  v.object({ kind: v.literal("webhook"), match: v.string() }),
);

/** Triggers that start a rule on one record that something names now, so there is no history to replay: a dry run shows what matches. */
export const ON_DEMAND = ["manual", "webhook"] as const;
export const isOnDemand = (t: { kind: string }) => (ON_DEMAND as readonly string[]).includes(t.kind);

export const conditionValidator = v.object({ field: v.string(), op: v.string(), value: v.optional(v.any()) });

/**
 * Who a task or a record is given to: one member; the triggering record's own owner (tasks only); or the next in
 * turn of a member list, a team, or a saved routing rule (whose rotation it advances, so those rules run here).
 * Share stored and input shapes; input IDs are checked before a rule is saved.
 */
function actionValidators(id: typeof v.id) {
  const ownerChoiceValidator = v.union(
    v.object({ kind: v.literal("member"), userId: id("users") }),
    v.object({ kind: v.literal("record_owner") }),
    /** The owner of the record's company: a company's own, else the one its company lookup (a deal's or a task's Account) names, as the rule's member sees it. */
    v.object({ kind: v.literal("company_owner") }),
    v.object({ kind: v.literal("round_robin"), userIds: v.array(id("users")) }),
    v.object({ kind: v.literal("team"), teamId: id("teamGroups") }),
    v.object({ kind: v.literal("routing_rule"), routingRuleId: id("routingRules") }),
  );

  /** Who an email step writes to: a member of the workspace, or the record's owner. Never a contact. */
  const memberChoiceValidator = v.union(v.object({ kind: v.literal("member"), userId: id("users") }), v.object({ kind: v.literal("record_owner") }));

  /** The actions that each do one thing. */
  const LEAVES = [
    v.object({ kind: v.literal("set_field"), field: v.string(), value: v.union(scalar, v.null()) }),
    v.object({ kind: v.literal("create_record"), object: v.string(), values: v.record(v.string(), v.union(scalar, v.null())) }),
    v.object({ kind: v.literal("call_method"), method: v.string(), maxCredits: v.optional(v.number()), args: v.optional(v.record(v.string(), v.any())) }),
    v.object({ kind: v.literal("create_task"), subject: v.string(), dueInDays: v.number(), owner: ownerChoiceValidator }),
    v.object({ kind: v.literal("assign_owner"), owner: ownerChoiceValidator }),
    /**
     * Wait `days` whole days, or until the date in the record's own date field `until` (start of that day in the
     * workspace's time zone; a date and time, that moment), then go on. Exactly one of the two. An empty or past date
     * doesn't wait.
     */
    v.object({ kind: v.literal("wait"), days: v.optional(v.number()), until: v.optional(v.string()) }),
    /**
     * Post `message` to a Slack channel an admin mapped in Settings > Outbound (`channel`, its name there). `{record}` is
     * the record's name and `{<field>}` a field's value, both as the rule's member sees the record.
     */
    v.object({ kind: v.literal("notify_slack"), channel: v.string(), message: v.string() }),
    /** Email a workspace member (one member, or the record's owner), never a contact: `subject` and `message` as above. */
    v.object({ kind: v.literal("notify_email"), to: memberChoiceValidator, subject: v.string(), message: v.string() }),
    /**
     * Send the record, as the rule's member sees it, to a record webhook an admin registered: signed and retried as
     * record webhooks are. An imported rule's step arrives with no endpoint (endpoints never move), until an admin picks one.
     */
    v.object({ kind: v.literal("call_webhook"), endpointId: v.optional(id("recordWebhookEndpoints")) }),
  ] as const;
  const leafActionValidator = v.union(...LEAVES);

  /**
   * An If step: when the record, as it is when the run reaches the step, passes `conditions`, the run goes on into
   * `then`; otherwise into `else`, or past the step when it has none. A condition may name a field of a record the
   * record looks up, as `<lookup>.<field>` (a deal's `companyId.industry`), read as the rule's member sees it. An If
   * holds another If one level down, and that one holds only actions.
   */
  const innerIfValidator = v.object({ kind: v.literal("if"), conditions: v.array(conditionValidator), then: v.array(leafActionValidator), else: v.optional(v.array(leafActionValidator)) });
  const branchStepValidator = v.union(...LEAVES, innerIfValidator);
  const ifStepValidator = v.object({ kind: v.literal("if"), conditions: v.array(conditionValidator), then: v.array(branchStepValidator), else: v.optional(v.array(branchStepValidator)) });

  const actionValidator = v.union(...LEAVES, ifStepValidator);

  return { ownerChoiceValidator, memberChoiceValidator, leafActionValidator, ifStepValidator, actionValidator };
}
export const { ownerChoiceValidator, memberChoiceValidator, leafActionValidator, ifStepValidator, actionValidator } = actionValidators(v.id);
/** Strings let the rule checker report the exact bad ID path instead of a union mismatch. */
export const actionInputValidator = actionValidators((() => v.string()) as unknown as typeof v.id).actionValidator;

/** The two ways out of an If. */
export const BRANCHES = ["then", "else"] as const;
export type Branch = (typeof BRANCHES)[number];
const branchValidator = v.union(v.literal("then"), v.literal("else"));

/** One action's progress in a run. */
export const stepValidator = v.object({
  kind: v.string(),
  status: v.union(v.literal("pending"), v.literal("done"), v.literal("failed"), v.literal("skipped")),
  attempts: v.number(),
  actionClaimedAt: v.optional(v.number()),
  /** What it did ("Task created", "Owner set to Avery") or why it failed. */
  detail: v.optional(v.string()),
  /** The record it made or changed, for the run log's link. */
  streamId: v.optional(v.string()),
  importJobId: v.optional(v.id("backgroundJobs")),
  at: v.optional(v.number()),
  /** Where the step sits in the rule (`stepAt`); absent on a run from before Ifs, where it is the step's position. */
  ref: v.optional(v.string()),
  /** An If's way out: the run's path through the rule is its Ifs' branches, in order. */
  branch: v.optional(branchValidator),
});

export type Trigger = Infer<typeof triggerValidator>;
export type ScheduleTrigger = Extract<Trigger, { kind: "schedule" }>;
export type Condition = Infer<typeof conditionValidator>;
export type OwnerChoice = Infer<typeof ownerChoiceValidator>;
export type AutomationAction = Infer<typeof actionValidator>;
export type LeafAction = Infer<typeof leafActionValidator>;
export type Step = Infer<typeof stepValidator>;

/** Days one Wait step may wait. */
export const WAIT_DAYS_MAX = 365;

/** A step anywhere in a rule: an action, or an If with its branches. */
export type RuleStep = LeafAction | IfStep;
export type IfStep = { kind: "if"; conditions: readonly Condition[]; then: readonly RuleStep[]; else?: readonly RuleStep[] };

/**
 * Where a step sits in a rule, as a ref: "2" is the third action, "2.then.0" the first step of its Then, and
 * "2.else.1.then.0" one If deeper. Null when the ref names no step.
 */
export function stepAt(steps: readonly RuleStep[], ref: string): RuleStep | null {
  const parts = ref.split(".");
  let list: readonly RuleStep[] | undefined = steps;
  let node: RuleStep | null = null;
  for (let i = 0; i < parts.length; i += 2) {
    const n = Number(parts[i]);
    node = list && Number.isInteger(n) ? list[n] ?? null : null;
    if (!node) return null;
    if (i + 1 < parts.length) {
      if (node.kind !== "if") return null;
      list = parts[i + 1] === "then" ? node.then : parts[i + 1] === "else" ? node.else : undefined;
    }
  }
  return node;
}

/** Every step of a rule with its ref and how many Ifs it sits in, each If before its branches. */
export function walkSteps(steps: readonly RuleStep[], prefix = "", depth = 0): Array<{ ref: string; step: RuleStep; depth: number }> {
  return steps.flatMap((step, i) => {
    const ref = `${prefix}${i}`;
    const inner = step.kind === "if" ? BRANCHES.flatMap((b) => walkSteps(step[b] ?? [], `${ref}.${b}.`, depth + 1)) : [];
    return [{ ref, step, depth }, ...inner];
  });
}

/**
 * The lookup and the related record's field a condition names (`companyId.industry`), or null for the record's own
 * field. A custom field's own name has a dot (`custom.priority`), so a name that is one of the record's fields (`own`)
 * is its own; otherwise the lookup is the first dotted prefix that is (`custom.account.custom.tier`).
 */
export function relatedField(field: string, own: (apiName: string) => boolean): { via: string; field: string } | null {
  if (own(field)) return null;
  for (let dot = field.indexOf("."); dot > 0; dot = field.indexOf(".", dot + 1)) {
    if (own(field.slice(0, dot))) return { via: field.slice(0, dot), field: field.slice(dot + 1) };
  }
  return null;
}

/** What a rule is, without its name: the part `describe` reads. */
export type RuleShape = { object: string; trigger: Trigger; conditions: readonly Condition[]; actions: readonly AutomationAction[] };

/** A rule's whole document: what a version stores, what an agent proposes and what an admin approves. */
export const ruleDocValidator = v.object({
  name: v.string(),
  object: v.string(),
  trigger: triggerValidator,
  conditions: v.array(conditionValidator),
  actions: v.array(actionValidator),
});
export type RuleDoc = Infer<typeof ruleDocValidator>;

export type ImportPeopleArgs = { includeBuyer: boolean; personas: string[]; review: "hold" | "add" };

export function importPeopleArgs(args: Record<string, unknown> = {}): ImportPeopleArgs | null {
  const { includeBuyer = true, personas = [], review = "hold" } = args;
  if (Object.keys(args).some((k) => k !== "includeBuyer" && k !== "personas" && k !== "review")) return null;
  if (typeof includeBuyer !== "boolean" || (review !== "hold" && review !== "add")) return null;
  if (!Array.isArray(personas) || personas.length > 75 || !personas.every((id) => typeof id === "string" && id.trim())) return null;
  if (!includeBuyer && !personas.length) return null;
  return { includeBuyer, personas: [...new Set<string>(personas)], review };
}

export function icpConditionsProblem(conditions: readonly Condition[]): string | null {
  if (conditions.length > CONDITIONS_MAX) return `A rule can have at most ${CONDITIONS_MAX} conditions`;
  const key = (x: unknown) => typeof x === "string" && x.trim().length > 0;
  return conditions.every((c) => c.field === "id" && (
    c.op === "eq" && key(c.value) ||
    c.op === "in" && Array.isArray(c.value) && c.value.length > 0 && c.value.length <= 25 && c.value.every(key)
  )) ? null : "ICP conditions must use id eq an ICP key or id in a list of ICP keys";
}

export function matchingIcps<T extends { key: string; active: boolean }>(icps: readonly T[], conditions: readonly Condition[]): T[] {
  if (icpConditionsProblem(conditions)) return [];
  return icps.filter((icp) => icp.active && conditions.every((c) =>
    c.op === "eq" ? c.value === icp.key : Array.isArray(c.value) && c.value.includes(icp.key),
  ));
}


/**
 * What a replay found, as a proposal keeps it: how often the rule would have run over the window (`since` to `at`)
 * and on which records (the first ones, with when), how many changes it would have skipped and why, whether it read
 * the whole window (`partial`, read `through` when not), and what it read as it is now rather than as it was.
 */
export const replaySummaryValidator = v.object({
  at: v.number(),
  by: v.id("users"),
  since: v.number(),
  wouldRun: v.number(),
  /** `path`: the way it would have gone through the rule's Ifs. */
  runs: v.array(v.object({ streamId: v.string(), at: v.number(), title: v.string(), path: v.optional(v.array(v.object({ ref: v.string(), took: branchValidator }))) })),
  skipped: v.array(v.object({ reason: v.string(), count: v.number() })),
  partial: v.boolean(),
  through: v.union(v.number(), v.null()),
  scanned: v.number(),
  notes: v.array(v.string()),
});
export type ReplaySummary = Infer<typeof replaySummaryValidator>;

/**
 * A version's life: `proposed` waits for an admin; `approved` is the one in force; `superseded` was in force before a
 * later approval; `rejected` was turned down, with a reason.
 */
export const VERSION_STATUSES = ["proposed", "approved", "rejected", "superseded"] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];

/**
 * Who wrote a version: the member whose session or token sent it, and the agent client that wrote it when an agent
 * did (an MCP or CLI caller, by its OAuth client). The ledger records the same member as the actor of its writes.
 */
export const versionAuthorValidator = v.object({ userId: v.id("users"), agent: v.optional(v.string()) });
export type VersionAuthor = Infer<typeof versionAuthorValidator>;

/** A rule document in words, for an agent that writes one: the agent tool's (`canon_automations`) and Ask Canon's. */
export const AUTOMATION_DOC = `name, object: icp | deal | lead | task | account | contact | custom_<name> (a rule on companies or people starts only on an edit or a delete made in Canon: no created or schedule trigger, and no set_field or assign_owner; check's note says what it sees), trigger: { kind: created | deleted } | { kind: updated, field?, from?: [value], to?: [value] } | { kind: schedule, cadence: daily | weekly, minute (0 to 1439 past local midnight), weekday? (0 Sunday to 6, weekly) } | { kind: manual } (someone runs it on one record: run_on_record, or the record page) | { kind: webhook, match: id | <a unique field> } (a signed POST to the rule's own URL names one record by that key in its body; a person makes its secret on the Automations page), conditions: [{ field, op: eq | neq | in | contains | startsWith | gt | gte | lt | lte | hasAny | hasAll | empty | notEmpty, value? ("{today}", "{today+N}" or "{today-N}" on a date; N is 1 to 3650 whole days in the workspace timezone) }] (up to 10), actions: [{ kind: set_field, field, value } | { kind: create_task, subject ("{record}" is the record's name), dueInDays (0 to 365), owner } | { kind: create_record, object: deal | lead | task | custom_<name>, values: { <field apiName>: string | number | boolean | null } } (up to ${CREATE_RECORD_MAX_FIELDS} writable fields; a deal needs name, stage and closeDate. Text fields can use {record} and {<field>}; date and datetime fields can use {today}, {today+N}, {today-N} in the workspace timezone; {id} or {self} alone in a lookup points to the triggering record when its object matches) | { kind: call_method, method: <method name on the triggering object>, args?: { <argument name>: value }, maxCredits?: number } (use a listed record write method on the triggering record, with literal arguments. Credit-spending methods require maxCredits, a whole number from 1 to 500 per step per run. Find people uses that cap if args.maxCredits is omitted. Find work email and Find phone number use the person’s primary company unless args.accountId names another company they belong to) | { kind: assign_owner, owner } | { kind: notify_slack, channel (a Slack channel name; may be proposed unmapped, but an admin must map it in Settings > Outbound before approval), message } | { kind: notify_email, to: { kind: member, userId } | { kind: record_owner } (members only, never a contact), subject, message } (in a message, {record} is the record's name and {<field>} a field's value, as the rule's admin sees the record) | { kind: call_webhook, endpointId (a record webhook an admin registered) } | { kind: wait, days (1 to 365) } | { kind: wait, until (a date or date-time field of the record; an empty or past date doesn't wait) } | { kind: if, conditions (1 to 10, as above; a related record's field as <lookup>.<field>, e.g. companyId.industry, read as the rule's member sees it), then: [steps], else?: [steps] } (an if holds one more if, which holds only actions)] (1 to 10 in a row, at most 25 steps in all, in order); owner: { kind: member, userId } | { kind: record_owner } (tasks only) | { kind: company_owner } (the owner of the record's company: a company's own, or the one a deal's or task's Account names, as the rule's admin sees it) | { kind: round_robin, userIds } | { kind: team, teamId } | { kind: routing_rule, routingRuleId }; money in cents. An icp rule runs on active ICPs (no record stream) with a schedule or Run now (manual). Its only conditions are id eq <ICP key> or id in [<ICP keys>] (none means all active ICPs). Its only steps are notify_slack, notify_email to a member, or call_method with method "importPeople" and optional args { includeBuyer: boolean (default true), personas: [<persona node keys>] (default []), review: "hold" | "add" (default "hold") }. Use one importPeople step per rule. It starts a free market fill and takes no credit cap. {record} in a message is the ICP name.`;

// ───────────────────────────── The sentence ─────────────────────────────

type Scalar = string | number | boolean;

/** A field as the sentence names it, with its options' labels. */
export type DescribedField = { apiName: string; label: string; type?: string; options?: ReadonlyArray<{ value: string; label: string }> };

/** Names a sentence uses for what a rule points at. Anything missing reads as its id, or as "a former member". */
export type RuleNames = {
  icps?: ReadonlyArray<{ key: string; name: string }>;
  personas?: ReadonlyArray<{ key: string; name: string }>;
  object?: { label: string; fields: readonly DescribedField[] };
  objects?: ReadonlyArray<{ apiName: string; label: string; fields: readonly DescribedField[] }>;
  methods?: ReadonlyArray<{ name: string; label: string }>;
  members?: ReadonlyArray<{ id: string; name: string }>;
  teams?: ReadonlyArray<{ id: string; name: string }>;
  routingRules?: ReadonlyArray<{ id: string; name: string }>;
  /** Record webhooks an admin registered, by where they send. */
  webhooks?: ReadonlyArray<{ id: string; name: string }>;
  timezone?: string;
  /** The workspace's currency (ISO 4217), for currency fields. */
  currency?: string;
  /** The record each of the object's lookups points at, by the lookup's field: what `<lookup>.<field>` names. */
  related?: Readonly<Record<string, { label: string; fields: readonly DescribedField[] }>>;
};

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
/** "Deal" reads "deal" mid-sentence; a label with capitals inside ("SaaS plan") keeps them. */
const lower = (label: string) => (/^[A-Z][a-z]/.test(label) && label.slice(1) === label.slice(1).toLowerCase() ? label[0].toLowerCase() + label.slice(1) : label);
const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const list = (items: readonly string[], joiner: "and" | "or") =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} ${joiner} ${items[items.length - 1]}`;

/** How each condition operator reads, by the field's kind of value. A new operator fails to compile until it reads. */
const OPS: Record<FilterOp, { plain: string; date?: string; none?: true }> = {
  eq: { plain: "is", date: "is" },
  neq: { plain: "is not", date: "is not" },
  in: { plain: "is one of" },
  contains: { plain: "contains" },
  startsWith: { plain: "starts with" },
  gt: { plain: "is over", date: "is after" },
  gte: { plain: "is at least", date: "is on or after" },
  lt: { plain: "is under", date: "is before" },
  lte: { plain: "is at most", date: "is on or before" },
  hasAny: { plain: "includes any of" },
  hasAll: { plain: "includes all of" },
  empty: { plain: "is empty", none: true },
  notEmpty: { plain: "is not empty", none: true },
};
/** The phrases one rule's sentence is built from, over the names it was given. */
function phrases(rule: RuleShape, names: RuleNames) {
  const label = names.object?.label ?? (rule.object === "icp" ? "ICP" : rule.object);
  const noun = lower(label);
  const own = (apiName: string | undefined) => names.object?.fields.find((f) => f.apiName === apiName);
  // Without the object's fields every name reads as its own.
  const isOwn = (apiName: string) => !names.object || own(apiName) !== undefined;
  const fieldOf = (apiName: string | undefined) => {
    const rel = apiName ? relatedField(apiName, isOwn) : null;
    return rel ? names.related?.[rel.via]?.fields.find((f) => f.apiName === rel.field) : own(apiName);
  };
  const fieldName = (apiName: string) => {
    const rel = relatedField(apiName, isOwn);
    if (!rel) return own(apiName)?.label ?? apiName;
    return `${own(rel.via)?.label ?? names.related?.[rel.via]?.label ?? rel.via}'s ${fieldOf(apiName)?.label ?? rel.field}`;
  };
  const member = (id: string) => names.members?.find((m) => m.id === id)?.name ?? "a former member";
  const fieldValue = (f: DescribedField | undefined, x: unknown): string => {
    const relative = relativeDateText(x);
    if (relative) return relative;
    if (x === null || x === undefined || x === "") return "empty";
    if (typeof x === "boolean") return x ? "Yes" : "No";
    if (Array.isArray(x)) return list(x.map((y) => fieldValue(f, y)), "or");
    if (f?.options) return f.options.find((o) => o.value === x)?.label ?? String(x);
    if (f?.type === "user" && typeof x === "string") return member(x);
    // Money is stored in cents (convex/schema.ts), as a condition on it compares.
    if (typeof x === "number" && f?.type === "currency") {
      const digits = { minimumFractionDigits: x % 100 ? 2 : 0, maximumFractionDigits: 2 };
      try {
        if (names.currency) return new Intl.NumberFormat("en-US", { style: "currency", currency: names.currency, ...digits }).format(x / 100);
      } catch {
        // An unknown currency code reads as a plain amount.
      }
      return (x / 100).toLocaleString("en-US", digits);
    }
    if (typeof x === "number") return x.toLocaleString("en-US");
    return String(x);
  };
  const value = (apiName: string, x: unknown) => fieldValue(fieldOf(apiName), x);
  const values = (apiName: string, xs: readonly Scalar[]) => list(xs.map((x) => value(apiName, x)), "or");
  const isDate = (apiName: string) => ["date", "datetime"].includes(fieldOf(apiName)?.type ?? "");

  const condition = (c: Condition) => {
    if (rule.object === "icp" && c.field === "id") {
      const ids: unknown[] = Array.isArray(c.value) ? c.value : [c.value];
      return list(ids.flatMap((id) => typeof id === "string" && id ? [names.icps?.find((i) => i.key === id)?.name ?? id] : []), "or") || "Choose an ICP";
    }
    const op = OPS[c.op as FilterOp];
    if (!op) return `${fieldName(c.field)} ${c.op} ${value(c.field, c.value)}`;
    const words = (isDate(c.field) ? op.date : undefined) ?? op.plain;
    return op.none ? `${fieldName(c.field)} ${words}` : `${fieldName(c.field)} ${words} ${value(c.field, c.value)}`;
  };

  /** Who an owner choice names, after "for" or "to". A new kind fails to compile until it reads. */
  const OWNERS: { [K in OwnerChoice["kind"]]: (o: Extract<OwnerChoice, { kind: K }>) => string } = {
    member: (o) => member(o.userId),
    record_owner: () => `the ${noun}'s owner`,
    company_owner: () => (rule.object === "account" ? `the ${noun}'s owner` : `the ${noun}'s company owner`),
    round_robin: (o) => (o.userIds.length ? `the next of ${list(o.userIds.map(member), "and")} in turn` : "the next member in turn (nobody picked yet)"),
    team: (o) => `the next member of the ${names.teams?.find((t) => t.id === o.teamId)?.name ?? "deleted"} team`,
    routing_rule: (o) => `whoever the routing rule ${names.routingRules?.find((r) => r.id === o.routingRuleId)?.name ?? "(deleted)"} picks`,
  };
  const owner = (o: OwnerChoice) => (OWNERS[o.kind] as (o: OwnerChoice) => string)(o);

  const conditions = (cs: readonly Condition[]) => cs.map(condition).join(" and ");
  const branch = (steps: readonly RuleStep[]) => (steps.length ? steps.map(action).join(", then ") : "do nothing");

  const importPeople = (raw: Record<string, unknown> | undefined) => {
    const args = importPeopleArgs(raw);
    if (!args) return "import people (choose the buyer or personas)";
    const labels = args.personas.map((key) => names.personas?.find((p) => p.key === key)?.name ?? key);
    const who = labels.length ? ` for ${list([...(args.includeBuyer ? ["the buyer"] : []), ...labels], "and")}` : "";
    return `import people${who}${args.review === "add" ? " and add them directly" : ""}`;
  };

  /** Each step as a clause; an If's in brackets, so a nested one reads unambiguously. A new kind fails to compile until it reads. */
  const ACTIONS: { [K in RuleStep["kind"]]: (a: Extract<RuleStep, { kind: K }>) => string } = {
    set_field: (a) => (a.value === null || a.value === "" ? `clear ${fieldName(a.field)}` : `set ${fieldName(a.field)} to ${value(a.field, a.value)}`),
    create_task: (a) => `create a task "${a.subject}" for ${owner(a.owner)}, due ${a.dueInDays === 0 ? "the same day" : `in ${plural(a.dueInDays, "day")}`}`,
    create_record: (a) => {
      const target = names.objects?.find((o) => o.apiName === a.object);
      const what = lower(a.object === "deal" ? "deal" : target?.label ?? a.object);
      const fields = Object.entries(a.values).map(([key, raw]) => {
        const f = target?.fields.find((field) => field.apiName === key) ?? (a.object === rule.object ? own(key) : undefined);
        const self = f?.type === "lookup" && (raw === "{id}" || raw === "{self}");
        return `${f?.label ?? key} = ${self ? `this ${noun}` : fieldValue(f, raw)}`;
      });
      return `create ${article(what)} ${what}${fields.length ? ` (${fields.join(", ")})` : ""}`;
    },
    call_method: (a) => rule.object === "icp" && a.method === "importPeople" ? importPeople(a.args) : `run "${names.methods?.find((m) => m.name === a.method)?.label ?? a.method}"${a.maxCredits !== undefined ? ` (up to ${a.maxCredits} credits per run)` : ""}${a.args && Object.keys(a.args).length ? ` with ${JSON.stringify(a.args, (_key, value) => typeof value === "bigint" ? String(value) : value)}` : ""}`,
    assign_owner: (a) => `assign it to ${owner(a.owner)}`,
    notify_slack: (a) => `post "${a.message}" to Slack #${a.channel.replace(/^#/, "")}`,
    notify_email: (a) => `email ${owner(a.to)} "${a.subject}"`,
    call_webhook: (a) => `send the ${noun} to ${a.endpointId ? `the webhook ${names.webhooks?.find((w) => w.id === a.endpointId)?.name ?? "(deleted)"}` : "a webhook (none picked yet)"}`,
    wait: (a) => (a.until ? `wait until the ${noun}'s ${fieldName(a.until)}` : `wait ${plural(a.days ?? 0, "day")}`),
    if: (a) => `if ${conditions(a.conditions)} (${branch(a.then)}${a.else?.length ? `; otherwise ${branch(a.else)}` : ""})`,
  };
  function action(a: RuleStep): string {
    return (ACTIONS[a.kind] as (a: RuleStep) => string)(a);
  }

  /** The trigger, as the sentence opens. A new kind fails to compile until it reads. */
  const TRIGGERS: { [K in Trigger["kind"]]: (t: Extract<Trigger, { kind: K }>) => string } = {
    created: () => `When ${article(noun)} ${noun} is created`,
    deleted: () => `When ${article(noun)} ${noun} is deleted`,
    updated: (t) => {
      const what = t.field ? `${article(noun)} ${noun}'s ${fieldName(t.field)} changes` : `any field of ${article(noun)} ${noun} changes`;
      const from = t.field && t.from?.length ? ` from ${values(t.field, t.from)}` : "";
      const to = t.field && t.to?.length ? ` to ${values(t.field, t.to)}` : "";
      return `When ${what}${from}${to}`;
    },
    schedule: (t) => `${t.cadence === "weekly" ? `Every ${DAYS[t.weekday ?? 1] ?? "week"}` : "Every day"} at ${clock(t.minute)}${names.timezone ? ` (${names.timezone})` : ""}, for each ${noun}`,
    manual: () => rule.object === "icp" ? "On request, for each ICP" : `When someone runs it on ${article(noun)} ${noun}`,
    webhook: (t) => `When a signed webhook names ${article(noun)} ${noun} by its ${t.match === "id" ? "id" : fieldName(t.match)}`,
  };
  const trigger = (t: Trigger) => (TRIGGERS[t.kind] as (t: Trigger) => string)(t);

  return { trigger, condition, conditions, action };
}

/**
 * A rule as one sentence: "When a deal's Stage changes to Proposal and Amount is over $50,000: assign it to the
 * next member of the Enterprise team, then create a task "Send the security review" for the deal's owner, due in 2 days."
 */
export function describe(rule: RuleShape, names: RuleNames = {}): string {
  const p = phrases(rule, names);
  const conds = rule.conditions.map(p.condition);
  const joiner = rule.trigger.kind === "schedule" ? " where " : " and ";
  const actions = rule.actions.length ? rule.actions.map(p.action).join(", then ") : "do nothing yet";
  if (rule.object === "icp") return `${p.trigger(rule.trigger)}${conds.length ? `: ${conds.join(" and ")}` : ""}, ${actions}.`;
  return `${p.trigger(rule.trigger)}${conds.length ? `${joiner}${conds.join(" and ")}` : ""}: ${actions}.`;
}

/** An If's conditions in the sentence's words ("Account's Industry is SaaS and Amount is over $50,000"). */
export function describeConditions(object: string, conditions: readonly Condition[], names: RuleNames = {}): string {
  return phrases({ object, trigger: { kind: "created" }, conditions: [], actions: [] }, names).conditions(conditions);
}

/** The parts of the sentence, for a view that lays them out (the canvas): the trigger, each condition, each action. */
export function describeParts(rule: RuleShape, names: RuleNames = {}): { trigger: string; conditions: string[]; actions: string[] } {
  const p = phrases(rule, names);
  return { trigger: p.trigger(rule.trigger), conditions: rule.conditions.map(p.condition), actions: rule.actions.map(p.action) };
}

/** One part of a rule that a new version changes, each side in the sentence's words (absent: the part is new or gone). */
export type RuleChange = { part: "name" | "object" | "trigger" | "condition" | "action"; before?: string; after?: string };

/**
 * What a proposed version changes against the one in force, part by part: the name, the object, the trigger, each
 * condition and each action in order. Unchanged parts are left out, so an approver reads only what moves.
 */
export function ruleChanges(before: RuleDoc | null, after: RuleDoc, names: RuleNames = {}): RuleChange[] {
  const b = before ? describeParts(before, names) : null;
  const a = describeParts(after, names);
  const out: RuleChange[] = [];
  const pair = (part: RuleChange["part"], x: string | undefined, y: string | undefined) => {
    if (x !== y) out.push({ part, ...(x !== undefined ? { before: x } : {}), ...(y !== undefined ? { after: y } : {}) });
  };
  pair("name", before?.name, after.name);
  pair("object", before?.object, after.object);
  pair("trigger", b?.trigger, a.trigger);
  const conditions = new Set(a.conditions);
  const had = new Set(b?.conditions ?? []);
  for (const c of b?.conditions ?? []) if (!conditions.has(c)) pair("condition", c, undefined);
  for (const c of a.conditions) if (!had.has(c)) pair("condition", undefined, c);
  for (let i = 0; i < Math.max(a.actions.length, b?.actions.length ?? 0); i++) pair("action", b?.actions[i], a.actions[i]);
  return out;
}
