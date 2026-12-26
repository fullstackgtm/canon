import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { buyerTargets, verifyBrief } from "../convex/lib/onboardingBrief.ts";

const sources = [
  {
    url: "https://vendor.example/",
    text: "Scheduling software for distributed software sales teams.",
  },
];
const citations = [{ source: 0, quote: sources[0].text }];
const targets = buyerTargets(
  { name: "Software", persona: { titleKeywords: ["Revenue Operations"] } },
  [{ id: "seg-computer-software-smb", name: "Software · SMB" }],
  [
    {
      name: "Example",
      domain: "example.test",
      industry: "computer software",
      employees: 100,
    },
  ],
);
const response = {
  positioning: [
    { kind: "claim", text: "Scheduling for sales teams", citations },
    {
      kind: "recommendation",
      text: "Lead with distributed team coordination",
      citations,
    },
  ],
  drafts: [
    {
      target: 0,
      pain: "Does coordinating calendars slow your team?",
      subject: "Team scheduling",
      body: "Does coordinating a distributed software sales team's calendars cause friction? Could we compare approaches?",
      positioningIndex: 1,
      citations,
    },
  ],
};
test("brief publication verifies quotes and binds drafts to real persona/account targets without email addresses", () => {
  const brief = verifyBrief(response, sources, targets);
  assert.equal(brief.drafts[0].persona, "Revenue Operations");
  assert.equal(brief.drafts[0].account.domain, "example.test");
  assert.deepEqual(brief.positioning[0].evidence, [
    { url: sources[0].url, quote: sources[0].text },
  ]);
  for (const bad of [
    {
      ...response,
      positioning: [
        {
          ...response.positioning[0],
          citations: [
            {
              source: 0,
              quote: "This was invented and never appeared on the site.",
            },
          ],
        },
        response.positioning[1],
      ],
    },
    { ...response, drafts: [{ ...response.drafts[0], target: 4 }] },
    {
      ...response,
      drafts: [
        {
          ...response.drafts[0],
          body: "Please contact a real person at real@example.test for the scheduling project.",
        },
      ],
    },
    { ...response, drafts: [] },
  ])
    assert.throws(() => verifyBrief(bad, sources, targets));
});

test("waitlist validates, rate limits, retains research privately, and only a verified invited identity can claim", async () => {
  const user = { _id: "u", orgId: "org", role: "custom", capabilities: ["imports.run"] };
  let identity: { email: string; emailVerified: boolean } | null = {
    email: "founder@vendor.example",
    emailVerified: true,
  };
  const fn = loadConvex(["researchSessions.ts"], {
    "moduleDefaults.ts": (real) => ({
      ...real,
      applyStartingPlan: async () => {},
    }),
    "lib.ts": (real) => ({
      ...real,
      requireUser: async () => user,
      getCurrentUser: async () => user,
      agentClientOf: async () => null,
    }),
  })["researchSessions.ts"];
  const db = memoryDb({
    organizations: [{ _id: "org", createdAt: 1 }, { _id: "other-org", createdAt: 3 }],
    researchSessions: [
      {
        _id: "s",
        token: "t",
        domain: "vendor.example",
        status: "deriving",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  });
  const scheduled: unknown[][] = [];
  const ctx = {
    db,
    auth: { getUserIdentity: async () => identity },
    scheduler: {
      runAfter: async (...args: unknown[]) => {
        scheduled.push(args);
      },
    },
  };
  await fn.patchFromPipeline.handler(ctx, {
    sessionId: "s", event: { kind: "fetch", text: "Reading" },
  });
  assert.equal((await db.get("s"))?.firstResultAt, undefined);
  await fn.patchFromPipeline.handler(ctx, { sessionId: "s", tamTotal: 0 });
  const firstResult = (await db.get("s"))?.firstResultAt;
  assert.equal(typeof firstResult, "number");
  for (const email of [
    "bad",
    "person@gmail.com",
    "x".repeat(255) + "@vendor.example",
  ])
    await assert.rejects(fn.joinWaitlist.handler(ctx, { token: "t", email }));
  await assert.rejects(
    fn.joinWaitlist.handler(ctx, {
      token: "t",
      email: "founder@vendor.example",
      website: "bot",
    }),
  );
  await assert.rejects(fn.claim.handler(ctx, { token: "t" }));
  assert.equal(await fn.claimAccess.handler(ctx, { token: "t" }), false);
  await fn.joinWaitlist.handler(ctx, {
    token: "t",
    email: "FOUNDER@vendor.example",
    role: "Founder",
    teamSize: "5",
  });
  await fn.joinWaitlist.handler(ctx, {
    token: "t",
    email: "founder@vendor.example",
  });
  assert.equal(db.rows("researchWaitlist").length, 1);
  assert.equal(db.rows("researchWaitlist")[0].email, "founder@vendor.example");
  await fn.patchFromPipeline.handler(ctx, { sessionId: "s", tamTotal: 3 });
  assert.equal((await db.get("s"))?.firstResultAt, firstResult);
  const segment = { id: "sales", name: "Sales teams", count: 3 };
  await db.patch("s", { createdAt: 2, status: "ready", segments: [segment] });
  const publicSession = await fn.get.handler(ctx, { token: "t" });
  assert.equal(publicSession.waitlisted, true);
  assert.equal(publicSession.firstResultAt, undefined);
  assert.ok(!JSON.stringify(publicSession).includes("founder@vendor.example"));
  assert.deepEqual(
    scheduled.map((call) => ({ ...(call[2] as object) })),
    [{ email: "founder@vendor.example", domain: "vendor.example", role: "Founder", teamSize: "5" }],
    "waitlisting only posts the new signup to Slack once; no imports or contact lookups",
  );
  await db.patch(db.rows("researchWaitlist")[0]._id, { invitedAt: Date.now() });
  await db.patch("s", { invitedEmail: "founder@vendor.example" });
  for (const wrong of [
    null,
    { email: "other@vendor.example", emailVerified: true },
    { email: "founder@vendor.example", emailVerified: false },
  ]) {
    identity = wrong;
    assert.equal(await fn.myInvitation.handler(ctx, {}), null);
    assert.equal(await fn.claimAccess.handler(ctx, { token: "t" }), false);
    await assert.rejects(fn.claim.handler(ctx, { token: "t" }));
  }
  identity = { email: "founder@vendor.example", emailVerified: true };
  assert.equal(await fn.claimAccess.handler(ctx, { token: "t" }), true);
  await fn.joinWaitlist.handler(ctx, {
    token: "t",
    email: "founder@vendor.example",
  });
  await assert.rejects(
    fn.joinWaitlist.handler(ctx, {
      token: "t",
      email: "founder@vendor.example",
    }),
  );
  const invitation = await fn.myInvitation.handler(ctx, {});
  assert.equal(invitation.token, "t");
  const original = { ...await db.get("org") };
  for (const capability of ["imports.run", "strategy.edit"]) {
    user.capabilities = [capability];
    await assert.rejects(fn.claim.handler(ctx, invitation), /permission to import/);
  }
  user.capabilities = ["imports.run", "strategy.edit"];
  await db.insert("rolePermissions", { orgId: "org", role: user.role, rules: [{ object: "account", visibility: "own" }] });
  await assert.rejects(fn.claim.handler(ctx, invitation), /only some records/);
  assert.equal((await fn.myInvitation.handler(ctx, {})).token, "t");
  assert.equal(scheduled.length, 1);
  user.orgId = "other-org";
  const destination = { ...await db.get("other-org") };
  const result = await fn.claim.handler(ctx, { ...invitation, existingWorkspace: true });
  assert.deepEqual({ ...await db.get("other-org") }, destination);
  assert.equal(result.redirect, "/dashboard/accounts?segment=sales");
  assert.equal(await fn.myInvitation.handler(ctx, {}), null);
  assert.deepEqual({ ...(await fn.forMyOrg.handler(ctx, {})).segments[0] }, segment);
  assert.equal((await db.get("s"))?.preparationKey, "s-claim");
  assert.ok(Number((await db.get("s"))?.preparationExpiresAt) > Date.now());
  assert.equal(scheduled.length, 2);
  assert.equal(String(scheduled[1][1]), "internal.recordActions.importSession");
  user.capabilities = [];
  assert.equal(
    (await fn.claim.handler(ctx, { token: "t" })).alreadyClaimed,
    true,
  );
  assert.equal(scheduled.length, 2);
  user.orgId = "org";
  assert.deepEqual({ ...await db.get("org") }, original);
  assert.equal(await fn.forMyOrg.handler(ctx, {}), null);
  await assert.rejects(fn.claim.handler(ctx, { token: "t" }));
  for (const briefStatus of ["pending", "ready", "unavailable"]) {
    const sourceId = await db.insert("researchSessions", {
      token: `source-${briefStatus}`,
      domain: `${briefStatus}.example`,
      status: "ready",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      briefStatus,
      ...(briefStatus === "ready"
        ? { brief: verifyBrief(response, sources, targets) }
        : {}),
    });
    const scheduledBefore: number = scheduled.length;
    const cached = await fn.start.handler(ctx, {
      domain: `${briefStatus}.example`,
      ipHash: `network-${briefStatus}`,
    });
    let copy = await fn.get.handler(ctx, { token: cached.token });
    assert.equal(copy.briefStatus, briefStatus);
    assert.equal(copy.invited, false);
    assert.equal(copy.waitlisted, false);
    const started = scheduled.slice(scheduledBefore);
    assert.deepEqual(started.filter((call) => String(call[1]).includes("notifyDomain")).map((call) => ({ ...(call[2] as object) })), [{ domain: `${briefStatus}.example`, cached: true }]);
    assert.equal(
      started.filter((call) => !String(call[1]).includes("notifyDomain")).length,
      1,
      "cached briefs never start a duplicate model call",
    );
    if (briefStatus === "pending") {
      await db.patch(sourceId, {
        briefStatus: "ready",
        brief: verifyBrief(response, sources, targets),
      });
      copy = await fn.get.handler(ctx, { token: cached.token });
      assert.equal(copy.briefStatus, "ready");
      assert.equal(copy.brief.drafts[0].persona, "Revenue Operations");
    }
  }
});

test("waitlist Slack text cannot ping the channel", async () => {
  const { waitlistSlackText } = await import("../convex/lib/waitlistSlackText.ts");
  const text = waitlistSlackText({ email: "a@vendor.example", domain: "vendor.example", role: "<!channel>" });
  assert.ok(!text.includes("<!channel>") && text.includes("&lt;!channel&gt;"));
});

test("joining emails an address its research link once, says the same for a known address, and nothing while switched off", async () => {
  const env = { CANONCRM_LOCAL_STACK: "", FSGTM_ENABLE_DEMO_DATA: "", CONVEX_SITE_URL: "https://convex.example", WAITLIST_EMAIL: "on", POSTMARK_SERVER_TOKEN: "t", POSTMARK_FROM_ADDRESS: "canon@example.test", APP_URL: "https://canon.example" };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const db = memoryDb({
    researchSessions: ["a", "b", "c", "d", "e"].map((id) => ({ _id: id, token: `token-${id}`, domain: `${id}.example`, status: "ready", createdAt: Date.now() })),
  });
  const scheduled: unknown[] = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, fn: unknown, args: unknown) => { if (String(fn) === "internal.waitlistEmail.send") scheduled.push({ ...(args as object) }); } } };
  const { joinWaitlist } = loadConvex(["researchSessions.ts"])["researchSessions.ts"];
  const join = async (id: string, email: string) => ({ ...(await joinWaitlist.handler(ctx, { token: `token-${id}`, email, role: "Free money at evil.example" })) });
  try {
    const first = await join("a", "Robin@made-up.example");
    assert.deepEqual(scheduled, [{ to: "robin@made-up.example", token: "token-a", attempt: 1 }]);
    assert.deepEqual(await join("b", "robin+again@made-up.example"), first);
    assert.equal(scheduled.length, 1);
    // Nothing is promised, or used up, where Canon can't send or the email is switched off.
    for (const [id, off] of [["c", "POSTMARK_SERVER_TOKEN"], ["d", "CONVEX_SITE_URL"], ["e", "WAITLIST_EMAIL"]] as const) {
      delete process.env[off];
      assert.deepEqual(await join(id, "sam@made-up.example"), { saved: true, emailed: false });
      process.env[off] = env[off];
    }
    assert.equal(scheduled.length, 1);
  } finally {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
