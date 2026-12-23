import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { interactionSurfaceAudit } from "../scripts/interaction-audit.ts";

test("the audit sees actions called from components, and has no unbaselined gap", () => {
  const audit = interactionSurfaceAudit();
  const names = [...audit.results, ...audit.baselined].map((r) => r.mutation);
  assert.ok(names.includes("api.recordMerges.merge"));
  assert.ok(names.includes("api.objects.remove"));
  assert.ok(names.includes("api.objects.restore"));
  for (const name of ["pagePdf", "readiness", "saveReport", "op", "writeOp"]) {
    assert.ok(audit.results.some((r) => r.mutation === `api.modules.${name}` && r.dashboard.startsWith("src/lib/")), name);
  }
  assert.ok(audit.humanOnly.some((r) => r.mutation === "api.modules.uploadUrl"));
  assert.deepEqual(audit.scopedReads.map((r) => r.action), ["api.deals.forCompanyScoped", "api.deals.forCompanyScoped"]);
  assert.ok(audit.scopedReads.every((r) => r.source.includes("convex/deals.ts#forCompanyScoped")));
  assert.deepEqual(audit.results.filter((r) => r.gaps.length).map((r) => r.mutation), []);
  assert.deepEqual(audit.staleBaseline, []);
  assert.deepEqual(audit.staleHumanOnly, []);
  assert.deepEqual(audit.hostedHumanOnly, []);
});

test("only a registered tool can cover a dashboard call and indirect calls fail visibly", () => {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "canon-parity-"));
  try {
    process.chdir(root);
    mkdirSync("src/app/dashboard", { recursive: true });
    mkdirSync("src/lib");
    mkdirSync("src/hooks");
    writeFileSync("src/hooks/use-example.ts", `
      import * as react from "convex/react";
      react.useMutation(api.example.hook);
      react.useAction(dynamic);
    `);
    mkdirSync("src/app/mcp");
    writeFileSync("src/app/dashboard/page.tsx", `
      import { useMutation as save, useAction } from "convex/react";
      save(api.example.save);
      save(api.example.metadata);
      useAction(api.example.wrongKind);
      useAction(api.example.live);
      client.action(ref, args);
      save(api.users.update);
    `);
    writeFileSync("src/app/mcp/_handler.ts", "client.mutation(api.example.save)");
    writeFileSync("src/app/mcp/_canonJobTools.ts", `
      export const m = ref => ({ kind: "mutation", ref });
      export const q = ref => ({ kind: "query", ref });
      export const groupTool = (name, description, actions) => ({ run: (client, { action }) => client[actions[action].kind](actions[action].ref) });
    `);
    writeFileSync("src/app/mcp/_canonTools.ts", `
      import { groupTool, m, q } from "./_canonJobTools.ts";
      const unused = () => client.mutation(api.example.save);
      // client.mutation(api.example.save)
      const description = () => client.mutation(api.example.metadata);
      export const canonTools = [
        { description, run: () => client.action(api.example.live) },
        groupTool("x", "", { update: m(api.users.update), broken: q(api.example.wrongKind) }),
      ];
    `);
    writeFileSync("src/lib/gtm-mutation-registry.ts", "api.example.save");
    const audit = interactionSurfaceAudit();
    for (const op of ["save", "hook", "metadata", "wrongKind"]) {
      assert.equal(audit.results.find((r) => r.mutation === `api.example.${op}`)?.mcp, false, op);
    }
    assert.ok(audit.results.some((r) => r.mutation.includes("react.useAction") && r.gaps.length));
    assert.equal(audit.results.find((r) => r.mutation === "api.example.live")?.mcp, true);
    assert.ok(audit.results.some((r) => r.mutation.includes("client.action") && r.gaps.length));
    assert.deepEqual(audit.hostedHumanOnly, ["api.users.update"]);
    assert.ok(audit.staleHumanOnly.includes("api.modules.uploadUrl"));
    assert.equal(audit.ready, false);
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
