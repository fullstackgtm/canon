import { CONVEX_AUTH, LOCAL_AUTH } from "./authMode.ts";
import { isLoopbackHost } from "../../convex/lib/agents/connect.ts";
import { canSignIn } from "./ownInstall.ts";

/**
 * Copy for agent-driven onboarding: how to connect an agent to Canon's MCP
 * server, and the prompts that set a workspace up from that agent. Tool names
 * match src/app/mcp/_canonTools.ts and _canonJobTools.ts. An own install signs
 * assistants in itself (docs/remote-mcp.md), so its steps are the hosted ones.
 * Pairing with canon login is for agents without a browser, and for an install
 * on plain http that isn't localhost, where a sign-in would cross the network open.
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

/** An assistant in its maker's cloud can't open an address that only means this computer. */
const onThisComputer = (origin: string) => {
  try { return isLoopbackHost(new URL(origin).hostname); } catch { return false; }
};
const cloudCannotReach = (origin: string) =>
  `The Claude app and ChatGPT run on their makers' servers, so they can't reach ${origin}. Claude Code, Codex and Cursor on this computer can.`;

export function agentClients(origin: string, own = LOCAL_AUTH || CONVEX_AUTH): AgentClient[] {
  if (!own) return signInClients(origin);
  if (!canSignIn(origin)) return [{ id: "paired-clients", label: "Claude Code, Cursor or Codex", steps: pairingSteps(origin) }];
  if (onThisComputer(origin)) return [
    ...signInClients(origin).filter((client) => client.id !== "claude-app"),
    { id: "cloud", label: "Claude app or ChatGPT", steps: [{ text: cloudCannotReach(origin) }, { text: "To use them, give Canon a public https address. The self-hosting guide says how." }] },
  ];
  return [
    ...signInClients(origin),
    {
      id: "chatgpt",
      label: "ChatGPT",
      steps: [
        { text: "If your ChatGPT plan lets you add your own connector, add one with this URL and choose OAuth:", code: mcpUrl(origin) },
        { text: "Sign in to Canon when it asks, and approve it." },
      ],
    },
  ];
}

function signInClients(origin: string): AgentClient[] {
  const url = mcpUrl(origin);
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

/** How a hosted workspace is connected: the agent does what it can, the person signs in. */
function hostedConnect(origin: string, claudeApp = `Claude app: I add it under Settings, Connectors, Add custom connector, with ${mcpUrl(origin)}.`): string {
  const url = mcpUrl(origin);
  return `Do this first, before reading files or exploring anything. Canon's tools may be listed as canon_whoami or mcp__canon__canon_whoami.
   - If you have them, go on to step 2.
   - If you have an mcp__canon__authenticate tool, call it and give me the sign-in link it returns.
   - Otherwise add the server once. Claude Code: \`claude mcp add --scope user --transport http canon ${url}\` (user scope, so it works in every folder; if it says canon already exists, carry on), then open the browser sign-in yourself: \`claude mcp login canon\` needs a terminal, so run it in the background under one (macOS: \`script -q /dev/null claude mcp login canon\`; Linux: \`script -qc "claude mcp login canon" /dev/null\`) and tell me in one line to finish signing in in the browser tab that opened (the command's output has the link if no tab opened). Claude Code loads a new server only at start, so also tell me to restart with \`claude --continue\` once I've signed in. Codex: \`codex mcp add canon --url ${url}\`, then \`codex mcp login canon\`. ${claudeApp} Anything else: add a streamable HTTP MCP server named canon at ${url} with OAuth sign-in. Then end your turn; when I say I'm signed in, go on from step 2 without repeating this one.`;
}

/** An own install signs the agent in like the hosted app. One that can't pairs a token, which the person approves too. */
function ownConnect(origin: string): string {
  if (!canSignIn(origin)) return pairedConnect(origin);
  return `${hostedConnect(origin, onThisComputer(origin) ? cloudCannotReach(origin) : undefined)}
   Canon asks me to approve you in the browser. Never approve it for me, and never ask for, read or print my password or tokens. If you run where no browser can open, point me to "Without a browser" in ${origin}/auth.md.`;
}

const pairedConnect = (origin: string) =>
  `If you have Canon's tools (canon_whoami, or mcp__canon__canon_whoami), go on to step 2. If not, point me to ${origin}/auth.md and wait while I pair the device and reconnect you. I check the code and the requester myself. Never approve a pairing for me or ask for, read or print my credentials.`;

/** The one prompt: from connecting an agent to a first email or call. Where the workspace stands, and so each step after connecting, comes from canon_home (src/app/mcp/_canonHomeTool.ts). */
export function starterPrompt(origin: string, own = LOCAL_AUTH || CONVEX_AUTH): string {
  return `Connect to Canon, our CRM at ${origin}, and get me to a first email or call with a buyer.

1. Connect. ${own ? ownConnect(origin) : hostedConnect(origin)}

2. Call canon_whoami and tell me in one line which workspace this is and who you act as.

3. Call canon_home with action "start". It says what is already in the workspace and the one next step. Do that step with me, then call it again, until a first contact is on record. Don't ask me for anything it already tells you. If the workspace is empty, ask whether I have a file, a CRM or nothing yet. Any of them is enough to begin.

4. Ask before you add or change anything I haven't agreed to, and show me every message before it goes. Never send one, or record it as sent, until I say so. If Canon holds a call for approval, give me its link and wait. Don't make up companies, people or addresses: say where each one came from.

5. When the first contact is on record, say in one line what happened, and that from tomorrow I can ask you "What should I do today in Canon?". Answer that with canon_home, action "today" and my calendar day, in the order it gives.`;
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

const asText = (steps: AgentClient["steps"]) => steps.map(({ text, code }) => code ? `${text}\n\n\`\`\`\n${code}\n\`\`\`` : text).join("\n\n");

export function selfHostedAuthText(origin: string): string {
  const signIn = canSignIn(origin) ? `## Connect your assistant

Add ${mcpUrl(origin)} to the assistant and sign in to this Canon when it asks. A page here shows which app is asking and what it may do. A member who can manage API tokens approves it, and it acts as that member. There is no token to copy.

${agentClients(origin, true).map(({ label, steps }) => `### ${label}\n\n${asText(steps)}`).join("\n\n")}

A connection lasts while it is used at least once every 90 days, up to a year. Change or end it at ${origin}/dashboard/cli-auth.

MCP clients find the sign-in at ${origin}/.well-known/oauth-protected-resource/mcp (OAuth 2.1, authorization code with PKCE S256, dynamic client registration).

` : "";
  return `${signIn}## ${signIn ? "Without a browser: pair an agent" : "Connect your agent"}

${signIn ? "For a script, a server or a container, and for the record API.\n\n" : ""}${asText(pairingSteps(origin))}

The client sends Authorization: Bearer <token> to ${mcpUrl(origin)}.
With the same token, GET ${origin}/api/v1/tools to list tools. GET /api/v1/tools/<name> for its schema and POST its arguments there. For 200 ran, read value to see what was applied, proposed or queued. For 202 pending, follow next and POST /api/v1/tools/canon_approvals to confirm.
The CLI stores credentials with mode 0600 in /data/canon-cli/credentials.json on the persistent Compose volume or ~/.canon/credentials.json anywhere else. CANON_HOME overrides the directory.
Tokens stay in the paired workspace. They expire after 90 days unless you choose renewal on use, which extends access for 90 days at a time up to one year. Check access and expiry with canon whoami. Logging out of the CLI only removes the local copy.
`;
}
