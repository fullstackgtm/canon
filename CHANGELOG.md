# Changelog

All notable changes to CanonCRM's public open-source releases are documented in
this file. Signed releases are tagged `release/<YYYY-MM-DD>` on
`fullstackgtm/canon`; see [docs/updating.md](docs/updating.md) for how to list
and verify releases.

## [Unreleased]

### Added
- Change a module's page with the pencil, as you change Canon's own pages:
  rename, hide and move its parts and its tables' columns, for yourself, or say
  what should change. Your agent can do it too, over `/mcp`. An
  admin or manager can put a person's version on a team, a role or everyone from
  Customization, and take it off again. Versions carry over when the module
  updates.
- On workday mornings Canon emails each person what waits for them on Home, such
  as "2 buyers wait for an answer, 3 people to call", also when they set no
  task. It names nobody, comes less often and then stops when they don't open
  Canon, and has its own switch at the end of Home. It goes through their own
  linked mailbox where the install has no other way to send.
- Canon backs itself up every night, to `canon-backups` next to the install
  folder. It clears old backups by itself, and Settings shows when the last good
  one was made. If one fails or is late, Home says so and what to do. An install gets this
  with its next update. To keep the backups on another disk or, encrypted, in a
  bucket too, see [Back up and restore](docs/updating.md#back-up-and-restore).
  In December the installer wrongly said this of `release/2026-12-16`, which makes
  no backups by itself. Make one there with `node scripts/selfhost/backup.mjs`.
- Bring a backup back on a new machine with one command,
  `sh install.sh --restore <file>`, or in an install you have with
  `sh scripts/selfhost/restore.sh <file>`. Neither needs Node.js.
- Connect HubSpot with a service key: the page lists where to make one and the
  exact scopes, and says what to change if a key doesn't work. HubSpot no longer
  makes the private apps Canon asked for before. Existing tokens still work.
- A HubSpot or Salesforce sync that a restart cuts off begins again by itself.
- Give an install a domain with one command, `sh scripts/selfhost/address.sh
  crm.example.com`, so teammates and phones can open it over https. Records and
  logins stay. If a check fails, Canon keeps its old address.
- When someone fills in your website form, whoever should answer gets an email
  that opens the enquiry on Home, if Canon can send email. Many in a short time
  make few emails, and each member can turn them off.
- Website forms work on a domain Canon set up itself without editing a file. If you set
  yours up with an older release, run `sh scripts/selfhost/address.sh` with the same domain.
- An invitation or password link made on an install at localhost says that
  it opens only on that computer, and what to do about it.
- Update with one command, `sh scripts/selfhost/update.sh`. It backs up your
  data first, and puts the old version and data back if the new one doesn't
  start. `--go-back` undoes the last update.
- After an update, Home and a module's own pages tell an admin that the module
  has a newer version and what it brings, with a button to update it. Follow-ups
  already running in Sequences carry on, and stop when a buyer answers.
- Settings tells an admin of a self-hosted install when a newer release is out
  and what it brings.
- Home shows the follow-ups that are due and who to call first, with the reason
  and the number.
- Add accounts and Add people take a name, a website or a list in one box.
- New deal can add the company and the buyer while you create the deal.
- Follow up is on a deal's first screen, and a notice in Canon tells you on the
  morning a task is due.
- Once a week, go through your open deals and settle each one.
- Search finds a deal or person by words in its notes, calls and meetings.
- Bring in one ordinary spreadsheet with companies, people and deals in it,
  without editing it first: import the same file for each of the three.
- See who never answered an email, and write to them again.
- Duplicate people are merged overnight, with Undo. An admin can turn this off.
- Agents and the `canon` CLI can read and edit up to 25 records in one call.
- Standard open-source community and legal files (`SECURITY.md`,
  `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, and `NOTICE`).
- Self-hosted configuration variables in `.env.example`.

### Changed
- A first start and an update need about 900 MB less memory, so they fit a 2 GB
  machine again. They can take a minute longer.
- After a first start or an update, Canon uses about 500 MB less memory, so a 2 GB
  machine no longer runs out and starts again now and then.
- A nightly backup no longer leaves a process of some 200 MB behind each time.
- Right after a first start or an update, background work no longer fails because
  Canon's database takes too little at once. An update's own data change could
  fail that way too, and Canon then started again.
- Canon checks its own health every 30 seconds instead of every 5 once it is up,
  so it uses less of a small machine while nobody works in it.
- Accounts, People and Opportunities open faster, and accounts are searched as
  you type.
- A deal that both HubSpot and Salesforce sync shows once.
- Updated [docs/what-canon-runs.md](docs/what-canon-runs.md) to document the
  bundled loopback `workerd` recipe runtime (`127.0.0.1:8790`) and
  `/data/credentials/recipe_runtime_secret`.
- Reconciled [docs/bringing-in-updates.md](docs/bringing-in-updates.md) with
  automatic boot migrations in `scripts/selfhost/entrypoint.mjs`.

## [0.1.0-alpha] - Initial Public Alpha

### Added
- Single-container self-hosted Docker deployment (`Dockerfile.selfhost`,
  `docker-compose.yml`, `scripts/selfhost/install.sh`) bundling Next.js, the
  open-source Convex backend, the DuckDB-backed record service, and the
  loopback `workerd` recipe runtime.
- Local email/password authentication with first-owner setup code protection
  and optional Clerk authentication.
- Signed `release/<date>` upgrade verification (`npm run selfhost:releases`),
  automated data-epoch migrations, and full volume backup/restore
  (`npm run selfhost:backup`, `npm run selfhost:restore`).
- Core CRM objects (accounts, contacts, deals, activities, custom objects and
  fields), saved views, reports, dashboards, record API (`/api/v1`), and
  Salesforce/HubSpot-compatible API surfaces.
- `canon` CLI and `/mcp` token pairing for agent-assisted CRM workflows.
- Customization packages (recipes), open module kit (`modules/kernel/`), and
  connector feeds.
- Open-source `engine/` (Apache-2.0) for canonical CRM models, audits, signed
  patch plans, and market maps.
