#!/bin/sh
# Installs Canon on this machine with Docker. Read it before you run it:
#
#   curl -fsSL https://raw.githubusercontent.com/fullstackgtm/canon/main/scripts/selfhost/install.sh -o install.sh
#   sh install.sh                          # http://localhost:3000, bound to this machine only
#   sh install.sh --domain crm.example.com # HTTPS for a domain that points at this server
#   sh install.sh --restore <backup file>  # bring a backup from another machine back here
#                                          # (a copy from a bucket asks for its key; --key-file <file> reads it instead)
#
# Options: --dir <path> (default ./canon), --port <n> (default 3000), --domain <host>,
# --backups <dir> (default canon-backups next to --dir),
# --release <tag> (default the newest release/<date>), --image <ref>, --repo <git URL>.
#
# What it does, in order. It needs no sudo, and changes nothing outside --dir, --backups and Docker:
#  1. Checks Docker with Compose, git and ssh-keygen, and that Docker has 2 GiB of memory.
#  2. Clones the newest signed release tag of the public repository into --dir.
#  3. Checks the tag's signature against the release key pinned here, and pins the key
#     in .canon/release-signers, where later updates check against it (docs/updating.md).
#  4. Makes the backup folder, if the release backs itself up. Writes the Compose project name, image, port and SITE_URL to .env. With --domain,
#     docker-compose.override.yml adds Caddy to obtain and renew the TLS certificate.
#  5. Pulls the image, checks it was built from the release's commit, and starts it.
#  6. Waits until it is healthy, then prints the address and the setup code for the first owner.
#  With --restore, the release's scripts/selfhost/restore.sh, if it has one, does the starting: it checks the backup first, then puts it in.
#
# This script comes from main, and the release it installs can be older. So it says what Canon does only after looking
# in the release for the file that does it. tests/newestRelease.test.ts runs it against the newest signed release.
set -eu

repo=https://github.com/fullstackgtm/canon.git
registry=ghcr.io/fullstackgtm/canon
dir=canon port=3000 domain='' release='' image='' print_https='' backups='' restore='' key_file=''
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
  case "$1" in
    --dir) dir=$2 ;; --port) port=$2 ;; --domain) domain=$2 ;;
    --release) release=$2 ;; --image) image=$2 ;; --repo) repo=$2 ;;
    --backups) backups=$2 ;; --restore) restore=$2 ;; --key-file) key_file=$2 ;;
    --print-https-setup) print_https=$2 ;;
    *) echo "Unknown option $1. Read the top of this script for its options." >&2; exit 2 ;;
  esac
  shift 2
done
# The Compose file that puts Caddy in front of Canon. scripts/selfhost/address.sh gets it from here too.
https_setup() {
  cat <<EOF
# Written by scripts/selfhost/install.sh: Caddy serves https://$1 and renews its certificate.
services:
  canoncrm: {environment: {CANON_OWN_CADDY: "yes"}} # only this Caddy brings visitors, so website forms can open
  caddy:
    image: caddy:2.10@sha256:c3d7ee5d2b11f9dc54f947f68a734c84e9c9666c92c88a7f30b9cba5da182adb
    command: caddy reverse-proxy --from $1 --to canoncrm:3000
    ports: ["80:80", "443:443", "443:443/udp"]
    volumes: [caddy_data:/data, caddy_config:/config]
    depends_on: [canoncrm]
    restart: unless-stopped
volumes:
  caddy_data:
  caddy_config:
EOF
}
[ -z "$print_https" ] || { https_setup "$print_https"; exit; }
fail() { echo "Stopped: $*" >&2; exit 1; }
step() { echo "==> $*"; }
update_command() { # for the install in folder $1
  if [ -f "$1/scripts/selfhost/update.sh" ]; then echo "sh scripts/selfhost/update.sh"
  else echo "curl -fsSL https://raw.githubusercontent.com/fullstackgtm/canon/main/scripts/selfhost/update.sh -o update.sh && sh update.sh"; fi
}

step "Checking this machine"
for tool in docker git ssh-keygen; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed. docs/self-hosting.md lists what to install."; done
docker info >/dev/null 2>&1 || fail "Docker is not running, or this user cannot use it. Start Docker, or run as a user in the docker group."
compose_version=$(docker compose version --short 2>/dev/null) ||
  fail "Docker Compose is missing. Install the docker-compose-plugin package or Docker Desktop."
printf '%s\n' "$compose_version" | awk -F. '
  /^v?[0-9]+\.[0-9]+(\.|$)/ {
    sub(/^v/, "", $1)
    major = $1 + 0
    supported = (major > 2 || (major == 2 && $2 >= 24))
  }
  END { exit !supported }
' || fail "Docker Compose v2.24 or later is required. Update Docker Compose or Docker Desktop."
memory=$(docker info --format '{{.MemTotal}}')
# A machine sold as 2 GB reports a little less. Canon idles at about 1.4 to 1.5 GiB.
[ "$memory" -ge 1800000000 ] || fail "Docker has $((memory / 1048576)) MiB of memory; Canon needs 2 GiB. On Docker Desktop, raise it in Settings > Resources."
case "$port" in *[!0-9]*|'') fail "--port must be a number" ;; esac
[ ! -e "$dir" ] || fail "$dir already exists. If the install there did not finish, run the installer again with another folder, such as --dir \"$dir-2\". If it did, use it. In it, docker compose start starts Canon if it is stopped$([ ! -f "$dir/scripts/selfhost/address.sh" ] || echo ", sh scripts/selfhost/address.sh gives it another address"), and this updates it: $(update_command "$dir")"
[ -z "${COMPOSE_PROJECT_NAME+x}${COMPOSE_FILE+x}${COMPOSE_ENV_FILES+x}${COMPOSE_DISABLE_ENV_FILE+x}${CANON_IMAGE+x}" ] ||
  fail "Unset COMPOSE_PROJECT_NAME, COMPOSE_FILE, COMPOSE_ENV_FILES, COMPOSE_DISABLE_ENV_FILE and CANON_IMAGE so Compose uses this install's project and verified image."
if [ -n "$domain" ]; then
  case "$domain" in *[!a-zA-Z0-9.-]*|''|.*|*.) fail "--domain must be a host name, such as crm.example.com" ;; esac
  site="https://$domain"
else site="http://localhost:$port"; fi

if [ -n "$restore" ]; then
  [ -f "$restore" ] || fail "There is no file $restore."
  restore=$(cd "$(dirname "$restore")" && pwd -P)/$(basename "$restore")
  if [ -n "$key_file" ]; then
    [ -f "$key_file" ] || fail "There is no file $key_file."
    key_file=$(cd "$(dirname "$key_file")" && pwd -P)/$(basename "$key_file")
  fi
fi
case "$backups" in *[\"\'\$\#\\]*) fail "Choose a backup folder without quotes, \$, # or \\ in its path." ;; esac
case "$backups" in ''|/*) ;; *) backups=$(pwd -P)/$backups ;; esac

# Compose otherwise shares containers and volumes across directories with the same name.
suffix=$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')
[ "${#suffix}" -eq 24 ] || fail "Could not generate a unique Docker project name."
export COMPOSE_PROJECT_NAME="canon-$suffix"
existing=$(docker ps -a -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" 2>/dev/null &&
  docker volume ls -q --filter "name=^${COMPOSE_PROJECT_NAME}_" 2>/dev/null) ||
  fail "Docker could not check for existing containers and volumes. Check Docker access and try again."
[ -z "$existing" ] || fail "The Docker project name is already in use. Run the installer again to choose a new one."

if [ -z "$release" ]; then
  step "Finding the newest release of $repo"
  release=$(git ls-remote --tags --refs "$repo" 'refs/tags/release/*' | sed 's|.*refs/tags/||' | LC_ALL=C sort | tail -n 1)
  [ -n "$release" ] || fail "$repo has no release yet. Releases are tags named release/<date>."
fi
case "$release" in release/*) ;; *) fail "--release must be a release/<date> tag" ;; esac

step "Cloning $release into $dir"
trap 'printf "\nStopped before Canon started. To go on, run the installer again with another folder, such as --dir \"%s\".\n" "$dir-2" >&2; exit 130' INT
git clone --quiet --no-checkout "$repo" "$dir"
cd "$dir"
git fetch --quiet origin "refs/tags/$release:refs/tags/$release"
mkdir -p .canon && chmod 700 .canon
printf '%s\n' 'releases@fullstackgtm.com namespaces="git" sk-ecdsa-sha2-nistp256@openssh.com AAAAInNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20AAAAIbmlzdHAyNTYAAABBBH3oTAR/WUg9WFCpcjt5O8zVD42GlHnsfnBG7XhkmBgM8dBEiH+U9S3vYL8nPhK3tcrUxfKCjd5oxjdAJBemyZcAAAAEc3NoOg== canon-release' > .canon/release-signers
echo "    Release key: $(grep -v '^#' .canon/release-signers | awk 'NF { print $3" "$4 }' | ssh-keygen -lf - | awk '{ print $2 }')"
git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$(pwd)/.canon/release-signers" verify-tag "refs/tags/$release" >/dev/null 2>&1 ||
  fail "$release is not signed by Canon's pinned release key. Do not use this copy; delete $dir."
git checkout --quiet -B main "refs/tags/$release"
commit=$(git rev-parse HEAD)
[ -z "$restore" ] || [ -f scripts/selfhost/restore.sh ] ||
  fail "$release has no --restore yet. Delete $(pwd) and run the installer without it. Then, with Node.js 22.6 or newer: cd \"$(pwd)\" && node scripts/selfhost/backup.mjs --restore \"$restore\" --replace"
nightly=''
[ ! -f scripts/selfhost/dailyBackups.mjs ] || nightly=yes
image=${image:-$registry:${release#release/}}

step "Writing $dir/.env"
umask 077
printf 'COMPOSE_PROJECT_NAME=%s\nCANON_IMAGE=%s\nFRONTEND_PORT=%s\nSITE_URL=%s\n' "$COMPOSE_PROJECT_NAME" "$image" "$port" "$site" > .env
[ -z "$domain" ] || https_setup "$domain" > docker-compose.override.yml
[ -z "$backups" ] || printf 'CANON_BACKUP_DIR=%s\n' "$backups" >> .env
backup_command="node scripts/selfhost/backup.mjs${backups:+ --out \"$backups\"}"
backups=${backups:-$(dirname "$(pwd -P)")/canon-backups}
[ -z "$nightly" ] || mkdir -p "$backups" || fail "$backups can't be used for backups. Rerun the installer with a new --dir and another --backups folder."

report_storage_limit() {
  LC_ALL=C grep -Eiq 'ENOSPC|no space left on device|disk quota exceeded|SQLITE_FULL|database or disk is full' || return 1
  cat >&2 <<'EOF'
Docker or Canon reported a storage limit. Run docker system df to check Docker's usage.
The Docker VM can run out of space even when the host has free disk space.
Increase the disk limit in Docker Desktop under Settings > Resources, or free
space on Docker's data filesystem. Keep the Canon volumes.
EOF
}

pull_images() {
  # In a terminal, Docker draws its progress there. Its errors are kept for the check below.
  if [ -t 1 ]; then { output=$(docker pull "$image" 2>&1 >&3) || return 1; } 3>&1; fi
  output=$(docker compose pull --quiet 2>&1)
}
step "Pulling the release image. It is about 800 MB, which takes 2 to 10 minutes on most connections."
if ! pull_images; then
  printf '%s\n' "$output" | report_storage_limit ||
    echo "Docker could not pull the images. Check access to the image registry." >&2
  fail "Rerun the installer with a new --dir to verify the release before starting Canon."
fi
built=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image" 2>/dev/null) ||
  fail "Docker could not inspect the image. Check Docker and rerun the installer with a new --dir."
[ "$built" = "$commit" ] || fail "The image revision does not match $release ($commit). Do not start this image."

if [ -n "$nightly" ]; then
  # Docker Desktop shares only some folders, and a Docker on another machine sees that machine's.
  printf 'Canon\n' > "$backups/.canon-check"
  seen=$(docker run --rm --network none --entrypoint cat -v "$backups:/backups" "$image" /backups/.canon-check 2>&1) || :
  rm -f "${backups:?}/.canon-check"
  [ "$seen" = Canon ] || fail "Docker can't use $backups for backups: $seen. Rerun the installer with a new --dir and another --backups folder."
fi

report_startup_storage_limit() {
  {
    printf '%s\n' "$output"
    if [ -n "$container" ]; then docker inspect --format '{{.State.Error}}' "$container" || :; fi
    docker compose logs --tail 100 canoncrm || :
  } 2>&1 | report_storage_limit
}

stop_failed_install() {
  printf 'The install did not finish. Use the existing install in %s. Keep its .env and data volumes.\n' "$(pwd)" >&2
  if docker compose stop canoncrm ${domain:+caddy} >/dev/null 2>&1; then
    echo "This install's services are stopped." >&2
  else
    echo "Docker could not confirm the stop. Check docker compose ps -a and run docker compose stop in that directory." >&2
  fi
  cat >&2 <<EOF
For details, run docker compose logs --tail 100 canoncrm privately. Logs can contain the setup code and credentials.
After fixing the problem, check docker compose ps -a for canoncrm${domain:+ and caddy}.
If a container is missing, rerun the installer with a new --dir to verify the images again.
Otherwise run docker compose start to reuse the existing containers.
When docker compose ps shows Canon as healthy, get the code privately for $site/sign-in with
    docker compose exec -T canoncrm node scripts/selfhost/setup-code.mjs
EOF
  exit 1
}

startup_failed() {
  report_startup_storage_limit || printf '%s\n' "$*" >&2
  stop_failed_install
}

trap - INT
if [ -n "$restore" ]; then
  (unset COMPOSE_PROJECT_NAME && exec sh scripts/selfhost/restore.sh ${key_file:+--key-file "$key_file"} "$restore") ||
    fail "Your backup is not in this install. To try again: cd \"$(pwd)\" && sh scripts/selfhost/restore.sh \"$restore\""
else
step "Starting Canon. The first start takes one to three minutes."
trap 'trap "" INT; printf "\nStopping Canon. This can take 40 seconds.\n" >&2; stop_failed_install' INT
started=$(date +%s)
up_status=0
output=$(docker compose up -d --no-build --pull never 2>&1) || up_status=$?
container=$(docker compose ps -a -q canoncrm 2>/dev/null) || container=''
[ "$up_status" -eq 0 ] ||
  startup_failed "Docker could not start the services." "Check whether another service uses port $port${domain:+ or ports 80 and 443}."
[ -n "$container" ] || startup_failed "Docker did not find the Canon container."
previous_state=''
while :; do
  state=$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}} {{.RestartCount}}' "$container" 2>/dev/null) ||
    startup_failed "Docker could not check Canon's health."
  case "$state" in
    "running healthy"|"running healthy "*) break ;;
    "running "*|"restarting "*) ;;
    *) startup_failed "Canon stopped before it became healthy." ;;
  esac
  # Docker can recover between polls. Check each new attempt for a full disk.
  if [ "$state" != "$previous_state" ] && report_startup_storage_limit; then stop_failed_install; fi
  previous_state=$state
  [ $(($(date +%s) - started)) -lt 600 ] || startup_failed "Canon was not healthy after ten minutes."
  sleep 2
done
if ! code=$(docker compose exec -T canoncrm node scripts/selfhost/setup-code.mjs 2>/dev/null) || [ -z "$code" ]; then
  printf 'Canon is healthy at %s, but the setup code was unavailable. In %s, run privately\n    docker compose exec -T canoncrm node scripts/selfhost/setup-code.mjs\n' "$site" "$(pwd)" >&2
  exit 1
fi
trap - INT
cat <<EOF

Canon $release is running at $site (healthy after $(($(date +%s) - started)) s).

Create the owner: open $site/sign-in and enter this setup code:

    $code

The first person to enter it owns this install. It stops working once the owner exists.
EOF
fi
[ -n "$domain" ] || cat <<EOF
Only this computer can open that address. If it is a server you reach by SSH, keep this open on your own computer:
    ssh -N -L $port:127.0.0.1:$port <this server>
EOF
[ -n "$domain" ] || [ ! -f scripts/selfhost/address.sh ] || cat <<EOF

To let a teammate or your phone in, point a domain you own at this server, then:
    cd "$(pwd)" && sh scripts/selfhost/address.sh crm.example.com
On a laptop, read "Open Canon to a teammate or your phone" in docs/self-hosting.md first.
EOF
if [ -n "$nightly" ]; then cat <<EOF

Canon backs itself up every night, to $backups. The files hold your logins and keys: keep them private.
If this machine's disk breaks, they are gone with it. "Back up and restore" in docs/updating.md says how to keep them
on another disk or in a bucket too, and how to bring one back.
EOF
else cat <<EOF

This release does not back itself up. To make a backup, with Node.js 22.6 or newer on this machine:
    cd "$(pwd)" && $backup_command
It stops Canon while it writes one file to $backups, then starts it again.
The file holds your logins and keys: keep it private, and keep a copy on another disk.
EOF
fi
cat <<EOF

Move to a newer release later. It backs up first, and goes back if the new version doesn't start:
    cd "$(pwd)" && $(update_command .)
EOF
