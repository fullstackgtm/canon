# Local CRM smoke

Run `npm run dev:setup`, `npx playwright install chromium`, then
`npm run dev:isolated -- --background` and `npm run e2e:smoke`.
Stop the stack with `npm run dev:stop` afterwards.

The CRM Chromium test reads this worktree's port from `.devstack/ports.env`.
Use the default demo auth mode and seeded workspace. It follows `/sign-in` to
the dashboard, loads Companies, People and Deals with actual record rows, and
opens a company record. Browser console errors and uncaught exceptions fail it.
There are no external services or fake Salesforce fixtures in this suite.

CI wiring is deferred. A runner needs the anonymous local Convex backend,
record service, Wrangler runtime and Playwright Chromium with OS dependencies,
plus stack lifecycle cleanup even on failure. Measure cold startup and memory
on jog before adding that work to PR admission. This local run uses the full
isolated stack; it does not prove real Clerk authentication or OAuth callbacks.

## Dashboard script policy trial

Run `npm run e2e:smoke -- --grep "dashboard CSP trial"` on the isolated stack.
The test opts into the trial in development, checks Next's inline bootstrap
nonce and prints a count of report-only script violations through the first
rendered record. A separate inline click handler must run and raise the count.
This control detects silent reporting failures. Chromium may report a single
action more than once. The count measures events, not distinct bugs.

Hosted production builds apply the trial after Clerk protection on full
dashboard GET navigations with `Sec-Fetch-Dest: document`. Development
allows eval for hot reload. Client navigation keeps the original document's
policy. Static pages, visitor routes, self-hosted deployments and other auth
modes remain outside the trial. The enforced policy still allows inline scripts.

Keep the `canon-local-only` group unregistered at the app and proxy.
Native reports can include record URLs, query strings and referrers. The test
disables traces and counts browser events in memory. Never upload event objects,
HTML, console dumps or CSP headers. There is no fleet telemetry.

Before enforcement, repeat the check with a signed-in test account on a
production build. Check hard reloads, client navigation, Clerk renewal,
BugDrop and the dialer in supported browsers. Confirm the edge registers no
destination for this group. Investigate every unexpected script event and
require a working positive control and zero unexplained events before a
separate enforcement change. Keep the current policy on untested routes.
To roll back, remove the trial from the proxy and leave the enforced headers intact.
