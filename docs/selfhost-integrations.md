# Optional integrations

Canon's CRM pages work without vendor keys. The capability registry in
`convex/lib/integrationsAvailable.ts` lists the required environment names for
billing, AI, data search, messaging, calls, and optional services. A capability
is on only when every required key is nonempty. Pi also requires its enable flag;
its existing organization allowlist still controls individual runs.

## Configure Docker Compose

Create `.env.integrations` next to `docker-compose.yml` with mode `0600`. Put
one `NAME=value` per line. For example, set `OPENROUTER_API_KEY` for OpenRouter,
`TREG_TOKEN` for treg, and both `UNIPILE_API_KEY` and `UNIPILE_DSN` for Unipile.
Use single quotes around values containing literal dollar signs. Keep the file
out of version control. The installer's `.env` continues to hold `CANON_IMAGE`,
`FRONTEND_PORT`, and `SITE_URL`.

| Integration | Settings |
| --- | --- |
| Stripe billing | `STRIPE_BILLING_KEY` |
| OpenRouter AI | `OPENROUTER_API_KEY` |
| treg data | `TREG_TOKEN` |
| Gmail, Outlook and LinkedIn | `UNIPILE_API_KEY`, `UNIPILE_DSN` |
| Telnyx dialer | `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID` |
| Salesforce sign-in | `SALESFORCE_CLIENT_ID` |
| Postmark email | `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM_ADDRESS` |
| Email logging by BCC | `EMAIL_LOG_DOMAIN`, `EMAIL_LOG_SECRET` |
| ScrapingBee | `SCRAPINGBEE_API_KEY` |
| Jev | `JEV_API_KEY` |
| Metronome credits | `METRONOME_API_KEY` |
| Pi research | `CANON_PI_URL`, `CANON_PI_SECRET`, `CANON_PI_RESEARCH_ENABLED=true` |

The Docker image configures `TOKEN_ENCRYPTION_KEY`, `RECORD_SERVICE_URL`,
`RECORD_SERVICE_TOKEN`, and the built-in recipe runtime. Put Compose settings
in `.env`. These include the Clerk keys, `CANON_SETUP_CODE`, the `CANON_API_*`
rate limits, and `RECIPE_RUNTIME_URL` and `RECIPE_RUNTIME_SECRET` for an external
recipe runtime.

For optional DuckDB workspace snapshots, put `BACKUP_S3_ENDPOINT`,
`BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, and `BACKUP_S3_SECRET_ACCESS_KEY`
in `.env.integrations`. Set `PDL_INDEX_FROM_R2=0` if the bucket is only for
backups. For a full installation backup, use the
[volume backup command](updating.md#back-up-and-restore).

Run `docker compose up -d` to apply changes, including when you remove a key.
Check the Integrations page for the running backend's status. From the host
checkout, you can also inspect the keys in the file:

```sh
node --env-file=.env.integrations --experimental-strip-types scripts/selfhost-doctor.ts
```

## Check integration availability

For an install without Compose, run `npm run selfhost:doctor` with your backend
environment exported, or use Node's `--env-file` option with
`scripts/selfhost-doctor.ts`. The command reads the current process environment
and prints capability status without displaying values or contacting vendors.

The Integrations page shows the running backend's status and required key names.
`integrationsAvailable:status` returns booleans only. A key's presence means the
integration can be configured; it does not verify the key or connect an account.
ChatGPT requires `TOKEN_ENCRYPTION_KEY` for stored credentials and a separate
per-user ChatGPT login. OpenRouter research uses `OPENROUTER_API_KEY`. Salesforce
needs no deployment key: a workspace connects with its own External Client App
(client-credentials flow) by pasting its My Domain URL, consumer key and secret.
`SALESFORCE_CLIENT_ID` only adds the "Connect Salesforce" sign-in button; its
client secret is optional for the PKCE flow.
The existing treg paid-call switch, permissions, approvals, and organization
allowlists still apply.

Without the record service, records use the existing Convex-backed store.
The Docker image starts the recipe runtime itself (see
[Self-host CanonCRM](self-hosting.md)). A backend run without it keeps first-party
recipe code in process; modules that declare server code are unavailable. Declarative modules such as
Reports remain available. Installing executable packages requires the runtime. Missing
vendor keys hide controls or show a needs-key note. Scheduled vendor workers
skip unavailable capabilities.

Logging email by BCC or forward needs `EMAIL_LOG_DOMAIN` and
`EMAIL_LOG_SECRET`, and something that receives mail for that domain and
posts it to Canon. [Logging email by BCC or forward](email-logging.md) shows
how to wire a Cloudflare Email Worker, a mail server or Postmark.
