import { siteUrl } from "../../lib/siteUrl.ts";
import { crmOpsLeaderboard } from "../../data/crmOpsLeaderboard.ts";
import { isSelfHost } from "../../../convex/lib/integrationsAvailable.ts";

/**
 * Remote MCP tool implementations — READ-ONLY, and an exact mirror of the
 * Tier-1 public surface (/api/public/*). Same data source, no duplication:
 * the leaderboard is the committed artifact from
 * scripts/generate-agent-leaderboard.ts. No tenant data, no writes — an MCP
 * client authenticated via Clerk OAuth still only sees what a
 * self-registered agent sees.
 *
 * Kept as plain functions (no MCP/Clerk imports) so tests exercise them
 * directly against fixtures.
 */

export function getLeaderboardText(): string {
  return JSON.stringify(crmOpsLeaderboard);
}

/** llms.txt-style product summary. Keep every claim factual and modest. */
export function getDocsText({ selfHost = isSelfHost(), connect = "" }: { selfHost?: boolean; connect?: string } = {}): string {
  const accessSection = selfHost
    ? `- Paired connections use the access you approve in one workspace.
  Call canon_whoami to check access, approval mode and expiry. Details:
  ${siteUrl()}/auth.md`
    : `- CRM-Ops Bench leaderboard: the get_leaderboard tool here, or
  GET ${siteUrl()}/api/public/leaderboard with a
  self-registered agent token (POST /api/agents/register).
- MCP: ${siteUrl()}/mcp (streamable HTTP). Signed-in connections
  get canon_* tools within the member’s permissions. Self-registered
  agent tokens never do. Call canon_whoami for workspace IDs, access,
  approval mode and expiry. OAuth uses the home workspace unless you set
  /mcp?workspace=<id> or canon --workspace <id>. Paired tokens stay in
  their original workspace.
- REST: ${siteUrl()}/api/v1, with the same paired token. Its OpenAPI
  document is ${siteUrl()}/api/v1/openapi.json.
  GET /api/v1/tools lists the tools. GET /api/v1/tools/<name> describes one.
  POST its arguments there. For 200 ran, read value to see what was
  applied, proposed or queued. For 202 pending, follow next and confirm with
  the same token through POST /api/v1/tools/canon_approvals.
- What changed since you last looked: canon_changes, or GET /api/v1/changes.
- No browser where you run: pair with the device flow. A person approves
  your code and chooses read only or read and write, approval rules and
  whether to renew on use. Steps: ${siteUrl()}/auth.md`;
  return `# CanonCRM

A CRM that fills itself and stays clean. When an organization signs up,
CanonCRM reads its website, works out who it sells to, and fills the CRM
with matching accounts and contacts. After that, agents and enrichment
tools can propose field changes; a person, a rule or a standing grant
approves them, and the record's history keeps what was accepted. CanonCRM never
writes to a connected CRM without an explicitly approved plan.

${connect && `${connect}\n`}## First contact, and every day after

canon_home start reads where the workspace stands and gives the one next step
towards a first email or call: bringing in a file, a CRM or companies found for
them, who they sell to, a person to write to, then the email or call itself. Do
the step, then call it again. canon_home today, with the person's calendar day, is what they should do now,
in the order Canon's Home shows it: meetings, tasks due, deals
that need a decision, accounts to start, buyers who replied, people who never answered, then calls. Use it for "What
should I do today?" and keep its order.

## Setting up a workspace

Use canon_data_model to define objects, fields and pipeline stages (admin role).
An admin's own agent applies these changes directly; every change is recorded in
Data model → Recent changes. Use canon_members to list members and their ids,
then the record tools to create records. Set ownerId to a member id from
canon_members: records an agent creates have no owner unless it sets one. Only
deals default their owner to the creating member. A rule assigning work to the
record's owner or its company's owner fails when that record or company has no
owner who is a member. Money is in cents, dates are YYYY-MM-DD,
and picklist values are option values from canon_describe_object, not labels.
Save workflow drafts with canon_automations, then publish them when requested.
An admin or their agent can publish; a rule acts as the publishing person. Build views and reports with canon_views and
canon_reports. Use canon_event_agents for triggers and test runs, canon_deal_gaps
for missing companies and people, canon_account_hierarchy for corporate families,
and canon_field_standards for CRM column mapping and previews. Review staged rows
with canon_tam before requesting import. Event-agent changes, staged imports and
applying field standards follow the usual dangerous-call approval policy.
What a record can do beyond a field update (merge duplicates, link a person to
a company, set a deal's roles, find people or a work email) is a method:
canon_describe_object lists an object's methods and their arguments, and
canon_call runs one.

A write that was refused (rejected values, or a version conflict) or failed
answers as an error with the reason. A plan that failed part way says how many
rows had applied. A dangerous action may answer status "pending": nothing has
run. Its next field says whether the user must approve it in Canon first; then
confirm it with canon_approvals.

## Agent access (this server's surface)

${accessSection}

## Links

- Website and app: ${siteUrl()}
- Auth guide: ${siteUrl()}/auth.md
`;
}
