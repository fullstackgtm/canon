/**
 * Whether an email from someone Canon doesn't know, that answers nothing its reader wrote, could be a buyer's first
 * (docs/gmail-sending.md, "Someone who writes first"). Who sent it, its headers and its subject settle most of it. A
 * cold pitch looks the same up to there, so the words are read in passing, against the few below: nothing of them is
 * kept, and no model is asked. Whoever says what a buyer says is `likely`. Words alone can't tell the rest, from a shy
 * buyer to a clever pitch, so they are told of too, together in one line: a no costs one press, and a buyer nobody
 * hears of costs the sale.
 *
 * Pure: no database access, no Node-only imports.
 */
import { BULK_LOCAL } from "../conversations/classify.ts";
import { BULK_RECIPIENTS } from "../conversations/email.ts";
import { CALENDAR_ANSWER, fold } from "./languages.ts";
import { answersAnEmail, classifyByRules, isAutomated, ownWords, quotedPart } from "./replies.ts";

export type FirstMail = {
  from: string; subject: string; body: string; inReplyTo?: string;
  /** Everyone on its To and Cc. */
  recipients?: ReadonlyArray<{ email: string }>;
  /** What its headers say (lib/linkedin/inbound.ts threadHeaders); null when they could not be read. */
  headers?: { references: readonly string[]; automated: boolean } | null;
  /** The mailbox put it with spam or advertising. */
  aside?: boolean;
};
export type NotFirst = "automatic" | "mailing" | "calendar" | "notice" | "pitch" | "answer" | "stop";

/** Calendar mail that is no answer. */
const CALENDAR = /^\W*((updated |new )?invitation|cancell?ed( event)?|einladung|invitacion|invito|uitnodiging|convite)\b[^:]{0,30}:/;
/** A mailing's own part of a domain: news.acme.com. */
const MAILING_HOST = /^(news|newsletters?|notifications?|notify|updates?|marketing|mailer|campaigns?|em\d*|e)\.[^.]+\./i;
/** A subject only a shop, a bank or an app writes. */
const NOTICE = new RegExp([
  "\\b(your|new) (\\w+ )?(receipt|invoice|order|payment|statement|booking|reservation|subscription|bill|appointment|account|parcel|package|delivery|trial|password)\\b",
  "\\b(receipt|invoice|order|ticket|case|booking|statement)( (no\\.?|number|id))? ?[#:]? ?[a-z-]{0,5}\\d",
  "\\b(payment|order|transfer|payout) (is |was |has been )?(received|confirmed|confirmation|failed|declined|shipped|sent|due)\\b",
  "\\b(verify|confirm|activate|reset|validate) (your|the|this)\\b", "\\b(verification|security|sign-?in|login|one-time) (code|alert)\\b", "\\bnew (sign-?in|login|device)\\b",
  "\\bpassword (reset|change|expir)", "\\bhas (shipped|been (delivered|shipped))\\b", "\\bout for delivery\\b", "\\b(shared|commented on|mentioned you|assigned you|invited you to)\\b", "\\b(daily|weekly|monthly) (digest|report|summary|update|roundup)\\b", "^\\W*(receipt|invoice|reminder)\\b",
].join("|"));
/** What a mailing says about itself. */
const SMALL_PRINT = /\bunsubscribe\b|\b(manage|update|change) (your )?(email |mail |notification )?(preferences|subscription|settings)\b|\b(view|read|open) (this |it )?(e-?mail |message |newsletter )?(in|on) (your |a |the )?(web ?)?(browser|web)\b|\byou( are|'re)? (receiv|get)(ing|ed)? this (e-?mail|message|newsletter|because)\b|\bopt[- ]?out\b|\babmelden\b|\babbestellen\b|\bdesabonner\b|\bdesinscri|\bdarse de baja\b|\bcancelar (la |tu |su )?suscripcion\b|\bdisiscri|\bannulla(re)? l'iscrizione\b|\bafmelden\b|\buitschrijven\b|\bcancelar (a )?(inscricao|subscricao)\b/;
const SMALL_PRINT_LINE = /^\W*(click (here )?to )?(unsubscribe|manage|update your|view|read (this|it)|you( are|'re)? (receiv|get)|to (unsubscribe|opt)|opt|if you (no longer|don't|do not) (want|wish))/;

/** What someone who may buy says, or who sends one. */
const BUYS: readonly RegExp[] = [
  /\b(can|could|would|will) (you|someone|anyone|somebody)( from your (team|side))? (please |kindly |maybe |possibly )?(show|send|share|give|walk|tell|quote|help|explain|confirm|provide|let) (us|me|over|through|a|the|your|some|what|how|whether|if)\b/,
  /\bhow much (does|do|is|are|would|will|for)\b|\bwhat (does|would|will|do) (it|this|that|you|your \w+)( \w+)? (cost|charge)\b|\bwhat('s| is| are) (your|the) (\w+ )?(pric|cost|rate|fee|lead time|minimum)/,
  /\b(your|on|about|for|some|know the|get) (pricing|prices|price list|rates|plans|quote|quotation)\b|\ba (quote|quotation|price|proposal) (for|on|from)\b/,
  /\bwe('re| are| were| have been|'ve been)?( \w+)? (looking (for|at|into)|evaluating|comparing|considering|shortlisting|shopping (for|around)|searching for|trying to (find|replace|solve|get)|in the market|interested in|planning to (buy|switch|replace|roll))\b/,
  /\b(i'm|i am|i was|i've been|i have been)( \w+)? (looking (for|at|into) (a|an|your|some|something|new|better|options)|evaluating|comparing|interested in (your|a demo|trying|using|buying|learning more about (your|what you))|shopping (for|around))\b/,
  /\bdo(es)? (you|your \w+|it|this)( \w+)? (offer|support|work (with|for|in)|integrate|handle|ship|deliver|cover|take on|have (a|an|any)|do (this|that|any)|sell|include|run on|connect)\b/,
  /\b(want|like|love|need|hoping|keen|ready) to (see (a|the|your|it|how)|try|buy|purchase|order|sign up|switch|get (a|started|set up)|start (with|using)|book a demo|learn more about (your|what you)|understand (your|how you|whether))\b/,
  /\b(book|get|see|schedule|have|arrange|request(ing)?) (a|the|your) (\w+ )?(demo|trial|walkthrough|quote)\b.*\?|\brequest for (proposal|quot|information)\b|\brf[pqi]\b/,
  /\b(recommended|suggested|mentioned|told (me|us) about|pointed (me|us) to|referred (me|us) to|spoke highly of) (you|your|i (speak|talk|reach|get|contact|write))\b|\bsaid (you|i should|we should|your)\b|\b(gave|passed) (me|us|on) your (name|details|email|contact)\b/,
  // About what we sell: "is your software available in Dutch?", "would that work?".
  /\b(is|does|do|can|will|would|could) (yours|your (\w+ )?(software|system|product|tool|platform|app|service|solution|team|company|prices?)|it|that|this)\b[^?.!]{0,140}\?/,
  /\b(can|could|would) you (be able to|do|import|handle|make|deliver|supply|build|support|accommodate|fit|meet|integrate|beat|match|take)\b|\bwhat can you do for\b|\bis (there|it) (still |also )?(a |an |any |possible)\b[^.!]{0,80}\?/,
  /\b(please|can you|could you) (also |kindly )?(send|share)\b(?! (me )?(your|the) (cv|number|availability))/,
  /\b(our|my) (\w+ )?(current|old|present|existing|previous) (\w+ )?(system|tool|provider|supplier|vendor|set-?up|one|software|contract|solution|product|agency)\b|\bwhat we (use|have) (now|today|for)\b|\b(replac|switch|mov)(e|ing) (from|away from|to (you|your|something)|our|what we)\b/,
  /\b(pilot(ing)?|shortlist(ed|ing)?|procurement|invitation to (respond|tender)|tender|our budget|budget (of|is|\d)|purchase order)\b|\b(we|i)('d| would) (pay|buy|need|want)\b/,
  // The same in the other languages Canon reads.
  /\bangebot (fur|zu|uber|schicken|machen|senden)\b|\b(was|wie ?viel) (wurde|kostet|kosten)\b|\b(wir|ich) (suchen?|brauchen?|interessieren?)\b|\bpreis(e|liste)?\b|\bvorfuhrung\b|\bgibt es (eine?|die|das|bei)\b|\bdevis\b|\btarifs?\b|\b(vos|le|les) prix\b|\bcombien\b|\b(nous|je) (cherch|recherch|souhait)\w+\b|\brenseignements\b/,
  /\b(un )?presupuesto\b|\b(los|sus|vuestros|tus|el) precios?\b|\bcuanto (cuesta|vale|seria)\b|\b(buscamos|estamos buscando|necesitamos)\b|\bpreventivo\b|\b(i|il|vostri) prezz[oi]\b|\bquanto (costa|custa)\b|\b(cerchiamo|stiamo cercando|abbiamo bisogno)\b|\bofferte\b|\bprij(s|zen)\b|\bwat kost\b|\b(wij|we) zoeken\b|\bop zoek naar\b|\borcamento\b|\bprecos?\b|\b(procuramos|estamos a procura|precisamos)\b/,
  /\b(introduc(e|ing) (you|the two|both)|meet (my|our)|(connect|put)(ing|ting)? (you (two|both|with)|the two of you)|e-?intro)\b/,
];

/** What a seller says; `SELLS_ALONE` sells by itself. */
const SELLS: readonly RegExp[] = [
  /\b(we|i)('ve| have)? (help(ed)?|work(ed)? with|partner(ed)? with|support(ed)?) (\d|(\w+ ){0,3}(companies|businesses|brands|teams|founders|agencies|firms|startups|clients|organi[sz]ations|leaders|owners|ceos|saas)\b)/,
  /\b(we|i) (specialis|specializ|offer|provide|deliver|build|design|develop)(e|es|ing)?\b/,
  /\b(quick|brief|short) (call|chat|question|intro|demo)\b|\b(10|15|20|30)[- ]?min(ute)?s?\b|\bworth (a|exploring|15)\b|\b(open|opposed) to (a|an|hearing|exploring|learning|chatting)\b/,
  /\b(right|best|correct) person\b|\bpoint me (to|in|toward)|\bare you the (person|one)\b|\bwho (looks after|handles|is responsible for|decides|manages|runs)\b/,
  /\b(shall|can|could|may|should) i (send|show|share|pencil|give you|put|get|walk)\b|\bmind if i\b|\b(can|could|happy to|love to) show you\b|\bif you('d like| fancy| want)\b/,
  /\b(i('ve| have)|we('ve| have)) (reached out|emailed|written|tried) \b|\b(haven't|have not|not) heard back\b|\b(just )?(hit|press) reply\b|\blast (one|e-?mail|note|try|message) from me\b/,
  /\b(candidates?|cv|resume|profile) (across|over|attached|available)\b|\b(his|her|their) profile\b|\bour (terms|fees?)\b|\bfixed (price|fee)\b|\b(represent|on behalf of) (\w+ ){0,4}(buyers|investors|clients)\b|\bget (you )?booked\b/,
  /\b(companies|teams|platforms|businesses|firms|founders|people)( \w+)? (your size|i (talk|speak) to)\b|\b(most|many|other) (\w+ ){0,4}(companies|teams|founders|businesses|owners)\b|\bi help\b|\bwe('ve)? (built|made|created) (something|a|an|this)\b/,
  // The same in the other languages Canon reads.
  /\bwir (helfen|unterstutzen|haben bereits|bieten)\b|\b(unternehmen|kunden) geholfen\b|\bnous (accompagnons|aidons|proposons)\b|\b(ayudamos|hemos ayudado|ofrecemos|nos dedicamos)\b|\b(aiutiamo|abbiamo aiutato|offriamo)\b|\b(wij|we) (helpen|bieden)\b|\b(ajudamos|oferecemos)\b/,
  /\b(sichtbarkeit|unverbindlich|kostenlos\w*|mehr (kunden|anfragen|umsatz)|ihrer (web)?seite)\b|\bje me permets\b|\b(developper|augmenter) (votre|vos)\b|\bme pongo en contacto\b|\baumentar (sus?|tus?|as?|o)\b|\b(la|vi) contatto\b|\baumentare\b|\bvrijblijvend\b|\bentro em contac?to\b/,
  /\b(increase|boost|grow|scale|double|triple|improve|maximi[sz]e|skyrocket|accelerate|cut|reduce|lower|slash|save)( \w+)? (your|their|costs?|on (your|payroll|hiring))\b/,
  /\b\d+ ?(%|percent|x)( \w+)? (more|increase|less|lower|higher|faster|growth|lift|roi|reply|open|reduction|cheaper|off)\b|\b(by|up to|over) \d+ ?(%|x)/,
  /\b(more|qualified|booked|warm|new) (\w+ )?(leads|meetings|appointments|demos|pipeline|customers|patients|traffic)\b/,
  /\b(our|my) (clients|customers|agency|solution|platform|product|service|team of|experts|developers)\b|\bcase stud(y|ies)\b|\b(companies|businesses|brands|teams) like (yours|you)\b/,
  /\b(following up|follow up|bumping|circling back|checking in|floating this)\b|\b(did you (get|have) a chance|my (last|previous|earlier) (e-?mail|note|message))\b|\bany thoughts\b/,
  /\b(i|we) (noticed|saw|came across|was (on|looking at|browsing|impressed)|love[d]? (what|your|how)|see (that )?you)\b|\bcongrat(s|ulations) on\b/,
  /\b(free|complimentary|no[- ]cost) (audit|consultation|sample|mock-?up|analysis|report|trial|strategy|site|website|review|homepage)\b|\b(no obligation|no strings|at no cost|limited[- ]time|special offer|exclusive offer)\b/,
  /\bif (this|it|now)('s| is|isn't| is not| isn't)( not)? (a |the |of )?(fit|relevant|interest|good time|right time|priority|for you)\b|\bnot (interested|relevant)\b.{0,40}\b(let me know|just|say|reply)\b|\b(won't|will not|stop) (reach|email|bother|contact|follow)\w*\b/,
  /\b(would|does|do|how about|are you (free|available|around))\b[^?\n]{0,60}\b(monday|tuesday|wednesday|thursday|friday|this week|next week|tomorrow)\b[^?\n]{0,40}\?/,
];
const SELLS_ALONE = /\breply ("|')?(stop|no|unsubscribe|remove)\b|\bseo\b.{0,60}\b(service|rank|audit|agency|report|expert|package)|\b(guest|sponsored) (post|article)s?\b|\bback-?links?\b|\blink (building|insertion|exchange)\b|\b(do-?follow|domain authority)\b|\b(first|top) page (of|on) google\b|\b(web|app|software|mobile app) (design|development|dev) (service|company|agency|team)|\b(offshore|nearshore|staff augmentation|virtual assistants?)\b|\blead[- ]gen(eration)?\b|\b(email|contact|attendee|mailing|prospect) lists?\b.{0,60}\b(purchase|counts?|pricing|buy|verified|interested|acquir)|\b(merchant cash|working capital|business (loan|funding)|line of credit)\b|\bappointment setting\b/;

const count = (rules: readonly RegExp[], text: string) => rules.filter((re) => re.test(text)).length;
const STOP_CHARS = 160;
/** Asks it for themselves, so it is a stop at any length. */
const STOP_ME = /\b(remove|delete|unsubscribe|take) (me|us|(my|our|this) (\w+ )?(e-?mail|address|name|details|data))( address)? (from|off) (your|this|any|all)\b|\btake (me|us) off\b|\b(remove|delete|unsubscribe) (me|us)\b|\b(stop|quit) (e-?mailing|contacting|messaging|writing( to)?) (me|us)\b|\b(do not|don't) (e-?mail|contact|message|write( to)?) (me|us)\b/;
/** Not a stop: another thing to stop sending, or another way to reach them. */
const STOP_OTHER = /\bstop sending (?!(me|us|these|those|this|them|any|your|e-?mails?|mails?|messages)\b)|\b(call|phone|ring|text|whatsapp) (me|us)\b/;
/** A quoted email says who wrote it in its first lines. */
const QUOTE_CHARS = 2_000;
const ADDRESS = /[a-z0-9._%+'-]{1,64}@[a-z0-9.-]{1,250}\.[a-z]{2,20}/i;

/** Who wrote the email quoted under this one, by the first address named there. */
const quotedWriter = (body: string): string | null => quotedPart(body).slice(0, QUOTE_CHARS).match(ADDRESS)?.[0].toLowerCase() ?? null;

/**
 * What this email is to the inbox's owner: a `likely` buyer's first, one that `may` be, or why it is neither. `ours`: an
 * address of the workspace. An answer to someone else's email, as when a customer introduces a buyer who then writes, is a first email too.
 */
export function firstEmail(m: FirstMail, ours: (email: string) => boolean): "likely" | "may" | NotFirst {
  const local = m.from.slice(0, m.from.lastIndexOf("@")), host = m.from.slice(m.from.lastIndexOf("@") + 1);
  if (m.headers?.automated || isAutomated(new Map(), m.from) || BULK_LOCAL.test(local)) return "automatic";
  const others = (m.recipients ?? []).filter((p) => !ours(p.email.toLowerCase()) && p.email.toLowerCase() !== m.from.toLowerCase()).length;
  if (m.aside || others > BULK_RECIPIENTS) return "mailing";
  const subject = fold(m.subject).replace(/\s+/g, " ").trim();
  if (CALENDAR.test(subject) || CALENDAR_ANSWER.test(subject)) return "calendar";
  let introduced = false;
  if (answersAnEmail(m) || m.headers?.references.length) {
    const quoted = quotedWriter(m.body);
    if (quoted ? ours(quoted) : others === 0 && Boolean(m.inReplyTo || m.headers?.references.length)) return "answer";
    introduced = quoted !== null && quoted !== m.from.toLowerCase();
  }
  if (asksToStop(m.body)) return "stop";
  const said = fold(ownWords(m.body)), flat = `${subject}. ${said.replace(/\s+/g, " ")}`;
  const buys = count(BUYS, flat);
  const lines = fold(m.body).split("\n").map((l) => l.trim()).filter(Boolean);
  // A buyer can ask about unsubscribe pages: beside what a buyer says, only the small print's own lines count.
  if ([...lines.slice(0, 2), ...lines.slice(-8)].some((l) => !l.includes("?") && SMALL_PRINT.test(l) && (buys === 0 || SMALL_PRINT_LINE.test(l)))) return "mailing";
  if (SELLS_ALONE.test(flat) && buys < 2) return "pitch";
  // Nobody of ours on it: it went to many in blind copy.
  const unnamed = m.recipients?.length && !m.recipients.some((p) => ours(p.email.toLowerCase())) ? 1 : 0;
  const sells = count(SELLS, flat) + unnamed;
  if (sells - 2 * buys >= 2) return "pitch";
  if (buys === 0 && (NOTICE.test(subject) || MAILING_HOST.test(host))) return "notice";
  return introduced || buys > sells / 2 ? "likely" : "may";
}

/** Whether an email asks to be left alone and for nothing a buyer would. A longer one that only has the word may be about unsubscribing, or a mailing's small print. */
function asksToStop(body: string): boolean {
  const said = ownWords(body), words = fold(said).replace(/\s+/g, " ");
  if (count(BUYS, words) > 0 || STOP_OTHER.test(words)) return false;
  return STOP_ME.test(words) || (words.length <= STOP_CHARS && classifyByRules(said) === "unsubscribe" && count(SELLS, words) === 0);
}
