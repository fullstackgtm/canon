import { v, type Infer } from "convex/values";
import { buildSnapshotIndex } from "../../engine/src/rules.ts";
import { computeHealth } from "../../engine/src/healthScore.ts";
import { auditSnapshot } from "../../engine/src/audit.ts";
import type { CanonicalGtmSnapshot, GtmAuditRule, GtmPolicy, GtmRuleContext, GtmRuleResult, PatchPlan } from "../../engine/src/types.ts";

export const auditCoverage = v.object({
  complete: v.boolean(),
  reason: v.optional(v.union(v.literal("limit"), v.literal("changed"), v.literal("pending"), v.literal("syncing"), v.literal("failed"))),
  read: v.object({ deals: v.number(), contacts: v.number(), accounts: v.number(), users: v.number() }),
  skippedRules: v.array(v.string()),
  attempts: v.optional(v.number()),
  notes: v.optional(v.array(v.string())),
  syncRunId: v.optional(v.id("integrationSyncRuns")),
});
export type AuditCoverage = Infer<typeof auditCoverage>;
export function partialReason(reason: AuditCoverage["reason"]) {
  switch (reason) {
    case "changed": return "Some checks were skipped because records changed during the audit.";
    case "syncing": case "pending": return "Some checks were skipped because a CRM sync is running.";
    case "failed": return "Some checks were skipped because a connected CRM has not finished its first import.";
    case "limit": return "Some checks were skipped because this workspace is larger than the audit can read today.";
    default: return "Some checks were skipped because the audit was incomplete.";
  }
}

type Table = keyof AuditCoverage["read"];
type ReadPage = (table: Table, cursor: string | null, limit: number) => Promise<{
  json: string; scanned: number; split: boolean; isDone: boolean; continueCursor: string; resetPageSize?: boolean;
}>;

// One workspace budget. Charge at least one unit per row, more for projected
// rows averaging over 512 bytes each. Raw provider payloads stay in the query.
const MAX_ROWS = 150_000;
export const OPPORTUNITY_RULE_CAP = 500;

export async function readWorkspace(read: ReadPage, limit = MAX_ROWS) {
  const snapshot: CanonicalGtmSnapshot = {
    generatedAt: new Date().toISOString(), provider: "convex", deals: [], contacts: [], accounts: [], users: [], activities: [],
  };
  const coverage: AuditCoverage = {
    complete: false, read: { deals: 0, contacts: 0, accounts: 0, users: 0 }, skippedRules: [],
  };
  let remaining = limit;
  let bytes = 0;
  const encoder = new TextEncoder();
  async function scan(table: Table, verify: boolean): Promise<AuditCoverage["reason"]> {
    const rows = snapshot[table];
    let cursor: string | null = null;
    let offset = 0;
    let pageSize = 2000;
    do {
      const count = verify ? pageSize : Math.max(1, Math.min(pageSize, remaining));
      const result = await read(table, cursor, count);
      if (result.split) {
        if (count === 1) return "limit";
        pageSize = Math.floor(count / 2);
        continue;
      }
      const { json } = result;
      if (verify) {
        if (json !== JSON.stringify(rows.slice(offset, offset + result.scanned))) return "changed";
        offset += result.scanned;
      } else {
        // Exclude the outer brackets so page splits do not change the budget.
        const pageBytes = result.scanned ? encoder.encode(json).length - 1 : 0;
        if (bytes + pageBytes > limit * 512) {
          if (count === 1) return "limit";
          pageSize = Math.floor(count / 2);
          continue;
        }
        if (result.scanned > remaining) return "limit";
        remaining -= result.scanned;
        bytes += pageBytes;
        rows.push(...JSON.parse(json));
      }
      if (result.isDone) return verify && offset !== rows.length ? "changed" : undefined;
      // A single long merge should not force one-row reads for the rest of the table.
      if (result.resetPageSize) pageSize = 2000;
      cursor = result.continueCursor;
    } while (true);
  }

  // Each cursor runs in a separate transaction. Read references before targets, then
  // require the same ordered rows on a second pass, independent of page boundaries.
  // Inserts, removals or changed links between observations invalidate comparisons.
  for (const verify of [false, true]) {
    coverage.reason = await scan("deals", verify)
      ?? await scan("contacts", verify)
      ?? await scan("accounts", verify)
      ?? await scan("users", verify);
    if (coverage.reason) break;
  }
  coverage.complete = !coverage.reason;
  for (const table of Object.keys(coverage.read) as Table[]) coverage.read[table] = snapshot[table].length;
  // A sync can leave prepared records behind. They prove links, but are not
  // audit subjects and must not contribute to the health score denominator.
  const preparedAccounts = new Set<string>();
  const preparedContacts = new Map<string, CanonicalGtmSnapshot["contacts"][number]>();
  snapshot.accounts = snapshot.accounts.filter(row => {
    if (!("unwritten" in row)) return true;
    preparedAccounts.add(row.id);
    return false;
  });
  // A mirror ID remains the operation target. Links and source identities
  // belong to its Canon company, including deals explicitly relinked by a person.
  const companies = new Map<string, CanonicalGtmSnapshot["accounts"][number]>();
  const aliases = new Map<string, string>();
  for (const row of snapshot.accounts) {
    if (!("stream" in row) || typeof row.stream !== "string") continue;
    const first = companies.get(row.stream);
    if (!first) {
      companies.set(row.stream, row);
      continue;
    }
    aliases.set(row.id, first.id);
    for (const identity of row.identities ?? []) {
      if (!first.identities?.some(i => i.provider === identity.provider)) first.identities?.push(identity);
    }
    row.identities = first.identities;
  }
  for (const deal of snapshot.deals) {
    if ("stream" in deal && typeof deal.stream === "string") {
      deal.accountId = companies.get(deal.stream)?.id ?? deal.stream;
      if (!companies.has(deal.stream)) preparedAccounts.add(deal.stream);
    } else if (deal.accountId) deal.accountId = aliases.get(deal.accountId) ?? deal.accountId;
  }
  snapshot.contacts = snapshot.contacts.filter(row => {
    if (row.accountId) row.accountId = aliases.get(row.accountId) ?? row.accountId;
    if (!("unwritten" in row)) return true;
    if (row.accountId) preparedContacts.set(row.accountId, row);
    return false;
  });
  return { snapshot, coverage, preparedAccounts, preparedContacts, aliases };
}

// New rules need the full workspace unless explicitly proven row-local.
const localRules = new Set(["past-close-date", "stale-deal", "missing-deal-amount", "closing-soon-inactive"]);

export function workspaceAudit(
  { snapshot, coverage, preparedAccounts, preparedContacts, aliases }: Awaited<ReturnType<typeof readWorkspace>>,
  policy: GtmPolicy,
  rules: GtmAuditRule[],
) {
  const enabled = rules.filter(rule => coverage.complete || localRules.has(rule.id));
  const skippedRules = rules.filter(rule => !enabled.includes(rule)).map(rule => rule.id);
  return { snapshot, policy, rules: enabled, coverage: { ...coverage, skippedRules }, preparedAccounts, preparedContacts, aliases };
}

// Bound temporary operations for row-by-row rules while keeping the full
// workspace index for links. Prepared contacts prove presence only.
function* ruleBatches(rule: GtmAuditRule, context: GtmRuleContext, workspace: ReturnType<typeof workspaceAudit>) {
  const { snapshot } = context;
  if (rule.id === "orphan-account" || rule.id === "active-deal-account-without-contacts") {
    for (const [id, contact] of workspace.preparedContacts) {
      if (!context.index.contactsByAccountId.has(id)) context.index.contactsByAccountId.set(id, [contact]);
    }
  }
  if (rule.id === "orphan-account") {
    for (let i = 0; i < snapshot.accounts.length; i += 2000) {
      const accounts = snapshot.accounts.slice(i, i + 2000).filter(account => {
        const primary = workspace.aliases.get(account.id);
        return !primary || !(context.index.contactsByAccountId.has(primary) || context.index.dealsByAccountId.has(primary));
      });
      yield rule.evaluate({ ...context, snapshot: { ...snapshot, accounts } });
    }
    return;
  }
  if (!localRules.has(rule.id) && rule.id !== "missing-deal-owner" && rule.id !== "missing-deal-account") {
    yield rule.evaluate(context);
    return;
  }
  for (let i = 0; i < snapshot.deals.length; i += 2000) {
    let deals = snapshot.deals.slice(i, i + 2000);
    if (rule.id === "missing-deal-account") {
      // A register company is a valid link even without a CRM mirror ID.
      deals = deals.filter(d => !(d.accountId && workspace.preparedAccounts.has(d.accountId)));
    }
    yield rule.evaluate({ ...context, snapshot: { ...snapshot, deals } });
  }
}

// Consume a rule at a time. Only the first 500 findings per rule become
// opportunities, but every finding contributes to the score.
export function workspaceHealth(
  workspace: ReturnType<typeof workspaceAudit>,
  onFinding?: (rule: string, objectId: string) => void,
) {
  const { snapshot, policy, rules } = workspace;
  const context = { snapshot, policy, index: buildSnapshotIndex(snapshot) };
  const sample: PatchPlan["findings"] = [];
  function* findings() {
    for (const rule of rules) {
      let remaining = OPPORTUNITY_RULE_CAP;
      for (const { findings } of ruleBatches(rule, context, workspace)) {
        const kept = findings.slice(0, remaining);
        sample.push(...kept);
        remaining -= kept.length;
        for (const finding of findings) {
          onFinding?.(rule.id, finding.objectId);
          yield finding;
        }
      }
    }
  }
  const entry = computeHealth({ id: snapshot.generatedAt, findings: findings() }, snapshot, snapshot.generatedAt);
  return { entry, sample };
}

export function workspacePlan(
  workspace: ReturnType<typeof workspaceAudit>,
  options: { rule?: string; limit: number; operationsOnly?: boolean },
) {
  const { snapshot, policy, rules, coverage } = workspace;
  const byRule: Record<string, number> = {};
  let totalFindings = 0;
  let totalOperations = 0;
  let remaining = options.limit;
  // Count full rule results, then build evidence and operation links only for the
  // review window. Materializing a full patch plan can dwarf the mirror itself.
  const bounded = rules.map((rule): GtmAuditRule => ({
    ...rule,
    evaluate(context) {
      const sample: GtmRuleResult = { findings: [], operations: [] };
      byRule[rule.id] = 0;
      for (const result of ruleBatches(rule, context, workspace)) {
        byRule[rule.id] += result.findings.length;
        if (options.rule && rule.id !== options.rule) continue;
        totalFindings += result.findings.length;
        totalOperations += result.operations.length;
        if (!remaining) continue;
        if (options.operationsOnly) {
          // A related family has a finding but no merge operation. Never cut a
          // merge group into pieces to fit Convex's array limit.
          const operations = [];
          for (const op of result.operations) {
            if (Array.isArray(op.beforeValue) && op.beforeValue.length >= 8192) continue;
            operations.push(op);
            if (operations.length === remaining) break;
          }
          const ids = new Set(operations.map(op => op.objectId));
          sample.operations.push(...operations);
          sample.findings.push(...result.findings.filter(f => ids.has(f.objectId)));
          remaining -= operations.length;
          if (operations.length) sample.assumptions = result.assumptions;
          continue;
        }
        const findings = result.findings.slice(0, remaining);
        remaining -= findings.length;
        const ids = new Set(findings.map(f => f.objectId));
        sample.findings.push(...findings);
        sample.operations.push(...result.operations.filter(op => ids.has(op.objectId)));
        if (findings.length) sample.assumptions = result.assumptions;
      }
      return sample;
    },
  }));
  const plan = auditSnapshot(snapshot, policy, bounded);
  plan.summary = `${totalFindings} findings and ${totalOperations} proposed dry-run operations.`;
  return { plan, byRule, totalFindings, totalOperations, coverage };
}
