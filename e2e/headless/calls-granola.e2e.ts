// Call Intelligence end-to-end: Granola incremental meeting sync (with transcript + attendee matching)
// plus Fathom call provider sync through pinnedIntegrationFetch -> digital twins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriver } from "./driver.ts";
import { runId } from "./harness.ts";

test("Granola syncs meetings & transcripts incrementally and Fathom syncs calls through twins", { timeout: 120_000 }, async () => {
  const canon = createDriver();
  const id = runId();
  const domain = `granola-co-${id}.example`;
  const attendeeEmail = `vp-${id}@${domain}`;

  // Seed matching Canon account & contact so Granola matches and logs the meeting.
  const acc = await canon.crm.upsertAccount({ name: `Granola Co ${id}`, domain }, `gr-acc-${id}`);
  await canon.crm.upsertContact({ fullName: `Sam Buyer ${id}`, email: attendeeEmail, accountId: acc.ids[0] }, `gr-con-${id}`);

  const firstTitle = `Discovery Call ${id}`;
  await canon.twins.reset({
    calls: {
      granola: {
        notes: [
          {
            id: `note_1_${id}`,
            title: firstTitle,
            attendees: [{ name: `Sam Buyer ${id}`, email: attendeeEmail }],
            summary: "Discussed CRM hygiene and next steps for Q2 rollout.",
            transcript: [
              { source: "microphone", text: "What is your biggest pain point with forecasting today?" },
              { source: "speaker", text: "Our reps forget to update close dates and pricing is a concern for Q2. Let's schedule a security review next Tuesday." },
            ],
          },
        ],
      },
      providers: {
        fathom: {
          calls: [
            {
              id: `fathom_${id}`,
              title: `Fathom Review ${id}`,
              participants: [{ name: `Sam Buyer ${id}`, email: attendeeEmail, role: "customer" }],
              transcript: "Rep: How is onboarding going?\nCustomer: We need faster CRM sync and clearer pipeline attribution.",
            },
          ],
        },
      },
    },
  });

  // 1. Connect & sync Granola.
  // Connecting starts a sync by itself. A second one asked for now would race it for the same meeting.
  const connectedAt = Date.now();
  await canon.calls.connectProvider({ provider: "granola", apiKey: `granola_twin_${id}` });
  const runs = await canon.syncsSettled("granola", connectedAt, 100_000);
  assert.ok(runs.every((r) => r.status === "success"), `the first Granola sync finishes cleanly: ${JSON.stringify(runs)}`);
  assert.ok(runs.reduce((n, r) => n + (r.counts?.calls ?? 0), 0) >= 1, `the first Granola sync reports the call it imported: ${JSON.stringify(runs)}`);

  const callsAfter1 = (await canon.calls.listCalls(50)) as Array<{ title: string; provider: string }>;
  assert.equal(callsAfter1.filter((c) => c.title === firstTitle && c.provider === "granola").length, 1, "connecting imports the first Granola call once");

  // 2. Add a NEW meeting in Granola twin; incremental sync picks up only the new note without duplicating.
  const secondTitle = `Security Followup ${id}`;
  await canon.twins.granolaAddNote({
    id: `note_2_${id}`,
    title: secondTitle,
    attendees: [{ name: `Sam Buyer ${id}`, email: attendeeEmail }],
    summary: "Security checklist reviewed.",
    transcript: [
      { source: "microphone", text: "Sharing our SOC 2 package today." },
      { source: "speaker", text: "Great, legal will review the MSA by Friday." },
    ],
  });
  const sync2 = await canon.calls.syncProvider("granola");
  assert.equal(sync2.calls, 1, "incremental Granola poll imports exactly the 1 newly added meeting");

  const callsAfter2 = (await canon.calls.listCalls(50)) as Array<{ title: string }>;
  assert.equal(callsAfter2.filter((c) => c.title === firstTitle).length, 1, "first meeting not duplicated");
  assert.equal(callsAfter2.filter((c) => c.title === secondTitle).length, 1, "second meeting imported");

  // 3. Connect & sync Fathom call provider through twin.
  await canon.calls.connectProvider({
    provider: "fathom",
    apiKey: `fathom_twin_${id}`,
    instanceUrl: "https://api.fathom.video",
    callsPath: "/v1/calls",
  });
  const fathomSync = await canon.calls.syncProvider("fathom");
  assert.equal(fathomSync.calls, 1, "Fathom call imported from twin");

  await canon.calls.disconnectProvider("granola");
  await canon.calls.disconnectProvider("fathom");
});
