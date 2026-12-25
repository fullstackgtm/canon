import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { directoryVolume, verifyArchive } from "../scripts/selfhost/backup.mjs";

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
    put("volume.mjs", `import { directoryVolume, pack } from ${JSON.stringify(join(ROOT, "scripts/selfhost/backup.mjs"))};
const [op, archive, meta] = process.argv.slice(2);
if (op === "pack") await pack(${JSON.stringify(join(host, "volume"))}, archive, JSON.parse(meta));
else await directoryVolume(${JSON.stringify(join(host, "volume"))}, null).extract(archive);\n`);

    const upstream = join(host, "upstream");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    git(upstream, "init", "-q", "-b", "main");
    for (const [key, value] of [["commit.gpgsign", "false"], ["user.name", "A"], ["user.email", "a@example.com"], ["gpg.format", "ssh"]]) git(upstream, "config", key, value);
    put("upstream/docker-compose.yml", "services: {}\n");
    put("upstream/.gitignore", ".env*\n.canon/\n");
    put("upstream/scripts/selfhost/data-contract.json", readFileSync("scripts/selfhost/data-contract.json", "utf8"));
    put("upstream/scripts/selfhost/release-signers", `a@example.com namespaces="git" ${file("publisher.pub")}\n`);
    put("upstream/scripts/selfhost/update.sh", readFileSync("scripts/selfhost/update.sh", "utf8"));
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

    const update = (...args: string[]) => {
      put("calls", "");
      const run = spawnSync("/bin/sh", ["scripts/selfhost/update.sh", ...args], {
        cwd: install, encoding: "utf8", env: { ...process.env, PATH: `${join(host, "bin")}:${process.env.PATH}`, HOST: host, ROOT },
      });
      return { ...run, said: run.stdout + run.stderr, stopped: file("calls").includes("compose stop") };
    };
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
    await directoryVolume(scratch, null).extract(archives().at(-1)!);
    assert.equal(file("scratch/convex/db"), "a deal, changed after the update");

    appendFileSync(join(install, "docker-compose.yml"), "# mine\n");
    git(install, "-c", "user.name=A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-qam", "Mine");
    run = update();
    assert.match(run.said, /Update a fork/);
    assert.deepEqual([run.status, run.stopped], [1, false]);
  } finally {
    rmSync(host, { recursive: true, force: true });
  }
});
