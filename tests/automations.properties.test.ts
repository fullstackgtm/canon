/**
 * The automation loop guard (convex/lib/automations.ts entryOrigin): an entry a rule wrote starts rules only at that
 * rule's depth, and never at MAX_DEPTH. A rule's write reaches the ledger two ways: an entry whose source ref carries
 * its mark (canonGate's automationRefPrefix), and a write-gate decision that accepts its marked proposals (an API
 * source's values, auto-accepted). Either way it is that rule's write, so automations.fanout's own-write skip holds.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { MAX_DEPTH } from "../modules/kernel/automation.ts";
import { automationRefPrefix, entryOrigin, type AutomationMark } from "../convex/lib/automations.ts";
import type { Decision, EntryActor, EntryBody, EntrySource, Fact } from "../convex/lib/objects/fold.ts";
import type { FieldId } from "../convex/lib/objects/registry.ts";

const settings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 400), seed: 11 };
const RULES = ["rule-1", "rule-2", "k57abc0123"];
/** Source refs a proposal is written under after its mark (canonGate proposalSourceRefBase), none of them history. */
const BASES = ["enrichment:api:src1:acc_1", "agent_run:research:acc_2", "user:users:riley", "call:call_9:custom.budget"];
const OWN_KINDS = ["user", "enrichment", "agent_run", "call", "email"] as const;
const OWN_ACTORS: EntryActor[] = [{ kind: "user", id: "users:riley" }, { kind: "agent", id: "claude" }, { kind: "rule", id: "rule:auto_accept+jev" }, { kind: "unrecorded" }];

function drawMark(tc: hegel.TestCase): AutomationMark {
  return { ruleId: tc.draw(gs.sampledFrom(RULES)), depth: tc.draw(gs.integers({ minValue: 0, maxValue: MAX_DEPTH + 2 })) };
}
const drawBase = (tc: hegel.TestCase) => tc.draw(gs.sampledFrom(BASES));

test("an entry under a rule's mark is that rule's write at its depth, and never starts a rule at MAX_DEPTH", () => {
  hegel.test((tc) => {
    const mark = drawMark(tc);
    const source: EntrySource = { kind: tc.draw(gs.sampledFrom([...OWN_KINDS])), ref: `${automationRefPrefix(mark)}${drawBase(tc)}` };
    const origin = entryOrigin(source, tc.draw(gs.sampledFrom(OWN_ACTORS)));
    if (mark.depth >= MAX_DEPTH) assert.deepEqual(origin, { ok: false, reason: "depth" });
    else assert.deepEqual(origin, { ok: true, mark, depth: mark.depth });
  }, settings);
});

test("a decision is a rule's write when every fact it accepts carries a mark, at the deepest; otherwise no rule's", () => {
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 6 }));
    const decisions = Array.from({ length: count }, (_, i) => {
      const mark = tc.draw(gs.booleans()) ? drawMark(tc) : null;
      const fact: Fact = {
        factId: `facts:${i}`, fieldId: "custom.employees" as FieldId, value: i, sourceKind: "enrichment",
        sourceRef: `${mark ? automationRefPrefix(mark) : ""}${drawBase(tc)}`, observedAt: i, confidence: 1,
      };
      return { mark, decision: { fact, status: tc.draw(gs.sampledFrom(["accepted", "rejected"] as const)) } };
    });
    const body: EntryBody = { kind: "decide", decisions: decisions.map((d) => d.decision) };
    // A write-gate rule decides under its own ref, which carries no mark.
    const origin = entryOrigin({ kind: "user", ref: "rule:auto_accept+jev" }, { kind: "rule", id: "rule:auto_accept+jev" }, body);

    const accepted = decisions.filter((d) => d.decision.status === "accepted");
    const marks = accepted.map((d) => d.mark);
    if (!accepted.length || marks.some((m) => m === null)) {
      assert.deepEqual(origin, { ok: true, mark: null, depth: 0 });
      return;
    }
    const deepest = Math.max(...(marks as AutomationMark[]).map((m) => m.depth));
    if (deepest >= MAX_DEPTH) {
      assert.deepEqual(origin, { ok: false, reason: "depth" });
      return;
    }
    assert.ok(origin.ok && origin.mark);
    assert.equal(origin.depth, deepest);
    assert.ok((marks as AutomationMark[]).some((m) => m.ruleId === origin.mark!.ruleId && m.depth === deepest), "the mark is one the decision's facts carry");
  }, settings);
});

test("a rule's write, however it reaches the ledger, never starts that rule again", () => {
  hegel.test((tc) => {
    const ruleId = tc.draw(gs.sampledFrom(RULES));
    const own = (): AutomationMark => ({ ruleId, depth: tc.draw(gs.integers({ minValue: 0, maxValue: MAX_DEPTH + 1 })) });
    const viaDecision = tc.draw(gs.booleans());
    let origin;
    if (viaDecision) {
      const n = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
      const decisions: Decision[] = Array.from({ length: n }, (_, i) => ({
        status: "accepted" as const,
        fact: { factId: `facts:${i}`, fieldId: "custom.x" as FieldId, value: i, sourceKind: "enrichment" as const, sourceRef: `${automationRefPrefix(own())}${drawBase(tc)}`, observedAt: i, confidence: 1 },
      }));
      origin = entryOrigin({ kind: "user", ref: "rule:auto_accept+jev" }, { kind: "rule", id: "rule:auto_accept+jev" }, { kind: "decide", decisions });
    } else {
      origin = entryOrigin({ kind: tc.draw(gs.sampledFrom([...OWN_KINDS])), ref: `${automationRefPrefix(own())}${drawBase(tc)}` }, tc.draw(gs.sampledFrom(OWN_ACTORS)));
    }
    // automations.fanout skips an entry whose mark names the rule; a refused entry starts no rule at all.
    const startsIt = origin.ok && origin.mark?.ruleId !== ruleId;
    assert.equal(startsIt, false);
  }, settings);
});

test("an integration's or import's entry never starts a rule, whatever marks it carries", () => {
  hegel.test((tc) => {
    const integration = tc.draw(gs.booleans());
    const source: EntrySource = {
      kind: integration ? tc.draw(gs.sampledFrom(["salesforce", "hubspot", "import"] as const)) : tc.draw(gs.sampledFrom([...OWN_KINDS])),
      ref: `${tc.draw(gs.booleans()) ? automationRefPrefix(drawMark(tc)) : ""}${drawBase(tc)}`,
    };
    const actor: EntryActor = integration ? tc.draw(gs.sampledFrom(OWN_ACTORS)) : { kind: "integration", id: "salesforce" };
    assert.deepEqual(entryOrigin(source, actor), { ok: false, reason: "integration" });
  }, settings);
});
