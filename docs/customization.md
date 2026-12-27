# Customization (formerly Recipes)

The Customization page, `/dashboard/customization`, is where a workspace sees
what it runs and adds more. It was the Recipes page; `/dashboard/recipes` and
its subroutes redirect to it, and the `/mcp` tool `canon_recipes` is now
`canon_customization`, with the old name kept as an alias.

This doc also keeps the inventory from the audit of 2026-10-16: every surface,
what a workspace can change on it, what stays fixed on purpose, and what is not
built yet with what it waits on. `docs/recipes.md` describes the package
machinery and `docs/modules.md` the modules.

## The two pieces

- **Modules.** Self-contained units made by Canon or another author, installed
  from Canon's built-ins or from GitHub (`docs/modules.md`). A module brings its
  own data and pages under one nav entry.
- **Pages.** Every Canon page can be changed. A **package** (a `recipe.md`,
  called a recipe in ids and Convex functions) contributes to named points: the
  deal, account and contact pages, the theme, the navigation, eight model
  points (forecast, customer health, lead scoring, ICP fit, signal heat,
  hygiene, calls, target accounts), AI fields, and six template points. An
  admin or manager edits a package's settings on the Customization page; every
  save is a revision, and agents propose changes the same way. Customize copies
  a package so its `recipe.md` can be edited, visually or as markdown, with Ask
  Canon.
- **Module pages.** A person changes a module's page with the same pencil: they
  rename, hide and move its parts and its tables' columns, for themselves, or
  say what should change and see it before saving. Their agent can do the same
  over `/mcp`.
  An admin or manager promotes a version to a team, a role or everyone, after a
  preview of what changes and what a role won't see. The page draws the
  nearest: a person's own, then their team's, their role's, everyone's and the
  module's. A version never changes what the page reads or who may do what.

Workspace data shapes Canon too: custom objects and fields, pipelines, ICPs and
audiences, role permissions, saved views on record lists, targets, automations,
workspace settings (fiscal year, currency, timezone), each AI field's spec, each
agent's budget and Slack mode, and integration field mappings.

## The page

Two tabs, one per job. Browse opens first.

- **Browse** is what to add: Canon's modules, each tile sized by what it adds
  and showing how ready it is on this workspace's data, what installed
  packages offer that isn't on yet, and installing a module or a package from
  GitHub, public or from a connected private account.
- **Your workspace** (`?tab=applied`) is what the workspace runs now, drawn as
  the layers Canon builds every page from. A higher layer wins on the pages it
  touches:
  1. **Your changes** (only you): your pencil versions of pages and your own
     pages, each with Open, Edit and Reset or Delete, and Promote for an admin.
     Your versions of modules' pages are here too, with why one isn't in use
     (its module is off, or the page is gone).
  2. **Teammates' changes** (admins and managers only): each person's pencil
     versions, of modules' pages too, to promote to everyone, a role or a team.
     **Shared pages** lists those of roles and teams, and every shared version
     of a module's page, each with Reset page.
  3. **Modules** (everyone): on or off, version, Canon or GitHub, a newer
     build, and the pages each adds.
  4. **Workspace changes** (everyone): each Canon page a package changed, the
     workspace's own pages, then theme, pages, navigation, data model and
     pipelines.
  5. **Canon's defaults** (everyone): the pages as Canon ships them, and the
     packages behind every layer, each folded behind one line.

A page counts as changed when one of its points runs something other than what
a new workspace starts with. `src/app/dashboard/customization/page-map.ts`
places every point on the page it changes (`POINT_PAGE`), so a new point
doesn't compile until it has one.

## By surface

| Surface | What a workspace changes | Through |
|---|---|---|
| Sidebar and command palette | Pages hidden from everyone or from reps; the page Canon opens on (Home, unless the workspace picks another) | `workspace.nav` |
| Theme | Colours, heading type, corners | `workspace.theme` |
| Deal, account and contact pages | Sections, their order and folding, buttons | `deal.page`, `account.page`, `contact.page` |
| Record lists at `/dashboard/records/<object>` | Saved views: filters, sort, columns, grouping, table, board or calendar; private or shared | `savedViews` |
| Revenue | Forecast weights and coverage, the closing-soon window | `forecast.model` |
| Reports | Saved reports and dashboards, private or shared; targets by fiscal year | Workspace data, `templates.*` |
| Customer health, lead scoring, ICP fit, signal heat | Every weight, band and threshold | Their model points |
| ABM | The engagement score's parts and the engaged threshold | `abm.model` |
| Calls | What a call's answers mean, insight phrases, a suggested deal's close date | `calls.model` |
| Hygiene audit | Thresholds, required fields, rules turned off | `hygiene.policy` |
| Plays | Core roles, quiet days, the urgent window, drafts, research cadence, qualification and deal terms | The deal recipe's settings |
| AI fields | Questions, refresh, auto-accept per field | `fields`, field specs |
| Review | Which source owns each field; auto-accept rules | Workspace settings |
| Data model, pipelines | Objects, fields, picklists, stages | Admin editors |
| Roles | The workspace's own roles: a name, the built-in role each counts as, and the capabilities it holds beyond its record rules. Every role's records seen and fields hidden or read-only, per object | `orgRoles`, `rolePermissions`, `modules/kernel/capabilities.ts` |
| Object names | What Accounts, People, Opportunities and every other standard object are called, everywhere they show and in Ask Canon's answers | `objectDefs.labels`, Data model |
| LinkedIn, dialer | Sending hours and limits per sender, cadences, recording, do-not-call | Per-user and workspace settings |
| Agents | Budgets, grants, Slack mode, automations | Per-agent specs |

## Fixed on purpose

These stay the kernel's whatever a workspace or recipe says
(`docs/recipes.md`, "Kernel, permanently"):

- The records ledger, the facts gate and source ownership.
- Writes and their gates: approvals, grants, compare-and-set, signed patch
  plans.
- Tenant isolation and the enforcement of permissions.
- Sending compliance: the email cap per inbox, LinkedIn limits, dialer calling
  hours and abandon rate.
- Credits, billing and spend caps; ceilings and scheduling.
- The record schema and identity: duplicate matching weights (shared with the
  record service), `DEAL_ROLES` (the deal-contact edge labels; which roles a
  deal needs is a recipe setting), the forecast categories, and the ICP gate
  formula (compiled to SQL).
- Hygiene severity weights, so a workspace's health trend stays comparable.
- Pages outside a workspace: the marketing site, sign-in and `/start` stay on
  Ledger. No workspace exists to theme them.

## Not built yet

| Gap | Waits on |
|---|---|
| Saved views and columns on the Deals and People pages | A list column for a deal's CRM account and a contact's account. Today a synced deal's company comes from the CRM mirror, which the shared list can't show. People also needs its six page actions ported. |
| Saved views on Accounts and My work | Accounts is a TAM explorer whose drill-down isn't a list filter. My work is a checklist, where columns add little. |
| Nav order | An ordered-list setting kind. |
| Record pages for leads, tasks, products and custom objects | Related lists or kernel actions on those objects. A recipe could only regroup fields today. |
| Notifications beyond agent turns | A rules point. |
| Signals, dedupe rules, hygiene rules, routing, call extractors | Their planned points (`docs/recipes.md`, "Points"). |
| Revisions for AI field specs and agents | Versioned specs (`docs/recipes.md`, "The kernel"). |
| Fiscal quotas and legacy target plans | Unifying quotas with the targets model. |
