#!/bin/sh
# Changes the address a Canon install answers at. Run it in the install folder:
#
#   sh scripts/selfhost/address.sh crm.example.com   # https, for a domain you own that points at this server
#   sh scripts/selfhost/address.sh localhost         # back to this computer only
#
# Records, files, logins and paired agents stay. Everyone signs in once more at the new address.
# docs/self-hosting.md, "Open Canon to a teammate or your phone", says what the domain and the server need.
#
# With the domain Canon already has, it turns website forms on in an install from before Canon did that by itself.
#
# To a domain, in order. Canon keeps running at its old address until step 4:
#  1. Checks Docker, and that Canon is running.
#  2. Checks that the domain has a public address, and that ports 80 and 443 are free here.
#  3. Starts Caddy, as install.sh --domain does but on port 443 alone, and waits until it holds a new certificate.
#     The certificate authority then has to reach this machine from the internet the way a browser will. From one
#     domain to another, a certificate Caddy still has is used again, so opening it on another device is the last check.
#  4. Writes SITE_URL to .env, restarts Canon, and checks that it answers at the new address.
# If a step fails or is interrupted, the old address is put back. If the machine itself stops part way, run the
# command again: it puts the old address back before it does anything else.
set -eu

[ -f scripts/selfhost/update.sh ] || { echo "Stopped: Run this in the folder install.sh made ('canon' by default)." >&2; exit 1; }
# shellcheck disable=SC2034 # update.sh reads it; its checks, lock and start are used here
update_functions_only=yes
# shellcheck source=scripts/selfhost/update.sh
. scripts/selfhost/update.sh

caddy_file=docker-compose.override.yml
kept_caddy_file=.canon/address-caddy.yml
caddy_log=.canon/address-failed.log
section='"Open Canon to a teammate or your phone" in docs/self-hosting.md'

usage() { warn "Usage: sh scripts/selfhost/address.sh <your domain, such as crm.example.com> | localhost"; exit 2; }
https_setup() { sh scripts/selfhost/install.sh --print-https-setup "$1"; }
# The line that lets website forms open, and the Caddy file without what differs between releases: that line, and the image.
forms_mark=CANON_OWN_CADDY
comparable() { grep -v -e ' image: ' -e "$forms_mark"; }

# ---- Putting the old address back ----

remember() { # the state is written last, so what it names is complete
  rm -f "$kept_caddy_file"
  [ ! -f "$caddy_file" ] || cp "$caddy_file" "$kept_caddy_file"
  { echo "format=1"; echo "from=$from"; [ ! -f "$kept_caddy_file" ] || echo "caddy=yes"; } > "$address_state.new" &&
    mv "$address_state.new" "$address_state" && sync
}

remove_caddy() { # its volumes stay: putting an old domain back needs its certificate
  [ ! -f "$caddy_file" ] || { docker compose rm --stop --force caddy >/dev/null 2>&1 && rm -f "$caddy_file"; }
}

# A certificate from an earlier move would say nothing about today's DNS and firewall.
forget_certificates() {
  for volume in caddy_data caddy_config; do
    old=$(docker volume ls -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.volume=$volume") || return 1
    [ -z "$old" ] || docker volume rm "$old" >/dev/null 2>&1 || return 1
  done
}

# In place of update.sh's own: its on_exit runs this when something fails while $critical is set.
return_to_old() {
  trap '' HUP INT TERM
  set +e
  from=$(field from "$address_state")
  if ! remove_caddy ||
    ! { [ "$(field caddy "$address_state")" != yes ] || cp "$kept_caddy_file" "$caddy_file"; } ||
    ! set_setting SITE_URL "$from" || ! start_healthy; then
    warn "The old address could not be put back by itself, and Canon may be stopped. Its data is untouched."
    warn "Check that Docker runs, then run this command again: it carries on from here."
    return 1
  fi
  rm -f "$address_state" "$kept_caddy_file"
  warn "Canon is at $from, as before."
}

# ---- What a domain needs ----

check_name() {
  docker rm -f "$helper_name" >/dev/null 2>&1 || :
  found=$(docker run --rm --name "$helper_name" --entrypoint node "$image" -e '
    const inside = new (require("node:net").BlockList)();
    for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) inside.addSubnet(net, bits, "ipv4");
    for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10]]) inside.addSubnet(net, bits, "ipv6");
    require("node:dns").promises.lookup(process.argv[1], { all: true }).then((all) => {
      const hidden = all.filter((a) => inside.check(a.address, `ipv${a.family}`));
      console.log(hidden.length ? "inside" : "public", (hidden.length ? hidden : all).map((a) => a.address).join(" and "));
    }, (error) => console.log(["ENOTFOUND", "ENODATA"].includes(error.code) ? "none" : "failed", error.code));
  ' "$domain") || fail "Docker could not run the check. Nothing was changed."
  case "$found" in
    public\ *) say "    $domain leads to ${found#* }. That has to be this server's public address." ;;
    inside\ *) fail "$domain leads to ${found#* }, which only exists inside a private network. Nobody outside can open it, and it can't get a certificate. Nothing was changed. Point it at a server with a public address. See $section." ;;
    none\ *) fail "$domain has no address yet. Nothing was changed. Where you manage the domain, add a DNS record of type A with the name $domain and this server's public IPv4 address. Wait a few minutes, then try again." ;;
    *) fail "This machine could not look up $domain (${found#* }). Nothing was changed. Check its internet connection, then try again." ;;
  esac
}

check_ports() {
  for number in 80 443; do
    docker rm -f "$helper_name" >/dev/null 2>&1 || :
    output=$(docker run --rm --name "$helper_name" --publish "$number:$number" --entrypoint true "$image" 2>&1) && continue
    case "$output" in
      *"already in use"*|*"already allocated"*)
        fail "Another program on this machine already uses port $number, often a web server such as nginx, Apache or Caddy. Nothing was changed. Canon needs ports 80 and 443 for itself: stop that program, or use a server without one." ;;
      *) fail "Docker can't use port $number here. Nothing was changed. Docker said: $output" ;;
    esac
  done
}

# Asks Caddy for Canon as a browser would, certificate checked, and prints the answer to a sign-in from the new
# address: 403 while Canon still has the old one. It asks Caddy directly, because many networks can't reach their
# own public address from inside.
ask_caddy() {
  docker compose exec -T canoncrm node -e '
    const domain = process.argv[1], headers = { host: domain, origin: `https://${domain}`, "content-type": "application/json" };
    require("node:https").request({ host: "caddy", servername: domain, path: "/api/local-auth", method: "POST", headers, timeout: 5000 }, (answer) => {
      console.log(answer.statusCode);
      process.exit();
    }).on("timeout", () => process.exit(1)).on("error", () => process.exit(1)).end("{}");
  ' "$domain" 2>/dev/null
}

why_no_certificate() { # in plain words, from what the certificate authority answered
  (umask 077 && docker compose logs --no-color --no-log-prefix caddy > "$caddy_log" 2>&1) || :
  # Caddy tries port 80 too, which is closed on purpose for now. Those attempts say nothing.
  problem=$(grep -v '/.well-known/acme-challenge/' "$caddy_log" | grep -o '"problem":{"type":"[^"]*","title":"[^"]*","detail":"[^"]*"' | tail -n 1)
  case "$problem" in
    *acme:error:connection*|*acme:error:unauthorized*|*acme:error:tls*)
      warn "From the internet, $domain doesn't reach this server on ports 80 and 443. Check that its DNS record has this server's public address, and that both ports are open, for TCP, in the firewall your server's provider has for it." ;;
    *acme:error:dns*) warn "The certificate authority found no address for $domain. A new DNS record can take up to an hour. Try again then." ;;
    *acme:error:caa*) warn "The domain's CAA record doesn't let Let's Encrypt hand out certificates for it. Add letsencrypt.org to it." ;;
    *acme:error:rateLimited*) warn "The certificate authority has had too many requests for $domain. It allows five certificates a week for one name, so this can take some days." ;;
  esac
  [ -z "$problem" ] || warn "It said: $(printf '%s' "${problem##*\"detail\":\"}" | tr -d '"')"
  warn "Caddy's log is in $caddy_log."
}

wait_for_certificate() {
  began=$(date +%s)
  while :; do
    [ -z "$(ask_caddy)" ] || return 0
    # Caddy says this once every way to get a certificate has failed. Its next try is a minute or more away.
    if docker compose logs --no-color caddy 2>&1 | grep -q '"will retry"'; then return 1; fi
    [ $(($(date +%s) - began)) -lt 180 ] || return 1
    sleep 2
  done
}

answers_at_new_address() {
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    case "$(ask_caddy)" in ''|403|5*) sleep 2 ;; *) return 0 ;; esac
  done
  return 1
}

# ---- The two moves ----

say_what_happens() {
  say "" "Canon moves from $from to $to." \
    "  Records, files, logins and paired agents stay." \
    "  Everyone signs in once more at the new address, with the email and password they have." \
    "  Canon is unavailable for a minute or two while it restarts."
}

to_domain() {
  step "Checking $domain and this machine"
  check_name
  # Moving from one domain to another, this install's own Caddy holds the ports.
  [ -f "$caddy_file" ] || check_ports
  say_what_happens
  [ ! -f "$caddy_file" ] || say "  $from stops answering now. If the new address doesn't work out, it is put back."
  say ""
  step "Getting a certificate for $domain. This can take a few minutes."
  # A lost connection to the server must not undo a move that is going well.
  trap '' HUP
  remember
  critical=yes
  if [ -f "$caddy_file" ]; then
    remove_caddy || fail "Docker could not stop the Caddy that serves $from."
  else
    forget_certificates || fail "Docker could not remove the certificates of an earlier address."
  fi
  # Without port 80 the certificate can only come through 443, so it proves that people can get in there.
  https_setup "$domain" | sed 's/"80:80", //' > "$caddy_file.new" && mv "$caddy_file.new" "$caddy_file"
  docker compose pull --quiet caddy >/dev/null 2>&1 || fail "Caddy's image could not be pulled. Check this machine's internet connection."
  output=$(docker compose up -d --no-deps --no-build caddy 2>&1) || fail "Caddy could not start. Docker said: $output"
  wait_for_certificate || { why_no_certificate; fail "There is no certificate for $domain, so Canon was not moved."; }
  step "Restarting Canon at $to"
  https_setup "$domain" > "$caddy_file.new" && mv "$caddy_file.new" "$caddy_file"
  set_setting SITE_URL "$to"
  start_healthy || fail "Canon did not become healthy at the new address."
  answers_at_new_address || fail "Canon did not answer at the new address."
}

to_localhost() {
  say_what_happens
  say "  Nobody else can open it from then on, and services that call Canon, such as webhooks, no longer reach it." ""
  step "Restarting Canon at $to"
  trap '' HUP
  remember
  critical=yes
  remove_caddy || fail "Docker could not stop Caddy."
  set_setting SITE_URL "$to"
  start_healthy || fail "Canon did not become healthy at the new address."
}

open_forms() { # for a Caddy file from a release before the line above
  step "Turning website forms on, and restarting Canon. This takes a minute or two."
  trap '' HUP
  remember
  critical=yes
  line=$(https_setup "$domain" | grep "$forms_mark")
  while IFS= read -r each; do
    printf '%s\n' "$each"
    [ "$each" != services: ] || printf '%s\n' "$line"
  done < "$kept_caddy_file" > "$caddy_file.new" && mv "$caddy_file.new" "$caddy_file"
  start_healthy || fail "Canon did not become healthy with website forms on."
  critical=''
  rm -f "$address_state" "$kept_caddy_file"
  say "" "Canon is at $to, and website forms are open: publish one in Canon and its link works."
}

change_address() {
  [ $# -eq 1 ] || usage
  # What people paste: https://CRM.example.com/
  domain=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -e 's|^https\{0,1\}://||' -e 's|/$||')
  case "$domain" in
    localhost|localhost:*) domain=localhost ;;
    ''|-*) usage ;;
    *) printf '%s' "$domain" | LC_ALL=C grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])?$' ||
      fail "$1 is not a domain. Give one you own, such as crm.example.com, or localhost." ;;
  esac
  begin
  # Compose takes these from the shell before it looks in .env.
  [ -z "${SITE_URL+x}${FRONTEND_PORT+x}" ] || fail "Unset SITE_URL and FRONTEND_PORT, so Compose uses the ones in .env."
  [ ! -f "$state" ] || fail "An update did not finish. Run sh scripts/selfhost/update.sh first."
  if [ -f "$address_state" ]; then
    say "An earlier change of address did not finish. Putting the old address back first."
    return_to_old || exit 1
    set -e
    trap 'exit 130' HUP INT TERM
  fi

  port=$(field FRONTEND_PORT .env)
  here_only=http://localhost:${port:-3000}
  from=$(field SITE_URL .env)
  from=${from:-$here_only}
  if [ "$domain" = localhost ]; then to=$here_only; else to=https://$domain; fi
  same=no
  [ "$to" != "$(printf '%s' "$from" | tr '[:upper:]' '[:lower:]')" ] || same=yes
  if [ "$same" = yes ] && { [ ! -f "$caddy_file" ] || grep -q "$forms_mark" "$caddy_file"; }; then say "Canon is already at $to."; return; fi
  if [ -f "$caddy_file" ] && [ "$(https_setup "${from#https://}" | comparable)" != "$(comparable < "$caddy_file")" ]; then
    [ "$same" = no ] || { say "Canon is already at $to. $caddy_file has changes of your own, so it was left as it is. \"Website forms\" in docs/self-hosting.md says how to open forms."; return; }
    fail "$caddy_file has changes of your own, and this would replace it. Nothing was changed. Move them out of that file first."
  fi
  id=$(container)
  { [ -n "$id" ] && [ "$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id")" = "running healthy" ]; } ||
    fail "Canon is not running, or not healthy yet. Start it with docker compose up -d, and try again once docker compose ps says healthy."
  image=$(docker inspect --format '{{.Config.Image}}' "$id")
  project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$id")

  if [ "$same" = yes ]; then open_forms; return; fi
  if [ "$domain" = localhost ]; then to_localhost; else to_domain; fi
  critical=''
  rm -f "$address_state" "$kept_caddy_file" "$caddy_log"
  say "" "Canon is at $to. Sign in at $to/sign-in."
  # Only another device can tell: this machine sees neither its provider's firewall nor what others get for the domain.
  [ "$domain" = localhost ] || say "" "Open that address on your phone or another computer now. If it doesn't open there, check the domain's DNS record," \
    "and that ports 80 and 443 are open in your provider's firewall. Canon can go back at any time, see below."
  say "" "What else knew the old address, $from:" \
    "  Invitation and password links nobody has opened yet: make them again in Settings > Team." \
    "  HubSpot, Salesforce, Stripe, GitHub or Google sign-in, if you connected an app of your own: change the callback address in that app."
  if [ "$domain" = localhost ]; then
    say "  Agents and the canon command: they work on this computer only, at $to."
  else
    say "  Agents and the canon command: use $to there too. Their tokens stay valid; the canon command asks you to log in once more." \
      "" "To go back to this computer only: sh scripts/selfhost/address.sh localhost"
  fi
}

# The whole file is read before anything runs.
change_address "$@"
exit
