import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { gateEvidence, checkOpener, type Strength } from "../modules/examples/account-thesis/gates.ts";

const settings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 400), seed: 7 };
test("a thesis needs verified evidence and unverified quotes cannot yield strong confidence", () => {
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 10 }));
    const strength = tc.draw(gs.sampledFrom(["strong", "indirect", "speculative"] as const));
    const matches = Array.from({ length: count }, () => tc.draw(gs.booleans()));
    const evidence = matches.map((match, i) => ({ quote: match ? `Verbatim operational mandate number ${i}.` : `Fabricated quote number ${i}.`, url: `https://example.com/${i}`, sourceKind: "earnings", verified: tc.draw(gs.booleans()) }));
    const pages = matches.map((_, i) => ({ url: `https://example.com/${i}`, text: `Verbatim operational mandate number ${i}.` }));
    if (!matches.some(Boolean)) { assert.throws(() => gateEvidence(evidence, strength, pages)); return; }
    const result = gateEvidence(evidence, strength, pages);
    assert.deepEqual(result.evidence.map((e) => e.verified), matches);
    const expected: Strength = strength === "strong" && matches.some((x) => !x) ? "indirect" : strength;
    assert.equal(result.strength, expected);
  }, settings);
});
test("opener gate rejects seller names regardless of case and requires an escape hatch", () => {
  hegel.test((tc) => {
    const seller = tc.draw(gs.sampledFrom(["Lumen", "Acme", "CreativeX", "InventoryOS"]));
    const hasSeller = tc.draw(gs.booleans()), escape = tc.draw(gs.booleans());
    const observation = `Your team is expanding${hasSeller ? ` ${seller.toUpperCase()}` : ""}.`;
    const question = `How do decisions cross teams${escape ? ", or is that already handled?" : "?"}`;
    assert.equal(checkOpener(observation, question, seller).length === 0, !hasSeller && escape);
  }, settings);
});
