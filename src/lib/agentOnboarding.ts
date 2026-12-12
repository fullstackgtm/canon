import { CONVEX_AUTH, LOCAL_AUTH } from "./authMode.ts";

/**
 * Copy for agent-driven onboarding: how to connect an agent to Canon's hosted
 * MCP server, and the prompts that set a workspace up from that agent. Tool
 * names match src/app/mcp/_canonTools.ts and _canonJobTools.ts.
 */

export const mcpUrl = (origin: string) => `${origin}/mcp`;

export type AgentClient = { id: string; label: string; steps: { text: string; code?: string }[] };

export function agentClients(origin: string, paired = LOCAL_AUTH || CONVEX_AUTH): AgentClient[] {
  const url = mcpUrl(origin);
  if (paired) return [
    {
      id: "paired-clients", label: "Claude Code, Cursor or Codex",
      steps: [
        { text: "In your Docker Compose install directory, pair this machine. Open the printed link on your computer and approve the code:", code: "docker compose exec canoncrm npm run canon -- login" },
        { text: "Print setup for your client. This explicitly includes your token, so keep the output private:", code: "docker compose exec canoncrm npm run canon -- mcp-config --show-token" },
        { text: `Without Compose (Render, Railway or another host), use a Canon checkout on your computer with Node.js 22.15 or newer:`, code: `npm ci\nnpm run canon -- login --url ${origin}\nnpm run canon -- mcp-config --url ${origin} --show-token` },
        { text: "Apply the setup for your client, reconnect it, then ask it to call canon_whoami. Revoke tokens in Settings > API access." },
      ],
    },
  ];
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      steps: [
        { text: "Add Canon for every folder and sign in, in your terminal:", code: `claude mcp add --scope user --transport http canon ${url}; claude mcp login canon` },
        { text: "Then start claude and paste the prompt below." },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      steps: [
        { text: "Add Canon and sign in:", code: `codex mcp add canon --url ${url}\ncodex mcp login canon` },
      ],
    },
    {
      id: "cursor",
      label: "Cursor",
      steps: [
        { text: "Add to ~/.cursor/mcp.json:", code: JSON.stringify({ mcpServers: { canon: { url } } }, null, 2) },
        { text: "Open Settings → MCP and click Connect next to canon." },
      ],
    },
    {
      id: "claude-app",
      label: "Claude app",
      steps: [
        { text: "Settings → Connectors → Add custom connector, with this URL:", code: url },
        { text: "Click Connect and sign in." },
      ],
    },
  ];
}

const domainLine = (domain: string | null) =>
  domain ? `our company domain, ${domain}` : "our company domain (ask me for it)";

/** The one prompt that connects the agent, confirms the ICP, adds sample accounts and starts research. */
export function starterPrompt(origin: string, domain: string | null, paired = LOCAL_AUTH || CONVEX_AUTH): string {
  if (paired) return selfHostedStarterPrompt(origin);
  const url = mcpUrl(origin);
  return `Set me up on Canon, our CRM at ${origin}. Work through these steps in order and stop where I need to confirm something.

1. Connect. Do this first, before reading files or exploring anything. Canon's tools may be listed as canon_whoami or mcp__canon__canon_whoami.
   - If you have them, go straight to the check below.
   - If you have an mcp__canon__authenticate tool, call it and give me the sign-in link it returns.
   - Otherwise add the server once. Claude Code: \`claude mcp add --scope user --transport http canon ${url}\` (user scope, so it works in every folder; if it says canon already exists, carry on), then open the browser sign-in yourself: \`claude mcp login canon\` needs a terminal, so run it in the background under one (macOS: \`script -q /dev/null claude mcp login canon\`; Linux: \`script -qc "claude mcp login canon" /dev/null\`) and tell me in one line to finish signing in in the browser tab that opened (the command's output has the link if no tab opened). Claude Code loads a new server only at start, so also tell me to restart with \`claude --continue\` once I've signed in. Codex: \`codex mcp add canon --url ${url}\`, then \`codex mcp login canon\`. Anything else: add a streamable HTTP MCP server named canon at ${url} with OAuth sign-in. Then end your turn; when I say I'm signed in, continue from the check below without repeating this step.
   Check: call canon_whoami to confirm you're signed in as me, then get_docs, and go straight on to step 2.

2. ICP. Check canon_icp (action "tree") and canon_research (action "status"). If nothing has been researched yet, start research on ${domainLine(domain)} with canon_research "start", and poll canon_research "session" until the ICP is ready. Summarize it for me: the companies we sell to (industry, size, region), the buyer roles, and what disqualifies an account. Ask me to confirm or correct it. Then claim the research (canon_research "claim") so its market is imported, and save the confirmed ICP with canon_icp: "import_research" saves the research's ICP, and "update" with its query line corrects it. If I name narrower targets or the people to reach, add them as segments and personas with canon_icp "add_node".

3. Sample accounts. Show me the 10 accounts that fit the ICP best (canon_list_records for accounts sorted by fit, highest first), with one line on why each fits. If I name accounts that are missing, add them with canon_upsert_accounts.

4. Research. Propose 2-3 account research questions and 1-2 contact research questions that would tell us which accounts to prioritize and how to approach them. Once I approve, create each with canon_ai_fields "create" (entityType "account" or "contact") and start it on the sample accounts and their contacts with canon_ai_fields "run". Runs use my ChatGPT plan: if one fails because ChatGPT isn't connected, send me to Integrations → ChatGPT in Canon to sign in. Tell me what's running and when to check back.

Ask me before any write I haven't approved. Don't invent facts; anything you add to Canon needs a source.`;
}

/** Follow-up prompts for the agent-driven setup steps, once an agent is connected. */
export function stepPrompt(stepId: string, domain: string | null): string | null {
  if (stepId === "review_icp") {
    return `Using Canon, help me confirm our ICP. Check canon_icp "tree" and canon_research "status". If nothing has been researched, start research on ${domainLine(domain)} with canon_research "start" and poll "session" until it's ready. Summarize the ICP (companies we sell to, buyer roles, disqualifiers), ask me to confirm or correct it, then claim the research and save the confirmed ICP with canon_icp ("import_research", then "update" with its query line). Add any narrower targets or people to reach as segments and personas with canon_icp "add_node".`;
  }
  if (stepId === "research_accounts") {
    return `Using Canon, show me the 10 accounts that fit our ICP best (canon_list_records for accounts sorted by fit, highest first) with one line on why each fits. Then propose 2-3 account research questions and 1-2 contact research questions. Once I approve, create them with canon_ai_fields "create" (entityType "account" or "contact") and run them on those accounts and their contacts with canon_ai_fields "run". Ask before any write I haven't approved.`;
  }
  return null;
}

export function selfHostedStarterPrompt(origin: string): string {
  return `Help me set up our CRM at ${origin}. If Canon tools are missing, have me run docker compose exec canoncrm npm run canon -- login in the install directory, approve pairing at the printed public link as my member, then use docker compose exec canoncrm npm run canon -- mcp-config --show-token privately to configure the client. Without Compose (Render, Railway or another host), use a checkout on my computer with Node.js 22.15 or newer: npm ci, then npm run canon -- login --url ${origin} and npm run canon -- mcp-config --url ${origin} --show-token. Send the paired token as Authorization: Bearer <token> to ${mcpUrl(origin)}. Never put the token in chat or committed files.

Call canon_whoami and get_docs first. Ask about our sales process, the records we track, and the fields and pipeline stages we need. Inspect the existing model and list members with canon_members. Propose a small setup before writing anything. After I approve, use canon_data_model to create or edit custom objects, fields and stages, canon_views for useful views, and canon_reports for reports. Data-model changes require an admin member. If Canon holds a change for browser approval, show me the action and the approval link. Wait for my decision, then confirm only the approved request ID with canon_approvals. Propose rules with canon_automations; a person must approve them. If a tool is unavailable, report it rather than claiming the change succeeded. Confirm the resulting setup and explain what remains. Ask before any write I have not approved. Do not invent CRM data.`;
}

export function selfHostedAuthText(origin: string): string {
  return `## Connect your agent

In your Docker Compose install directory, run docker compose exec canoncrm npm run canon -- login.
No Node installation is needed on the host. Open the printed public link on your computer.
Sign in as the member the agent should act as, check the pairing code and approve it.
Run docker compose exec canoncrm npm run canon -- mcp-config for client configuration with a placeholder.
Add --show-token only when you need the real token, and keep that output private.
The container stores it in /data/canon-cli/credentials.json (0600) in the persistent data volume, so updates preserve it.
Without Compose (Render, Railway or another host), use a checkout on your computer with Node.js 22.15 or newer: npm ci, then npm run canon -- login --url ${origin} and npm run canon -- mcp-config --url ${origin}.
Checkout credentials live in ~/.canon/credentials.json, or CANON_HOME/credentials.json when set.
Send Authorization: Bearer <token> to ${mcpUrl(origin)}. This install uses paired tokens only.
Call canon_whoami to confirm the member. Permissions follow that member's role.
Revoke the pairing in Settings > API access. Tokens expire after 90 days.
`;
}
