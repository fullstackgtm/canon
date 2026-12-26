import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { extract, pack, verifyArchive } from "../scripts/selfhost/backup.mjs";

const ROOT = resolve(".");
const [A, B, C] = ["2026-12-01", "2026-12-02", "2026-12-03"];

// Docker as update.sh uses it: one container, a folder for the volume, and the steps of backup.mjs on that folder.
const DOCKER = `#!/bin/sh
echo "$*" >> "$HOST/calls"
image() { sed -n 's/^CANON_IMAGE=//p' .env; }
case "$*" in
  info*|"rm -f "*) ;;
  "compose version --short") echo v2.30.1 ;;
  "compose ps "*) echo container ;;
  "compose stop "*) echo exited > "$HOST/status" ;;
  "compose logs "*) echo "Migration widen failed (made up)" ;;
  "compose exec "*) echo "$(cat "$HOST/image.$(image)") 1" ;;
  "compose up "*)
    image > "$HOST/running"; echo running > "$HOST/status"
    if [ "$(cat "$HOST/breaks" 2>/dev/null)" = "$(image)" ]; then
      echo "half migrated" > "$HOST/volume/convex/db"; echo exited > "$HOST/status"
    elif [ "$(cat "$HOST/cut" 2>/dev/null)" = "$(image)" ]; then
      rm "$HOST/cut"; kill -9 "$(cat .canon/update.lock.*)"
    fi ;;
  *RestartCount*State*|*State*RestartCount*) echo "$(cat "$HOST/status") 0 healthy" ;;
  *RestartCount*) echo 0 ;;
  *State.Status*) cat "$HOST/status" ;;
  *Mounts*) echo "$HOST/volume" ;;
  "image inspect "*.Id*) echo sha256:made-up ;;
  "image inspect "*.Size*) echo 1000 ;;
  "image inspect "*) for last; do :; done; cat "$HOST/image.$last" ;;
  "pull "*) for last; do :; done; cp "$HOST/registry.$last" "$HOST/image.$last" ;;
  "run "*)
    while [ "$1" != --entrypoint ]; do shift; done
    command=$2; backups=\${6%:/backup}; shift 7
    case "$command $*" in
      df*) printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 9 9 %s 1%% /data\\n' "$(cat "$HOST/free")"; exit ;;
      *"--inside pack"*) if [ -e "$HOST/full" ] && grep -q half "$HOST/volume/convex/db"; then exit 1; fi; op=pack; shift 3 ;;
      *"--inside extract"*) op=extract; shift 3 ;;
      *) op= ;;
    esac
    if [ -n "$op" ]; then exec node "$HOST/volume.mjs" "$op" "$backups/\${1#/backup/}" "\${2:-}"; fi
    n=$#
    while [ "$n" -gt 0 ]; do
      set -- "$@" "$(printf '%s' "$1" | sed -e "s|/app/|$ROOT/|g" -e "s|^/backup/|$backups/|" -e "s|^/data|$HOST/volume|" -e "s| /data| $HOST/volume|g")"
      shift; n=$((n - 1))
    done
    exec "$command" "$@" ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
`;

test("an update keeps the data, and puts the old version and data back when the new one fails or is cut off", async () => {
  const host = realpathSync(mkdtempSync(join(tmpdir(), "selfhost-update-test-")));
  try {
    const file = (path: string) => readFileSync(join(host, path), "utf8").trim();
    const put = (path: string, text: string) => writeFileSync(join(host, path), text);
    for (const name of ["publisher", "intruder"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", join(host, name)]);
    for (const dir of ["bin", "upstream/scripts/selfhost", "volume/convex"]) mkdirSync(join(host, dir), { recursive: true });
    writeFileSync(join(host, "bin/docker"), DOCKER, { mode: 0o700 });
    put("volume.mjs", `import { extract, pack } from ${JSON.stringify(join(ROOT, "scripts/selfhost/backup.mjs"))};
const [op, archive, meta] = process.argv.slice(2);
if (op === "pack") await pack(${JSON.stringify(join(host, "volume"))}, archive, JSON.parse(meta));
else await extract(archive, ${JSON.stringify(join(host, "volume"))}, null);\n`);

    const upstream = join(host, "upstream");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    git(upstream, "init", "-q", "-b", "main");
    for (const [key, value] of [["commit.gpgsign", "false"], ["user.name", "A"], ["user.email", "a@example.com"], ["gpg.format", "ssh"]]) git(upstream, "config", key, value);
    put("upstream/docker-compose.yml", "services: {}\n");
    put("upstream/.gitignore", ".env*\n.canon/\n");
    put("upstream/scripts/selfhost/data-contract.json", readFileSync("scripts/selfhost/data-contract.json", "utf8"));
    put("upstream/scripts/selfhost/release-signers", `a@example.com namespaces="git" ${file("publisher.pub")}\n`);
    for (const name of ["update.sh", "restore.sh"]) put(`upstream/scripts/selfhost/${name}`, readFileSync(`scripts/selfhost/${name}`, "utf8"));
    const release = (date: string, key: string) => {
      put("upstream/version", date);
      git(upstream, "add", ".");
      git(upstream, "commit", "-qm", date);
      git(upstream, "-c", `user.signingkey=${join(host, key)}`, "tag", "-s", `release/${date}`, "-m", `What ${date} brings`);
      put(`registry.canon:${date}`, git(upstream, "rev-parse", "HEAD"));
      return git(upstream, "rev-parse", "HEAD");
    };
    const a = release(A, "publisher");
    const install = join(host, "install");
    git(host, "clone", "-q", upstream, install);
    put("upstream/guide", "new");
    const b = release(B, "publisher");
    release(C, "intruder");
    git(upstream, "tag", "release/2026-12-04", git(upstream, "hash-object", "-w", "version"));
    put("install/.env", `COMPOSE_PROJECT_NAME=canon-made-up\nCANON_IMAGE=canon:${A}\nSITE_URL=http://localhost:3000\n`);
    put(`image.canon:${A}`, a);
    put("status", "running");
    put("free", "99999999");
    put("volume/convex/db", "a deal");
    put("volume/data-epoch", "1\n");

    const command = (name: string, ...args: string[]) => {
      put("calls", "");
      const run = spawnSync("/bin/sh", [`scripts/selfhost/${name}.sh`, ...args], {
        cwd: install, encoding: "utf8", env: { ...process.env, PATH: `${join(host, "bin")}:${process.env.PATH}`, HOST: host, ROOT },
      });
      return { ...run, said: run.stdout + run.stderr, stopped: file("calls").includes("compose stop") };
    };
    const update = (...args: string[]) => command("update", ...args);
    const now = () => ({ commit: git(install, "rev-parse", "HEAD"), image: /CANON_IMAGE=canon:(.*)/.exec(file("install/.env"))?.[1], running: file("status"), data: file("volume/convex/db") });
    const old = { commit: a, image: A, running: "running", data: "a deal" };
    const archives = () => existsSync(join(host, "canon-backups")) ? readdirSync(join(host, "canon-backups")).sort().map((name) => join(host, "canon-backups", name)) : [];

    put("free", "1000");
    let run = update();
    assert.match(run.said, /MiB free/);
    assert.deepEqual([run.status, run.stopped, now()], [1, false, old]);
    put("free", "99999999");

    // A folder of the person's own where the release has a file.
    mkdirSync(join(install, "guide"));
    put("install/guide/mine", "mine");
    run = update();
    assert.deepEqual([run.status, run.stopped, file("install/guide/mine")], [1, false, "mine"], run.said);
    rmSync(join(install, "guide"), { recursive: true });

    put("breaks", `canon:${B}`);
    run = update();
    assert.match(run.said, /Migration widen failed/);
    assert.deepEqual([run.status, now()], [1, old], run.said);
    assert.equal(existsSync(join(install, ".canon/update-state")), false);

    // What the failed version's data holds is not replaced until it is in a backup.
    put("full", "");
    run = update();
    assert.deepEqual([run.status, file("volume/convex/db")], [1, "half migrated"], run.said);
    rmSync(join(host, "full"));
    run = update();
    assert.deepEqual(now(), old, run.said);

    // The machine stops while git replaces the files.
    put("breaks", "");
    put("cut", `canon:${B}`);
    assert.equal(update().signal, "SIGKILL");
    put("install/.canon/update-state", file("install/.canon/update-state").replace("phase=starting", "phase=switching") + "\n");
    put("install/.git/index.lock", "");
    put("install/docker-compose.yml", "half a fi");
    run = update();
    assert.deepEqual([now(), git(install, "status", "--porcelain", "--untracked-files=no")], [old, ""], run.said);

    // The machine stops while the new version starts. It comes up, is used, and then breaks.
    put("breaks", "");
    put("cut", `canon:${B}`);
    assert.equal(update().signal, "SIGKILL");
    put("volume/convex/db", "a deal, and one added since");
    put("breaks", `canon:${B}`);
    const before = new Set(archives());
    // The fake overwrites the data when it breaks, so keep what was added in a file it leaves alone.
    put("volume/convex/added", "a later deal");
    run = update();
    assert.deepEqual(now(), old, run.said);
    assert.equal(existsSync(join(host, "volume/convex/added")), false);
    const kept = archives().filter((path) => !before.has(path));
    assert.equal(kept.length, 1);
    assert.ok((await verifyArchive(kept[0])).members.some((member: { path: string }) => member.path === "data/convex/added"));

    put("breaks", "");
    run = update();
    assert.equal(run.status, 0, run.said);
    assert.match(run.said, /What 2026-12-02 brings/);
    assert.doesNotMatch(run.said, /What 2026-12-03 brings/);
    assert.deepEqual(now(), { ...old, commit: b, image: B });

    put("volume/convex/db", "a deal, changed after the update");
    run = update("--go-back");
    assert.equal(run.status, 0, run.said);
    assert.deepEqual(now(), old);
    const scratch = join(host, "scratch");
    mkdirSync(scratch);
    await extract(archives().at(-1)!, scratch, null);
    assert.equal(file("scratch/convex/db"), "a deal, changed after the update");

    // A backup from another machine, in an install whose files have edits of their own.
    const elsewhere = join(host, "elsewhere");
    mkdirSync(join(elsewhere, "convex"), { recursive: true });
    mkdirSync(join(elsewhere, "credentials"));
    put("elsewhere/convex/db", "a deal from the other machine");
    put("elsewhere/data-epoch", "1\n");
    put("elsewhere/credentials/integrations.env", "GMAIL_MAILBOX='on'\n");
    const backup = join(host, "other.tar.gz"), damaged = join(host, "damaged.tar.gz");
    await pack(elsewhere, backup, { app: { commit: b }, dataEpoch: 1, recordServiceContract: "1.0.0" });
    const bytes = readFileSync(backup);
    writeFileSync(damaged, bytes.subarray(0, bytes.length - 200));
    appendFileSync(join(install, "docker-compose.yml"), "# mine\n");
    run = command("restore", damaged);
    assert.deepEqual([run.status, run.stopped, now()], [1, false, old], run.said);
    // On a new machine, Canon doesn't even start for one.
    put("status", "created");
    run = command("restore", damaged);
    assert.deepEqual([run.status, now()], [1, { ...old, running: "created" }], run.said);
    assert.equal(archives().some((path) => path.includes("restoring")), false);
    put("breaks", `canon:${A}`);
    put("volume/convex/kept", "what was here");
    put("status", "running");
    assert.equal(command("restore", backup).status, 1);
    put("breaks", "");
    run = command("restore", backup);
    assert.equal(existsSync(join(install, ".env.integrations")), false);
    assert.equal(file("volume/convex/kept"), "what was here", run.said);
    put("cut", `canon:${A}`);
    assert.equal(command("restore", backup).signal, "SIGKILL");
    run = command("restore", backup);
    assert.deepEqual([run.status, now()], [0, { ...old, data: "a deal from the other machine" }], run.said);
    assert.deepEqual([file("install/.env.integrations"), existsSync(join(host, "volume/convex/kept"))], ["GMAIL_MAILBOX='on'", false]);
    assert.match(file("install/docker-compose.yml"), /# mine/);
    assert.equal(archives().some((path) => path.includes("restoring")), false);

    git(install, "-c", "user.name=A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-qam", "Mine");
    run = update();
    assert.match(run.said, /Update a fork/);
    assert.deepEqual([run.status, run.stopped], [1, false]);
  } finally {
    rmSync(host, { recursive: true, force: true });
  }
});

// Docker as address.sh uses it. `answer` is what Caddy says for Canon: nothing until there is a certificate.
const ADDRESS_DOCKER = `#!/bin/sh
case "$*" in
  info*|"rm -f "*|"compose pull "*|"volume rm old") ;;
  "volume ls "*) echo old ;;
  "compose version --short") echo v2.30.1 ;;
  "compose ps "*) echo container ;;
  "compose rm "*) rm -f "$HOST/caddy" ;;
  "compose up "*caddy)
    # Before Canon moves, only 443 may be open: a certificate got through 80 doesn't show that people can get in.
    if grep -q 80:80 docker-compose.override.yml; then exit 98; fi
    echo up > "$HOST/caddy" ;;
  "compose up "*)
    sed -n 's/^SITE_URL=//p' .env > "$HOST/serves"
    [ ! -f docker-compose.override.yml ] || echo up > "$HOST/caddy"
    if [ -e "$HOST/cut" ]; then rm "$HOST/cut"; kill -9 "$(cat .canon/update.lock.*)"; fi ;;
  "compose logs "*) echo '{"msg":"will retry"}' ;;
  "compose exec "*) cat "$HOST/answer" ;;
  "run "*" -e "*) echo "public 203.0.113.10" ;;
  "run "*) ;;
  *Config.Image*) echo canon:made-up ;;
  *Config.Labels*) echo canon-made-up ;;
  *RestartCount*State*|*State*RestartCount*) echo "running 0 healthy" ;;
  *RestartCount*) echo 0 ;;
  *State.Health*) echo "running healthy" ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
`;

test("a change of address keeps the old one when there is no certificate or the machine stops part way", () => {
  const host = realpathSync(mkdtempSync(join(tmpdir(), "selfhost-address-test-")));
  try {
    const put = (path: string, text: string) => writeFileSync(join(host, path), text);
    const file = (path: string) => readFileSync(join(host, path), "utf8");
    for (const dir of ["bin", "install/.git", "install/scripts/selfhost"]) mkdirSync(join(host, dir), { recursive: true });
    writeFileSync(join(host, "bin/docker"), ADDRESS_DOCKER, { mode: 0o700 });
    for (const name of ["address.sh", "update.sh", "install.sh"]) put(`install/scripts/selfhost/${name}`, readFileSync(`scripts/selfhost/${name}`, "utf8"));
    put("install/docker-compose.yml", "services: {}\n");
    const env = (site: string) => `CANON_IMAGE=canon:made-up\nFRONTEND_PORT=3100\nSITE_URL=${site}\nCANON_SETUP_CODE=mine\n`;
    const [local, domain] = ["http://localhost:3100", "https://crm.example.com"];
    put("install/.env", env(local));
    const move = (to: string) => {
      const { SITE_URL: _site, FRONTEND_PORT: _port, ...rest } = process.env;
      const run = spawnSync("/bin/sh", ["scripts/selfhost/address.sh", to], { cwd: join(host, "install"), encoding: "utf8", env: { ...rest, PATH: `${join(host, "bin")}:${process.env.PATH}`, HOST: host } });
      return { ...run, said: run.stdout + run.stderr };
    };
    const at = (site: string, caddy: boolean) => {
      assert.equal(file("install/.env"), env(site));
      assert.deepEqual([existsSync(join(host, "install/docker-compose.override.yml")), existsSync(join(host, "caddy")), existsSync(join(host, "install/.canon/address-state"))], [caddy, caddy, false]);
      if (caddy) assert.match(file("install/docker-compose.override.yml"), /80:80/);
    };

    put("answer", "");
    let run = move("crm.example.com");
    assert.equal(run.status, 1, run.said);
    at(local, false);

    put("answer", "400");
    put("cut", "");
    assert.equal(move("crm.example.com").signal, "SIGKILL");
    assert.equal(file("install/.env"), env(domain));
    put("answer", "");
    run = move("crm.example.com");
    assert.equal(run.status, 1, run.said);
    at(local, false);
    assert.equal(file("serves").trim(), local);

    put("answer", "400");
    run = move("crm.example.com");
    assert.equal(run.status, 0, run.said);
    at(domain, true);

    // An install from before Canon opened website forms by itself gets the line that does, and its other lines stay.
    const now = file("install/docker-compose.override.yml"), before = now.replace(/^.*CANON_OWN_CADDY.*\n/m, "").replace(/caddy:2\S+/, "caddy:older");
    assert.notEqual(now, before);
    put("install/docker-compose.override.yml", before);
    run = move("crm.example.com");
    assert.equal(run.status, 0, run.said);
    at(domain, true);
    assert.equal(file("install/docker-compose.override.yml"), now.replace(/caddy:2\S+/, "caddy:older"));

    put("cut", "");
    assert.equal(move("localhost").signal, "SIGKILL");
    run = move("crm.example.com");
    assert.equal(run.status, 0, run.said);
    at(domain, true);

    run = move("localhost");
    assert.equal(run.status, 0, run.said);
    at(local, false);
  } finally {
    rmSync(host, { recursive: true, force: true });
  }
});
