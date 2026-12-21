/**
 * What an operator may read about a failure: which code failed and how. Error text quotes records, addresses and tokens in
 * more ways than can be cut out, so nothing is copied from it. Each part is recognised here or left out.
 */

const KINDS = new Set(["Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError", "URIError", "EvalError", "AggregateError", "ConvexError",
  "ChunkLoadError", "AbortError", "TimeoutError", "NetworkError", "NotFoundError", "SecurityError", "QuotaExceededError", "InvalidStateError", "DataCloneError"]);

/** What went wrong, by words only a runtime or library writes. The first match names it. */
const CAUSES: readonly [RegExp, string][] = [
  [/Cannot (?:read|set) propert(?:y|ies) of undefined|undefined is not an object/, "read a property of undefined"],
  [/Cannot (?:read|set) propert(?:y|ies) of null|null is not an object/, "read a property of null"],
  [/is not a function/, "called something that is not a function"],
  [/is not iterable/, "looped over something that is not a list"],
  [/is not defined|Can't find variable/, "used an undefined name"],
  [/before initialization/, "used a name before it was set"],
  [/Loading (?:CSS )?chunk|dynamically imported module|module script failed/i, "could not load part of the app"],
  [/Failed to fetch|fetch failed|Load failed|NetworkError when attempting/, "could not reach the server"],
  [/is not valid JSON|JSON\.parse|Unexpected (?:token|end of JSON)/, "read something that is not JSON"],
  [/Maximum call stack/, "recursed too deep"],
  [/Too many re-renders|Maximum update depth/, "rendered in a loop"],
  [/Rendered (?:more|fewer) hooks/, "changed its hooks between renders"],
  [/hydrat/i, "rendered differently on the server"],
  [/Could not find public function/, "called a Convex function that is not deployed"],
  [/ArgumentValidationError|ReturnsValidationError/, "passed Convex a value of the wrong shape"],
  [/Too many (?:reads|bytes|documents)|read limit/i, "read too much in one Convex function"],
  [/timed? ?out/i, "timed out"],
  [/Server Error/, "failed on the Convex server"],
];

export type ErrorReport = { message: string; at?: string; ref?: string };
export type ErrorFacts = { message: string; at?: string; requestId?: string };

export function errorFacts(report: ErrorReport): ErrorFacts {
  const text = report.message.slice(0, 2000);
  // Convex starts its own errors this way. The same words further in are part of what the error quotes.
  const convex = /^(?:Error: )?(?:\[CONVEX ([QMA])\(([A-Za-z][\w/]{0,60}:[A-Za-z]\w{0,60})\)\] )?(?:\[Request ID: ([a-f0-9]{8,32})\] )?/.exec(text);
  const refused = /^(?:Uncaught )?ConvexError\b/.test(text.slice(convex?.[0].length ?? 0));
  const named = /^([A-Z][A-Za-z]{2,40})\b/.exec(text)?.[1];
  const kind = refused ? "ConvexError" : named && KINDS.has(named) ? named : "Error";
  const minified = /^Error: Minified React error #(\d{1,4})\b/.exec(text)?.[1];
  const cause = minified ? `React error ${minified}` : refused ? undefined : CAUSES.find(([words]) => words.test(text))?.[1];
  return {
    message: [kind, convex?.[2] && `in ${convex[1]}(${convex[2]})`, cause].filter(Boolean).join(" "),
    // A built file and position, which the release's source maps turn into a line of code. Only ever read from a stack frame.
    at: report.at && /^[\w~.-]{1,120}\.js:\d{1,7}:\d{1,7}$/.test(report.at) ? report.at : undefined,
    // What the error screen shows as "ref": Convex's request, or the digest Next gave a server failure.
    requestId: convex?.[3] ?? (report.ref && /^\d{4,20}$/.test(report.ref) ? report.ref : undefined),
  };
}

/** The app's own pages, up to where a record, module or page a workspace named begins. One missing here is only less exact. */
const PAGES = new Set([
  "dashboard",
  ...(
    "abm account-hierarchy accounts agents audiences automations canon-fields cli-auth consolidate contacts " +
    "conversations customization customization/data-model customization/pipelines dashboards deals duplicates facts " +
    "fields health home icps icps/investigations icps/signals imports integrations integrations/avoma " +
    "integrations/chatgpt integrations/claude integrations/dialer integrations/explee integrations/gmail " +
    "integrations/granola integrations/hubspot integrations/hubspot/fields integrations/hubspot/import " +
    "integrations/linkedin integrations/salesforce integrations/salesforce/fields integrations/salesforce/import " +
    "integrations/stripe leads linkedin linkedin/network m market p patch-plans plays records report-view reports " +
    "revenue runs runs/artifacts runs/research settings settings/approvals settings/audit settings/billing " +
    "settings/data settings/email-logging settings/feeds settings/imported settings/outbound settings/permissions " +
    "settings/providers settings/recording settings/targets settings/team settings/webhooks settings/workspace " +
    "tasks"
  ).split(" ").map((page) => `dashboard/${page}`),
  ...(
    "activate dashboard f module-preview oauth operatortools operatortools/dashboards operatortools/research " +
    "pricing privacy r r/v report-view sign-in sign-up start terms"
  ).split(" "),
]);

/** The page a browser was on. What follows a known page can be a name a workspace chose, even one that reads like ours. */
export function pageOf(path: string): string {
  const parts = path.split(/[?#]/)[0].split("/").filter(Boolean).slice(0, 8);
  let known = parts.length;
  while (known && !PAGES.has(parts.slice(0, known).join("/"))) known--;
  return `/${[...parts.slice(0, known), ...(known < parts.length ? ["*"] : [])].join("/")}`;
}
