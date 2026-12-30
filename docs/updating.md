# Updating Canon

This is for you or your agent, when updating a Canon installation to a newer
release. Installing is in [self-hosting.md](self-hosting.md).

> **On GitHub this page describes the newest code. Your release can be older.** Once
> Canon is installed, read `docs/updating.md` in your install directory: it matches
> your release.

## Update with one command

For an install made with `install.sh`, without changes of your own. In the
install directory:

```sh
sh scripts/selfhost/update.sh
```

It needs Docker, git and `ssh-keygen`, as the installer did, and no Node.js on
the host. If your install has no `scripts/selfhost/update.sh` yet, download it
into the install directory, read it, and run it:

```sh
curl -fsSL https://raw.githubusercontent.com/fullstackgtm/canon/main/scripts/selfhost/update.sh -o update.sh
sh update.sh
```

The script you have, or downloaded, only finds and checks the release. The
release's own signed copy then does the rest.

In order, it:

1. Finds the newest release your data can move to, checks its signature against
   the key pinned in `.canon/release-signers`, and shows its notes.
2. Checks for room on both disks: three times the size of your data plus
   512 MiB in the backup directory and in Docker, and in Docker about 3 GiB more
   for the image.
3. Pulls the image and checks that its revision label is the release's commit.
4. Stops Canon, writes a backup to `../canon-backups` (`--backups <dir>` picks
   another place, for the daily backups too) and checks every file in it. Until here nothing has changed.
5. Moves the checkout and `CANON_IMAGE` in `.env` to the release and starts it.
   The container runs the migrations the release lists before it is healthy.

Canon is unavailable from step 4 until the new version is healthy, usually a
few minutes. If step 4 or 5 fails or you press Ctrl-C, the old version starts
again with the data from the backup. What the new version's data held by then is
in a second backup. If that backup can't be made, nothing is replaced: Canon
stays stopped, and the script says what to fix. If the machine stops part way, run the
same command again. It finishes or undoes the earlier update first.

To undo an update later, run `sh scripts/selfhost/update.sh --go-back`. It
returns to the version and the data from before the update. What you added since
is no longer in Canon, but is kept in a new backup. If the older version has no
such script, download it again as above before your next update.

The install keeps its address through an update. To change it, see
[Open Canon to a teammate or your phone](self-hosting.md#open-canon-to-a-teammate-or-your-phone).

The backups an update makes and earlier images stay until you delete them. Keep the last backup and
the last image if you may want to go back.

The script stops, and points to the sections below, when you built the image
yourself or your copy has commits of its own.

The modules you installed keep their version, and everything in them, until an
admin updates each one. Home and the module's own pages say when a newer version
came with the release and what it brings. **Update** there shows what changes
before anything does. If an update stops, the old version keeps working and the
same place says what to change. Modules from your starting plan update by
themselves within the hour, unless the new version would remove data.

Settings shows an admin the version that runs and any newer signed release. Set
`CANON_UPDATE_CHECK=off` in `.env` and run `docker compose up -d` to switch
that check off. [What Canon runs](what-canon-runs.md#installation-and-updates)
says what it contacts.

## Releases

A release is a tag named `release/<date>` on the public repository, signed with
the publisher's SSH key. The tag message lists what changed. Only update to
signed releases, never to the tip of `main`, which can be halfway through
something.

`npm run selfhost:releases` fetches the release tags into
`refs/canon/releases/`, checks each signature and lists the verified releases
your checkout doesn't have yet, with their notes. It needs only git and Node:
run `node scripts/selfhost/releases.mjs` before `npm ci` has been run. It reads
from the `upstream` remote if there is one, otherwise `origin`. Pass
`--remote <name>` to choose, `--no-fetch` to skip fetching, and `--json` for
the full result.

The first run copies the key in `scripts/selfhost/release-signers` to
`.canon/release-signers`, which git ignores. After that the copy decides. If a
later checkout changes the key in the repository, the script says so and keeps
using the copy. Replace the copy only after confirming the new key with the
publisher. Tags without a valid signature from the pinned key are counted and
ignored.

## Update an installation without changes of your own

These are the steps by hand, for an image you build from the checkout, or to see
each step the command above takes.

1. Run `npm run selfhost:releases` and read the notes of each release you are
   about to take. Stop and ask if a release looks unfinished or mentions a step
   for you to take.
2. Take a backup, as in [Back up and restore](#back-up-and-restore): `npm run selfhost:backup`.
   Canon checks every file in it. Take one before every update.
3. Check out the release: `git merge --ff-only refs/canon/releases/<date>`.
4. Check `docker compose version` and update to Compose v2.24 or later if needed.
   Start the new release. The container pushes the new backend functions before
   it starts the web app.
   - If `.env` names a published image (`CANON_IMAGE`, which
     `scripts/selfhost/install.sh` writes), set it to the release's image,
     `ghcr.io/fullstackgtm/canon:<date>`, then run
     `docker compose pull && docker compose up -d`. The image's
     `org.opencontainers.image.revision` label must be the release's commit:
     `docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' ghcr.io/fullstackgtm/canon:<date>`.
   - Otherwise rebuild from the checkout: `docker compose up -d --build`.
   - Keep the optional `.env.integrations` file next to `docker-compose.yml`
     when updating the image or checkout.
5. Run the verifier with the existing owner's credentials:

   ```sh
   node --env-file=../canon-owner.env scripts/selfhost/verify.mjs http://localhost:3000 --read-only
   ```

   Use the installation's origin and a private credentials file containing
   `SELFHOST_SMOKE_EMAIL` and `SELFHOST_SMOKE_PASSWORD`. This checks sign-in,
   the dashboard, the WebSocket, deal pipelines, and the account register
   without creating CRM records.
6. Before the container becomes healthy, it runs any migrations the release listed,
   in order, and then records the volume's new data epoch. Its log says which
   migration failed, if one did; restarting the container runs them again.
   After they ran, record that the checkout's data is current:
   `node scripts/selfhost/releases.mjs --no-fetch --mark-data-current`.

If a step fails, check out the previous commit, set `CANON_IMAGE` back or run
`docker compose build`, and restore the backup with `npm run selfhost:restore -- <archive>`.

## Update a fork with changes of your own

Agents should follow [bringing-in-updates.md](bringing-in-updates.md), which previews
the merge before running anything from the release.

If your `main` has commits of its own, merge the release instead of
fast-forwarding. Do it on a branch, so the installation keeps running the
current code until the merge is checked.

1. See what's coming: `git log --no-merges main..refs/canon/releases/<date>`.
   See what must be kept: `git log --no-merges refs/canon/releases/<date>..main`.
2. Merge: `git switch -c update-<date>`, then
   `git merge --no-ff -m "Bring in release <date>" refs/canon/releases/<date>`.
   Always merge. Never rebase or cherry-pick a release. Its commits must keep
   their ids, or later releases won't recognize this checkout as up to date.
3. Resolve conflicts by what each side meant, from both sides' commit messages:
   - If the release now does what your change did, keep the release's version
     and say so.
   - If the release moved or rewrote code you changed, apply your change to the
     new code.
   - If both can't be kept, stop and ask which one to keep, and what each does.
4. Check the merge with `npm ci`, `npm run typecheck`, `npm run build` and
   `npm test`.
5. Report what the release brings, which of your changes were reworked or
   dropped and why, and the check results. Ask before going on.
6. When approved, fast-forward `main` to the branch, then follow steps 2, 4 and 5
   of the section above.

To take a release back out, run `git revert -m 1 <merge commit>` and rebuild.
Restore the backup too if the release changed stored data.

## Back up and restore

Canon backs itself up once a day, from the first night after you install it or
update to this release. You don't have to set anything up. An install without
`scripts/selfhost/dailyBackups.mjs` runs an older release, which makes no backups by
itself: run `node scripts/selfhost/backup.mjs` there, with Node.js 22.6 or newer.

- **When.** At about 3:00 in your workspace's time zone, or at the hour in
  `CANON_BACKUP_HOUR` in `.env`. If the machine was asleep or off then, Canon
  does it ten minutes after it is back. It never cuts off an import, a sync or a
  sending: it waits until nothing runs.
- **How long it takes.** The databases stop while they are copied, so that the
  archive is from one moment. Pages load again by themselves. It took 8 s for a
  backup of 270 MB, and takes longer the more data there is.
- **Where.** In `canon-backups` next to the install folder, as
  `canon-daily-<install>-<time>.tar.gz`. Only you can read the files.
- **What is cleared.** Canon keeps the newest seven, and the newest of each of
  the four weeks before those. It never clears the newest one, any other file, or the
  `canon-backup-<time>.tar.gz` files that updates and restores make.
- **When the disk is full.** Canon clears old daily backups if that makes enough
  room, and otherwise skips the backup. It always leaves 512 MiB free for itself.

**Settings** shows an admin when the last good backup was made and where it is.
If one fails or is late, or there is no place for it, **Home** says so and what
to do.

To make one now, run this in the install folder:

```sh
docker compose exec canoncrm node scripts/selfhost/backup.mjs --now
```

### Keep them somewhere else too

If the machine or its disk breaks, a folder on it is gone as well. Choose one:

**Another disk or a network folder.** Backups then go there instead. Add its full
path to `.env`, then run `docker compose up -d`:

```dotenv
CANON_BACKUP_DIR=/mnt/usb/canon-backups
```

Create the folder yourself first. `sh install.sh --backups <dir>` and
`sh scripts/selfhost/update.sh --backups <dir>` set the same thing. The files in
it are not encrypted, so don't use a folder that a cloud service syncs. If the
disk is not connected when Docker starts Canon, Docker may refuse to start it, or make an
empty folder in its place.

**A bucket** at any S3-compatible service, such as Cloudflare R2, Backblaze B2
or AWS S3. The folder stays, and each new backup is copied to the bucket. Add to
`.env.integrations`, then run `docker compose up -d`:

```dotenv
BACKUP_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
BACKUP_S3_BUCKET=my-canon-backups
BACKUP_S3_ACCESS_KEY_ID=...
BACKUP_S3_SECRET_ACCESS_KEY=...
```

`BACKUP_S3_REGION` (default `auto`; AWS needs the bucket's own) and
`BACKUP_PREFIX` (default `canon-backups/`) are optional. The service charges you
for what it stores. An access key that may only add files is the safest: whoever
breaks into this machine then can't delete your copies. In that case clear old copies
with a rule of the bucket itself. With a key that may also list and delete, Canon
clears them as in the folder.

Canon encrypts each copy before it leaves the machine, so whoever runs the bucket
can't read it. **Only your recovery key opens it.** Show the key and store it
where you will still have it when this machine is gone, such as a password
manager. Don't put it in the bucket:

```sh
docker compose exec canoncrm node scripts/selfhost/backup.mjs --key
```

Without that key nobody can open the copies, you and Canon's makers included.
Home reminds you until you have confirmed it.

To switch the daily backups off, for example because your provider takes
snapshots, set `CANON_BACKUPS=off` in `.env`. On a platform without Compose,
such as Render or Railway, Canon has no folder for them: set the bucket settings
as environment variables there, or `CANON_BACKUPS=off` if you rely on the platform's own.

### Bring a backup back

On a new machine with Docker, get the installer as in
[self-hosting.md](self-hosting.md), then give it the file:

```sh
sh install.sh --restore canon-daily-<install>-<time>.tar.gz
```

Add `--domain <host>` for a server with a domain. In an install you already have, run this in its folder:

```sh
sh scripts/selfhost/restore.sh ../canon-backups/canon-daily-<install>-<time>.tar.gz
```

Neither needs Node.js. For a copy from a bucket, download the `.tar.gz.enc` file
and pass it the same way. Both commands ask for the recovery key, or read it from
a file with `--key-file <file>`.

Sign in as you did before. People, deals, history, files and
connected accounts are there, and so are the settings from `.env.integrations`
if the new machine has none. The address stays the new install's. If it differs
from the old one, change the callback address in the apps you connected through.

**Stop the old install first** if it still runs, with `docker compose down`.
Two copies would both send your emails and sync your CRM.

Before it changes anything, it checks every file in the backup, and refuses one
that is damaged or from a newer version of Canon than you run. It then backs up what the install holds now. If the restored data doesn't
start, or you press Ctrl-C, Canon runs again with what it held before. If the machine stops part way,
run the same command again. To only check a file:

```sh
sh scripts/selfhost/restore.sh --check <file>
```

To prove a backup restores, run the verifier with `--backup-restore` from the
checkout of a test installation. It takes a backup, restores it over the running install, and reads
back the owner, company, person and deal it created:

```sh
node --env-file=../canon-owner.env scripts/selfhost/verify.mjs http://localhost:3000 --backup-restore
```

### What the archive holds

The archive is a `.tar.gz` that ends with `manifest.json`. The manifest records
the format version, when the backup was taken, the commit that ran, the data epoch, the record service's contract version, and the size and
SHA-256 of every file. The volume's files are under `data/`:

- `data/convex/`: the Convex SQLite database, uploaded files and the deployed
  functions. Its scratch directory, `tmp`, is restored empty.
- `data/records/`: one DuckDB file per workspace.
- `data/credentials/`: the backend's instance secret and admin key, the record
  service token, the token encryption key, the key that signs sessions, the
  recovery key for copies in a bucket, and the integrations' settings from
  `.env.integrations`.

The archive holds every credential the install generated. Anyone with a copy
can read the CRM's data and decrypt the integration tokens it stores. Keep
every copy as private as the server. A restore needs these credentials:
without the token encryption key, the stored integration tokens can't be
decrypted, and without the signing key, every session ends.

The archive does not hold:

- The checkout and your changes to it.
- Your `.env`, such as the port and the sign-in mode.
- `.canon/release-signers`, the release key you pinned. Copy `.canon/` to a
  new machine to keep it.
- Your address: `SITE_URL` in `.env`, and `docker-compose.override.yml` with the
  Caddy that serves it. A restore keeps the address of the install it goes into.

## Keep changes small and easy to merge

Every edit to Canon's own files can conflict with a later release. Use the
lightest option that does the job:

1. Settings and the `.env` file.
2. Modules and recipes ([modules.md](modules.md), [recipes.md](recipes.md)).
   They live outside Canon's own code, so releases don't touch them.
3. Edits to Canon itself, committed to your `main` and merged with each release.
