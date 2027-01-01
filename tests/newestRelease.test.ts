// People get install.sh and the README from the public main, but the installer puts in the newest signed release, which
// can be weeks older. This runs both against that release, so neither tells people about something it doesn't have.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const read = (path: string) => readFileSync(path, "utf8");
const PUBLIC_MAIN = "https://raw.githubusercontent.com/fullstackgtm/canon/main/";

test("the installer and the README tell people only what the newest signed release does", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "canon-newest-release-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // Everything is real, the clone and the signature included, except Docker.
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), `#!/bin/sh
  case "$*" in
    "info --format "*) echo 4294967296 ;;
    "compose version --short") echo 2.24.0 ;;
    "image inspect "*) git rev-parse HEAD ;;
    "compose ps "*) echo abc123 ;;
    "inspect "*) echo 'running healthy 0' ;;
    "run "*) echo Canon ;;
    "compose exec "*) echo private-owner-code ;;
  esac`, { mode: 0o700 });
  const install = () => spawnSync("sh", [resolve("scripts/selfhost/install.sh"), "--dir", "canon"], {
    cwd, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: cwd, NODE_ENV: "test" },
  });
  const installed = install();
  assert.equal(installed.status, 0, `The installer stopped. If it could not reach github.com, run this again.\n${installed.stderr}`);
  const release = join(cwd, "canon");
  const has = (path: string) => existsSync(join(release, path));
  const releaseDocs = ["README.md", "docs/self-hosting.md", "docs/updating.md"].flatMap((path) => read(join(release, path)).split("\n"));

  /** Fails unless each command runs a file the release has, a file from main, or stands in the release's own docs. */
  function works(commands: string[], from: string) {
    const downloaded = new Set(["install.sh"]);
    for (const command of commands.map((text) => text.trim())) {
      if (releaseDocs.some((line) => line === command || line.includes(`\`${command}\``))) continue;
      const download = command.match(/^curl -fsSL (\S+) -o (\S+)$/);
      const run = command.match(/^(?:sh|node) (\S+)/);
      if (download) {
        assert.ok(download[1].startsWith(PUBLIC_MAIN) && existsSync(download[1].slice(PUBLIC_MAIN.length)), `${from} downloads ${download[1]}, which main doesn't have`);
        downloaded.add(download[2]);
      } else if (run) assert.ok(downloaded.has(run[1]) || has(run[1]), `${from} says to run "${command}", and the newest release has no ${run[1]}`);
      else assert.match(command, /^cd "/, `${from} says to run "${command}", which the newest release's own docs don't. Send people to the docs in their install directory instead`);
    }
  }

  const again = install(); // over the first one: it says how to update that
  const printed = [...installed.stdout.split("\n").filter((line) => /^ {4}(cd|sh|node|curl) /.test(line)), again.stderr.split("this updates it: ")[1] ?? ""];
  assert.ok(printed.length >= 2 && printed.every(Boolean), "The installer no longer prints how to update");
  for (const command of printed) works(command.split("&&"), "The installer");
  const nightly = read(join(release, "docker-compose.yml")).includes("/backups"); // the folder nightly backups go to
  assert.equal(/backs itself up every night/.test(installed.stdout), nightly, "What the installer says about nightly backups is not what the newest release does");

  // The export puts the public README at the root.
  const readme = read(existsSync("scripts/public-export/README.md") ? "scripts/public-export/README.md" : "README.md");
  const claims = readme.replace(/Were you told that [^?]*\?/, ""); // that question takes the old claim back
  assert.ok(nightly || !/backs\s+itself\s+up\s+(every|each|once)|nightly backup/i.test(claims), "The README promises nightly backups, which the newest release doesn't make");
  for (const [, block] of readme.matchAll(/```sh\n([\s\S]*?)\n```/g)) works(block.split(/\n|&&/), "The README");
  for (const [, command] of readme.matchAll(/`((?:sh|node|curl|docker|claude|codex) [^`]+)`/g)) works(command.split("&&"), "The README");
  const headings = (path: string) => (has(path) ? [...read(join(release, path)).matchAll(/^#+ (.+)$/gm)].map(([, title]) => title) : []);
  const slug = (title: string) => title.toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-");
  for (const [, path, anchor] of readme.matchAll(/\]\((docs\/[\w-]+\.md)#([\w-]+)\)/g)) {
    assert.ok(headings(path).map(slug).includes(anchor), `The README links to ${path}#${anchor}, which the newest release doesn't have`);
  }
  for (const [, path, title] of readme.matchAll(/`(docs\/[\w-]+\.md)` in your install directory[^.*]*\*\*([^*]+)\*\*/g)) {
    assert.ok(headings(path).includes(title.replace(/\s+/g, " ")), `The README sends people to "${title}" in ${path}, which the newest release doesn't have`);
  }
});
