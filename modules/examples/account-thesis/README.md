# Account thesis

Install `canon:account-thesis` from Customization. Open a company and choose
**Write thesis / Run again**. Research uses your ChatGPT plan, the workspace's
signup offer and ICP, and three bounded built-in methods. You can override the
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
supply research context; an index rewrite alone cannot verify evidence. No paid
sources, heuristic thesis fallback, account watches or custom methods are included.

Reference theses written by hand (kept private, outside this module) are quality targets from manual
research. They do not prove a quote was fetched in a new run. The local test model
returns explicitly fictional no-AI output; live failures never select it.
