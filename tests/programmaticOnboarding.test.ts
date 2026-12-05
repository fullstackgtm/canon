import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import {
  buildOnboardingResultSnapshot,
  extractXMentionEventsFromWebhook,
  formatOnboardingXReply,
  parseXMention,
} from "../convex/lib/programmaticOnboarding.ts";
import {
  buildOAuth1Header,
  computeXWebhookCrcResponse,
  fetchRecentMentions,
  postXReply,
  verifyXWebhookSignature,
} from "../convex/lib/xClient.ts";

test("parseXMention extracts target domain and lead count while blocking retweets, self-mentions, and invalid domains", () => {
  assert.deepEqual(
    parseXMention({
      text: "hey @canoncrm research 5 leads for vendor.example",
      authorHandle: "alice",
      botHandle: "canoncrm",
    }),
    { ok: true, domain: "vendor.example", leadCount: 5, intent: "research_leads" },
  );

  assert.deepEqual(
    parseXMention({
      text: "@CanonCRM find 15 leads for https://www.Stripe.com/pricing",
      authorHandle: "bob",
      botHandle: "canoncrm",
    }),
    { ok: true, domain: "stripe.com", leadCount: 10, intent: "research_leads" },
  );

  assert.deepEqual(
    parseXMention({
      text: "@canoncrm onboard linear.app",
      authorHandle: "bob",
      botHandle: "canoncrm",
    }),
    { ok: true, domain: "linear.app", leadCount: 5, intent: "onboard" },
  );

  // Prevents infinite bot reply loops, retweets, missing mentions, and private domains.
  assert.deepEqual(
    parseXMention({ text: "hey @canoncrm research 5 leads for vendor.example", authorHandle: "@CanonCRM", botHandle: "canoncrm" }),
    { ok: false, reason: "self_mention" },
  );
  assert.deepEqual(
    parseXMention({ text: "RT @alice: hey @canoncrm research 5 leads for vendor.example", authorHandle: "carol", botHandle: "canoncrm" }),
    { ok: false, reason: "retweet" },
  );
  assert.deepEqual(
    parseXMention({ text: "research 5 leads for vendor.example", authorHandle: "alice", botHandle: "canoncrm" }),
    { ok: false, reason: "missing_bot_mention" },
  );
  assert.deepEqual(
    parseXMention({ text: "hey @canoncrm check https://x.com/vendorco and localhost", authorHandle: "alice", botHandle: "canoncrm" }),
    { ok: false, reason: "missing_domain" },
  );
  assert.deepEqual(
    parseXMention({ text: "hey @canoncrm email me at alice@vendor.example", authorHandle: "alice", botHandle: "canoncrm" }),
    { ok: false, reason: "missing_domain" },
  );
});

test("buildOnboardingResultSnapshot bounds leads, joins brief outreach, and keeps X replies <= 280 chars", () => {
  const preview = Array.from({ length: 8 }, (_, idx) => ({
    name: `Target Company With A Reasonably Long Name ${idx + 1}`,
    domain: `target-${idx + 1}.example`,
    industry: "software development",
    employees: (idx + 1) * 250,
    country: "united states",
    fit: Number((0.95 - idx * 0.05).toFixed(3)),
    segmentIds: ["seg-software-mid"],
  }));

  const snapshot = buildOnboardingResultSnapshot({
    session: {
      domain: "vendor.example",
      companyFinding: {
        name: "VendorCo",
        summary: "Creative data platform for enterprise marketers.",
        evidence: [{ url: "https://vendor.example/", quote: "Intelligent creative platform." }],
      },
      icp: {
        name: "Enterprise marketing",
        persona: { titleKeywords: ["VP Marketing", "Head of Creative"] },
      },
      tamTotal: 1420,
      filter: { saturated: true },
      segments: [{ id: "seg-software-mid", name: "Software · Mid-market", count: 8 }],
      preview,
      briefStatus: "ready",
      brief: {
        positioning: [
          {
            kind: "recommendation",
            text: "Lead with measurable creative ROI.",
            evidence: [{ url: "https://vendor.example/", quote: "Intelligent creative platform." }],
          },
        ],
        drafts: [
          {
            segment: "Software · Mid-market",
            persona: "VP Marketing",
            account: { name: preview[0]!.name, domain: preview[0]!.domain },
            pain: "How are you tying creative iterations to ad ROAS?",
            subject: "Creative ROI",
            body: "Quick question on how your team measures creative performance across paid channels.",
            positioningIndex: 0,
            evidence: [{ url: "https://vendor.example/", quote: "Intelligent creative platform." }],
          },
        ],
      },
    },
    requestedLeadCount: 5,
    shareUrl: "https://canoncrm.com/start/abc123token",
    includeLinkInReply: true,
  });

  assert.equal(snapshot.leads.length, 5);
  assert.equal(snapshot.leads[0]!.segment, "Software · Mid-market");
  assert.equal(snapshot.leads[0]!.painHypothesis, "How are you tying creative iterations to ad ROAS?");
  assert.equal(snapshot.leads[1]!.persona, "VP Marketing / Head of Creative");
  assert.ok(snapshot.replyText.length <= 280, `replyText was ${snapshot.replyText.length} chars`);
  assert.ok(snapshot.replyThread.every((tweet) => tweet.length <= 280));

  const linkFree = formatOnboardingXReply({
    domain: "vendor.example",
    companyName: "VendorCo",
    tamTotal: 1420,
    leads: snapshot.leads,
    shareUrl: "https://canoncrm.com/start/abc123token",
    includeLink: false,
  });
  assert.ok(!linkFree.replyText.includes("https://"), "link-free reply omits URL to avoid X link-post surcharge");
  assert.ok(linkFree.replyThread.length >= 2 && linkFree.replyThread[1]!.includes("https://canoncrm.com/start/abc123token"));
});

test("programmatic onboarding runs end-to-end: deduplicates X mentions, enforces rate limits, syncs stored results, and triggers reply delivery", async () => {
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test-openrouter-key";
  try {
    const loaded = loadConvex(["programmaticOnboarding.ts", "researchSessions.ts"]);
    const po = loaded["programmaticOnboarding.ts"]!;
    const rs = loaded["researchSessions.ts"]!;
    const db = memoryDb({});
    const scheduled: Array<[number, string, unknown]> = [];
    const ctx = {
      db,
      scheduler: {
        runAfter: async (delay: number, ref: unknown, args: unknown) => {
          scheduled.push([delay, String(ref), args]);
        },
      },
    };

    const intake = await po.ingestXMention.handler(ctx, {
      tweetId: "1890001",
      text: "hey @canoncrm research 5 leads for vendor.example",
      authorHandle: "founder",
      authorId: "u1",
      replyMode: "auto",
    });
    assert.equal(intake.accepted, true);
    assert.equal(intake.deduplicated, false);
    assert.equal(intake.domain, "vendor.example");
    assert.equal(intake.leadCount, 5);
    assert.equal(intake.status, "running");
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]![1], "internal.researchSessionActions.run");

    // Same tweetId must deduplicate without creating a second session or run.
    const dup = await po.ingestXMention.handler(ctx, {
      tweetId: "1890001",
      text: "hey @canoncrm research 5 leads for vendor.example",
      authorHandle: "founder",
    });
    assert.equal(dup.accepted, true);
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.runId, intake.runId);
    assert.equal(db.rows("onboardingRuns").length, 1);

    // Simulate researchSessions pipeline completing, then brief settling.
    await rs.patchFromPipeline.handler(ctx, {
      sessionId: intake.sessionId,
      status: "ready",
      icpSource: "llm",
      companyFinding: {
        name: "VendorCo",
        summary: "Creative intelligence platform.",
        evidence: [{ url: "https://vendor.example/", quote: "Creative intelligence platform." }],
      },
      icp: { name: "Enterprise Marketing", persona: { titleKeywords: ["VP Marketing"] } },
      tamTotal: 500,
      segments: [{ id: "seg-software-ent", name: "Software · Enterprise", count: 2 }],
      preview: [
        { name: "Acme Corp", domain: "acme.example", employees: 1200, fit: 0.92, segmentIds: ["seg-software-ent"] },
        { name: "Globex", domain: "globex.example", employees: 800, fit: 0.85, segmentIds: ["seg-software-ent"] },
      ],
    });
    assert.ok(
      scheduled.some(([, ref]) => ref === "internal.programmaticOnboarding.syncFromSession"),
      "patchFromPipeline schedules onboardingRun sync for linked runs",
    );

    // First sync before brief settles keeps run in `running` while saving interim result.
    await po.syncFromSession.handler(ctx, { sessionId: intake.sessionId });
    let stored = await po.getRun.handler(ctx, { runId: intake.runId });
    assert.equal(stored.status, "running");
    assert.equal(stored.result.leads.length, 2);

    // Once brief settles as ready/unavailable, sync transitions to `completed` and schedules X reply delivery once.
    await rs.saveBrief.handler(ctx, { sessionId: intake.sessionId, status: "unavailable" });
    await po.syncFromSession.handler(ctx, { sessionId: intake.sessionId });
    stored = await po.getRun.handler(ctx, { runId: intake.runId });
    assert.equal(stored.status, "completed");
    assert.equal(stored.result.company.name, "VendorCo");
    assert.equal(stored.result.leads[0].domain, "acme.example");
    assert.ok(stored.result.replyText.includes("VendorCo"));
    assert.equal(
      scheduled.filter(([, ref]) => ref === "internal.programmaticOnboardingActions.deliverXReply").length,
      1,
      "deliverXReply scheduled exactly once on completion",
    );

    // Per-author rate limit (3/hr) blocks the 4th unique mention from the same handle.
    for (const [idx, domain] of ["alpha.example", "beta.example"].entries()) {
      const ok = await po.ingestXMention.handler(ctx, {
        tweetId: `189000${idx + 2}`,
        text: `@canoncrm research 3 leads for ${domain}`,
        authorHandle: "founder",
      });
      assert.equal(ok.accepted, true);
    }
    const blocked = await po.ingestXMention.handler(ctx, {
      tweetId: "1890009",
      text: "@canoncrm research 3 leads for gamma.example",
      authorHandle: "founder",
    });
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.reason, "author_rate_limited");
  } finally {
    if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouter;
  }
});

test("HTTP bearer auth, X webhook CRC/signature verification, and OAuth 1.0a reply client fail closed", async () => {
  const routes = loadConvex(["lib/programmaticOnboardingRoutes.ts"])["lib/programmaticOnboardingRoutes.ts"] as unknown as {
    authorizeProgrammaticRequest: (req: Request, env: Record<string, string | undefined>) => Response | null;
    handleXWebhookCrc: (req: Request, env: Record<string, string | undefined>) => Promise<Response>;
    handleXWebhookPost: (ctx: unknown, req: Request, env: Record<string, string | undefined>) => Promise<Response>;
  };
  // Programmatic bearer auth fails closed when token unset or wrong.
  const noConfig = routes.authorizeProgrammaticRequest(new Request("https://example.test/api/programmatic-onboarding/runs"), {});
  assert.equal(noConfig?.status, 503);
  const badAuth = routes.authorizeProgrammaticRequest(
    new Request("https://example.test/api/programmatic-onboarding/runs", { headers: { authorization: "Bearer wrong" } }),
    { PROGRAMMATIC_ONBOARDING_TOKEN: "secret-123" },
  );
  assert.equal(badAuth?.status, 401);
  const goodAuth = routes.authorizeProgrammaticRequest(
    new Request("https://example.test/api/programmatic-onboarding/runs", { headers: { authorization: "Bearer secret-123" } }),
    { PROGRAMMATIC_ONBOARDING_TOKEN: "secret-123" },
  );
  assert.equal(goodAuth, null);

  // X webhook CRC + HMAC-SHA256 verification (including blocking JSON oracle payloads in crc_token).
  const secret = "x-consumer-secret";
  const crcToken = "x_crc_token_1234567890";
  const crcRes = await routes.handleXWebhookCrc(new Request(`https://example.test/api/x/webhook?crc_token=${crcToken}`), {
    X_WEBHOOK_SECRET: secret,
  });
  assert.equal(crcRes.status, 200);
  const crcJson = (await crcRes.json()) as { response_token: string };
  assert.equal(crcJson.response_token, await computeXWebhookCrcResponse(crcToken, secret));

  const forgedBody = JSON.stringify({ data: { id: "999", text: "@canoncrm vendor.example" } });
  const oracleRes = await routes.handleXWebhookCrc(
    new Request(`https://example.test/api/x/webhook?crc_token=${encodeURIComponent(forgedBody)}`),
    { X_WEBHOOK_SECRET: secret },
  );
  assert.equal(oracleRes.status, 400, "CRC endpoint refuses JSON/arbitrary payloads to prevent webhook signing oracle");

  const webhookPayload = JSON.stringify({
    tweet_create_events: [
      {
        id_str: "9991",
        text: "hey @canoncrm research 5 leads for https://t.co/shortVendor",
        entities: {
          urls: [{ url: "https://t.co/shortVendor", expanded_url: "https://www.vendor.example/platform" }],
        },
        user: { screen_name: "founder", id_str: "42" },
      },
    ],
  });
  const extracted = extractXMentionEventsFromWebhook(JSON.parse(webhookPayload));
  assert.equal(extracted.length, 1);
  assert.deepEqual(
    parseXMention({ text: extracted[0]!.text, authorHandle: extracted[0]!.authorHandle, botHandle: "canoncrm" }),
    { ok: true, domain: "vendor.example", leadCount: 5, intent: "research_leads" },
  );

  const validSig = await computeXWebhookCrcResponse(webhookPayload, secret);
  assert.equal(await verifyXWebhookSignature(webhookPayload, validSig, secret), true);
  assert.equal(await verifyXWebhookSignature(webhookPayload, "sha256=invalid", secret), false);

  const ingested: unknown[] = [];
  const fakeCtx = {
    runMutation: async (_ref: unknown, args: unknown) => {
      ingested.push(args);
      return { accepted: true, deduplicated: false, runId: "r1", sessionId: "s1", domain: "vendor.example", leadCount: 5, sharePath: "/start/t", shareUrl: null, status: "running" };
    },
  };

  const rejectedWebhook = await routes.handleXWebhookPost(
    fakeCtx,
    new Request("https://example.test/api/x/webhook", {
      method: "POST",
      headers: { "x-twitter-webhooks-signature": "sha256=forged" },
      body: webhookPayload,
    }),
    { X_WEBHOOK_SECRET: secret },
  );
  assert.equal(rejectedWebhook.status, 401);
  assert.equal(ingested.length, 0);

  const acceptedWebhook = await routes.handleXWebhookPost(
    fakeCtx,
    new Request("https://example.test/api/x/webhook", {
      method: "POST",
      headers: { "x-twitter-webhooks-signature": validSig },
      body: webhookPayload,
    }),
    { X_WEBHOOK_SECRET: secret },
  );
  assert.equal(acceptedWebhook.status, 202);
  assert.equal(ingested.length, 1);

  // OAuth 1.0a header format + reply posting + mention polling.
  const oauthHeader = await buildOAuth1Header({
    method: "POST",
    url: "https://api.x.com/2/tweets",
    apiKey: "k",
    apiSecret: "s",
    accessToken: "t",
    accessTokenSecret: "ts",
    timestamp: "1700000000",
    nonce: "fixednonce",
  });
  assert.ok(oauthHeader.startsWith("OAuth "));
  assert.ok(oauthHeader.includes('oauth_signature="'));

  let postedBody: Record<string, unknown> | null = null;
  const reply = await postXReply({
    text: "Top 5 leads for VendorCo",
    inReplyToTweetId: "1890001",
    auth: { kind: "oauth2", accessToken: "tok" },
    fetchImpl: async (_url, init) => {
      postedBody = JSON.parse(String(init?.body));
      return Response.json({ data: { id: "reply-777" } });
    },
  });
  assert.equal(reply.tweetId, "reply-777");
  assert.deepEqual(postedBody, { text: "Top 5 leads for VendorCo", reply: { in_reply_to_tweet_id: "1890001" } });

  const fetched = await fetchRecentMentions({
    userId: "123",
    bearerToken: "app-bearer",
    sinceId: "100",
    fetchImpl: async (url) => {
      const requested = String(url);
      assert.ok(requested.includes("since_id=100"));
      assert.ok(requested.includes("entities"), "mentions fetch requests tweet URL entities");
      return Response.json({
        data: [
          {
            id: "105",
            text: "@canoncrm research 5 leads for https://t.co/xyzVendor",
            author_id: "u7",
            entities: { urls: [{ url: "https://t.co/xyzVendor", expanded_url: "https://vendor.example" }] },
          },
        ],
        includes: { users: [{ id: "u7", username: "jdoe" }] },
        meta: { newest_id: "105" },
      });
    },
  });
  assert.equal(fetched.newestId, "105");
  assert.deepEqual(fetched.mentions, [
    { tweetId: "105", text: "@canoncrm research 5 leads for https://vendor.example", authorId: "u7", authorHandle: "jdoe" },
  ]);
  assert.deepEqual(
    parseXMention({ text: fetched.mentions[0]!.text, authorHandle: fetched.mentions[0]!.authorHandle, botHandle: "canoncrm" }),
    { ok: true, domain: "vendor.example", leadCount: 5, intent: "research_leads" },
  );
});
