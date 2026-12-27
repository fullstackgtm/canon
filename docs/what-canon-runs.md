# What Canon runs, stores and connects to

The default [Docker install](self-hosting.md) supports local sign-in and
record editing without vendor keys or AI plans. **Some features can still
contact external sites.** Check [public lookups](#local-mode-and-public-lookups)
before using real domains.

This is a source review, without traffic captures or live vendor tests.
Before installing, compare it with your version and flag any differences.

## What runs

[Compose](../docker-compose.yml) starts one Canon container. Under `tini`, the
[entrypoint](../scripts/selfhost/entrypoint.mjs) sets ownership of `/data` as
root, then switches to `canon` (UID 1001) before starting services.

| Process | Container port | When and why |
|---|---|---|
| Recipe runtime (`workerd`) | 8790 | Runs recipe and module server code unless you set `RECIPE_RUNTIME_URL`. A watchdog restarts it if it stops responding. |
| Convex backend and Node action runner | 3210, 3211 | Run functions and HTTP actions against the local database. |
| Convex CLI | None | Pushes functions when source, backend version, or settings change. Runs pending migrations between record service and Next.js startup. Checks for an owner. |
| Record service | 8787 | Serves workspace records from DuckDB. |
| Next.js | 3000 | Serves the app and proxies `/convex` and `/convex-site` to Convex. |
| Claude Code | None | The [record service](../services/record-service/src/claudeCode.ts) starts the bundled CLI for each [Claude request](#personal-ai-plans). |

By default, Compose publishes only the app at `127.0.0.1:3000`. Set
`FRONTEND_PORT` to change the host port. Keep the other ports unpublished
and the Docker network private. The installer's `--domain` option adds
a Caddy container for HTTPS and certificate renewal. It publishes TCP 80,
TCP 443, and UDP 443.

The built-in `workerd` receives only `PATH` and `RECIPE_RUNTIME_SECRET`. Its
[isolates](../services/recipe-runtime/src/index.ts) get an empty environment
and no direct outbound network. Canon can still fetch data for a module.
An external runtime receives signed requests with inputs, settings, and
bundle code as needed.

## What it stores

The Compose `data` volume mounts at `/data`. Protect it and its
[backups](updating.md#back-up-and-restore). Each contains encrypted
credentials and the key that unlocks them.

Canon writes a backup of all of it to `canon-backups` next to the install folder
once a day. One small shell in the container keeps running as root for this, because only
root can write in your folder. It takes no input from the network. With the
`BACKUP_S3_*` settings, Canon also sends each backup to your bucket, encrypted
with a key that never leaves the machine by itself.

| Path | Contents |
|---|---|
| `/data/convex` | SQLite database, files, functions, and their configuration, including integration settings |
| `/data/records` | Workspace DuckDB files and any downloaded prospect index |
| `/data/credentials` | Generated `instance_secret`, `admin_key`, `record_service_token`, `token_encryption_key`, `service_jwt_private.pem`, and `backup_key`, which opens the copies in a bucket. `integrations.env` repeats the integration settings the container was started with, so that a backup holds them. Also `recipe_runtime_secret` for the built-in runtime and `setup_code` unless supplied. |
| `/data/data-epoch` | Data migration version |
| `/data/backup-status.json` | When the last backup was made, where, and what went wrong |
| `/data/canon-cli/credentials.json` | Paired credentials if you log in with the CLI inside the container |

The first person to use the setup code at `/sign-in` becomes the owner.
Until then, startup logs show the generated code or point to your
`CANON_SETUP_CODE` setting. Local passwords use scrypt. Others join by invitation.

Outside this volume, protect `.env`, optional `.env.integrations`, Docker
logs, and Caddy's `caddy_data` and `caddy_config` volumes. The installer pins
the release verification key in `.canon/release-signers`.

## What it connects to

### Installation and updates

The [installer](../scripts/selfhost/install.sh) fetches source from GitHub,
verifies the release tag, and pulls the image from `ghcr.io`. The `--domain`
option also pulls Caddy from Docker Hub, and so does
[`address.sh`](../scripts/selfhost/address.sh), which gives an existing install a
domain. Caddy then gets certificates from Let's Encrypt or ZeroSSL, which publish
the domain's name in the public certificate logs.
[Updates](updating.md) happen only when you run
[`update.sh`](../scripts/selfhost/update.sh), which contacts the same two hosts.
`npm run selfhost:releases` fetches tags.

**Release check.** When an admin opens Settings, Canon asks `github.com` for the
list of release tags and `api.github.com` for the ten newest tags, at most once a
day (once an hour after a failure). The [check](../src/lib/releaseCheck.ts)
sends no information about your install, its version or its data. GitHub sees your server's IP address, as with any request. Canon shows
only tags signed with the release key it shipped with, and shows nothing about
newer releases when it can't connect. To switch it off, set
`CANON_UPDATE_CHECK=off` in `.env` and run `docker compose up -d`.

[Building from source](../Dockerfile.selfhost) uses `ghcr.io`, `public.ecr.aws`,
Docker Hub, Debian and Ubuntu package mirrors, and `registry.npmjs.org`.
Fonts ship with the app. The record service includes
`@anthropic-ai/claude-code` even without a plan.

### Local mode and public lookups

The default startup probes and [health checks](../scripts/selfhost/health.mjs)
use in-container addresses. The image disables Next.js telemetry and the
Convex beacon. Local sign-in works without Clerk.

- **CRM checks** can send hostnames derived from a company's domain and name
  to `cloudflare-dns.com` and `*.my.salesforce.com`. **Website checks** can
  query the company site, linked job boards, `rdap.org`, and `web.archive.org`.
  Workspaces on the same installation share these cached results by domain.

  **In `release/2026-12-13`, opening an account can start both checks.**
  That release can include your installation URL in the `User-Agent` header
  on website requests. Check the [account page](../src/components/records/register-page.tsx)
  and [website fetcher](../convex/companyWebFactsFetch.ts) in your version.
- Research and module actions can fetch public URLs, including
  `api.usaspending.gov`. The browser can request company icons from
  `www.google.com/s2/favicons` on `/start`.
- Recipe and module installs and update checks can read `api.github.com`
  and `raw.githubusercontent.com`.

### Personal AI plans

The default Compose file leaves your host's Claude and Codex profiles
unmounted. After you [connect a plan](selfhost-integrations.md#connect-a-personal-ai-plan),
one action can make several model calls. Prompts can include questions, chat
history, record and conversation excerpts, buyer details, deal values, and
public page text.

- **ChatGPT** uses a device code. Convex polls for approval, exchanges
  the code, and refreshes tokens at `auth.openai.com`. The
  [model client](../engine/src/llm.ts) sends the access token, account ID,
  and inputs to `chatgpt.com/backend-api/codex/responses` with `store: false`.
  Scheduled deal work, agents, and analysis of connected conversations or
  calls can use a member's plan without another click. **Read websites** on
  Accounts and **Draft with ChatGPT** on a person's page run only on a click.
  They fetch the companies' public pages and send that text with the record's
  name, title and company. The first can also run a ChatGPT web
  search, and saves only the values you keep. [Finding companies and
  buyers](#search-for-companies-and-buyers) also runs only on a click, or when
  your agent starts it. **Draft an answer** sends the
  last ten messages of your conversation with that person. A draft isn't saved
  or sent.
- **Claude** runs when the [signed-in token owner](../convex/claudeAuth.ts)
  clicks a supported dashboard action: suggesting an ICP, reading company
  websites (without the web search), drafting an email or an answer, Ask Canon
  and its briefs, Challenge my ICP, deal drafts, and looking through up to ten
  of your connected conversations for deals and next steps. ChatGPT goes first
  when both are connected. Convex rejects agent credentials for
  this flow. It posts the user ID, decrypted setup token, prompt, and model
  to the record service's authenticated `/v1/claude-code/run` endpoint over
  loopback HTTP. The CLI receives the prompt on stdin and the token in
  `CLAUDE_CODE_OAUTH_TOKEN`. It contacts Anthropic and returns text and usage
  through the service.

- **Your own AI key** ([how it is kept](../convex/aiKey.ts)) runs when its
  signed-in owner presses one of the same actions, except looking through
  conversations, and no plan is connected. Saving it makes one small call
  that holds no records. Convex then sends the prompt and the key to one
  provider only: `api.openai.com/v1/responses` with `store: false`,
  `api.anthropic.com/v1/messages`, or `openrouter.ai/api/v1/chat/completions`,
  which passes the prompt on to a company that runs the model. No background
  job, agent or teammate can use it. Canon stores the key encrypted with its
  last four characters and doesn't log it or the provider's error text.

The runner gives Claude Code a minimal environment. It uses a temporary
directory for `HOME` and the working directory, then removes it. It disables
tools, MCP servers, connectors, Chrome, session persistence, telemetry, and
updates. **The child shares the container's user, filesystem, and network.**
Provider retention policies still apply.

Convex encrypts each user's plan tokens and stores metadata such as the
ChatGPT email or Claude token's last four characters. **Ask Canon** keeps
general threads in tab memory. Canon saves drafts and proposals in Convex.
**Deal chat** saves questions, answers, and sources there for users with
unrestricted read access to the deal. Owners can share chats read-only
with members who still have that access.

### A mailbox you link

Nothing here runs until someone [links a mailbox](selfhost-integrations.md#link-your-own-mailbox)
with an app password or by signing in with Google or Microsoft.

- **Contacts:** the IMAP and SMTP servers of that mailbox, over verified TLS,
  and DNS for the address's domain. For one signed in to with Google instead
  `accounts.google.com` in your browser, and `oauth2.googleapis.com` and
  `gmail.googleapis.com`. For Outlook and Microsoft 365
  `login.microsoftonline.com` and `graph.microsoft.com`, and for a file over
  3 MB the upload address Microsoft gives. No other company is involved.
  A calendar you bring in by signing in is read every ten minutes from
  `www.googleapis.com` or `graph.microsoft.com`, and stays apart from the
  mailbox. Canon asks to read events only, keeps the meetings with people it
  knows, and stores the tokens encrypted.
- **Sends:** a test email to yourself when you link, then each email you press
  **Send** on, with the copies and PDFs a deal's email has. An AI agent you
  connected can send one from it too, under the same approval as its other
  high-risk actions. Without a mail service on the install, it also sends you
  your own reminders and the meetings you plan, for your own calendar, to that mailbox's address and nobody else's. Sequences don't use it. If the
  server never confirms an email, Canon doesn't send it again.
- **Reads:** new mail in the inbox and Sent, every few minutes, without marking
  it read. Canon puts a copy of what it sent in Sent when your provider didn't.
  **Read my messages**, off until you turn it on, also reads the last 90 days
  of the inbox and Sent, then what is new in both once a day. In Gmail that
  read covers All Mail, archived mail included.
- **Stores:** the address, the server names, and the app password, or
  Google's or Microsoft's tokens and your app's client secret, encrypted with
  `token_encryption_key`. Emails you send go on the person's timeline
  with their text. A reply, bounce or out-of-office from someone in Canon goes
  there as its sender, subject, time and kind, and so does an email you send
  them from your own mail program. Received text and other mail are
  kept only when **Read my messages** is on.
- **ChatGPT:** when you connected a plan, a reply Canon can't place is sent to
  it once to tell whether it shows interest.
  With **Read my messages** on, it also gets each conversation, to look for
  people, deals and updates to suggest. A Claude plan gets one only when you
  press for it.
- **Jev:** only when the install has a `JEV_API_KEY` and **Read my messages** is
  on. TypeSafe's classifier (`api.typesafe.ai`) can get who a conversation
  ChatGPT reads is with, up to its last 6,000 characters, how many messages each
  side sent, and whether they are a customer or on an open deal. Where an admin lets updates from messages apply by
  themselves, it also gets each update and the words quoted for it.
- **Never:** the password, tokens and client secret aren't shown again, logged,
  or put in a workspace export. **Unlink** deletes the mailbox's password or
  tokens and stops the reading. Revoke them at your provider too.

Mail that a filter moves out of the inbox doesn't show as a reply.

### A CRM you connect

Nothing here runs until an admin [connects HubSpot or Salesforce](selfhost-integrations.md#bring-in-the-crm-you-use-now).

- **Contacts:** `api.hubapi.com`, or your Salesforce org's own address.
- **Reads:** companies, people, deals and their owners, then calls, meetings,
  notes, tasks, and emails and files if the key allows them. Syncs repeat in
  the background until you disconnect.
- **Stores:** those records, and the key or token encrypted with
  `token_encryption_key`. The key isn't shown again or put in a workspace
  export. A HubSpot key with only the scopes in the guide can't change
  anything there.

### Search for companies and buyers

Search is off until someone [turns it on](selfhost-integrations.md#turn-on-search-for-companies-and-buyers).
It runs on treg where there is a key, and otherwise on the ChatGPT plan of the
person who presses.

**On a ChatGPT plan**, nothing runs until a person, or their agent, starts a
search. Convex then:

- sends `chatgpt.com` the industries, countries, company sizes, exclusions and
  buyer roles you search for, and web searches with the names and websites of
  the companies it looks into. For companies you pick or paste, those are
  yours. It doesn't send who else is in your CRM;
- opens the pages the searches find and the companies' own sites, directly from
  your install, and sends their public text to ChatGPT to read;
- keeps a company only when a page names it and its own website opens, and a
  person only when one sentence on a page holds their name and role. It takes
  an email address only from a page. What ChatGPT writes itself is not kept;
- stops at about 10 companies. One search runs at most 32 web searches and
  opens at most 180 pages.

**Looking for a way to reach someone** without an email address runs on the same
plan, also only on a press, for up to 10 people at a time. Convex sends
`chatgpt.com` web searches with the person's name, their company's name and its
website: at most 3 searches a person. It opens at most 13 pages a person,
the company's own and those the searches find, directly from your install, and
sends none of their text anywhere. It saves an address, a LinkedIn profile or a
number only when a page or a search result shows it for that person at that
company. What was found and looked for is kept in Convex until the next look at
them. Guessing an address from colleagues' addresses happens in Convex alone.

The results of a search for companies and buyers, each with its page and sentence, wait in Convex for your review for
up to 14 days. The companies and people you leave out are remembered for 90
days, so the next search doesn't offer them again.

**With a treg key**, saved by an admin or set as `TREG_TOKEN`, Convex calls
`treg.to` instead. A search sends its filters, such as industries, company sizes,
countries, job titles, and the names or websites of companies you search at.
Each call carries your workspace's internal ID and the feature that made it.
treg passes the search to its data providers. Some background jobs also search
once a key is set. Canon encrypts a saved key in Convex and leaves it out of
workspace exports.

### Other integrations

[Workspace connections](../src/app/dashboard/integrations/catalog.ts) can
import leads from Explee and meetings from Granola or Avoma. They can send
audiences to Instantly, EmailBison, or Smartlead. [Optional integrations](selfhost-integrations.md)
can also contact other providers, Slack, webhook destinations, or a backup
bucket. Syncs, notifications, and backups can run in the background.
