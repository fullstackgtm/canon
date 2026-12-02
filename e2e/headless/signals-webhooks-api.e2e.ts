// Cross-surface end-to-end: Clerk Svix-signed webhook lifecycle (/clerk-webhook), OAuth callback
// redirects (/api/{hubspot,salesforce,stripe}/callback), Next.js /api/public/version, and ATS hiring
// signal discovery against Greenhouse/Lever/Ashby digital twins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId } from "./harness.ts";

test("Clerk Svix webhooks, OAuth HTTP redirects, Next.js version route, and ATS hiring signals", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const atsSlug = `twinhire${id.slice(-6)}`;
  const atsDomain = `${atsSlug}.example`;

  await canon.twins.reset({
    signals: {
      greenhouse: {
        [atsSlug]: [
          {
            id: 9001,
            title: "Enterprise Account Executive",
            location: "San Francisco, CA",
            absoluteUrl: `https://boards.greenhouse.io/${atsSlug}/jobs/9001`,
            content: `Join ${atsSlug} (${atsDomain}) as an Enterprise Account Executive.`,
          },
          {
            id: 9002,
            title: "Sales Development Representative",
            location: "Remote",
            absoluteUrl: `https://boards.greenhouse.io/${atsSlug}/jobs/9002`,
            content: `Growing sales team at ${atsDomain}.`,
          },
        ],
      },
    },
  });

  // 1. Clerk Svix webhook: tampered signature is refused with 401; valid Svix-signed event is accepted with 200.
  const badClerk = await canon.twins.clerkDeliverWebhook({
    type: "organization.created",
    data: { id: `org_twin_${id}`, name: `Clerk Twin Org ${id}`, slug: `clerk-twin-${id}` },
    tamperSignature: true,
  });
  assert.equal(badClerk.status, 401, "tampered Svix Clerk webhook rejected");

  const okClerk = await canon.twins.clerkDeliverWebhook({
    type: "organization.created",
    data: { id: `org_twin_${id}`, name: `Clerk Twin Org ${id}`, slug: `clerk-twin-${id}` },
  });
  assert.equal(okClerk.status, 200, `valid Svix Clerk webhook failed: ${okClerk.body}`);

  // 2. OAuth HTTP callback redirect routes preserve code/state and redirect to app origin without leaking referrer.
  for (const provider of ["hubspot", "salesforce", "stripe"] as const) {
    const res = await canon.http.get(`/api/${provider}/callback?code=abc123&state=deadbeef`);
    assert.equal(res.status, 302, `${provider} OAuth callback returns 302 redirect`);
    const loc = res.headers.get("location") ?? "";
    assert.ok(loc.includes(`/api/integrations/oauth/${provider}`), `redirects to Next.js OAuth handler: ${loc}`);
    assert.ok(loc.includes("code=abc123") && loc.includes("state=deadbeef"), "preserves code and state");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  }

  // 3. Next.js app endpoint responds cleanly on the local stack.
  const ver = await canon.next.get("/api/public/version");
  assert.equal(ver.status, 200, "Next.js /api/public/version responds 200");

  // 4. ATS hiring signal discovery against Greenhouse twin.
  await canon.crm.upsertAccount({ name: `Twin Hire ${id}`, domain: atsDomain }, `ats-acc-${id}`);
  await canon.signals.setEnabled(true);
  await canon.signals.checkNow();

  await canon.eventually(
    "Greenhouse twin probed by Canon signals worker",
    async () => {
      const ghCalls = await canon.twins.calls("greenhouse");
      return ghCalls.some((c) => c.path.includes(atsSlug) && c.status === 200);
    },
    45_000,
  );
});
