# Headless E2E with Digital Twins

Scenarios drive CanonCRM programmatically as a user does (through Convex functions, signed HTTP
webhook endpoints, and Next.js API routes, with no browser), signed in by the local stack's dev auth
bypass. Every third-party API Canon integrates with is backed by a stateful **digital twin**
(`packages/twins`):

- **CRM:** HubSpot (OAuth 2.0 + rotating refresh + CRM v3 CRUD/search/batch/associations), Salesforce
  (OAuth 2.0 + PKCE + client credentials + full `packages/sf-sim` REST/SOQL/Bulk/CDC).
- **Billing & Revenue:** Stripe (customer revenue + CanonCRM billing SDK + Idempotency-Key + rotating
  OAuth refresh tokens + real HMAC-SHA256 webhook signing), Metronome (catalog, customers, contracts,
  prepaid commits with 409 idempotency, usage ingest, net balance).
- **Messaging & Outreach:** Slack (Web API + incoming webhooks sharing one channel/message store),
  Unipile (Gmail, Outlook, LinkedIn + hosted auth link completion callbacks + inbound reply webhooks),
  Postmark (outbound + inbound BCC webhook), Resend, Instantly, Smartlead, EmailBison, Explee.
- **Calls & Voice:** Granola, Avoma, Chorus, Fathom, and Telnyx Call Control v2 (with real Ed25519
  webhook signing).
- **Signals, Enrichment, AI & Auth:** Greenhouse, Lever, Ashby, treg, Apollo, Exa, deterministic
  scriptable LLM twins (OpenRouter, OpenAI, Anthropic, ChatGPT Codex, Jev), Clerk (API + Svix
  webhooks), and GitHub.

## Running locally

    npm run dev:isolated -- --background   # starts the local stack + twins
    npm run e2e:headless                   # runs every e2e/headless/*.e2e.ts serially
    npm run e2e:headless -- stripe         # runs scenarios matching "stripe"

## How the base-URL swap works

`convex/lib/twins.ts` rewrites third-party hosts to `CANON_TWINS_URL/<service>/...`. It is strictly
fail-closed: it is ignored unless `FSGTM_ENABLE_DEMO_DATA=true` and `CANON_AUTH` is not `"local"` or
`"convex"`, so dev and production always reach real hosts.

During `npm run e2e:headless`, the runner applies `CANON_TWINS_MODE=e2e` and deterministic dummy
credentials to the local anonymous Convex deployment, then restores the previous local env on exit.

## Writing scenarios and per-test twins

- Full-stack scenarios live in `e2e/headless/*.e2e.ts` and use `createDriver()` from
  `e2e/headless/driver.ts`. Each scenario resets the twins (`twins.reset(seed)`), exercises user-level
  behavior through `canon.*`, injects faults or concurrency barriers (`twins.injectFault`,
  `twins.addBarrier`) for deterministic race-condition tests, and asserts both Canon state and twin
  state.
- Standalone per-test HTTP twin servers can be spawned directly with
  `const srv = await startTwins({ port: 0, seed })` from `packages/twins/src/index.ts`.

A daily scheduled workflow runs the headless suite plus Bombadil UI exploration against `main` and
opens or updates an `e2e-daily` issue on failure.

`npm run e2e:headless -- treg-prices` reads treg's real public catalog because the twin cannot
detect price changes. The scenario runs outside Convex and sends only endpoint IDs in unauthenticated
GET requests. It never buys data. It reports unavailable prices as `not checked` and fails for a
price above a call's limit or a new endpoint missing from the list.
