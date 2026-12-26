import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";

test("the installer stops only the failed project and shows a setup code only for a healthy service", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "canon-install-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const path of ["/bin/mkdir", "/bin/chmod", "/bin/cat", "/usr/bin/awk", "/usr/bin/grep", "/usr/bin/od", "/usr/bin/tr", "/usr/bin/dirname", "/bin/rm"]) {
    symlinkSync(path, join(cwd, basename(path)));
  }
  const stub = (name: string, script: string) =>
    writeFileSync(join(cwd, name), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o700 });
  stub("git", `case "$1" in
    clone) mkdir -p "$5" ;;
    -c|fetch|checkout) ;;
    rev-parse) echo verified ;;
    *) exit 91 ;;
  esac`);
  stub("ssh-keygen", "cat >/dev/null && echo '256 mock'");
  stub("date", "echo 1");
  stub("sleep", "test ! -e retried && echo 'running healthy 2' > retried");
  stub("docker", `
  if [ -f .env ]; then
    project=\${COMPOSE_PROJECT_NAME:-$(awk -F= '$1 == "COMPOSE_PROJECT_NAME" {print $2}' .env)}
    service="../\${project:-canon}.service"
  fi
  case "$*" in
    info|"compose pull "*|"ps "*|"volume ls "*) ;;
    "info --format "*) echo 4294967296 ;;
    "compose version --short") echo 2.24.0 ;;
    "image inspect "*) echo verified ;;
    "compose up "*) echo 'restarting unhealthy 1' > "$service" ;;
    "compose ps "*) echo abc123 ;;
    "inspect "*".State.Error"*) ;;
    "inspect "*) if [ -f retried ]; then cat retried; else cat "$service"; fi ;;
    "compose logs "*)
      echo 'setup code: private-owner-code'
      echo "$diagnostic: private-token" >&2 ;;
    "run "*) echo Canon ;;
    "compose stop"*) echo stopped > "$service" ;;
    "compose exec "*) echo private-owner-code ;;
    *) exit 92 ;;
  esac`);

  writeFileSync(join(cwd, "canon.service"), "running");
  const install = (dir: string, diagnostic: string) => spawnSync("/bin/sh", [
    resolve("scripts/selfhost/install.sh"), "--release", "release/2026-12-13", "--dir", dir,
  ], { cwd, env: { PATH: cwd, NODE_ENV: "test", diagnostic }, encoding: "utf8" });
  const { status, stdout, stderr } = install("canon", "ENOSPC");
  assert.equal(status, 1, stderr);
  assert.doesNotMatch(stdout + stderr, /private-owner-code|private-token/);
  assert.match(stderr, /docker system df/);
  assert.match(stderr, /docker compose start\b/);
  assert.doesNotMatch(stderr, /docker compose up\b/);
  const project = parseEnv(readFileSync(join(cwd, "canon/.env"), "utf8")).COMPOSE_PROJECT_NAME;
  assert.ok(project);
  assert.equal(readFileSync(join(cwd, `${project}.service`), "utf8").trim(), "stopped");
  assert.equal(readFileSync(join(cwd, "canon.service"), "utf8"), "running");

  const recovered = install("recovered", "transient failure");
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stdout, /private-owner-code/);
  assert.doesNotMatch(recovered.stdout, /private-token/);
  assert.doesNotMatch(recovered.stderr, /private-owner-code|private-token/);
});
