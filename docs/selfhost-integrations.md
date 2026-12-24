# Optional integrations

For local sign-in and basic CRM work, leave `.env.integrations` absent and
skip account connections. [Public lookups](what-canon-runs.md#local-mode-and-public-lookups)
can still contact external sites.

## Check integration availability

Open **Integrations** (`/dashboard/integrations`). Under **Deployment
integrations**, **On** means the backend has the
[required settings](../convex/lib/integrationsAvailable.ts). This check
doesn't validate credentials or connect an account.

The Docker entrypoint sets `RECORD_SERVICE_URL` and generates
`RECORD_SERVICE_TOKEN` and `TOKEN_ENCRYPTION_KEY`. **Claude Code** needs all
three. **ChatGPT** needs just the encryption key. Both can show **On** on
a fresh install.

## Connect a personal AI plan

Review [what leaves your install](what-canon-runs.md#personal-ai-plans).
Both options use your plan limits without a deployment API key. Connect
over localhost or HTTPS. Keep personal tokens out of Compose files and chat.

- **ChatGPT** (`/dashboard/integrations/chatgpt`). Select **Connect ChatGPT**,
  then **Open ChatGPT sign-in**. Enter the displayed code and approve it at
  `auth.openai.com`. Wait for **Connected**. The main **Ask Canon** panel
  uses ChatGPT and can edit records with your permissions. It holds
  high-risk actions for approval. Background jobs can also use your plan.
  With no other key it suggests your ideal customer profile, reads company
  websites for the industry, country and size that ranking needs, and drafts
  an email on a person's page to copy or open in your own mail program.
- **Claude** (`/dashboard/integrations/claude`). Install Claude Code on your
  computer. Run `claude setup-token` in your terminal and follow the sign-in
  steps. Paste the result into **Claude setup token** and select **Connect Claude**.
  Canon checks the token format on save. A model call can still fail.

The [dashboard](../src/lib/use-click-plan.ts) prefers ChatGPT when both plans
are connected. With only Claude connected, use these buttons.

- **Ask with Claude Code** in **Deal chat** reads the records you can access.
- Look for **with Claude Code** on deal draft and redraft buttons. First-touch
  drafting can add people and steps to a deal. Sending is a separate action.
- In **Challenge my ICP**, look for **Uses your Claude plan via Claude Code**.
  Canon can check public pages and use treg, if configured, to size markets.

To remove a connection, open that plan's page and select **Disconnect**.
Canon deletes your stored connection. Calls in progress can finish. Saved
work and backups remain. Revoke credentials separately at the provider.
To remove a deal chat you own, use **Delete chat and messages**.

## Configure Docker Compose

Keep installation settings in `.env`. The installer writes `CANON_IMAGE`,
`FRONTEND_PORT`, and `SITE_URL`. [Compose](../docker-compose.yml) also reads
`CANON_SETUP_CODE` and `CANON_API_*` rate limits there.

- Changing `CANON_AUTH` from `local` requires a matching image build.
  Clerk uses `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` at build time and
  `CLERK_SECRET_KEY` and `CLERK_JWT_ISSUER_DOMAIN` at runtime.
- For an external recipe runtime, set `RECIPE_RUNTIME_URL` and
  `RECIPE_RUNTIME_SECRET`. Leave both unset for the built-in runtime.

For deployment keys, create `.env.integrations` next to `docker-compose.yml`
with mode `0600`. Add one `NAME=value` per line. Use single quotes around
values with literal dollar signs. Keep both files private and out of Git.

| Integration | Settings in `.env.integrations` |
| --- | --- |
| Stripe billing | `STRIPE_BILLING_KEY` |
| OpenRouter AI | `OPENROUTER_API_KEY` |
| treg data | `TREG_TOKEN` |
| Gmail, Outlook, and LinkedIn | `UNIPILE_API_KEY`, `UNIPILE_DSN` |
| Telnyx dialer | `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID` |
| Salesforce sign-in | `SALESFORCE_CLIENT_ID` |
| Postmark email | `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM_ADDRESS` |
| Email logging by BCC | `EMAIL_LOG_DOMAIN`, `EMAIL_LOG_SECRET` |
| ScrapingBee | `SCRAPINGBEE_API_KEY` |
| Jev | `JEV_API_KEY` |
| Metronome credits | `METRONOME_API_KEY` |
| Pi research | `CANON_PI_URL`, `CANON_PI_SECRET`, `CANON_PI_RESEARCH_ENABLED=true` |

Run `docker compose up -d` after adding or removing keys. Recheck
**Deployment integrations**. You can check the file from the host checkout.

```sh
node --env-file=.env.integrations --experimental-strip-types scripts/selfhost-doctor.ts
```

The doctor checks its process environment without printing values or calling
vendors. It cannot see keys generated inside Docker. Outside Compose, run
`npm run selfhost:doctor` with your backend environment exported.

## Other requirements

- OpenRouter can receive website text to identify staff, research prompts,
  and inputs to eligible module actions.
- Pi needs an HTTPS worker, a connected ChatGPT plan, and your organization
  ID in the comma-separated `CANON_PI_RESEARCH_ORGS`. The worker receives
  account names, domains, and research instructions.
- Paid treg calls require `TREG_PAID_CALLS=on`. In **Settings → Providers**,
  a workspace can supply a Deepline key for email lookups billed by Deepline.
- In **Integrations**, a workspace can supply a HubSpot private-app token,
  a Stripe restricted key, or its Salesforce External Client App's My Domain
  URL, consumer key, and secret. The separate Salesforce sign-in option
  supports PKCE with or without `SALESFORCE_CLIENT_SECRET`.
- [Logging email by BCC or forward](email-logging.md) requires a mail receiver.
  [Automated outbound email](self-hosting.md#automated-outbound-email) requires
  a dedicated HTTPS origin for unsubscribe links.
- For DuckDB snapshots, set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`,
  `BACKUP_S3_ACCESS_KEY_ID`, and `BACKUP_S3_SECRET_ACCESS_KEY`. For backups
  alone, set `PDL_INDEX_FROM_R2=0` to skip the startup prospect index fetch.
  Use a [volume backup](updating.md#back-up-and-restore) for a full restore.

Outside Docker, Convex can store records without the record service and run
first-party recipes in process. Modules with server code and executable
package installs need the recipe runtime.
