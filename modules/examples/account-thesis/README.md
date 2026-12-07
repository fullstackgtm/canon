# Account thesis

Install `canon:account-thesis` from Customization. Open a company and choose
**Write thesis / Run again**. Research uses your ChatGPT plan, the workspace's
signup offer and ICP, and approved workspace research methods. You can override the
offer with `Product: the problem it solves`.

The observation and diagnostic question appear first. Expand evidence to check
the quotes and links. Theses are shared by members who can see their company. Members with `research.run` can rerun them; any member can grade with a note. Existing thesis and history documents stay in place. Each version keeps its researcher and grader.
Confirm or disprove it with a note from the buyer. A rerun archives the previous
version, including its grade. Failed research keeps the prior thesis and shows
its reason beside the panel.

MCP uses `canon_module call` with `writeThesis {companyId, offer?}` or
`grade {companyId, status, note}`. Grading is human-only; agents cannot grade.

The model fills a staging run, never the current thesis. Completion verifies
quotes against retained fetched pages and checks the opener. Jobs are free and
supply research context; an index rewrite alone cannot verify evidence. No heuristic thesis
fallback is included.

Reference theses written by hand (kept private, outside this module) are quality targets from manual
research. They do not prove a quote was fetched in a new run. The local test model
returns explicitly fictional no-AI output; live failures never select it.

Ad Library research reads verified matching brand pages (up to three), with at
most four active-ad pages each. The panel shows active volume, sampled age
counts, oldest age and repeated copy. Counts describe a bounded sample, not ad
performance. Metric evidence verifies only against the exact recorded metric
line and its Ad Library URL. Unmatched evidence caps confidence; no verified
evidence refuses the thesis. Ad metrics alone cap strength at indirect.

Install grants include `reads.ads: ["library"]`. Live Ad Library research needs
paid sources enabled and workspace credits. When unavailable, it records a skip reason and research continues on web evidence.
Local test-model runs use fictional ad fixtures without network calls or charges.


Open **Account theses → Research methods** to load the four approved built-ins,
propose methods, or add a manual method. Strategy editors (`strategy.edit`) edit
newline-separated params, approve proposals, retire methods and toggle them.
Proposals use the caller’s ChatGPT plan without credits and read the signup offer,
saved ICPs and their point of view when the ICPs module exposes them. Local stacks
use fictional test-model proposals. Only a person can approve or edit a method.

Methods have a label, the problem they detect, a source and templates. Search
params are query templates; jobs params filter titles from the company’s
own job board (within the ten-row sample); Ad Library params are `ALL` or a two-letter country code. Templates
accept `{company}`, `{domain}` and `{year}`. New manual methods are approved by
the person adding them. Proposed, retired and disabled methods never run.

Built-ins take priority in their listed order, then custom methods by key. The
whole run allows four queries and twelve fetched search results, six company
pages, one ten-row jobs query and one Ad Library request (up to three brands,
four pages each). A method that exceeds a cap is skipped in full. **Methods used**
on the company panel and thesis shows each method’s expanded params and skip
reason. Runs snapshot this plan; later library edits apply to the next run.

## Watching

Research requests three to six account-specific watches from methods that ran.
Invalid proposals are dropped with a visible note. A verified thesis still saves
with fewer watches or none. The Watching section lists the source, expanded parameters, last check and
change. Grading clears Needs review until a new change is found. Prior change
text stays visible. With no active watches, **Check now** explains that a rerun
is needed and performs no source reads. **Check now** uses the same free reader as the schedule. Quote disappearance
and changed sampled job titles reopen the thesis with **Needs review**. Unavailable
pages and job boards retain the baseline. Ads say **Checked when you run the thesis
again** and never run on a schedule.

Checks use no AI and cost $0. A daily scheduler queues at most ten accounts due
for their weekly check, oldest first. The schedule scans up to 1,000 current theses.
Beyond that read cap it fails visibly rather than checking a partial workspace. Each job samples at most ten jobs and six
evidence pages, with at most two attempts. A retiring hit or an expired explicit
YYYY-MM-DD why-now date shows **stale** and stops polling. Only a person grades;
checks never change confirmed/disproved or rewrite the thesis. **Run again**
archives the old version with stopped watches and saves a new baseline. Disproving
also stops watches. Existing theses acquire watches on their next research run.


## Conversations and deal prep

The existing call and conversation extraction pass can propose a grade with a
verbatim buyer quote. It uses the same model call and budget. Quotes from our
side, summaries and unlabelled call speakers do not qualify. Suggestions stay
private to the member whose conversation produced them. The company panel lets
that person accept or dismiss them. Dismissal is owner-only. Acceptance shares the quoted grade note
with the workspace. A confirmed quote becomes the premise in the buyer's words.
Suggestions for an older thesis version cannot be accepted.

Deal prep uses a current thesis's observation and question before the ICP point
of view, with a link to the company. Disproved theses fall back to the ICP.
Drafts retain the recipe's checks. No module install means no change to prep.

Company-scoped storage has no raw member views. The panel and thesis detail load
through the guarded show call. The workspace index directs members to companies
rather than listing documents for companies they may not see.


## What gets confirmed

Research methods shows counts by trigger class × matched ICP and by verified evidence method. Click a row to read its thesis versions and buyer notes. Sort the confirm-rate column to compare groups. The methods list shows the same rate beside each method.

Each version counts once, including archived versions. Confirmed and disproved human grades form the denominator; untested versions never do. Rates need at least five grades. Thin groups show their known counts. Older versions remain unclassified, with unknown ICPs and method attribution. Unknown class or ICP cohorts show counts without a rate. New versions snapshot matched ICP ids at research start. No match is distinct from unknown. An account matching several ICPs contributes to each ICP row.

Hidden companies are excluded from counts, drill-down and model context. Learning reads at most 1,000 current and 1,000 archived versions and refuses above either cap. The top confirmed groups with at least five grades enter thesis research and method proposals as this workspace's history. No method changes automatically. Method attribution requires a verified quote or metric and a method that ran with the matching source type. It describes contribution, not causation.
