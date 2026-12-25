import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("a changed global declaration invalidates a previous passing app typecheck", () => {
  const root = mkdtempSync(join(tmpdir(), "typecheck-"));
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  const check = () => spawnSync("bash", ["scripts/typecheck.sh"], { cwd: root, encoding: "utf8" });
  try {
    for (const dir of ["scripts", "convex", "node_modules/.bin"]) mkdirSync(join(root, dir), { recursive: true });
    copyFileSync("scripts/typecheck.sh", join(root, "scripts/typecheck.sh"));
    symlinkSync(resolve("node_modules/.bin/tsgo"), join(root, "node_modules/.bin/tsgo"));
    writeFileSync(join(root, "node_modules/.bin/next"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    write("tsconfig.json", JSON.stringify({
      compilerOptions: { incremental: true, isolatedModules: true, skipLibCheck: true, types: [] },
      files: ["globals.ts", "consumer.ts"],
    }));
    write("convex/tsconfig.json", '{"files":["empty.ts"],"compilerOptions":{"skipLibCheck":true}}');
    write("convex/empty.ts", "export {}");
    write("globals.ts", "export {}; declare global { const probe: number }");
    write("consumer.ts", "export const n: number = probe;");
    const first = check();
    assert.equal(first.status, 0, first.stdout + first.stderr);
    write("globals.ts", "export {}; declare global { const probe: string }");
    const changed = check();
    assert.notEqual(changed.status, 0);
    assert.match(changed.stdout + changed.stderr, /consumer.ts.*TS2322/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
