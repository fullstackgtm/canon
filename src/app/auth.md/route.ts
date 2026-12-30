import { connectText, selfHostedAuthText } from "../../lib/agentOnboarding.ts";
/**
 * Human/agent-readable auth pointer for canoncrm.com (Cloudflare
 * Agent Readiness `auth.md` convention). Machine-readable counterparts:
 * /.well-known/oauth-protected-resource (RFC 9728) and
 * /.well-known/oauth-authorization-server (RFC 8414).
 */
import {
  AGENT_REVOCATION_CONTACT,
  appOrigin,
  clerkIssuer,
  protectedResourceMetadata,
} from "../.well-known/_lib.ts";

export const dynamic = "force-dynamic";

export function GET() {
  if (process.env.CANON_AUTH === "local" || process.env.CANON_AUTH === "convex") {
    return new Response(selfHostedAuthText(appOrigin()), { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
  }
  const metadata = protectedResourceMetadata();
  const resource = metadata.resource;
  const issuer = clerkIssuer();

  const body = `# Authentication: ${resource}

${connectText(resource, false)}
## Access

Two tiers, on purpose: **reads are self-serve, anything touching an
organization's CRM data always has a human in the loop.**

## Tier 1 — self-registered agents (public reads)

Any agent can register itself and immediately get a read-only token:

\`\`\`
POST ${resource}/api/agents/register
{"name": "my-agent", "operator_contact": "you@example.com", "platform": "openai"}
\`\`\`

\`type\` is optional; \`"anonymous"\` is the only identity type supported
(auth.md spec) and is the default. The 201 response contains a
\`fsgtm_agent_…\` bearer token (shown once, 90-day expiry) scoped to
\`read:evals\`, plus a one-time \`claim_token\`. The bearer token works ONLY on:

- \`GET ${resource}/api/public/leaderboard\` — CRM-Ops Bench results

Registration is rate-limited (5/day per address, 3 active per operator
contact). Tokens are revocable at any time; contact ${AGENT_REVOCATION_CONTACT}.
Agent tokens are rejected on every organization-scoped route — no exceptions.

### Claiming an anonymous registration (auth.md claim ceremony)

A signed-in user can bind an anonymous registration to their account:

\`\`\`
POST ${resource}/api/agents/claim   (requires a signed-in user — Clerk session/JWT)
{"claim_token": "fsgtm_claim_…"}
\`\`\`

Claiming records ownership — the registration becomes visible and revocable
from that account. What claiming does NOT do: it never changes the agent
token's scopes and never grants organization data access. A claimed agent
token is exactly as limited as an unclaimed one; org access always requires
the human-approved pairing below. Re-claiming with the same user is
idempotent; a claim token already claimed by another user returns 409.

## Tier 2 — human-approved pairing (organization access)

A connected agent acts as the person who approved it, in their workspace, with
their role. Two ways in:

- **Your client can open a browser on this machine**: add the MCP server
  \`${resource}/mcp\` (streamable HTTP) and sign in with OAuth.
  \`canon login --url ${resource}\` does the same for the CLI below.
- **It can't (a server, a container, a scheduled job)**: pair with the RFC 8628
  device flow. \`canon login --device --name "<which agent you are>" --url ${resource}\` runs it, or:

\`\`\`
POST ${resource}/api/oauth/device_authorization   (form: client_id=<a name the approver will recognize>)
-> { device_code, user_code, verification_uri_complete, interval, ... }

Ask a member who can manage API tokens to open verification_uri_complete and approve the code.

POST ${resource}/api/oauth/token   (every \`interval\` seconds)
  form: grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=<device_code>
-> { access_token, expires_in }
\`\`\`

The approver chooses read and write or read only. “Ask me” requires approval
in Canon. “Run without asking” lasts only while the approver is an active
admin. A rule an admin set for one action applies to both, and so does a
stricter client request.
Older pairings without a choice follow the workspace rule. The older
fullstackgtm CLI needs “Run without asking” to write to a CRM with a new
pairing. Provider login via \`fullstackgtm login <crm> --hosted\` still works.
Tokens expire after 90 days by default. Renewal on use gives another 90 days
each time, up to one year from pairing.

Call \`canon_whoami\` for workspace IDs, access, approval mode and expiry.
OAuth uses the home workspace unless you name an active membership with
\`/mcp?workspace=<id>\` or \`canon --workspace <id> whoami\`.
A paired token lists and accesses only the workspace that approved it.

Send the paired token on either surface in the header only
(\`Authorization: Bearer <token>\`):

- **MCP**: \`${resource}/mcp\`. Call \`canon_whoami\`, then \`get_docs\`.
- **REST**: \`${resource}/api/v1\`. OpenAPI: \`${resource}/api/v1/openapi.json\`.

Store it as a secret. The approver can change access or revoke it in Settings > Agents and API > Connect your agent.

List tools at GET \`${resource}/api/v1/tools\`. GET a tool by name for its schema.
POST its arguments to the same URL. A 200 ran means the tool ran. Read value
to see whether it applied changes, proposed them or queued work.
For 202 pending, the call has yet to run. If a person must approve it, Canon
runs it when they do. Follow next, and confirm
with the same token at POST \`${resource}/api/v1/tools/canon_approvals\`.
A 422 tool_refused can include partial results.

- **Humans**: sign in at ${resource}/sign-in (Clerk).

### The canon CLI

One file for Node.js 22.15 or newer. It does the pairing above, keeps the token
in \`~/.canon/credentials.json\` (0600), and calls every MCP tool:

\`\`\`
curl -fsSL ${resource}/cli/canon.mjs -o canon.mjs
node canon.mjs login --device --url ${resource}
node canon.mjs whoami --url ${resource}
node canon.mjs help
\`\`\`

In Windows PowerShell, type \`curl.exe\` instead of \`curl\`. Setting \`CANON_URL\`
to this address saves typing \`--url\`.

Exit codes: 0 done, 1 refused or failed, 2 wrong usage, 3 waiting for a
person's approval, 4 not signed in, 5 unreachable.

## Machine-readable discovery

- **Resource metadata (RFC 9728)**: ${resource}/.well-known/oauth-protected-resource
- **Agent issuer metadata (RFC 8414, incl. \`agent_auth\`)**: ${resource}/.well-known/oauth-authorization-server
- **OIDC issuer (humans, Clerk)**: ${issuer}/.well-known/openid-configuration
`;

  return new Response(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
    },
  });
}
