#!/bin/sh
# Updates a Canon install made with install.sh to the newest signed release. Run it in the install folder:
#
#   sh scripts/selfhost/update.sh
#   sh scripts/selfhost/update.sh --go-back    # undo the last update: the version and the data from before it
#
# An install from before this script existed downloads it first, as it did the installer:
#   curl -fsSL https://raw.githubusercontent.com/fullstackgtm/canon/main/scripts/selfhost/update.sh -o update.sh
#   sh update.sh
#
# Options: --backups <dir> (default CANON_BACKUP_DIR in .env, or ../canon-backups next to the install folder). Canon's
# daily backups go there too from then on.
#
# It needs what the installer needed: Docker with Compose, git and ssh-keygen. What it does, in order:
#  1. Finds the newest release, and checks its signature against the key pinned in .canon/release-signers and
#     that it can read this install's data.
#  2. Checks there is room on disk, pulls the image, and checks it was built from the release's commit.
#  3. Stops Canon, backs up all of its data, and checks every file in the backup.
#  4. Starts the new version, which runs any migrations the release lists, and waits until it is healthy.
# If step 3 or 4 fails or is interrupted, the old version runs again with the old data. If the machine itself
# stops part way, run the same command again: it finishes or undoes that update before it does anything else.
# The Node parts run inside the image you already have (backup.mjs and releases.mjs there).
set -eu

state=.canon/update-state
last=.canon/last-update
lock=.canon/update.lock
address_state=.canon/address-state
failure_log=.canon/update-failed.log
edits=.canon/update-edits.diff
guide=docs/updating.md

# Output can go nowhere, when the terminal that ran this has closed. That must not stop a step.
say() { printf '%s\n' "$@" 2>/dev/null || :; }
step() { say "==> $*"; }
warn() { printf '%s\n' "$*" >&2 2>/dev/null || :; }
fail() { warn "Stopped: $*"; exit 1; }
usage() { warn "Usage: sh scripts/selfhost/update.sh [--go-back] [--backups <dir>]"; exit 2; }

# ---- What this install is ----

field() { awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$2"; }
built_from() { docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null; }
container() { docker compose ps -a -q canoncrm 2>/dev/null; }

# Signed with the pinned key, under the name it was signed as: an old signed tag served under a new name is refused.
signed() {
  case "$1" in
    refs/canon/releases/*) tag=${1#refs/canon/releases/} ;;
    *) tag=${1#refs/tags/release/} ;;
  esac
  case "$tag" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;; *) return 1 ;; esac
  [ "$(git for-each-ref --format='%(objecttype) %(type) %(tag)' "$1")" = "tag commit release/$tag" ] &&
    git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$(pwd)/.canon/release-signers" verify-tag "$1" >/dev/null 2>&1
}

release_at() { # the signed release at a commit, or the commit itself
  for ref in $(git for-each-ref --points-at "$1" --format='%(refname)' refs/canon/releases/ refs/tags/release/); do
    if signed "$ref"; then echo "release ${ref##*/}"; return; fi
  done
  printf 'commit %.12s\n' "$1"
}

data_volume() { # the volume or folder mounted at /data
  id=$(container)
  [ -n "$id" ] || { docker compose up --no-start --no-build --pull never canoncrm >/dev/null 2>&1 || :; id=$(container); }
  [ -n "$id" ] || fail "Docker has no Canon container for this folder. Start Canon with docker compose up -d first."
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}' "$id"
}

check_machine() {
  for tool in docker git ssh-keygen ps; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed."; done
  docker info >/dev/null 2>&1 || fail "Docker is not running, or this user cannot use it. Start Docker, or run as a user in the docker group."
  docker compose version --short 2>/dev/null | awk -F. '
    { sub(/^v/, "", $1); ok = ($1 + 0 > 2 || ($1 + 0 == 2 && $2 + 0 >= 24)) } END { exit !ok }
  ' || fail "Docker Compose v2.24 or later is required. Update Docker Compose or Docker Desktop."
  [ -z "${COMPOSE_PROJECT_NAME+x}${COMPOSE_FILE+x}${COMPOSE_ENV_FILES+x}${COMPOSE_DISABLE_ENV_FILE+x}${CANON_IMAGE+x}" ] ||
    fail "Unset COMPOSE_PROJECT_NAME, COMPOSE_FILE, COMPOSE_ENV_FILES, COMPOSE_DISABLE_ENV_FILE and CANON_IMAGE so Compose uses this install's own settings."
  { [ -f .env ] && [ -f docker-compose.yml ] && [ -e .git ]; } ||
    fail "Run this in the folder install.sh made ('canon' by default)."
  # As root, the files and backups would stop belonging to the person who installed Canon.
  [ "$(id -u)" -ne 0 ] || [ "$(ls -ldn .git | awk '{ print $3 }')" = 0 ] || fail "Run this as the user who installed Canon, without sudo."
}

is_update() { # whether process $1 still runs an update, a restore or a change of address: after a restart of the machine its number can be another's
  if process=$(ps -ww -o args= -p "$1" 2>/dev/null); then
    case "$process" in *update.sh*|*restore.sh*|*address.sh*) return 0 ;; *) return 1 ;; esac
  fi
  kill -0 "$1" 2>/dev/null
}

# Locks are numbered, and the highest number holds. A run that finds its owner gone takes the next number, which only
# one can, and gives up if a higher one exists by then. Nobody ever moves or reuses a lock, so no gap opens between two.
newest_lock() { ls .canon | sed -n 's/^update\.lock\.\([0-9][0-9]*\)$/\1/p' | sort -n | tail -n 1; }
take_lock() {
  mkdir -p .canon
  held=$(newest_lock)
  owner=$(cat "$lock.${held:-0}" 2>/dev/null || :)
  if [ "$owner" = $$ ]; then return; fi # handed over to this copy by the one that took it
  if [ -n "$owner" ] && is_update "$owner"; then fail "Another update, restore or change of address is running in this folder (process $owner)."; fi
  mine=$((${held:-0} + 1)) taken=''
  echo $$ > ".canon/update.pid.$$"
  if ln ".canon/update.pid.$$" "$lock.$mine" 2>/dev/null; then
    if [ "$(newest_lock)" = "$mine" ]; then taken=yes; else rm -f "$lock.$mine"; fi
  fi
  rm -f ".canon/update.pid.$$"
  [ -n "$taken" ] || fail "Another update, restore or change of address is running in this folder."
  rm -f "$lock.${held:-0}"
}

# ---- The state an interrupted update leaves behind ----

# Written before the step it names, so the next run knows the most that can have happened.
# phase        what may have happened                         what the next run does
# stopping     Canon is stopped or being backed up            starts the old version; nothing else changed
# switching    a checked backup exists; files are changing    puts the old files (and data) back
# starting     the new version may have run, and been used    finishes it; else backs up again, then goes back
# returning    going back; the data is being restored         restores it again
# restarting   the old version and its data are in place      starts the old version
write_state() {
  phase=$1
  {
    echo "format=1"; echo "phase=$phase"; echo "from=$from"; echo "from_image=$from_image"; echo "to=$to"; echo "to_image=$to_image"
    echo "archive=$archive"; echo "restore=$restore"; echo "data=$data"
    echo "settings=$settings"
  } > "$state.new" && mv "$state.new" "$state" && sync
}
read_state() {
  [ "$(field format "$state")" = 1 ] || fail "$state is from another version of this script. Run the one that wrote it."
  phase=$(field phase "$state") from=$(field from "$state") from_image=$(field from_image "$state")
  to=$(field to "$state") to_image=$(field to_image "$state") archive=$(field archive "$state") restore=$(field restore "$state")
  data=$(field data "$state") settings=$(field settings "$state")
}

# ---- Steps. They run inside conditions, where sh ignores set -e, so each one says how it can fail. ----

# A short-lived container on the data and the backup folder. Its name lets the next run remove one that outlived
# an update that was cut off.
helper() { # <image> <command> <args>
  helper_image=$1 command=$2; shift 2
  docker rm -f "$helper_name" >/dev/null 2>&1 || :
  docker run --rm --name "$helper_name" --network none --user 0 --entrypoint "$command" -v "$data:/data" -v "$backups:/backup" "$helper_image" "$@"
}
data_epoch() { helper "$from_image" sh -c 'cat /data/data-epoch 2>/dev/null || echo 0'; }

check_backup() { # reads every file of <archive>, checks that the version of <image> can restore it, and prints its KiB
  helper "$2" node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const { verifyArchive, restorePlan } = await import("/app/scripts/selfhost/backup.mjs");
    const { parseContract } = await import("/app/scripts/selfhost/releases.mjs");
    const manifest = await verifyArchive(process.argv[1]);
    const plan = restorePlan(manifest, parseContract(readFileSync("/app/scripts/selfhost/data-contract.json", "utf8")));
    if (!plan.ok) throw new Error(plan.reason);
    console.log(Math.ceil(manifest.members.reduce((sum, member) => sum + member.size, 0) / 1024));
  ' "/backup/${1##*/}"
}

back_up() { # <commit> <image> of the version that is stopped; leaves the checked archive's path in $made
  while name="canon-backup-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"; [ -e "$backups/$name" ]; do sleep 1; done
  # The archive is handed to the person who runs this. In rootless Docker, root in the container already is that person.
  if docker info --format '{{.SecurityOptions}}' | grep -q rootless; then uid='' gid=''; else uid=$(id -u) gid=$(id -g); fi
  image_id=$(docker image inspect --format '{{.Id}}' "$2") &&
    contract=$(helper "$2" sed -n 's/^export const CONTRACT_VERSION = "\([0-9.]*\)".*/\1/p' /app/services/record-service/src/contract.ts) &&
    epoch=$(data_epoch) &&
    helper "$from_image" node /app/scripts/selfhost/backup.mjs --inside pack "/backup/$name" \
      "{\"app\":{\"commit\":\"$1\",\"image\":\"$image_id\"},\"dataEpoch\":$epoch,\"recordServiceContract\":\"$contract\"}" \
      "$uid" "$gid" >/dev/null &&
    check_backup "$name" "$2" >/dev/null && sync || return 1
  made="$backups/$name"
}

# Replaces the data with <archive>'s. The data it replaces is in a checked backup by then, so this empties the
# volume first and can be repeated from the start after any interruption.
restore_data() { # <archive> <image of the version it came from>
  check_backup "$1" "$2" >/dev/null &&
    helper "$from_image" find /data -mindepth 1 -maxdepth 1 -exec rm -rf '{}' + &&
    helper "$from_image" node /app/scripts/selfhost/backup.mjs --inside extract "/backup/${1##*/}" >/dev/null
}

# With $settings, the restored backup brought the integrations' own settings to a machine that had none (restore.sh).
put_settings() {
  [ -n "$settings" ] || return 0
  (umask 077 && helper "$from_image" cat /data/credentials/integrations.env > .env.integrations.new) && mv .env.integrations.new .env.integrations
}

switch_files() { # the checkout and .env to a commit and its image
  [ "$from" != "$to" ] || return 0 # a restore: the version stays, and the files may have edits
  git reset --quiet --keep "$1" && set_image "$2"
}
# The same back to the old version, from wherever the switch was cut off. Git can have left its locks and part of the
# other version's files. The files had no changes of their own when the update began, so finish that switch, then undo it.
put_files_back() {
  [ "$from" != "$to" ] || return 0
  if [ "$(git rev-parse HEAD)" = "$from" ] && [ ! -e "$(git rev-parse --git-path index.lock)" ] &&
    [ -z "$(git status --porcelain --untracked-files=no)" ]; then set_image "$from_image"; return; fi
  for name in index.lock HEAD.lock ORIG_HEAD.lock "$(git symbolic-ref -q HEAD).lock"; do rm -f "$(git rev-parse --git-path "$name")"; done
  git reset --quiet --hard "$to" && git reset --quiet --hard "$from" && set_image "$from_image"
}
set_image() { set_setting CANON_IMAGE "$1"; }
set_setting() { # <name> <value> in .env, which keeps everything else it holds
  (umask 077 && awk -v name="$1" -v value="$2" '
    index($0, name "=") == 1 { print name "=" value; found = 1; next } { print } END { if (!found) print name "=" value }
  ' .env > .env.update) &&
    grep -qxF "$1=$2" .env.update && mv .env.update .env
}

backups_folder() { folder=$(field CANON_BACKUP_DIR .env); printf '%s' "${folder:-../canon-backups}"; }

start_healthy() {
  # Made here, so that it belongs to whoever runs this. Docker would make it for root.
  (umask 077 && mkdir -p "$(backups_folder)") 2>/dev/null || :
  output=$(docker compose up -d --no-build --pull never 2>&1) || { warn "$output"; return 1; }
  id=$(container) && [ -n "$id" ] && restarts=$(docker inspect --format '{{.RestartCount}}' "$id") || return 1
  began=$(date +%s) minutes=0
  while :; do
    now=$(docker inspect --format '{{.State.Status}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id" 2>/dev/null) || return 1
    # The restart policy brings a crashed container back up, so a restart is a failed start.
    case "$now" in
      "running $restarts healthy") return 0 ;;
      "running $restarts "*) ;;
      *) return 1 ;;
    esac
    # Canon gives up by itself when a part of it fails. The hour is for a migration of a lot of data on a slow machine.
    waited=$((($(date +%s) - began) / 60))
    [ "$waited" -lt 60 ] || return 1
    if [ "$waited" -gt "$minutes" ]; then minutes=$waited; say "    Still starting after $minutes min."; fi
    sleep 2
  done
}

new_version_answers() { # the running version is the one meant to run, with its data migrated
  answer=$(docker compose exec -T canoncrm node -e '
    const { epoch } = JSON.parse(require("node:fs").readFileSync("/app/scripts/selfhost/data-contract.json", "utf8"));
    fetch(`http://127.0.0.1:${process.env.PORT || 3000}/api/public/version`).then((r) => r.json()).then((v) => console.log(v.sha, epoch))') &&
    epoch=$(data_epoch) && [ "${answer##* }" = "$epoch" ] &&
    { [ "$from" = "$to" ] || [ "$answer" = "$to $epoch" ]; } # an image built here may not know its commit
}

succeed() {
  if [ -n "$restore" ]; then rm -f "$last"; else cp "$state" "$last"; fi
  echo "$epoch" > .canon/data-epoch
  sync
  rm -f "$state"
}

return_to_old() { # after a failure: the version and data from before this update
  trap '' HUP INT TERM
  set +e
  warn "Going back to $(release_at "$from")."
  left=''
  docker rm -f "$helper_name" >/dev/null 2>&1
  if [ "$phase" = starting ]; then
    (umask 077 && docker compose logs --no-color canoncrm > "$failure_log" 2>&1)
    warn "$(grep -oE 'Migration [^ ]+ failed \([^)]*\)' "$failure_log" | tail -n 1)"
    docker compose stop --timeout 40 canoncrm >/dev/null 2>&1 || { stuck; return 1; }
    # The new version answers a few seconds before it counts as healthy, or may have been in use since an update that
    # was cut off. Its data is replaced only once what it holds is in a checked backup too.
    back_up "$to" "$to_image" || { warn "The new version's data could not be backed up, so it was not replaced."; stuck; return 1; }
    left=$made
    # From here the new version must not be taken for one that only needs starting.
    write_state returning || { stuck; return 1; }
    if [ "$from" != "$to" ] && [ -n "$(git status --porcelain --untracked-files=no)" ]; then
      git diff HEAD > "$edits" || { stuck; return 1; }
      warn "Canon's own files were edited since the update began. The edits are in $edits; the files go back without them."
    fi
  fi
  case "$phase" in
    switching|starting|returning)
      put_files_back && docker compose stop --timeout 40 canoncrm >/dev/null 2>&1 || { stuck; return 1; }
      if [ "$phase" != switching ] || [ -n "$restore" ]; then
        write_state returning && restore_data "$archive" "$from_image" || { stuck; return 1; }
      fi
      [ -z "$settings" ] || rm -f .env.integrations
      write_state restarting || { stuck; return 1; } ;;
  esac
  start_healthy || { stuck; return 1; }
  rm -f "$state"
  warn "Canon runs $(release_at "$from") again, with the data from before."
  [ -z "$archive" ] || warn "The backup taken on the way is $archive."
  [ -z "$left" ] || warn "What the other version's data held when it stopped is in $left."
  [ ! -f "$failure_log" ] || warn "What the other version logged is in $failure_log. Keep it private: logs can contain credentials."
}
stuck() {
  warn "Canon could not be put back by itself, and may be stopped. ${archive:+Your data from before is safe in $archive.}"
  warn "Check that Docker runs and has free disk space, then run this command again: it carries on from here."
}

on_exit() { # [<exit code>]
  code=${1:-$?}
  trap - EXIT
  if [ -n "$critical" ]; then critical='' code=1; return_to_old || :; fi
  exit "$code"
}

change_version() { # from $from to $to, with the data as it is now or, going back, that of $restore
  step "Stopping Canon and backing up its data"
  archive=''
  rm -f "$failure_log"
  # A lost connection to the server must not undo an update that is going well.
  trap '' HUP
  write_state stopping
  critical=yes
  docker compose stop --timeout 40 canoncrm >/dev/null 2>&1 || fail "Docker could not stop Canon."
  back_up "$from" "$from_image" || fail "The backup failed or did not pass its check."
  archive=$made
  say "    $archive (checked)"
  write_state switching
  if [ -n "$restore" ]; then
    step "Restoring the data from $restore"
    restore_data "$restore" "$to_image" && put_settings || fail "The data could not be restored."
  fi
  switch_files "$to" "$to_image" || fail "The files of the other version could not be put in place."
  step "Starting $(release_at "$to"). This takes one to three minutes."
  write_state starting
  start_healthy || fail "$(release_at "$to") did not become healthy."
  new_version_answers || fail "The version that started is not the one expected."
  critical=''
  succeed
}

resume() {
  read_state
  say "An earlier update or restore did not finish. Taking care of that first."
  docker rm -f "$helper_name" >/dev/null 2>&1 || :
  # The new version may have been in use since. Finish the update if it runs.
  if [ "$phase" = starting ] && start_healthy && new_version_answers; then
    succeed
    say "Canon now runs $(release_at "$to")."
    return
  fi
  return_to_old || exit 1
}

# ---- Disk space ----

need_room() { # <KiB on Docker's disk beyond the data> [<KiB of a backup to restore>]
  available='NR == 2 { for (i = 2; i <= NF; i++) if ($i ~ /^[0-9]+%$/) { print $(i - 1); exit } }'
  size=$(helper "$from_image" du -sk /data | cut -f1)
  docker_free=$(helper "$from_image" df -Pk /data | awk "$available")
  { [ -n "$size" ] && [ -n "$docker_free" ]; } || fail "Could not read how much disk space Docker has left."
  [ "$size" -ge "${2:-0}" ] || size=$2
  # Going back takes a second backup and a restore, and both may be on the disk that holds the first backup.
  spare=$((size * 3 + 524288))
  [ "$docker_free" -ge $(($1 + spare)) ] ||
    fail "Docker's disk has $((docker_free / 1024)) MiB free, and this needs $((($1 + spare) / 1024)) MiB. Nothing was changed. See what uses it with docker system df, or raise the disk limit in Docker Desktop. Keep the Canon volumes."
  backups_free=$(df -Pk "$backups" | awk "$available")
  [ "${backups_free:-0}" -ge "$spare" ] ||
    fail "$backups has $((${backups_free:-0} / 1024)) MiB free, and the backups need $((spare / 1024)) MiB. Nothing was changed. Free some space, or choose another folder with --backups <dir>."
}

# ---- Finding the release ----

no_collisions() { # with files of the person's own that git doesn't track
  git -c core.quotePath=off ls-files --others --exclude=.canon | while IFS= read -r file; do
    if git cat-file -e "$to:$file" 2>/dev/null; then warn "$file"; exit 1; fi
    # A folder of theirs can also have the name of a file in the new version.
    folder=$file
    while [ "${folder%/*}" != "$folder" ]; do
      folder=${folder%/*}
      if [ "$(git cat-file -t "$to:$folder" 2>/dev/null)" = blob ]; then warn "$folder"; exit 1; fi
    done
  done || fail "The file or folder above is yours, and the new version has a file with the same name. Move it away, then try again."
}

find_release() { # sets $to, $to_name and $newest, or exits when there is nothing to do
  [ -n "${CANON_UPDATE_HANDED_TO:-}" ] || step "Looking for a newer release"
  remote=origin
  if git remote | grep -qx upstream; then remote=upstream; fi
  git fetch --quiet --no-tags "$remote" '+refs/tags/release/*:refs/canon/releases/*' ||
    fail "The releases could not be fetched. Check this machine's internet connection."
  list='' ignored=0
  for ref in $(git for-each-ref --sort=refname --format='%(refname)' refs/canon/releases/); do
    commit=$(git rev-parse --verify --quiet "$ref^{commit}") || continue
    if git merge-base --is-ancestor "$commit" HEAD; then continue; fi
    if ! signed "$ref"; then ignored=$((ignored + 1)); continue; fi
    contract=$(git show "$ref:scripts/selfhost/data-contract.json" 2>/dev/null | tr -d '\n') || contract=''
    list="$list{\"name\":\"${ref##*/}\",\"commit\":\"$commit\",\"contract\":${contract:-null}}
"
  done
  [ "$ignored" -eq 0 ] || warn "Ignored $ignored release tag(s) that are not signed with the pinned key."
  if [ -z "$list" ]; then
    say "Canon is up to date: $(release_at "$from")."
    # In December 2026 install.sh told people that a release from before daily backups makes them.
    [ -f scripts/selfhost/dailyBackups.mjs ] || say "" "This release does not back itself up, whatever the installer said. To make a backup, with Node.js 22.6 or newer:" \
      "    node scripts/selfhost/backup.mjs --out \"$backups\""
    exit 0
  fi
  # The newest release that can read this data. A later one can need this one's migrations first.
  plan=$(helper "$from_image" node --input-type=module -e '
    const { parseContract, planData } = await import("/app/scripts/selfhost/releases.mjs");
    const releases = process.argv[2].trim().split("\n").map((line) => JSON.parse(line))
      .map((r) => ({ ...r, contract: parseContract(r.contract && JSON.stringify(r.contract)) }));
    const plan = planData({ epoch: Number(process.argv[1]), minEpoch: 0, migrations: [] }, releases);
    const pick = plan.filter((r) => r.safe).at(-1);
    if (pick) console.log(pick.name, pick.commit, plan.at(-1).name);
  ' "$(data_epoch)" "$list") || fail "Could not check which release can read this install's data."
  [ -n "$plan" ] || fail "No newer release can read this install's data directly. See $guide."
  # shellcheck disable=SC2086 # three words
  set -- $plan
  to_name=$1 to=$2 newest=$3
  git merge-base --is-ancestor HEAD "$to" ||
    fail "This copy of Canon has commits of its own, so it can't be moved to a release automatically. Follow \"Update a fork with changes of your own\" in $guide."
  [ -z "$(git status --porcelain --untracked-files=no)" ] ||
    fail "Canon's own files were changed here (git status lists them), so they can't be replaced automatically. Follow \"Update a fork with changes of your own\" in $guide."
  no_collisions
}

show_notes() {
  say "" "This install runs $(release_at "$from"). The update brings:"
  for ref in $(git for-each-ref --sort=refname --format='%(refname)' refs/canon/releases/); do
    if git merge-base --is-ancestor "$ref" HEAD || ! git merge-base --is-ancestor "$ref" "$to" || ! signed "$ref"; then continue; fi
    say "" "$(git for-each-ref --format='%(contents:subject)%0a%0a%(contents:body)' "$ref" | sed 's/^\(.\)/    \1/')"
  done
  say ""
}

begin() { # what every run starts with: the checks, the lock, and going back when something fails
  critical='' settings=''
  check_machine
  take_lock
  trap on_exit EXIT
  trap 'exit 130' HUP INT TERM
  trap '' PIPE
  here=$(pwd -P)
  helper_name="canon-update-$(printf '%s' "$here" | cksum | cut -d' ' -f1)"
}

use_backups() { # makes $1 the folder for backups, as a full path in $backups
  backups=$1
  { (umask 077 && mkdir -p "$backups") && backups=$(cd "$backups" && pwd -P); } 2>/dev/null ||
    fail "$backups can't be used for backups. Choose another folder with --backups <dir>."
  case "$backups/" in "$here"/*) fail "Keep backups outside the install folder. Choose another one with --backups <dir>." ;; esac
}

no_half_restore() {
  if helper "$from_image" test -e /data/.restore-previous; then fail "The data volume still holds .restore-previous from a restore that did not finish. See \"Back up and restore\" in $guide."; fi
}

main() {
  go_back='' backups=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --go-back) go_back=yes; shift ;;
      --backups) [ $# -ge 2 ] || usage; backups=$2; shift 2 ;;
      *) usage ;;
    esac
  done

  begin
  chosen=$backups
  [ ! -f "$address_state" ] || fail "A change of this install's address did not finish. Run sh scripts/selfhost/address.sh with the address you want first."
  if [ -f "$state" ]; then
    archive=$(field archive "$state")
    [ -z "$archive" ] || backups=$(dirname "$archive")
  elif [ -n "$go_back" ] && [ -f "$last" ]; then backups=$(dirname "$(field archive "$last")")
  fi
  use_backups "${backups:-$(backups_folder)}"
  [ -f .canon/release-signers ] || cp scripts/selfhost/release-signers .canon/release-signers

  if [ -f "$state" ]; then
    resume
    say "Run the command again to look for updates."
    return
  fi

  from=$(git rev-parse HEAD) from_image=$(field CANON_IMAGE .env) restore=''
  case "$from_image" in
    *:[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
    *) fail "This install doesn't run a published release image (CANON_IMAGE in .env), so it can't be updated this way. See $guide." ;;
  esac
  built=$(built_from "$from_image") || fail "The image in .env ($from_image) is not on this machine. Run docker compose pull first."
  # An install with its own commits differs here too, and find_release says so better.
  [ "$built" = "$from" ] || git merge-base --is-ancestor "$built" "$from" 2>/dev/null ||
    fail "The files in this folder and the image in .env are from different versions. Set CANON_IMAGE to this version's image, as in $guide, then try again."
  data=$(data_volume)
  no_half_restore

  if [ -n "$go_back" ]; then
    { [ -f "$last" ] && [ "$(field to "$last")" = "$from" ]; } || fail "There is no update to undo here."
    to=$(field from "$last") to_image=$(field from_image "$last") restore=$(field archive "$last")
    [ -f "$restore" ] || fail "The backup from before the update is gone: $restore"
    [ -z "$(git status --porcelain --untracked-files=no)" ] || fail "Canon's own files were changed here (git status lists them). Undo or commit the changes first."
    [ "$(built_from "$to_image")" = "$to" ] || fail "The image of the earlier version is not on this machine. Get it with docker pull $to_image."
    no_collisions
    unpacked=$(check_backup "$restore" "$to_image") || fail "The backup from before the update did not pass its check. Nothing was changed."
    need_room 0 "$unpacked"
    say "Going back to $(release_at "$to") and to the data in $restore." "What was added since then leaves Canon, and is kept in a new backup."
    change_version
    say "" "Canon runs $(release_at "$to") again, with its data from before the update." "The data as it was until now is in $archive."
    return
  fi

  find_release
  [ "$built" = "$from" ] || fail "The files in this folder are newer than the image in .env. Set CANON_IMAGE to this version's image, as in $guide, then try again."
  # From here the verified release's own copy of this script takes over, so a fix in it reaches older installs.
  if [ "${CANON_UPDATE_HANDED_TO:-}" != "$to" ] && git cat-file -e "$to:scripts/selfhost/update.sh" 2>/dev/null; then
    git show "$to:scripts/selfhost/update.sh" > .canon/update.sh
    CANON_UPDATE_HANDED_TO=$to exec sh .canon/update.sh --backups "$backups"
  fi
  if [ -n "$chosen" ] && [ "$backups" != "$(cd "$(backups_folder)" 2>/dev/null && pwd -P)" ]; then
    case "$backups" in *[\"\'\$\#\\]*) fail "Choose a backup folder without quotes, \$, # or \\ in its path." ;; esac
    set_setting CANON_BACKUP_DIR "$backups"
  fi
  show_notes
  to_image=${from_image%:*}:$to_name
  if [ "$(built_from "$to_image")" != "$to" ]; then
    # What an image takes once unpacked, or 3 GiB when Docker reports the smaller packed size.
    image_kb=$(($(docker image inspect --format '{{.Size}}' "$from_image") / 1024))
    [ "$image_kb" -ge 3145728 ] || image_kb=3145728
    need_room "$image_kb"
    step "Pulling $to_image. It is up to about 800 MB, which takes up to 10 minutes on most connections."
    # In a terminal, Docker draws its progress there.
    if [ -t 1 ]; then docker pull "$to_image"; else docker pull --quiet "$to_image" >/dev/null; fi || fail "The image could not be pulled. Nothing was changed."
    [ "$(built_from "$to_image")" = "$to" ] || fail "The image was not built from release $to_name ($to). It was not started, and nothing was changed."
  fi
  need_room 0
  change_version
  say "" "Canon now runs release $to_name at $(field SITE_URL .env)." "Your data from before is in $archive." \
    "To undo this update: sh scripts/selfhost/update.sh --go-back"
  [ "$to_name" = "$newest" ] || say "Release $newest is newer still, and needs this one first. Run the command again to go on to it."
}

# The whole file is read before anything runs, because an update replaces it. restore.sh and address.sh read it for its functions.
if [ -z "${update_functions_only:-}" ]; then main "$@"; exit; fi
