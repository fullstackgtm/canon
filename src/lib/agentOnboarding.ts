import { CONVEX_AUTH, LOCAL_AUTH } from "./authMode.ts";

/**
 * Copy for agent-driven onboarding: how to connect an agent to Canon's hosted
 * MCP server, and the prompts that set a workspace up from that agent. Tool
 * names match src/app/mcp/_canonTools.ts and _canonJobTools.ts.
 */

export const mcpUrl = (origin: string) => `${origin}/mcp`;

export type AgentClient = { id: string; label: string; steps: { text: string; code?: string }[] };

function pairingSteps(origin: string): AgentClient["steps"] {
  return [
    { text: "Use a private terminal with CANON_TOKEN unset so the CLI uses your new login. Choose one of the following methods." },
    { text: "With Docker Compose, run these commands in the install directory. The host needs no Node installation.", code: "docker compose exec canoncrm npm run canon -- login\ndocker compose exec canoncrm npm run canon -- whoami\ndocker compose exec canoncrm npm run canon -- mcp-config" },
    { text: "On any computer with Node.js 22.15 or newer, download the CLI from this site. It is one file. In Windows PowerShell, type curl.exe instead of curl.", code: `curl -fsSL ${origin}/cli/canon.mjs -o canon.mjs\nnode canon.mjs login --url ${origin}\nnode canon.mjs whoami --url ${origin}\nnode canon.mjs mcp-config --url ${origin}` },
    { text: "Open the link from your terminal. Check the site address and sign in as the owner or a member who can manage API tokens. The agent will act as that member. If the dashboard opens instead, reopen the printed link." },
    { text: "Compare the code and reported device name with your terminal. Approve only a login you started. Choose Deny if either differs. Choose read only or read and write. Active admins can skip the usual approval step. Action rules still apply." },
    { text: "Check the member, role and workspace in whoami. The client setup hides the token. Only the person pairing the device should use --show-token in a private terminal to fill in private client JSON. Keep tokens out of commands, chat, logs and shared files." },
    { text: `Reconnect your client to ${mcpUrl(origin)} and ask it to call canon_whoami. Check that the same member, role and workspace appear before making changes.` },
    { text: `Revoke a token at ${origin}/dashboard/cli-auth. Admins can also open Settings > Agents and API > Paired agents.` },
  ];
}

export function agentClients(origin: string, paired = LOCAL_AUTH || CONVEX_AUTH): AgentClient[] {
  const url = mcpUrl(origin);
  if (paired) return [{ id: "paired-clients", label: "Claude Code, Cursor or Codex", steps: pairingSteps(origin) }];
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
  return `Help me set up our CRM at ${origin}. If Canon tools are missing, point me to ${origin}/auth.md and wait while I pair the device and reconnect the client. I will check the code and requester myself. Never approve a pairing for me or ask for, read or print my credentials.

Call canon_whoami and show me the member, role and workspace. Wait for me to confirm them before you continue. Then call get_docs. Ask about our sales process, the records we track, and the fields and pipeline stages we need. Inspect the existing model and list members with canon_members. Propose a small setup before writing anything. After I approve, use canon_data_model to create or edit custom objects, fields and stages, canon_views for useful views, and canon_reports for reports. Data-model changes require an admin member. If Canon holds a change for browser approval, show me the action and the approval link. Wait for my decision, then confirm only the approved request ID with canon_approvals. Propose rules with canon_automations for a person to approve. Report any unavailable tools. Confirm the resulting setup and explain what remains. Ask before any write I have not approved. Do not invent CRM data.`;
}

export function selfHostedAuthText(origin: string): string {
  const instructions = pairingSteps(origin).map(({ text, code }) => code ? `${text}\n\n\`\`\`sh\n${code}\n\`\`\`` : text);
  return `## Connect your agent

${instructions.join("\n\n")}

The client sends Authorization: Bearer <token> to ${mcpUrl(origin)}. This install accepts paired tokens only.
With the same token, GET ${origin}/api/v1/tools to list tools. GET /api/v1/tools/<name> for its schema and POST its arguments there. For 200 ran, read value to see what was applied, proposed or queued. For 202 pending, follow next and POST /api/v1/tools/canon_approvals to confirm.
The CLI stores credentials with mode 0600 in /data/canon-cli/credentials.json on the persistent Compose volume or ~/.canon/credentials.json anywhere else. CANON_HOME overrides the directory.
Tokens stay in the paired workspace. They expire after 90 days unless you choose renewal on use, which extends access for 90 days at a time up to one year. Check access and expiry with canon whoami. Logging out of the CLI only removes the local copy.
`;
}
