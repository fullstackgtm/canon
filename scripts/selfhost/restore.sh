#!/bin/sh
# Brings a backup back: sign-in, people, deals, history and connected accounts. Run it in the install folder:
#
#   sh scripts/selfhost/restore.sh ../canon-backups/<file>.tar.gz
#   sh scripts/selfhost/restore.sh <file>.tar.gz.enc           # a copy from your bucket; asks for the recovery key
#   sh scripts/selfhost/restore.sh --check <file>              # only says whether the file is good
#
# On a new machine, `sh install.sh --restore <file>` installs Canon and then runs this.
#
# Option: --key-file <file> reads the recovery key from a file instead of asking.
#
# It needs Docker, git and ssh-keygen, as the installer did. What it does, in order:
#  1. Decrypts the file if it is a copy from a bucket. Checks every file in it, and that this version can read it.
#  2. Stops Canon, and backs up what it holds now.
#  3. Replaces the data, and starts Canon, which brings older data up to date.
# If step 2 or 3 fails or is interrupted, Canon runs again with what it held before. If the machine itself stops part
# way, run the same command again: it finishes or undoes that restore before it does anything else.
set -eu

[ -f scripts/selfhost/update.sh ] || { echo "Stopped: Run this in the folder install.sh made ('canon' by default)." >&2; exit 1; }
# shellcheck disable=SC2034 # update.sh reads it; its checks, lock, backup and way back are used here
update_functions_only=yes
# shellcheck source=scripts/selfhost/update.sh
. scripts/selfhost/update.sh

usage() { warn "Usage: sh scripts/selfhost/restore.sh [--check] [--key-file <file>] <backup file>"; exit 2; }

read_key() { # the recovery key, in $key. It never becomes an argument of a command, which others on this machine could see.
  if [ -n "$key_file" ]; then key=$(cat "$key_file") || fail "$key_file can't be read."; return; fi
  { : < /dev/tty; } 2>/dev/null || fail "This backup is encrypted. Run this in a terminal to type the recovery key, or pass --key-file <file>."
  printf 'Recovery key for this backup: ' > /dev/tty
  terminal=$(stty -g < /dev/tty)
  trap 'stty "$terminal" < /dev/tty; exit 130' HUP INT TERM
  stty -echo < /dev/tty
  read -r key < /dev/tty || key=''
  stty "$terminal" < /dev/tty
  trap 'exit 130' HUP INT TERM
  printf '\n' > /dev/tty
}

bring_in() { # a readable copy of $1 in the backup folder, where the steps in a container can read it
  restore="${backups:?}/${brought:?}"
  case "$1" in
    *.enc)
      read_key
      docker rm -f "$helper_name" >/dev/null 2>&1 || :
      printf '%s' "$key" | docker run --rm -i --name "$helper_name" --network none --user 0 --entrypoint node -v "$(dirname "$1"):/from:ro" -v "$backups:/backup" \
        "$from_image" /app/scripts/selfhost/backup.mjs --inside decrypt "/from/${1##*/}" "/backup/$brought" >/dev/null || fail "The backup was not opened. Nothing was changed."
      key='' ;;
    *) (umask 077 && cp "$1" "$restore") || fail "The backup could not be copied to $backups. Nothing was changed." ;;
  esac
}
drop_copy() { [ -z "$backups" ] || rm -f "${backups:?}/${brought:?}" "${backups:?}/${brought:?}.partial"; }

restore_backup() {
  only_check='' key_file='' file=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) only_check=yes; shift ;;
      --key-file) [ $# -ge 2 ] || usage; key_file=$2; shift 2 ;;
      -*) usage ;;
      *) [ -z "$file" ] || usage; file=$1; shift ;;
    esac
  done
  [ -n "$file" ] || usage
  [ -f "$file" ] || fail "There is no file $file."
  file=$(cd "$(dirname "$file")" && pwd -P)/$(basename "$file")
  # A copy built from source has no settings of its own until someone needs one.
  if [ -f docker-compose.yml ] && [ -e .git ] && [ ! -e .env ]; then (umask 077 && : > .env); fi
  begin
  # Other installs can use the same backup folder. An opened copy holds every login, so it goes however this ends.
  backups='' brought="canon-restoring-${helper_name##*-}.tar.gz"
  trap 'code=$?; drop_copy || :; on_exit "$code"' EXIT
  [ ! -f "$address_state" ] || fail "A change of this install's address did not finish. Run sh scripts/selfhost/address.sh with the address you want first."
  if [ -f "$state" ]; then
    archive=$(field archive "$state") restore=$(field restore "$state")
    if [ -n "$archive$restore" ]; then backups=$(dirname "${archive:-$restore}"); else backups=$(backups_folder); fi
    use_backups "$backups"
    resume
    say "Canon runs. If it doesn't hold the data of your backup, run the command again."
    return
  fi
  use_backups "$(backups_folder)"

  from=$(git rev-parse HEAD) from_image=$(field CANON_IMAGE .env)
  from_image=${from_image:-canon-selfhost:local}
  to=$from to_image=$from_image
  docker image inspect "$from_image" >/dev/null 2>&1 || fail "The image $from_image is not on this machine. Get it with docker compose pull, or docker compose build for a copy of your own."
  data=$(data_volume)

  step "Checking $file"
  if [ "$(dirname "$file")" = "$backups" ] && [ "${file%.enc}" = "$file" ]; then restore=$file; else bring_in "$file"; fi
  checked=$(helper "$from_image" node /app/scripts/selfhost/backup.mjs --inside check "/backup/${restore##*/}") || fail "This backup can't be restored here. Nothing was changed."
  # shellcheck disable=SC2086 # five words
  set -- $checked
  unpacked=$1 made_at=$2 made_by=$3 auth=$4 holds_settings=$5
  say "    Every file in it is good. It is from $made_at, made by $(release_at "$made_by" 2>/dev/null)."
  if [ -n "$only_check" ]; then say "This version of Canon can restore it. Nothing was changed."; return; fi
  mine=$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$from_image" | sed -n 's/^CANON_AUTH=//p')
  case "$auth" in "$mine"|unknown) ;; *) fail "People signed in with CANON_AUTH=$auth where this backup was made, and this install uses $mine. Nothing was changed. Install Canon the same way first." ;; esac
  no_half_restore
  need_room 0 "$unpacked"
  if [ "$holds_settings" = settings ] && [ ! -e .env.integrations ]; then settings=yes; fi

  # Installed for this backup, and never started: what it goes back to if the restore fails is an empty Canon that runs.
  if [ "$(docker inspect --format '{{.State.Status}}' "$(container)")" = created ]; then
    step "Starting Canon for the first time. This takes one to three minutes."
    start_healthy || fail "Canon did not start. Your backup is not in it yet. See docker compose logs --tail 100 canoncrm, then run this again."
  fi

  change_version
  site=$(field SITE_URL .env) site=${site:-http://localhost:3000}
  say "" "Canon holds the data from $made_at again. Sign in at $site/sign-in as you did there." \
    "What this install held until now is in $archive."
  if [ -n "$settings" ]; then say "The settings of your integrations came back too, in .env.integrations."
  elif [ "$holds_settings" = settings ]; then say "This install keeps its own .env.integrations. An account that was connected through another app needs that app's settings there."; fi
  say "" "If the machine this came from still runs Canon, stop it there now: docker compose down. Two copies would both send your emails and sync your CRM." \
    "If the address changed, change the callback address in the apps you connected through: HubSpot, Salesforce, Google, Microsoft, Stripe or GitHub."
}

# The whole file is read before anything runs.
restore_backup "$@"
exit
