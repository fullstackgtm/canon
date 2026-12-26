import assert from "node:assert/strict";
import test from "node:test";
import { colleaguesIn } from "../convex/lib/email/colleagues.ts";
import { autoReplyOf, comeBackOn, ownWords, readReceived, stripQuoted } from "../convex/lib/email/replies.ts";
import { languageOf } from "../convex/lib/email/languages.ts";
import { parseMime } from "../convex/lib/emailLog/mime.ts";
import { dayOrder } from "../convex/lib/region.ts";
import { emailReplyOf, plainOf } from "../convex/lib/linkedin/inbound.ts";

// Tue 2026-11-03 09:00 UTC, the day the Northwind golden's Monday cohort replies (docs/module-plans/sequences.md §12).
const NOW = Date.UTC(2026, 10, 3, 9);
const read = (from: string, subject: string, body: string) => readReceived({ from, subject, body, inbox: "avery@northwind-mail.test", now: NOW, order: "month" });
const reply = (body: string, cls: string | null, askModel = false) => ({ kind: "reply", body, said: body, class: cls, askModel });

test("a received email reads as a bounce, an auto-reply or a reply with its class", () => {
  const cases: Array<[string, ReturnType<typeof read>, unknown]> = [
    ["hard bounce for the reported recipient", read("mailer-daemon@googlemail.com", "Delivery Status Notification (Failure)", "Final-Recipient: rfc822; c07@northwind.test\nStatus: 5.1.1"), { kind: "bounce", bounce: { hard: true, status: "5.1.1", recipient: "c07@northwind.test" } }],
    ["of several recipients, the one it failed for", read("mailer-daemon@x.test", "Undeliverable: Pricing", "Final-Recipient: rfc822; c05@northwind.test\nAction: delivered\nStatus: 2.0.0\n\nFinal-Recipient: rfc822; c06@northwind.test\nAction: failed\nStatus: 5.1.1"), { kind: "bounce", bounce: { hard: true, status: "5.1.1", recipient: "c06@northwind.test" } }],
    ["a delay is not hard", read("postmaster@x.test", "Delivery delayed", "Status: 4.4.7 to c08@northwind.test"), { kind: "bounce", bounce: { hard: false, status: "4.4.7", recipient: "c08@northwind.test" } }],
    ["OOO with its return date, quotes cut", read("c09@northwind.test", "Automatic reply: Q4 planning", "I'm out of the office and back on Monday, November 9.\n\nOn Mon, Nov 2 Avery wrote:\n> hi"), { kind: "auto_reply", auto: { returnOn: "2026-11-09" }, body: "I'm out of the office and back on Monday, November 9." }],
    ["OOO with no date holds 7 days", read("c10@northwind.test", "Out of Office", "I am currently away with limited access to email."), { kind: "auto_reply", auto: { returnOn: "2026-11-10" }, body: "I am currently away with limited access to email." }],
    ["interested", read("c04@northwind.test", "Re: Q4 planning", "Sounds interesting, let's find a time Thursday.\n> earlier"), reply("Sounds interesting, let's find a time Thursday.", "interested")],
    ["an opt-out beats a polite opener", read("c12@northwind.test", "Re: Q4", "Sounds good but please remove me from your list."), reply("Sounds good but please remove me from your list.", "unsubscribe")],
    ["not now", read("c13@northwind.test", "Re: Q4", "Not a priority this year, circle back in Q2."), reply("Not a priority this year, circle back in Q2.", "not_now")],
    ["not interested", read("c14@northwind.test", "Re: Q4", "No thanks, we're all set."), reply("No thanks, we're all set.", "not_interested")],
    ["unplaced words go to the model", read("c16@northwind.test", "Re: Q4", "Who else on your team works with fintech CFOs?"), reply("Who else on your team works with fintech CFOs?", null, true)],
    ["a short reply never does", read("c17@northwind.test", "Re: Q4", "Thanks!"), reply("Thanks!", null)],
  ];
  for (const [name, got, want] of cases) assert.deepEqual(got, want, name);
});

test("a not now names the day to come back, in the buyer's own words or not at all", () => {
  const cases: Array<[string, string | null]> = [
    ["Not now, try me in March.", "2027-03-01"], ["Circle back in Q2", "2027-04-01"], ["Try again in six weeks", "2026-12-15"], ["Maybe in 3 months.", "2027-02-03"],
    ["Ping me after the new year", "2027-01-04"], ["Next quarter please", "2027-01-01"], ["Reach out next week", "2026-11-10"], ["Not until mid-January", "2027-01-15"],
    ["Check back after December", "2027-01-01"], ["Please reach out March 1, 2028", "2028-03-01"], ["Try us in March 2028", "2028-03-01"], ["Try me January 9, 2027", "2027-01-09"], ["We decided 2 weeks ago, not now", null], ["Our marketing 5 are busy", null], ["Try me Sept. 14", "2027-09-14"], ["Not a fit, back in 0 days", null], ["Let's talk later in November", "2026-11-10"], ["Not now, thanks", null], ["We work in marketing, not a priority", null], ["We may look at this one day", null],
  ];
  assert.deepEqual(cases.map(([said]) => [said, comeBackOn(said, NOW, "month")]), cases);
});

// Every row is a made-up buyer's whole email, as a mail program sends it.
const verdict = (subject: string, body: string, automatic = false) => {
  const r = readReceived({ from: "lena@kestrel.test", subject, body, inbox: "avery@northwind-mail.test", now: NOW, order: "month", automatic });
  return r.kind === "reply" ? r.class : r.kind === "auto_reply" ? r.auto.returnOn : r.kind;
};

test("an automatic reply in the buyer's language waits until the day it names", () => {
  const cases: Array<[string, string, string]> = [
    ["Automatische Antwort: Q4", "Vielen Dank für Ihre Nachricht. Ich bin vom 02.11. bis 14.11. nicht im Büro. In dringenden Fällen wenden Sie sich an info@kestrel.test.", "2026-11-14"],
    ["Abwesenheitsnotiz: Q4", "Ich bin ab dem 16. November wieder erreichbar.", "2026-11-16"],
    ["AW: Q4", "Guten Tag, ich bin derzeit im Urlaub und ab 16.11.2026 wieder für Sie da.", "2026-11-16"],
    ["Réponse automatique : Q4", "Bonjour, je suis absente du bureau jusqu'au 13 novembre inclus.", "2026-11-13"],
    ["Respuesta automática: Q4", "Estoy de vacaciones hasta el 11 de enero de 2027.", "2027-01-11"],
    ["Risposta automatica: Q4", "Sono fuori ufficio fino al 9 dicembre.", "2026-12-09"],
    ["Automatisch antwoord: Q4", "Ik ben afwezig tot en met 12 november en lees mijn mail niet.", "2026-11-12"],
    ["Resposta automática: Q4", "Estarei fora do escritório até 1 de dezembro.", "2026-12-01"],
    ["Abwesenheit", "Danke für Ihre Nachricht.", "2026-11-10"],
  ];
  assert.deepEqual(cases.map(([subject, body]) => [subject, body, verdict(subject, body)]), cases);
  assert.equal(verdict("SV: Q4", "Jag är tillbaka 2026-11-16.", true), "2026-11-10", "headers say so in a language Canon has no words for");
  assert.equal(verdict("Angenommen: Q4", "Lena hat die Einladung angenommen.", true), null, "a calendar's answer is not one");
  assert.equal(verdict("Re: Out of office cover", "Yes, that works for us."), null, "nor a person's answer to an email about one");
  assert.equal(verdict("AW: Q4", "Ich bin bis Freitag im Urlaub, passt es Ihnen danach?"), null, "nor a person who is away and asks");
});

test("an email's language is read from its everyday words, or not at all", () => {
  const cases: Array<[string, string | null]> = [
    ["Vielen Dank, das klingt gut.", "de"], ["Merci, c'est parfait pour nous.", "fr"], ["Muchas gracias, hablamos la próxima semana.", "es"], ["Grazie mille, ci sentiamo la prossima settimana.", "it"], ["Bedankt, dat klinkt goed.", "nl"], ["Muito obrigado, falamos na próxima semana.", "pt"],
    ["Thanks, this looks good. Can we talk next week?", "en"], ["Ja, klingt gut, wann passt es Ihnen?", "de"], ["Lo comento con Pedro.", "es"], ["OK", null], ["Tack, det låter bra.", null], ["Lena Vogt, Kestrel GmbH", null],
  ];
  assert.deepEqual(cases.map(([said]) => [said, languageOf(said)]), cases);
});

test("a failure notice in another language is no reply", () => {
  for (const subject of ["Unzustellbar: Q4", "Non remis : Q4", "No se puede entregar: Q4", "Non recapitabile: Q4", "Onbestelbaar: Q4", "Não entregue: Q4"]) assert.equal(verdict(subject, "c07@northwind.test"), "bounce", subject);
  assert.equal(verdict("Q4", "Ihre Nachricht wurde nicht zugestellt.\nFinal-Recipient: rfc822; c07@northwind.test\nAction: failed\nStatus: 5.1.1"), "bounce", "the report alone");
});

test("a reply in the buyer's language says what they mean, or nothing", () => {
  const cases: Array<[string, string | null]> = [
    // Stops, with umlauts and without.
    ["Bitte schreiben Sie mir nicht mehr und loeschen Sie meine Daten.", "unsubscribe"], ["Bitte löschen Sie meine Daten.", "unsubscribe"], ["Ich möchte keine weiteren E-Mails erhalten.", "unsubscribe"], ["Nehmen Sie mich bitte aus Ihrem Verteiler.", "unsubscribe"],
    ["Merci de ne plus me contacter.", "unsubscribe"], ["Ne m’écrivez plus, s’il vous plaît.", "unsubscribe"], ["Veuillez supprimer mes données.", "unsubscribe"],
    ["Por favor, no me escriban más.", "unsubscribe"], ["Quiero darme de baja.", "unsubscribe"], ["Non mi contatti più, grazie.", "unsubscribe"], ["Vi prego di cancellare i miei dati.", "unsubscribe"],
    ["Mail mij niet meer aub.", "unsubscribe"], ["Ik wil geen mails meer ontvangen.", "unsubscribe"], ["Por favor, não me enviem mais e-mails.", "unsubscribe"], ["Remova-me da lista, por favor.", "unsubscribe"], ["STOP\n\nLena", "unsubscribe"], ["Stop, bitte!", "unsubscribe"],
    ["Veuillez ne plus me contacter.", "unsubscribe"], ["No me escriban, por favor.", "unsubscribe"], ["Non voglio più ricevere le vostre mail.", "unsubscribe"], ["Já não quero receber mais e-mails.", "unsubscribe"], ["Hallo,\n\nAbmelden.", "unsubscribe"], ["Neem geen contact meer met mij op.", "unsubscribe"], ["Mi tolga dalla lista per favore.", "unsubscribe"], ["Bitte löschen Sie meine Daten bis zum 5. Januar.", "unsubscribe"],
    ["Bitte nehmen Sie meine E-Mail-Adresse aus Ihrem Verteiler. Falls Sie Fragen haben, melden Sie sich.", "unsubscribe"],
    // No, and no for now.
    ["Nein danke, wir haben keinen Bedarf.", "not_interested"], ["Non merci, cela ne nous intéresse pas.", "not_interested"], ["No, gracias. No nos interesa.", "not_interested"], ["Non siamo interessati, grazie.", "not_interested"], ["Nee bedankt, geen interesse.", "not_interested"], ["Não estamos interessados, obrigado.", "not_interested"],
    ["Derzeit kein Bedarf.", "not_now"], ["Melden Sie sich gerne im März wieder.", "not_now"], ["Kein Interesse. Fragen Sie im nächsten Jahr noch einmal nach.", "not_now"], ["Pas pour le moment, recontactez-moi en mars.", "not_now"], ["Ne me contactez pas avant mars.", "not_now"], ["Ahora no, escríbame en marzo.", "not_now"], ["Per ora no, mi ricontatti a marzo.", "not_now"], ["Nu even niet, mail me in maart.", "not_now"], ["De momento não, contacte-me em março.", "not_now"],
    ["Klingt gut, lassen Sie uns nächste Woche telefonieren.", "interested"], ["Avec plaisir, quelles sont vos disponibilités ?", "interested"], ["Sí, me interesa.", "interested"], ["Sembra interessante, sentiamoci!", "interested"], ["Klinkt goed, wanneer past het?", "interested"], ["Parece interessante, vamos falar.", "interested"],
    // Close to a verdict, and not one.
    ["Merci de ne plus me contacter avant le 20 janvier.", null], ["Ne me contactez plus cette semaine.", null], ["No quiero recibir más correos hasta marzo.", null], ["Schreiben Sie mir nicht mehr als drei Zeilen dazu.", null], ["No quiero recibir una demo, prefiero el PDF.", null], ["No me contacte ahora, escríbame en marzo.", null], ["No me llame hoy, hablemos mañana.", null], ["Non mi contatti adesso, ci risentiamo a marzo.", "not_now"],
    ["Grazie, non mi disturbi affatto, parliamone!", null], ["Não me contacte agora, falamos em março.", "not_now"], ["Rufen Sie mich nicht mehr an, schreiben Sie mir lieber.", null], ["Sim, estou interessado, falo no seu e-mail.", "interested"], ["Falls Sie mir nicht mehr schreiben wollen, sagen Sie es bitte.", null], ["Ich habe keine E-Mails von Ihnen erhalten.", null], ["No me llamo Lena, soy Marta.", null],
    ["Nehmen Sie mich bitte in Ihren Verteiler auf.", null], ["Das klingt nicht gut.", null], ["Ich konnte Sie nicht mehr anrufen.", null], ["Mir ist derzeit nicht klar, was Sie anbieten.", null], ["Was kostet das?", null], ["Jag är inte säker på vad ni menar.", null],
  ];
  assert.deepEqual(cases.map(([said]) => [said, verdict("AW: Q4", said)]), cases);
});

const SELLER = "Hi Lena, sounds great? Out of the office until December 24.\nReply unsubscribe and I won't write again. Bitte schreiben Sie mir nicht mehr.";
const QUOTES = [
  "On Mon, Nov 2, 2026 at 10:15 AM Avery Kim <avery@northwind-mail.test> wrote:", "-----Original Message-----", "Am Mo., 2. Nov. 2026 um 10:15 Uhr schrieb Avery Kim <avery@northwind-mail.test>:", "Am 02.11.2026 um 10:15 schrieb Avery Kim:", "Am Mo., 2. Nov. 2026 um 10:15 Uhr schrieb Avery Kim\n<avery@northwind-mail.test>:",
  "On Mon, Nov 2, 2026 at 10:15 AM Avery Kim\n<avery@northwind-mail.test>\nwrote:", "El lun, 2 nov 2026 a las 10:15,\nAvery Kim (<avery@northwind-mail.test>)\nescribió:",
  "Von: Avery Kim <avery@northwind-mail.test>\nGesendet: Montag, 2. November 2026 10:15\nAn: Lena Vogt\nBetreff: Q4", "________________________________\nVon: Avery Kim\nGesendet: Montag, 2. November 2026 10:15\nAn: Lena Vogt\nBetreff: Q4", "*Von:* Avery Kim\n*Gesendet:* Montag, 2. November 2026 10:15\n*Betreff:* Q4", "-----Ursprüngliche Nachricht-----",
  "Le lun. 2 nov. 2026 à 10:15, Avery Kim <avery@northwind-mail.test> a écrit :", "De : Avery Kim\nEnvoyé : lundi 2 novembre 2026 10:15\nÀ : Lena Vogt\nObjet : Q4", "El lun, 2 nov 2026 a las 10:15, Avery Kim (<avery@northwind-mail.test>) escribió:", "De: Avery Kim\nEnviado el: lunes, 2 de noviembre de 2026 10:15\nPara: Lena\nAsunto: Q4",
  "Il giorno lun 2 nov 2026 alle ore 10:15 Avery Kim <avery@northwind-mail.test> ha scritto:", "Da: Avery Kim\nInviato: lunedì 2 novembre 2026 10:15\nA: Lena\nOggetto: Q4", "Op ma 2 nov 2026 om 10:15 schreef Avery Kim <avery@northwind-mail.test>:", "Van: Avery Kim\nVerzonden: maandag 2 november 2026 10:15\nAan: Lena\nOnderwerp: Q4", "Em seg., 2 de nov. de 2026 às 10:15, Avery Kim <avery@northwind-mail.test> escreveu:",
];
// Canon has no words for these, so it only knows the look of them.
const LOOKS = [
  "Den mån 2 nov. 2026 kl 10:15 skrev Avery Kim <avery@northwind-mail.test>:", "2.11.2026 10:15, Avery Kim пишет:", "Från: Avery Kim\nSkickat: den 2 november 2026 10:15\nTill: Lena\nÄmne: Q4", "-----Ursprungligt meddelande-----", "发件人: Avery Kim\n发送时间: 2026年11月2日 10:15\n收件人: Lena\n主题: Q4",
];

test("only the buyer's own words are judged, whatever mail program quotes the seller", () => {
  for (const [said, want] of [["Ja, das passt.", null], ["Klingt gut, wann passt es Ihnen?", "interested"], ["Derzeit kein Bedarf.", "not_now"], ["Bitte löschen Sie meine Daten.", "unsubscribe"], ["", null]] as const)
    for (const mark of [...QUOTES, ...LOOKS]) assert.equal(verdict("AW: Q4", `${said}\n\n${mark}\n${SELLER}`), want, `${said} / ${mark}`);
  for (const mark of QUOTES) assert.equal(stripQuoted(`Ja, das passt.\n\n${mark}\n${SELLER}`), "Ja, das passt.", mark);
  for (const mark of LOOKS) assert.equal(stripQuoted(`Ja, das passt.\n\n${mark}\n${SELLER}`).includes("Reply unsubscribe"), true, `${mark} is still shown`);
  // A mailbox read over IMAP turns HTML into text itself.
  assert.equal(ownWords(parseMime(`Content-Type: text/html\r\n\r\n<p>Merci.</p><blockquote>${SELLER}</blockquote>`, { quotes: true }).text), "Merci.");
  for (const quote of [`<blockquote>${SELLER}</blockquote>`, `<div class="gmail_quote"><div class="gmail_attr">Pe lun., 2 nov.<br></div>${SELLER}</div>`, `<hr><div id="divRplyFwdMsg"><b>Od:</b> Avery</div><div>${SELLER}</div>`])
    assert.equal(ownWords(plainOf(`<p>Merci.</p>${quote}`)), "Merci.", "an email in HTML alone says where it quotes");
  const started = Date.now();
  for (const line of [`a@b.${"a".repeat(40_000)}!:`, `${"<a@".repeat(12_000)}\nwrote:`]) ownWords(line);
  assert.ok(Date.now() - started < 2_000, "no line makes the search for a quote slow");
  const own = "Hier meine Daten:\nTel: +49 30 1234567\nMobil: 0170 1234567\nE-Mail: lena@kestrel.test\n\nBitte schicken Sie uns ein Angebot.";
  assert.equal(ownWords(own), own, "a signature is no quote");
});

test("a mailbox's header says an email is automatic in any language, and words sent by a person stay theirs", () => {
  const sent = (headers: Array<[string, string]>) => {
    const mail = emailReplyOf({ event: "mail_received", account_id: "acc1", message_id: "<m@x>", from_attendee: { identifier: "a@b.test" }, subject: "Poissa", body: "Olen lomalla.", folders: ["INBOX"], headers: headers.map(([name, value]) => ({ name, value })) })!;
    return readReceived({ ...mail, inbox: "me@b.test", now: NOW, automatic: mail.headers?.automatic, order: "month" }).kind;
  };
  assert.deepEqual([sent([["Auto-Submitted", "auto-replied"]]), sent([["X-Autoreply", "yes"]]), sent([["Auto-Submitted", "no"]]), sent([])], ["auto_reply", "auto_reply", "reply", "reply"]);
});

test("a date that reads two ways follows the workspace's country, or none", () => {
  const back = (body: string, order: "month" | "day" | null) => autoReplyOf("Automatic reply", body, NOW, order)!.returnOn;
  assert.deepEqual([back("I will be back on 11/01.", "month"), back("I will be back on 11/01.", "day"), back("I will be back on 11/01.", null)], ["2026-11-01", "2027-01-11", "2026-11-10"]);
  assert.deepEqual([back("I will be back on 13/01/2027.", "month"), back("I will be back on 01/13/2027.", "day"), back("Ich bin bis 11/01 weg und nicht im Büro.", "month"), back("Ich bin bis 11/01 weg und nicht im Büro.", "day"), back("Ich bin bis zum 7. Januar nicht im Büro.", null)], ["2027-01-13", "2027-01-13", "2026-11-10", "2027-01-11", "2027-01-07"]);
  // A US seller's French buyer means 5 January by 05/01, so May is never read, and nothing is.
  assert.deepEqual((["month", "day"] as const).map((o) => comeBackOn("Écrivez-moi après le 05/02, merci.", NOW, o)), [null, "2027-02-05"]);
  assert.deepEqual((["month", "day", null] as const).map((o) => comeBackOn("Not now, try me 3/4", NOW, o)), ["2027-03-04", "2027-04-03", null]);
  assert.deepEqual([dayOrder({ timezone: "America/New_York", defaultCurrency: "USD" }), dayOrder({ timezone: "Europe/London", defaultCurrency: "USD" }), dayOrder({ timezone: "Europe/Berlin", defaultCurrency: "EUR" }), dayOrder({ timezone: "America/Toronto", defaultCurrency: "CAD" }), dayOrder({ timezone: "America/New_York", defaultCurrency: "USD", regionSource: { timezone: "default" } }), dayOrder({ timezone: "UTC", defaultCurrency: "EUR" })], ["month", "day", "day", null, null, "day"]);
});

test("a not now in the buyer's language names its day", () => {
  const cases: Array<[string, string | null]> = [
    ["Melden Sie sich im März wieder.", "2027-03-01"], ["Bitte erst in drei Monaten.", "2027-02-03"], ["Kommen Sie nächstes Jahr auf mich zu.", "2027-01-04"], ["Versuchen Sie es Mitte Januar.", "2027-01-15"], ["Rufen Sie mich am 11. Januar an.", "2027-01-11"], ["Nicht vor Februar, bitte.", "2027-02-01"], ["Gerne im 2. Quartal.", "2027-04-01"],
    ["Recontactez-moi en mars.", "2027-03-01"], ["Revenez vers nous dans six semaines.", "2026-12-15"], ["Plutôt le trimestre prochain, merci.", "2027-01-01"], ["Escríbame en enero de 2028.", "2028-01-03"], ["Mejor el próximo mes, gracias.", "2026-12-01"], ["Ci risentiamo a marzo.", "2027-03-01"], ["Tra due mesi va bene, grazie.", "2027-01-04"],
    ["Neem over drie maanden contact op.", "2027-02-03"], ["Volgende week graag.", "2026-11-10"], ["Contacte-me em março.", "2027-03-01"], ["Daqui a 2 meses, por favor.", "2027-01-04"], ["Derzeit nicht, danke.", null], ["Marco ist mein Kollege in Madrid.", null],
  ];
  assert.deepEqual(cases.map(([said]) => [said, comeBackOn(said, NOW, "month")]), cases);
});

// A hard bounce marks the address for the whole workspace, so only a dead address may read as one.
test("a notice is hard only where the address itself is dead", () => {
  const hard = (body: string) => (read("postmaster@northwind.test", "Undeliverable: Pricing", body) as { bounce: { hard: boolean } }).bounce.hard;
  assert.deepEqual([
    "Status: 5.1.10 c07@northwind.test", "550 5.4.1 Recipient address rejected: Access denied c07@northwind.test", "Your message to c07@northwind.test failed: no such user here", "Status: 5.0.0 The account c07@northwind.test does not exist",
  ].map(hard), [true, true, true, true]);
  assert.deepEqual([
    "Status: 5.2.2 The mailbox of c07@northwind.test is full", "Status: 5.7.1 c07@northwind.test Message blocked", "Status: 5.1.8 Bad sender address, for c07@northwind.test", "Your message to c07@northwind.test failed: mailbox is full", "Status: 5.0.0 for c07@northwind.test", "Delivery from 10.5.1.1 to c07@northwind.test is taking longer",
  ].map(hard), [false, false, false, false, false, false]);
});

test("the webhook's mail carries the plain body and the Message-ID it answers", () => {
  const mail = { event: "mail_received", account_id: "acc1", message_id: "<m2@x>", from_attendee: { identifier: "C04@Northwind.test" }, subject: "Re: Q4",
    body: "<p>Let&#39;s talk</p>", in_reply_to: { message_id: "<m1@x>", id: "e1" }, folders: ["INBOX"] };
  assert.deepEqual(emailReplyOf(mail), { accountId: "acc1", from: "c04@northwind.test", fromName: null, subject: "Re: Q4", body: "Let's talk", inReplyTo: "m1@x", messageId: "m2@x", at: null, emailId: null, recipients: [], headers: null });
});

test("a reply leads to whom it copies in and whom its words name, and to nobody it does not", () => {
  const from = { email: "tom@buyer.test", name: "Tom Lee" }, us = (a: string) => a.endsWith("@us.test");
  const to = (body: string, recipients: Array<{ email: string; name?: string }> = [], named: { name: string; address: string } | null = null, stop = false) =>
    colleaguesIn({ from, recipients, body }, us, named, stop).map((c) => [c.how, c.address, c.name]);
  assert.deepEqual(to("Adding Jane.", [{ email: "me@us.test" }, { email: "jane@buyer.test", name: "Doe, Jane" }]), [["copied", "jane@buyer.test", "Jane Doe"]]);
  assert.deepEqual(to("Write to Jane Doe, jane.doe@buyer.test", [], { name: "Jane Doe", address: "" }), [["named", "jane.doe@buyer.test", "Jane Doe"]]);
  assert.deepEqual(to("Priya Shah runs this, talk to her", [], { name: "Priya Shah", address: "" }), [["named", undefined, "Priya Shah"]]);
  // A name the text does not say, the writer's own name and address, and a shared mailbox are nobody.
  assert.deepEqual(to("Talk to our CFO", [], { name: "Mark Ruiz", address: "" }), []);
  assert.deepEqual(to("Thanks, Tom Lee, tom.lee@other.test, info@buyer.test", [], { name: "Tom Lee", address: "" }), []);
  // A colleague who shares the writer's surname is no signature of the writer's.
  assert.deepEqual(to("Ask Jane Lee, jane.lee@buyer.test", [], { name: "Jane Lee", address: "" }), [["named", "jane.lee@buyer.test", "Jane Lee"]]);
  // Someone at another company is no colleague, whether copied in or named.
  assert.deepEqual(to("Bo Ek (bo@agency.test) handles it", [{ email: "bo@agency.test", name: "Bo Ek" }], { name: "Bo Ek", address: "bo@agency.test" }), []);
  assert.deepEqual(to("Adding Jane", [{ email: "jane@mail.buyer.co.uk" }]).length, 1);
  // A mailing's recipients are no introduction, and a stop that points to nobody offers nobody.
  assert.deepEqual(to("Hi all", Array.from({ length: 11 }, (_, i) => ({ email: `p${i}@buyer.test` }))), []);
  assert.deepEqual(to("Remove me from your list", [{ email: "jane@buyer.test" }], null, true), []);
});
