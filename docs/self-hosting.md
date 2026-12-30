# Deploy Canon

Canon runs as one Docker container: the app, the open-source Convex backend and
the record service, with all of its data in one volume. It needs 2 GiB of
memory (it idles at about 1.4 to 1.5 GiB) and no account with any service. Sign-in is
local. The first owner creates their account with a setup code that only the
person running the install can read, so whoever reaches a new install's address
first can't claim it. Everyone else joins by invitation.

> **On GitHub this page describes the newest code. Your release can be older.** Once
> Canon is installed, read `docs/self-hosting.md` in your install directory: it matches
> your release.

## Choose a path

| Path | What you need | Cost | Time to first sign-in | Updates | Backups |
|---|---|---|---|---|---|
| [One command](#one-command-on-a-machine-you-have) (recommended) | A server or laptop with Docker | Your server | 72 s measured, plus downloading the 800 MB image | Signed releases, [updating.md](updating.md) | [In a folder next to the install](updating.md#back-up-and-restore) |
| [Render](#render) | A Render account | About $27.50 a month (2 GB instance and a 10 GB disk) | Not measured | Deploy the new release's image | Render's daily disk snapshots, or Canon's own to a bucket |
| [Railway](#railway) | A Railway account | About $15 a month: memory is $10 per GB a month, on the $5 Hobby plan | Not measured | Redeploy with the new image | Railway's volume backups, or Canon's own to a bucket |
| [Build from source](#build-from-source) | Docker and git, with more memory and disk for the build than Canon needs to run | Your server | Build time plus about 70 s | Signed releases, rebuilt | [In a folder next to the install](updating.md#back-up-and-restore) |

The 72 s was measured on an arm64 Mac with the image already pulled. A server
with one or two CPUs can take two to three minutes. Render and
Railway are unproven: nobody has deployed Canon there yet. Their prices come
from each platform's price list in November 2026.

Canon sends no telemetry. The container makes no outbound connection when it
starts, and it boots with networking turned off entirely.
[what-canon-runs.md](what-canon-runs.md) lists everything it runs and connects
to, and every integration stays off until you add its key
([selfhost-integrations.md](selfhost-integrations.md)).

## One command on a machine you have

This works on a Linux server, and on macOS or Windows with Docker Desktop. It
needs Docker with Compose v2.24 or later, git, and 2 GiB of memory for Docker. On a Debian or
Ubuntu server, [Prepare the machine](#prepare-the-machine) installs these.

Download the installer, read it, then run it:

```sh
curl -fsSL https://raw.githubusercontent.com/fullstackgtm/canon/main/scripts/selfhost/install.sh -o install.sh
less install.sh
sh install.sh
```

It needs no sudo and changes nothing outside the new `canon` directory,
`canon-backups` next to it, and Docker. In order, it:

1. Checks Docker, git and memory.
2. Clones the newest signed release into `./canon`.
3. Checks the release tag's signature against the release key in that release,
   prints the key's fingerprint, and pins the key for later updates. The
   publisher's key is `SHA256:GrV/UdiGn2aJ+SvAPLmiCz3+JDTIyfmAYY+tAPMcGkI`.
4. Makes the backup folder, if the release backs itself up, and writes `.env` with the release's image, `ghcr.io/fullstackgtm/canon:<date>`.
5. Pulls the image, about 800 MB, and stops if it wasn't built from the release's commit.
6. Starts Canon, waits until it is healthy, and prints the address and the
   setup code.

Open the address it prints, followed by `/sign-in`, enter the setup code, and
create the owner. The installer's last lines say whether your release backs itself
up every night, and how to make a backup. The folder for them, `canon-backups`, is on the same machine:
[keep the backups somewhere else too](updating.md#keep-them-somewhere-else-too). If your
team uses HubSpot or Salesforce, [connect it next](selfhost-integrations.md#bring-in-the-crm-you-use-now). If your
list is in a spreadsheet, save it as a CSV file: Canon can bring in its companies,
people and deals.

To move to a newer release, run the update command the installer prints. It backs up first and goes back if the new version doesn't start
([updating.md](updating.md#update-with-one-command)).

Options: `--dir <path>`, `--port <n>` (default 3000), `--release <tag>`,
`--backups <dir>`, `--domain <host>`, and `--restore <file>` to
[bring a backup back](updating.md#bring-a-backup-back) on a new machine. Canon listens on `127.0.0.1` only. On a server without a
domain, reach it through an SSH tunnel, as in
[Use a remote server privately through SSH](#use-a-remote-server-privately-through-ssh).
To let teammates and phones in, now or later, see
[Open Canon to a teammate or your phone](#open-canon-to-a-teammate-or-your-phone).
The setup code protects an install with a domain until you claim it.

To check the image's build provenance as well, use the GitHub CLI:
`gh attestation verify oci://ghcr.io/fullstackgtm/canon:<date> --repo fullstackgtm/canon`.

The directory the installer makes is an ordinary checkout of the release. Every
command in the rest of this guide works in it.

## Open Canon to a teammate or your phone

A new install answers at `http://localhost:3000`, which opens only on the
computer it runs on. An invitation link made there opens nowhere else. To let
other people and devices in, give Canon an address of its own.

You need:

- A server with a public address that stays on, such as a small one from a cloud
  provider, with Canon installed on it. On a laptop, read
  [From a laptop or an office computer](#from-a-laptop-or-an-office-computer).
- A domain you own. Add a DNS record of type A for the name you want, such as
  `crm.example.com`, with the server's public IPv4 address. Add an AAAA record
  only if the server also has a public IPv6 address.
- TCP ports 80 and 443 open to the internet in your provider's firewall, and
  no other web server using them on that machine. If you set up Caddy there
  yourself from an older version of this guide, stop it first with
  `sudo systemctl disable --now caddy`.

Then run this in the install directory:

```sh
sh scripts/selfhost/address.sh crm.example.com
```

It checks Docker, the domain and the two ports, then starts Caddy and waits for a
certificate. Only then does it restart Canon at the new address. If something is
missing, it says what, and Canon keeps its old address. Then open the address on
your phone: only another device can show that it opens from outside. Caddy renews the
certificate by itself. `sh install.sh --domain crm.example.com` sets up the same
thing on a new install. If your install has no `scripts/selfhost/address.sh`
and [no update](updating.md#update-with-one-command) brings it, follow the steps for HTTPS in its own
`docs/self-hosting.md`.

[Website forms](#website-forms) open with the domain, so a form you publish works
for anyone who has its link.

What stays: records, files, logins, and the tokens of paired agents. Later updates
and restores keep the address too. What changes:

- Everyone signs in once more, with the email and password they have. After that,
  signing in works at the new address only.
- Make invitation and password links that nobody has opened yet again, in
  **Settings > Team**.
- Agents on other computers use `https://crm.example.com/mcp` with the token they
  have. An agent on the server itself can keep `http://localhost:3000/mcp`. The
  `canon` command keeps a login for each address, so
  [log in once more](#pair-from-a-private-terminal).
- If you connected HubSpot, Salesforce, Stripe, GitHub or Google sign-in with an
  app of your own, change the callback address in that app. Existing connections keep working
  until you connect again.

To go back to one computer, run `sh scripts/selfhost/address.sh localhost`.

### From a laptop or an office computer

Canon doesn't support opening an install on a laptop or an office computer to other
devices. Such a computer sleeps, and usually has no public address, so it can't
get a certificate, and Canon doesn't serve your CRM over a network without one.
Keep using it there by yourself, or move it to a server with everything in it:

1. On the laptop, [update Canon](updating.md#update-with-one-command). Then, in the
   install directory, run `docker compose exec canoncrm node scripts/selfhost/backup.mjs --now`.
   It names the archive it puts in `../canon-backups`.
2. Stop the laptop's install with `docker compose down`, so nobody works in the old
   copy and it sends nothing more. Its data stays.
3. Copy the archive to the server. It holds everything Canon knows, including
   credentials, so use `scp` and delete the copies you don't need.
4. On the server, download the installer and run
   `sh install.sh --domain crm.example.com --restore <archive>`.
5. Sign in at `https://crm.example.com/sign-in` as you do now. Your integrations' settings came along.

## Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/fullstackgtm/canon)

The button reads `render.yaml` at the repository root. It creates one web
service from `ghcr.io/fullstackgtm/canon:latest` on the 2 GB instance type,
with a 10 GB disk at `/data` and a generated `CANON_SETUP_CODE`. Render's
smaller instance types can't run Canon. A service with a disk runs one instance,
so each deploy has downtime while the new version starts.

1. Click the button, sign in to Render, and apply the Blueprint.
2. Wait until the service is live. The first start pulls the image and sets up
   the backend.
3. Open the service's Environment page and copy `CANON_SETUP_CODE`.
4. Open the service's `onrender.com` address, followed by `/sign-in`, enter
   the code, and create the owner.
5. [Find the first-deal guide for your image](../README.md#track-your-first-deal).

Canon takes its address from `RENDER_EXTERNAL_URL`. For a custom domain, add it
in Render, then set `SITE_URL` to `https://<your domain>`.

To update, read the release notes ([updating.md](updating.md)), make sure a
recent disk snapshot exists, then use Manual Deploy. Render pulls the image
again. Render snapshots the disk once a day and keeps each snapshot for seven
days. To restore, open the service's Disk page and pick a snapshot. To keep a
copy outside Render, use [Export a workspace](workspace-export.md).

## Railway

Railway has no file in this repository to deploy from: its config files stop
being read on 2026-12-01, and a template lives in a Railway account. Until a
published template exists, set the service up by hand:

1. Create a project, then a service from the Docker image
   `ghcr.io/fullstackgtm/canon:latest`.
2. Attach a volume with the mount path `/data`.
3. Under Networking, generate a domain with target port 3000.
4. Under Variables, add `PORT` with the value `3000`, and `CANON_SETUP_CODE`
   with a long random value, such as the output of `openssl rand -hex 16`.
5. Under Settings, set the health check path to `/api/public/version`, keep one
   replica, and allow at least 2 GB of memory.
6. Deploy. Then open the generated domain, followed by `/sign-in`, enter the
   code, and create the owner.
7. [Find the first-deal guide for your image](../README.md#track-your-first-deal).

Canon takes its address from `RAILWAY_PUBLIC_DOMAIN`. For a custom domain, set
`SITE_URL` to `https://<your domain>`. To update, take a volume backup in the
service's Backups tab, then redeploy. Railway can also back the volume up on a
daily, weekly or monthly schedule, and a restore redeploys the service on a new
volume.

## Other platforms

- **Fly.io** fits Canon (a 2 GB machine with a volume costs about $13 a month),
  but it has no deploy button: it needs the `flyctl` CLI and an account. It isn't
  supported yet.
- **DigitalOcean App Platform** has no persistent volumes, so Canon's data would
  be lost on every deploy. Use a DigitalOcean Droplet with the one-command path.
- **Coolify** and similar self-hosted platforms deploy a Compose file. Point one
  at this repository's `docker-compose.yml` and set `CANON_IMAGE` to the
  release's image, `SITE_URL` to the public address, and `CANON_SETUP_CODE`. This
  is untested.

## Build from source

Build the image yourself to run your own changes, or on a machine that can't
pull from ghcr.io. The build needs more memory and disk than running does.
Run the commands from the repository root. Leave `FSGTM_ENABLE_DEMO_DATA` unset.

### Prepare the machine

Check `docker info` and `docker compose version`. Use Compose v2.24 or later. If Docker
is missing, install Docker Engine with the Compose plugin on Linux, or Docker
Desktop on macOS or Windows. Docker Desktop can run without signing in.
Start Docker before continuing.

For a server, connect first:

```sh
ssh <host>
docker info
docker compose version
```

If Docker is missing on a Debian or Ubuntu server, install the distribution's
packages. These commands need sudo access:

```sh
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2 git
sudo systemctl enable --now docker
sudo docker info
sudo docker compose version
```

If your distribution does not provide `docker-compose-v2`, install Docker Engine
and its Compose plugin using Docker's instructions for that distribution.
Use `sudo docker` for the following Docker commands if your SSH user cannot
access the Docker socket. On an existing host, preserve its other containers.

Clone the public source URL you received with this distribution. HTTPS cloning
of a public repository needs no GitHub account. If the source is already on the
machine, use that checkout instead:

```sh
git clone <public-repository-url> canon
cd canon
```

### Start Canon with Docker Compose

For the optional Convex Auth mode, follow [Enable Convex Auth in Docker](#enable-convex-auth-in-docker)
before you build. The steps below use the default local sign-in.

Choose a free host port. Compose binds it to loopback, so no public firewall
opening is needed. Create `.env` in this checkout:

```dotenv
FRONTEND_PORT=3000
SITE_URL=http://localhost:3000
```

Keep the port in `SITE_URL` equal to `FRONTEND_PORT` for local or tunneled use.
Then build and start:

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail 100 canoncrm
```

Wait until `canoncrm` reports `healthy`. The first build and backend
initialization can take several minutes. Check logs if it exits or becomes
unhealthy. The image's health check covers the app, backend, and record service.
The same origin serves the app, Convex at `/convex`, and HTTP actions at
`/convex-site`.

Read the setup code with `docker compose exec canoncrm node scripts/selfhost/setup-code.mjs`,
or find it in `docker compose logs canoncrm`. Then open
`http://localhost:3000/sign-in`, enter it and create the owner, or let the
verification command below create the owner. The code stops working once the
owner exists. To choose the code yourself, set `CANON_SETUP_CODE` in `.env`
before the first start.
Choose a password with at least 12 characters. No email provider is required.

The record API (`/api/v1`) and the MCP tools limit each token to 600 reads and
300 writes a minute, and each workspace to 1,200 and 600. To change a limit, add
`CANON_API_TOKEN_READS_PER_MINUTE`, `CANON_API_TOKEN_WRITES_PER_MINUTE`,
`CANON_API_WORKSPACE_READS_PER_MINUTE` or `CANON_API_WORKSPACE_WRITES_PER_MINUTE`
to `.env` and run `docker compose up -d`. `0` turns a limit off.
[Rate limits](record-api.md#rate-limits) explains the defaults.

A module with server code runs its calls in Canon's recipe runtime
(`services/recipe-runtime`). The image starts it for you, inside the container,
reachable only from Canon itself, with a secret generated on first boot and kept
in the data volume. Nothing to configure. A call stuck in a loop fails within 15
seconds, and the container restarts the runtime within about 20 seconds. To run
the runtime somewhere else, set `RECIPE_RUNTIME_URL` and `RECIPE_RUNTIME_SECRET`
in `.env`. The container then starts none. To try a module you are building without pushing it,
choose **A module you're building** on Customization: see
[Change it and install again](modules.md#change-it-and-install-again).

For optional integrations, create a private `.env.integrations` file with mode
`0600` next to `docker-compose.yml`. Add the keys and run `docker compose up -d`.
Check the Integrations page for status. See
[Optional integrations](selfhost-integrations.md) for the key names.
To log members' email by BCC or forward, follow
[Logging email by BCC or forward](email-logging.md).

### Enable Convex Auth in Docker

The published image uses `CANON_AUTH=local`. For Convex Auth, build from source.
Set these values in `.env` before you build. Compose uses the same auth mode
at build time and at startup.

```dotenv
CANON_AUTH=convex
CANON_IMAGE=canon-convex-auth:local
FRONTEND_PORT=4317
SITE_URL=http://localhost:4317
```

For local use, match the port in `SITE_URL` to `FRONTEND_PORT`. Avoid the
container's internal ports 3210, 3211, 8787, and 8790. With a public domain,
make sure the container can reach the issuer at `<SITE_URL>/convex-site`,
or at `CONVEX_PUBLIC_SITE_URL` if you set a separate HTTP actions origin.

By default, Canon reuses the Convex Auth keys in the backend or generates a
separate RSA pair on first use. The backend keeps the pair in the data volume,
even if you switch auth modes. Back up that volume and keep it when you
replace the container.

To supply your own pair, put `JWT_PRIVATE_KEY` (unencrypted PKCS#8 RSA PEM,
2048 to 8192 bits) and `JWKS` (one matching public RS256 key) in
`.env.integrations` with mode `0600`. To generate the two entries, run
`node scripts/setup-convex-auth.mjs .env.convex-auth.local` and copy their
complete assignments with a private editor. Keep the single quotes and line
breaks. Never put keys in build arguments or commit either file.
A partial or invalid pair stops startup. Replacing a pair invalidates tokens
signed with the old key.

Run `docker compose up -d --build` and wait for `healthy` in `docker compose ps`.
If an earlier signup failed on `JWT_PRIVATE_KEY`, try signing in with the same
email and password first. The account may already exist.

For a new install, read the setup code with
`docker compose exec canoncrm node scripts/selfhost/setup-code.mjs`.
Open `http://localhost:4317/sign-in`, choose **Create an account**, and enter
the setup code with your email and password.

To check persistence, run `docker compose restart canoncrm`, wait for
`healthy`, and reopen the dashboard in the same session. The
`scripts/selfhost/verify.mjs` sign-in check uses local auth.

### Use a remote server privately through SSH

Without a domain, leave `SITE_URL=http://localhost:3000` on the server. From
your own machine, keep this tunnel open:

```sh
ssh -N -L 3000:127.0.0.1:3000 <host>
```

Open `http://localhost:3000/sign-in`. Run verification against
`http://localhost:3000` through the same tunnel. If port 3000 is occupied on
your machine, use another free port at both ends, update the server's `.env`,
and run `docker compose up -d` again. For example, use 4317 in both `.env`
values and `ssh -N -L 4317:127.0.0.1:4317 <host>`.

## Verify any installation

These checks use local sign-in. For Convex Auth, use the sign-in and restart
steps in [Enable Convex Auth in Docker](#enable-convex-auth-in-docker).

Use Node.js 22.6 or newer on the machine running this command. The verifier
uses built-in Node APIs and needs no `npm ci`. The URL can be local, an SSH
tunnel, or a remote HTTPS origin. It creates a labeled verification company,
person, note, and deal and leaves them in the owner's workspace for inspection.
It prints a PASS or FAIL line for each check and exits nonzero on failure.

Store the local owner's email and password in a private file outside the
checkout. Never put passwords in command arguments, logs, or commits:

```sh
umask 077
$EDITOR ../canon-owner.env
```

The file has these names. Supply your own values without the angle brackets:

```dotenv
SELFHOST_SMOKE_EMAIL=<owner-email>
SELFHOST_SMOKE_PASSWORD=<owner-password-at-least-12-characters>
SELFHOST_SETUP_CODE=<setup-code-from-the-log>
```

For a fresh installation, this one command proves first owner creation as
well as sign-in. It also checks that a wrong setup code and a second owner are
refused:

```sh
node --env-file=../canon-owner.env scripts/selfhost/verify.mjs http://localhost:3000 --bootstrap-owner
```

For a throwaway test install, skip the file. With `--bootstrap-owner` and no
credentials set, the command creates a throwaway owner with a random password it
never saves, and reads the setup code from the container. Do not use this on an
install a client will keep, because that owner then owns the installation:

```sh
node scripts/selfhost/verify.mjs http://localhost:3000 --bootstrap-owner --restart-container "$(docker compose ps -q canoncrm)"
```

On later runs, omit `--bootstrap-owner`. That flag requires registration to
succeed and fails if the installation already has an owner. The command checks
the app and backend, `/sign-in`, local owner authentication, company, person,
and deal creation and read-back, the note on the company's timeline, the
dashboard, WebSocket upgrades, and sign-out.
Replace the URL with `https://crm.example.com` for a public install.

To also prove persistence across a container restart, run from the Compose
checkout on its host:

```sh
node --env-file=../canon-owner.env scripts/selfhost/verify.mjs http://localhost:3000 --restart-container "$(docker compose ps -q canoncrm)"
```

Add `--bootstrap-owner` only for a fresh installation. The restart pauses service,
waits up to ten minutes for Docker health, and reads the same owner, company,
person, and deal using the existing session. It never removes a container or
volume. The container's `SITE_URL` must match the verified URL.

To restart a remote container while verifying from your own machine, obtain its
ID with `ssh <host> 'cd canon && docker compose ps -q canoncrm'`, then run:

```sh
node --env-file=../canon-owner.env scripts/selfhost/verify.mjs https://crm.example.com --restart-container <container-id> --ssh <host>
```

The SSH user must already have Docker access without an interactive sudo prompt.
Use an SSH config alias for custom ports or keys. For a private server, keep the
tunnel open and use its localhost URL instead.

## Get back in after a forgotten password

These steps are for the default local sign-in. The sign-in page has the short
version under **Forgot your password?** Nobody loses their role, records or
history, and the old password works until a new one is saved.

**You run the install.** Make a link on the machine it runs on, in the install's
folder:

```sh
docker compose exec canoncrm node scripts/selfhost/reset-password.mjs
```

It prints a link that works once, for one hour. Open it, enter a password and
choose **Save and sign in**. If the workspace has several admins, the command
lists their sign-in emails: run it again with one at the end. That also works for
any other member's email. An admin who never signed in gets their invitation link.

On Render, open the service's **Shell** page. On Railway, run `railway ssh` from
its CLI. Then run this in the shell:

```sh
cd /app && node scripts/selfhost/reset-password.mjs
```

Neither platform has been tried yet. Treat the printed link like a password until
it is used. With the [backend on Convex Cloud](#run-the-backend-on-convex-cloud)
there is no container to run the command in, so keep two admins who can sign in.

**You are a teammate.** Ask a workspace admin. In **Settings > Team and access**,
they choose **Reset password** beside your name and send you the link privately.
Whoever opens it chooses the password and signs in as you. It works once, for 24
hours, and a newer link replaces it.

**You know your password and want another.** Choose your name at the bottom of
the sidebar, then **Change password**.

A new password signs that person out of their other browsers. A page already open
there can keep working for up to five minutes. Paired agents and command-line
tools stay connected unless you check **Also disconnect my agents and
command-line tools**. Do that if someone else may know the password.

## Use the canon CLI and MCP clients

With `CANON_AUTH=local` or `CANON_AUTH=convex`, an assistant connects to
`<your URL>/mcp` and signs in to your own Canon. It acts as the member who
approves it. Sign in as the owner or a member who can manage API tokens.

### Connect an assistant

Replace `http://localhost:3000` with your install's address. There is no token
to copy.

- **Claude Code**: `claude mcp add --scope user --transport http canon http://localhost:3000/mcp`,
  then `claude mcp login canon`.
- **Codex**: `codex mcp add canon --url http://localhost:3000/mcp`, then
  `codex mcp login canon`.
- **Cursor**: add `{"mcpServers": {"canon": {"url": "http://localhost:3000/mcp"}}}`
  to `~/.cursor/mcp.json`, keeping any other servers, then click **Connect**
  beside canon under **Settings > MCP**.
- **Claude app**: under **Settings > Connectors**, choose **Add custom
  connector** and paste `https://crm.example.com/mcp`.
- **ChatGPT**, where your plan lets you add a connector: the same address, with
  OAuth.

The Claude app and ChatGPT run on their makers' servers, so they can't reach an
install at localhost. They need a public https address:
[give Canon a domain](#open-canon-to-a-teammate-or-your-phone), or use Render or Railway. Claude Code, Codex and Cursor on the same computer work at localhost.

Your browser opens a page on your own Canon, after signing in if you were signed
out. It shows the name the app gives itself, which Canon can't check, where the
approval is sent, and what it may do. **Approve only a connection you just
started.** Then paste the starter prompt from `/dashboard/cli-auth`.

A connection lasts while it is used at least once every 90 days, up to a year.
Canon finds its own address in `SITE_URL`. At an `http://` address other than
localhost there is no sign-in, because it would cross the network unprotected:
pair the agent instead.

### Without a browser: pair an agent

Use this for scripts, servers, containers and the [record API](record-api.md).
Run one of the following methods in a private terminal. Leave `CANON_TOKEN`
unset while pairing. If set, it takes precedence over the saved login.

**Docker Compose.** Run these commands in the install directory on the host.
The container includes Node.js.

```sh
docker compose exec canoncrm npm run canon -- login
docker compose exec canoncrm npm run canon -- whoami
docker compose exec canoncrm npm run canon -- mcp-config
```

**Any other computer, including for Render and Railway.** Your install serves
the CLI as one file for Node.js 22.15 or newer. Replace
`https://crm.example.com` with your install's public URL. In Windows PowerShell, type
`curl.exe` instead of `curl`.

```sh
curl -fsSL https://crm.example.com/cli/canon.mjs -o canon.mjs
node canon.mjs login --url https://crm.example.com
node canon.mjs whoami --url https://crm.example.com
node canon.mjs mcp-config --url https://crm.example.com
```

Open the link printed by `login`. Check the site address before signing in.
If you land on the dashboard, reopen the printed link. At `/dashboard/cli-auth`,
compare the code and device name with your terminal. The device supplies its own
name. **Approve only a login you started and recognize.** Choose **Deny** if
either detail differs. For a missing or expired request, start a new login.

After approval, check the member, role and workspace in `whoami`. If any are
wrong, revoke the pairing and sign in again with the intended account.

### Give a paired token to an MCP client

`mcp-config` shows the public URL and client settings with the token hidden.
To fill in the private configuration, run just the last command again with
`--show-token` in a private terminal. Treat its JSON like a password. Keep
tokens out of command arguments, chat, logs and project files.

- [Cursor](https://cursor.com/docs/mcp) users can merge the `canon` entry into
  `mcpServers` in `~/.cursor/mcp.json`. Preserve any other servers.
- For [Claude Code](https://code.claude.com/docs/en/mcp), merge the same entry
  into `mcpServers` in `~/.claude.json`. Add `"type": "http"` beside `"url"`.
- For [Codex](https://developers.openai.com/codex/mcp), merge the TOML section
  into `~/.codex/config.toml`. Use a secret manager to supply only the token
  through `CANON_TOKEN` in the environment that starts Codex.

Restrict private files to your user (mode `0600`). Reconnect your client and
ask it to call `canon_whoami`. Check that it reports the same member, role and
workspace before letting the agent change anything.

### Manage access

Open `/dashboard/cli-auth` to change what a connected assistant or paired device
may do, or to revoke it. Admins can also open **Settings > Agents and API >
Connect your agent**. Revoking stops it at once. Turning off a member revokes theirs
too. Paired tokens expire after 90 days, unless you chose renewal on use.
`canon logout` only removes the CLI's local copy. A paired token also works with
the record API. An assistant that signed in reaches only `/mcp`.

The CLI stores credentials with mode `0600` in `/data/canon-cli/credentials.json`
on the persistent Compose volume or `~/.canon/credentials.json` anywhere else.
`CANON_HOME` overrides the directory. Keep the volume and its backups private.

Set `CANON_URL` to skip `--url`. Inside the container, the public address
defaults to `SITE_URL`. `CANON_URL` overrides it and `--url` takes precedence.
`CANON_INTERNAL_URL` changes only the request address. Pairing links, credential
keys and client URLs stay public. Compose uses `http://127.0.0.1:3000`.
If you override the container's `PORT`, set `CANON_INTERNAL_URL` to match.

## Preserve data and upgrade

The Compose `data` volume mounts at `/data`. It contains both databases, file
storage, and generated credentials. Keep the whole volume together. Never share
it between running containers. A backup holds the whole volume, with a checksum
for every file. [Back up and restore](updating.md#back-up-and-restore) covers how
to make one and put it back, which secrets it holds and how to keep copies elsewhere.
To keep one workspace's records in a file you can check, rather than the whole
volume, use [Export a workspace](workspace-export.md).

To upgrade, take a backup, check out the new release, and start it: set
`CANON_IMAGE` in `.env` to the release's image and run `docker compose pull` and
`docker compose up -d`, or rebuild with `docker compose up -d --build`. The container pushes the backend functions when
the image or `SITE_URL` changed, so the first boot after an upgrade takes longer
than a restart. Run verification again with the existing owner.
`npm run selfhost:releases` lists the signed releases newer than your checkout.
[updating.md](updating.md) gives the steps, including merging a release into
your own changes.
`docker compose down` preserves the volume. `docker compose down -v` deletes
data and credentials. Use `-v` only to tear down a disposable test installation.

### Keep the data epoch

The volume records the data epoch it was last run with, in `/data/data-epoch`
(`scripts/selfhost/data-contract.json` says what each release needs). An image
that can't read the volume's data refuses to start, with a log line naming the
release to start first. That stops an install that pulls `:latest` from jumping
past a release whose migration must run before later code. Start the named
release, let it become healthy, then start the newer image. A volume last run
by an image from before this check counts as epoch 0.

On a small or shared host, the first boot can take several minutes while the
backend loads and checks every function. The image gives that 60 seconds
(`ISOLATE_ANALYZE_USER_TIMEOUT_SECONDS`, 4 by default) and gives each query and
mutation, the schema check among them, 30 seconds
(`DATABASE_UDF_USER_TIMEOUT_SECONDS`, 1 by default). Set either to change it.
Measured at 0.2 CPU, the first boot took 7 minutes.

## Keep the token encryption key

Canon encrypts every integration credential it stores with `TOKEN_ENCRYPTION_KEY`:
CRM and ChatGPT tokens, provider API keys, Slack and webhook URLs, and webhook
signing secrets. Canon refuses to save a credential when the key is missing, so
every install needs one. Setup generates it once and keeps it on every rerun:

- Docker: the first boot writes `/data/credentials/token_encryption_key` in the
  data volume.
- `npm run selfhost:deploy`: the key goes to your backend's environment and to
  `.env.selfhost.backend.local` (mode `0600`), next to the frontend env file. If
  the backend already has a key, the command keeps that one, and it refuses to
  run when the backend, that file and your environment hold different keys.
  Never give this file to the frontend host.
- `scripts/setup-local-auth.mjs`: the key goes to the backend env file,
  `.env.local-auth.local` by default. Apply that file to your backend.

Back the key up with your data. A backup without it restores your records but
none of the stored credentials. If the key is lost, set a new one; then connect
every integration again and rotate every webhook signing secret, because what
was stored with the old key can't be decrypted. A credential saved in plain text
by an older install that had no key still works, and is encrypted the next time
it is saved.

## Run the backend on Convex Cloud

To run the backend on your own Convex Cloud account instead of in the container,
create a project and provide its production `CONVEX_DEPLOY_KEY` and the app's
`SITE_URL` in a mode-0600 environment file. Run `npm ci`, then
`npm run selfhost:deploy -- --target convex-cloud --env-file ../canon-deploy.env --dry-run`.
Remove `--dry-run` to deploy. The command writes `.env.selfhost.local`, including the first owner's `CANON_SETUP_CODE`. Copy it
to `.env.production.local`, run `npm run build`, then `npm start`. Keep its
signing key for upgrades, back up `.env.selfhost.backend.local` (see
[Keep the token encryption key](#keep-the-token-encryption-key)), and configure HTTPS for the Next.js host. Optional
integrations need their own setup in [Optional integrations](selfhost-integrations.md).

Use the same verifier against that URL. Pass its
backend URL as the second positional argument, or load `NEXT_PUBLIC_CONVEX_URL`
from `.env.selfhost.local` alongside the owner environment file. Container restart
verification applies to Docker hosts you control.

## License

The `engine/` and `modules/kernel/` directories use Apache-2.0. Everything
else uses AGPL-3.0-only.
The bundled Convex backend uses FSL-1.1-Apache-2.0 separately.

## Set up your CRM with your agent

[Connect your assistant](#connect-an-assistant) first, then paste this prompt
into it:

> Help me set up our CRM. Call canon_whoami and show me the member, role and
> workspace. Wait for me to confirm them, then call get_docs. Ask about our
> sales process, record types, fields and pipeline stages. Inspect the existing
> model and list members with canon_members. Propose a small setup and ask for
> approval before writing. After approval, use canon_data_model for custom objects,
> fields and stages, canon_views for views, and canon_reports for reports.
> Data-model changes require an admin member. Use canon_automations to propose
> rules for a person to approve. If a tool is unavailable, report it. Confirm
> the resulting setup. Do not invent records or request credentials.

## Website forms

A form's link is open to strangers, so forms stay closed until Canon can tell one
visitor from another. An install that Canon put on a domain itself, with
`install.sh --domain` or [`address.sh`](#open-canon-to-a-teammate-or-your-phone), has them open: its own Caddy
says who each visitor is. If you set the domain up with an older release,
[update Canon](updating.md#update-with-one-command), then run `sh scripts/selfhost/address.sh` with the
same domain once more in the install directory. It turns forms on and restarts Canon.
An install at localhost keeps them closed, since nobody else can open it.

In Canon, choose **Get enquiries from your website** on Home, publish a form and
put its link on your site. The form's page says what is missing if the link can't
work yet. Whoever should answer gets an email within a minute or two, if Canon can
[email them](#reminders-by-email). Each member can turn that off under **Email me** in the bell, or on
Home after opening such an email.

A member's booking link follows the same rule. Each member turns theirs on under
**Integrations**, **Calendar**, after connecting their own calendar's private link there.
Buyers then pick a time that is free, and the meeting is on that member's Home.

### Behind a reverse proxy of your own

Add two lines to `.env.integrations` next to `docker-compose.yml`:

```sh
INBOUND_FORMS=on
CANON_CLIENT_IP_HEADER=x-forwarded-for
```

Run `docker compose up -d`. `INBOUND_FORMS=off` there closes forms on any install.

`CANON_CLIENT_IP_HEADER` names the header your proxy puts the visitor's address
in. Canon limits how often one address can send a form, so the proxy must set
that header itself and people must not be able to reach Canon around it.

- Caddy's `reverse_proxy` sets `X-Forwarded-For` for you.
- In nginx, add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`.
  Canon reads the last address in the list, which is the one nginx added.
- Behind Cloudflare, use `cf-connecting-ip`, and let only Cloudflare reach Canon.

Without a proxy there is no such header. Don't set one that nothing overwrites:
a script could send a new address each time and get past the limit.

## Reminders by email

Canon emails people about tasks due that day, imports to review, agent calls to
approve and enquiries from your website. You don't need a mail service for this: each person who
[links their own mailbox](selfhost-integrations.md#link-your-own-mailbox) gets
their own reminders through it, and Canon never sends one from a teammate's. A
teammate who linked none gets reminders by email only when you set the Postmark keys. A Deal Room's access codes also need Postmark.

## Automated outbound email

Automated email requires `CONVEX_PUBLIC_SITE_URL` set to a dedicated HTTPS origin
(for example, `https://actions.example.com`), without a path, query or fragment.
Map `https://actions.example.com/<path>` to the app port's
`http://<host>:3000/convex-site/<path>`, preserving methods, bodies and query
strings. Ports 3210 and 3211 stay private. The default
`${SITE_URL}/convex-site` proxy supports other HTTP actions but is deliberately
refused for automated email: unsubscribe links and RFC8058 headers require a
trusted root origin. Both one-click POST and the GET confirmation form must reach
`/outbound/unsubscribe` on that origin. Keep that endpoint publicly reachable.
The self-host verification script reports this requirement; it does not test real
email delivery or unsubscribe routing. A dedicated origin is required in addition
to mailbox provider credentials and the workspace postal policy.

This changes the public address of every Convex HTTP action, including the
Convex Auth issuer, OAuth callbacks and webhook URLs. Update registered callback
and webhook addresses when changing it. Existing sessions and outstanding sequence
variable reviews may need to be renewed. Confirm that the backend can reach the
new origin from inside the container. Configure it before the first sign-in when
possible. The verifier prints an unconditional configuration note, not a diagnosis
of the remote container's environment. Its sign-in smoke flow tests local auth.
