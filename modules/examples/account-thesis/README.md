# Account thesis

Install `canon:account-thesis` from Customization. Open a company and choose
**Write thesis / Run again**. Research uses your ChatGPT plan, the workspace's
signup offer and ICP, and four bounded built-in methods. You can override the
offer with `Product: the problem it solves`.

The observation and diagnostic question appear first. Expand evidence to check
the quotes and links. Only the researching member can rerun or grade the thesis.
Confirm or disprove it with a note from the buyer. A rerun archives the previous
version, including its grade. Failed research keeps the prior thesis and shows
its reason beside the panel.

MCP uses `canon_module call` with `writeThesis {companyId, offer?}` or
`grade {companyId, status, note}`. Grading is human-only; agents cannot grade.

The model fills a staging run, never the current thesis. Completion verifies
quotes against retained fetched pages and checks the opener. Jobs are free and
supply research context; an index rewrite alone cannot verify evidence. No heuristic thesis
fallback, account watches or custom methods are included.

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
