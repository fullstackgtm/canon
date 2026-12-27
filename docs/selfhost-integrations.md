# Optional integrations

For local sign-in and basic CRM work, leave `.env.integrations` absent and
skip account connections. [Public lookups](what-canon-runs.md#local-mode-and-public-lookups)
can still contact external sites.

## Check integration availability

Open **Integrations** (`/dashboard/integrations`). Under **Deployment
integrations**, **On** means the backend has the
[required settings](../convex/lib/integrationsAvailable.ts). This check
doesn't validate credentials or connect an account.

The Docker entrypoint sets `RECORD_SERVICE_URL` and generates
`RECORD_SERVICE_TOKEN` and `TOKEN_ENCRYPTION_KEY`. **Claude Code** needs all
three. **ChatGPT** and **AI key** need just the encryption key. All can show
**On** on a fresh install.

## Connect a personal AI plan

Review [what leaves your install](what-canon-runs.md#personal-ai-plans).
Both options use your plan limits without a deployment API key. Connect
over localhost or HTTPS. Keep personal tokens out of Compose files and chat.

- **ChatGPT** (`/dashboard/integrations/chatgpt`). Select **Connect ChatGPT**,
  then **Open ChatGPT sign-in**. Enter the displayed code and approve it at
  `auth.openai.com`. Wait for **Connected**. The main **Ask Canon** panel
  uses ChatGPT and can edit records with your permissions. It holds
  high-risk actions for approval. Background jobs can also use your plan.
  With no other key it suggests your ideal customer profile, reads company
  websites for the industry, country and size that ranking needs, and drafts
  an email on a person's page to copy or open in your own mail program.
- **Claude** (`/dashboard/integrations/claude`). Install Claude Code on your
  computer. Run `claude setup-token` in your terminal and follow the sign-in
  steps. Paste the result into **Claude setup token** and select **Connect Claude**.
  Canon checks the token format on save. A model call can still fail.

The [dashboard](../src/lib/use-click-plan.ts) prefers ChatGPT when both plans
are connected. With only Claude connected, use these buttons.

- **Ask with Claude Code** in **Deal chat** reads the records you can access.
- Look for **with Claude Code** on deal draft and redraft buttons. First-touch
  drafting can add people and steps to a deal. Sending is a separate action.
- In **Challenge my ICP**, look for **Uses your Claude plan via Claude Code**.
  Canon can check public pages and use treg, if configured, to size markets.

To remove a connection, open that plan's page and select **Disconnect**.
Canon deletes your stored connection. Calls in progress can finish. Saved
work and backups remain. Revoke credentials separately at the provider.
To remove a deal chat you own, use **Delete chat and messages**.

### Without a plan: your own AI key

Paste an API key from OpenAI, Anthropic or OpenRouter in **Integrations → AI
key** (`/dashboard/integrations/ai-key`), or wherever Canon asks for a plan.
Canon recognises the provider, makes one very small call to try the key, and
saves it encrypted if that works. If it doesn't, Canon says why and saves
nothing. It shows only the last four characters afterwards.

**A key costs you money each time, unlike a plan.** Set a spending limit at the
provider. Canon uses the key only when you press something, and the button
names it: "Draft with your OpenAI key". Nothing runs on it in the background,
and there is no switch for that.

- **Runs on it:** suggesting and challenging your ideal customer profile,
  reading company websites (without a web search), drafting an email or an
  answer, meeting questions, deal drafts, Ask Canon and its briefs.
- **Still needs a ChatGPT plan:** searching the web for companies and buyers (or
  [a data source key](#with-a-treg-key-for-larger-lists)), agents, call notes and
  other background work. Looking through your conversations for deals needs a
  ChatGPT or Claude plan.
- **The model is fixed:** `gpt-6-luna` at OpenAI, `claude-haiku-5-5` at
  Anthropic and `anthropic/claude-haiku-5.5` at OpenRouter. A key restricted to
  other models fails the try.
- **It is yours alone.** Teammates, the workspace and connected assistants can't
  use it.
- **A plan goes first.** While a ChatGPT or Claude plan is connected, also one
  that waits for you to sign in again, Canon doesn't use the key. Its page has
  a button to disconnect the plan and use the key.

**Replace** or **Remove** it on the same page. Delete the key at the provider
too if you no longer want it to work anywhere.

This is separate from `OPENROUTER_API_KEY` in `.env.integrations`, which
belongs to the whole install and suggests ideal customer profiles.

## Bring in the CRM you use now

If your team works in HubSpot or Salesforce, start here instead of typing
records in. Canon reads your companies, people and deals, and **Home** shows
who to call first. The sync only reads; writing back is a separate switch
that is off. It needs no app from Canon, no keys in
`.env.integrations` and no public address for your install.

### HubSpot

You need a HubSpot **service key**. A HubSpot super admin can make one, or
someone with the **Developer tools access** permission.

1. In HubSpot, open **Development → Keys → Service keys**. Select **Create
   service key** and name it `Canon`.
2. Select **Add new scope** and tick these four. Canon needs all of them.
   - `crm.objects.owners.read`
   - `crm.objects.companies.read`
   - `crm.objects.contacts.read`
   - `crm.objects.deals.read`
3. The rest are optional. `sales-email-read` adds the emails logged on your
   records. `files.read` adds the names and links of files attached to notes,
   and `files.ui_hidden.read` covers those hidden from HubSpot's file manager.
   To let Canon write to HubSpot as well, which stays off until an admin turns
   it on, add `crm.objects.deals.write` for the stage, amount and close date
   people change on a deal, and `crm.objects.contacts.write` for the calls,
   notes and meetings they log. You can add them later: edit the key, then
   connect again with it.
4. Select **Update**, then **Create**. Open the key, select **Show**, then
   **Copy**.
5. In Canon, open **Integrations → HubSpot**, paste the key and select
   **Connect**.

Canon reads one record of each kind to check the key. If something is
missing, it says what to change and saves nothing.

HubSpot [stopped offering new private apps](https://developers.hubspot.com/changelog/legacy-private-app-creation-sunset)
in October 2026. The access token of one you already have still works here. If
HubSpot's menus have changed, follow its [guide to service keys](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys).
A key you set to rotate stops working when the old one expires. Paste the new
one on the same page.

### Salesforce

Canon signs in with an app that a Salesforce admin makes in your own org.
**Integrations → Salesforce** lists the steps and asks for your My Domain URL,
the app's consumer key and its consumer secret.

### After you connect

The first sync starts by itself. The page shows what came in and what was
left out, with a link to who to call first. If Canon restarts during a sync,
it begins again or carries on by itself, without making second copies.

## Link your own mailbox

Each person can link the mailbox they already use, send to people from it and
see who answers. It needs no vendor account. Open **Integrations → Your
mailbox**, a person's page, or **Start from your mailbox** in setup.

| Mailbox | How | What you need |
| --- | --- | --- |
| Microsoft 365, work or school | Sign in with Microsoft | An app at Microsoft, [set up once](#outlook-and-microsoft-365) for everyone |
| Outlook.com, Hotmail, Live | Sign in with Microsoft | The same app, registered to let personal accounts in |
| Google Workspace | Sign in with Google | An app at Google, [set up once](#google-workspace) for everyone |
| Gmail, and Google Workspace without that app | App password | [2-Step Verification](https://support.google.com/accounts/answer/185833), then an app password. A Workspace admin can turn these off. |
| iCloud Mail | App password | Your icloud.com, me.com or mac.com address and an [app-specific password](https://support.apple.com/102654) |
| Fastmail | App password | A paid plan |
| Yahoo Mail, Zoho Mail | App password | In Zoho, also turn on IMAP. |
| Another provider | App password | IMAP and SMTP with a password, and the server names, which Canon asks for |
| Microsoft 365 for the US government or in China | **Can't be linked** | |

An **app password** is one your provider makes for one app. Your normal
password usually won't work.

Before it saves anything, Canon signs in, opens the inbox and sends a test
email to your own address. If one of these fails, nothing is linked and the
screen says why. For an app password Canon needs outgoing TCP 993, and 465 or
587. Many hosting companies block the last two until you ask. Mailboxes you
sign in to with Google or Microsoft need only 443.

### Google Workspace

An app password is quicker for one person. Set this up when your administrator
turned app passwords off, your host blocks the mail ports, or you want everyone
to link with one button. It is free and takes about ten minutes. You need:

- an admin of your Canon workspace, or anyone whose role manages integrations;
- a Google Workspace account that may make projects in Google Cloud;
- Canon at an `https` address with a public name, or at `http://localhost` on
  your own computer.

It works for your company's own addresses. A personal gmail.com address links
with an app password: Google would end such a sign-in every seven days.

In Canon, open **Integrations → Your mailbox** and press **Set up sign-in with
Google**. It shows these steps and the address for step 4:

1. [Make a project](https://console.cloud.google.com/projectcreate) in Google
   Cloud with your work account. Name it Canon, and choose your company as its
   organization.
2. In that project, open the
   [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com)
   and press **Enable**. Do the same for the
   [Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com),
   so people can bring in their calendar.
3. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview)
   and press **Get started**. Under **Audience**, choose **Internal**.
4. Under **Clients**, press **Create client** and choose **Web application**.
   Under **Authorized redirect URIs**, add the address Canon shows. It is your
   install's address followed by `/api/integrations/oauth/google`.
5. Copy the **Client ID** and the **Client secret** into Canon and press
   **Check and save**. Google shows the secret once.
6. If your company limits which apps may use Gmail or Calendar, an administrator opens the
   Admin console, **Security → Access and data control → API controls**, and
   sets this Client ID to **Trusted**.

Everyone else now presses **Sign in with Google**, ticks both permissions and
is done. Canon asks to read mail, and to keep drafts and send. With these it
can't delete mail or change a setting.

This is a different app from the one in `AUTH_GOOGLE_ID`, which people sign in
to Canon with. Leave that one as it is.

| Google says | What to do |
| --- | --- |
| Error 400: redirect_uri_mismatch | The address in step 4 isn't exactly the one Canon shows. A change can take Google a few minutes |
| Error 403: org_internal | The account is outside the company the app is for |
| Error 400: admin_policy_enforced | An administrator does step 6 |
| Error 401: invalid_client, deleted_client | The Client ID is wrong, or the app was deleted. Google deletes one nobody used for six months |

#### Check it with a real Google Workspace account

Canon's sign-in and mail were built from Google's documentation and tested
against a stand-in. These need a real account:

1. Link a Google Workspace mailbox. The test email arrives, and Canon shows it
   as linked.
2. From a person's page, write to another address of yours. Answer from there.
   Within about five minutes Home shows the answer.
3. Answer from Home. In both mailboxes it sits in the same thread.
4. From a deal, send a PDF of more than 3 MB. It arrives whole.
5. Plan a meeting and send its invitation. The other mailbox offers to accept.
6. Eight days later the mailbox still says **Linked**.
7. In your Google Account, under **Security**, remove Canon's access. Within a
   few minutes Canon asks you to sign in again, and that works.

### Outlook and Microsoft 365

Microsoft lets programs in only through an app registered there. You register
your own once, for free, in about ten minutes. You need:

- an admin of your Canon workspace, or anyone whose role manages integrations;
- a Microsoft Entra account that may register apps, and an administrator of
  the organization to approve it;
- Canon at an `https` address, or at `http://localhost` on your own computer.

In Canon, open **Integrations → Your mailbox** and press **Set up sign-in with
Microsoft**. It shows these steps and the address for step 3:

1. In [App registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade),
   press **New registration**. Name it Canon. Choose **Single tenant only**, or
   **Any Entra ID Tenant + Personal Microsoft accounts** if people here also
   use outlook.com or hotmail.com addresses. Press **Register**.
2. Copy the **Application (client) ID** and the **Directory (tenant) ID** from
   the **Overview** page into Canon.
3. Under **Authentication**, press **Add Redirect URI**, choose **Web** and paste
   the address Canon shows. It is your install's address followed by
   `/api/integrations/oauth/microsoft`.
4. Under **API permissions**, add the Microsoft Graph **delegated** permissions
   `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadBasic` and `offline_access`.
   `User.Read` is there already. Press **Grant admin consent**.
5. Under **Certificates & secrets**, make a client secret and copy its
   **Value**, not its ID, into Canon. Press **Check and save**.

Everyone else now presses **Sign in with Microsoft** and is done.

A client secret lasts two years at most. When it runs out, Outlook mailboxes
stop and say so. Make a new secret and enter it in the same place. Nobody has
to sign in again.

| Microsoft says | What to do |
| --- | --- |
| Need admin approval | An administrator presses **Grant admin consent** in step 4 |
| AADSTS50011 | The address in step 3 isn't exactly the one Canon shows |
| AADSTS700016 | One of the two IDs is wrong, or the app was deleted |
| AADSTS50020 | The account is outside the organization the app is for |
| AADSTS50105, AADSTS53003 | The organization's rules block this person or the app |

#### Check it with a real Microsoft account

Canon's sign-in and mail were built from Microsoft's documentation and tested
against a stand-in. These need a real account:

1. Link a Microsoft 365 mailbox. The test email arrives, and Canon shows it as
   linked.
2. From a person's page, write to another address of yours. Answer from there.
   Within about five minutes Home shows the answer.
3. Answer from Home. In the other mailbox it sits in the same thread.
4. From a deal, send a PDF of more than 3 MB. It arrives whole.
5. Plan a meeting and send its invitation. The other mailbox offers to accept.
6. The next morning the mailbox still says **Linked**.
7. If you let personal accounts in, repeat 1 to 3 with an outlook.com address.

### Your calendar

Once the app above is set up, everyone can bring in their calendar without a
link to paste: **Integrations → Calendar**, then **Sign in with Google** or
**Sign in with Microsoft**. On the page of a mailbox that was signed in to,
**Bring in my calendar** does the same. Buyer meetings then show on Home, and
*Offer times* knows when you are free.

It is a sign-in of its own. A mailbox works without the calendar, the calendar
without a mailbox, and disconnecting one leaves the other. Canon reads when
your meetings are and who is on them. It can't change a calendar, and it never
asks for the text of an event.

If you made the app before Canon could read calendars, add this once. Nothing
changes in Canon, and nobody links their mailbox again:

- **Google:** open the app's project and enable the
  [Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com).
  If your administrator allowed the app only certain access, they add
  `https://www.googleapis.com/auth/calendar.events.owned.readonly`.
- **Microsoft:** open the app in
  [App registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade).
  Under **API permissions**, add the Microsoft Graph **delegated** permission
  `Calendars.ReadBasic` and press **Grant admin consent**.

A personal Google calendar, iCloud, and an install without such an app use the
calendar's private link, on the same page.

#### Check the calendar with a real account

Built from Google's and Microsoft's documentation and tested against stand-ins.
These need a real account:

1. Sign in on the calendar page. The meetings Canon lists have the right times
   and guests, also a weekly one, one occurrence you moved, and an all-day one.
2. Move a meeting with a buyer, then cancel it. Home follows within about ten
   minutes each time.
3. *Offer times* leaves out what is in your calendar.
4. If you had pasted a private link before, no meeting shows twice.
5. As someone whose administrator hasn't allowed the calendar, try to connect
   it. Canon says who can allow it, and the mailbox still works.

#### Check your own calendar with a real account

A meeting you plan goes to your own calendar by an email to yourself. Mail
programs decide what they do with it, so try it with yours:

1. Under **Integrations → Calendar**, say where you always meet.
2. Plan a meeting with a contact for tomorrow. An email "For your calendar"
   arrives within two minutes. In Google Calendar the event may wait until you press **Yes** or
   say that you know the sender; note which. It has the right time and the link to join.
3. Move the meeting on Home. The same event moves. There is no second one.
4. Change its place, and look again.
5. Cancel it on Home. The event is gone, or crossed out.
6. Book a time through your own booking link in a private window. One email arrives, and
   the event names nobody. Send the invitation from Home, and the event gets its name.
7. With your calendar connected, Home says "It is in your own calendar" within
   about ten minutes, or hours with a private link. No meeting shows twice.
8. Repeat 2 to 5 without Postmark keys, with only your own mailbox linked: the
   organizer is then your address with `+canon`.

Canon only connects to mail servers on the public internet. To allow one on
your own network, name it in `.env.integrations`:

```sh
CANON_MAIL_HOSTS=mail.example.internal
```

Separate several with commas. The server needs a certificate that Canon trusts.
For your own certificate authority, mount its file into the container and set
`NODE_EXTRA_CA_CERTS` to that path.

Canon also emails you your own reminders through the mailbox you linked, to its
own address: tasks due that day, imports to review, agent calls to approve, module notices, and the meetings you plan, for your calendar.
Turn off the ones you don't want where Canon shows them, such as **My work**. A
teammate who links no mailbox gets none, and their screens say so. To email
everyone from one address instead, set the [Postmark keys](#configure-docker-compose).

When you set the Unipile keys, new links go through Unipile. Mailboxes linked
directly keep working. [What Canon reads, stores and sends](what-canon-runs.md#a-mailbox-you-link)
lists the details and limits.

## Turn on search for companies and buyers

There are two ways. Without either, the rest of Canon works and search is off.

### With your ChatGPT plan

[Connect ChatGPT](#connect-a-personal-ai-plan), then open **Accounts**, select
**Add** and pick an ICP or describe a market. Canon searches the web on your
plan for up to 10 companies that fit and the buyers there, in a few minutes.

- It runs only when you press, and it uses your plan's limits. If the plan
  reaches its limit or signs out, what was found stays in the review.
- Each company has a website Canon opened and the page it was found on. Each
  person has the sentence that names them and their role. What no page states is
  shown as not known.
- Not every company names its people in public, and few pages give an email
  address. Expect companies without a buyer, and people without an address.
- Canon can't check where a person is based this way.
- A Claude plan can't do this: Canon's Claude connection has no web search.

It needs permission to import and to see every record. [What Canon sends
where](what-canon-runs.md#search-for-companies-and-buyers) has the details.

### With a treg key, for larger lists

[treg](https://treg.to) is a separate data service. With a key from it every
search runs there instead, daily imports work, and a search isn't limited to 10
companies.

1. Sign in at `treg.to` with GitHub, Google, or an email code, and make an
   API key there.
2. In Canon, as an admin, open **Accounts** and select **Add**. Paste the key
   under **Let Canon find companies and buyers**, or **For larger lists, add a
   data source** where ChatGPT is offered. It is also in
   **Settings → Data providers**.
3. Canon runs one real search with the key. If it works, Canon saves the key
   and search opens. If it doesn't, Canon says why and saves nothing.

There is no file to edit and nothing to restart. Canon encrypts the key with
`TOKEN_ENCRYPTION_KEY`, never shows it again, and leaves it out of workspace
exports. It serves only the workspace that saved it. An admin can replace or
remove it in **Settings → Data providers**.

To set one key for every workspace on the install, use `TREG_TOKEN`
[below](#configure-docker-compose) instead. It takes priority over a saved key.

What it costs, from treg's own pages on 2026-12-25:

- Its catalog lists the people search Canon uses
  (`quickenrich.people.search`) as "Free discovery" that still needs a key.
  Canon asks for it with a limit of $0, so treg refuses rather than charges.
- treg is prepaid, with "no markup" on each provider's rate. "The first $1.00
  is free", once for each new account. An account without that credit has to
  add some first.
- Finding work emails and phone numbers costs money. Canon keeps those off
  until you set `TREG_PAID_CALLS=on`.

Without either you can add companies and people by name, website, or CSV. Your
own agent can also look on the web, show you what it found, and add the ones you
pick. **Add** has a prompt to copy for it.

## Configure Docker Compose

Keep installation settings in `.env`. The installer writes `CANON_IMAGE`,
`FRONTEND_PORT`, and `SITE_URL`. [Compose](../docker-compose.yml) also reads
`CANON_SETUP_CODE` and `CANON_API_*` rate limits there.

- Changing `CANON_AUTH` from `local` requires a matching image build.
  Clerk uses `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` at build time and
  `CLERK_SECRET_KEY` and `CLERK_JWT_ISSUER_DOMAIN` at runtime.
- For an external recipe runtime, set `RECIPE_RUNTIME_URL` and
  `RECIPE_RUNTIME_SECRET`. Leave both unset for the built-in runtime.

For deployment keys, create `.env.integrations` next to `docker-compose.yml`
with mode `0600`. Add one `NAME=value` per line. Use single quotes around
values with literal dollar signs. Keep both files private and out of Git.

| Integration | Settings in `.env.integrations` |
| --- | --- |
| Stripe billing | `STRIPE_BILLING_KEY` |
| OpenRouter AI | `OPENROUTER_API_KEY` |
| treg data ([or save a key in the app](#turn-on-search-for-companies-and-buyers)) | `TREG_TOKEN` |
| Outlook and LinkedIn, and Gmail by Google sign-in | `UNIPILE_API_KEY`, `UNIPILE_DSN` |
| Telnyx dialer | `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID` |
| HubSpot sign-in ([or paste a key in the app](#hubspot)) | `HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET` |
| Salesforce sign-in | `SALESFORCE_CLIENT_ID` |
| Postmark email | `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM_ADDRESS` |
| Email logging by BCC | `EMAIL_LOG_DOMAIN`, `EMAIL_LOG_SECRET` |
| ScrapingBee | `SCRAPINGBEE_API_KEY` |
| Jev | `JEV_API_KEY` |
| Metronome credits | `METRONOME_API_KEY` |
| Pi research | `CANON_PI_URL`, `CANON_PI_SECRET`, `CANON_PI_RESEARCH_ENABLED=true` |

Run `docker compose up -d` after adding or removing keys. Recheck
**Deployment integrations**. You can check the file from the host checkout.

```sh
node --env-file=.env.integrations --experimental-strip-types scripts/selfhost-doctor.ts
```

The doctor checks its process environment without printing values or calling
vendors. It cannot see keys generated inside Docker. Outside Compose, run
`npm run selfhost:doctor` with your backend environment exported.

## Other requirements

- OpenRouter can receive website text to identify staff, research prompts,
  and inputs to eligible module actions.
- Pi needs an HTTPS worker, a connected ChatGPT plan, and your organization
  ID in the comma-separated `CANON_PI_RESEARCH_ORGS`. The worker receives
  account names, domains, and research instructions.
- Paid treg calls, such as finding an email or a phone number, require
  `TREG_PAID_CALLS=on`. In **Settings → Data providers**,
  a workspace can supply a Deepline key for email lookups billed by Deepline.
- In **Integrations**, a workspace can supply a HubSpot service key,
  a Stripe restricted key, or its Salesforce External Client App's My Domain
  URL, consumer key, and secret. The separate Salesforce sign-in option
  supports PKCE with or without `SALESFORCE_CLIENT_SECRET`.
- [Logging email by BCC or forward](email-logging.md) requires a mail receiver.
  [Automated outbound email](self-hosting.md#automated-outbound-email) requires
  a dedicated HTTPS origin for unsubscribe links.
- [Website forms](self-hosting.md#website-forms) and booking links are open on a domain Canon set up
  itself. Behind your own reverse proxy they need `INBOUND_FORMS=on` and
  `CANON_CLIENT_IP_HEADER`.
- To [send each daily backup to a bucket](updating.md#keep-them-somewhere-else-too),
  encrypted, set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`,
  and `BACKUP_S3_SECRET_ACCESS_KEY`. If you also put a prospect index of your own in
  that bucket, set `PDL_INDEX_FROM_R2=1` to load it when Canon starts.

Outside Docker, Convex can store records without the record service and run
first-party recipes in process. Modules with server code and executable
package installs need the recipe runtime.
