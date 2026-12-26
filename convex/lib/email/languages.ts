/**
 * The words Canon reads in buyers' emails, by language. Data only: convex/lib/email/replies.ts decides what they mean,
 * after English, whose words it holds itself. Every pattern reads text through `fold`: lower case, no accents, plain
 * quotes and spaces. German umlauts match both ways they are typed ("löschen", "loeschen").
 *
 * Pure: no database access, no Node-only imports.
 */

/** Lower case, without accents, curly quotes or odd spaces, line by line. A Spanish or Italian "yes" gets a comma, so it isn't their "if". */
export const fold = (text: string): string =>
  text.replace(/(?<!\p{L})s[íì](?!\p{L})/giu, "si,").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g, "ss").replace(/[’‘`´]/g, "'").replace(/[\u00a0\u202f\u2009]/g, " ").toLowerCase();

/** The languages whose words Canon knows. A reply in any other one goes to the model, or to the person. */
export type Known = "en" | "de" | "fr" | "es" | "it" | "nl" | "pt";

/** Everyday words that tell one language from the others. */
const EVERYDAY: Record<Known, string> = {
  en: "the and you your is are was were we our for with this that have has not please thanks thank would could can will be been about from what when how they my me i'm on at it an of to do let until back office out march june july october december next week month interested contact sounds good there he she yes sure ok all best regards talk call time so just",
  de: "der die das und sie ihre ihr ihnen ist sind wir unser fur mit nicht kein keine keinen haben habe bitte danke vielen dank ich mich mir uns auf ein eine einen zu zum zur im bin wird werde konnen konnten auch aber noch schon wenn wie von vom bei den dem des gerne gern leider ab bis nach guten grusse nachricht mehr jetzt derzeit melden uber sehr geehrte frau herr hallo tag interesse kontakt wieder vielleicht morgen woche januar februar marz oktober dezember angebot termin antwort ja nein klingt gut passt es gerade heute kollegin kollege wer wo alles klar machen besprechen",
  fr: "le la les et vous votre vos est sont nous notre pour avec pas ne merci bonjour je suis mon mes une des du au aux sur dans que qui ce cette cordialement plus tres bien avez avons c'est j'ai s'il plait mais ou en moment serait jusqu'au contactez janvier fevrier mars avril juin juillet aout septembre octobre novembre decembre semaine mois offre rendez-vous oui non d'accord j'en parle demain equipe voir il elle leur pouvez pouvons peux par bonne journee",
  es: "el la los las y usted su sus es son nosotros nuestro para con no gracias hola yo mi estoy una del al en que este esta por favor saludos muy pero como cuando tenemos tengo puede podemos me nos si un ahora correo buenos dias mas hasta desde enero febrero abril mayo junio julio septiembre octubre noviembre diciembre proximo proxima semana mes oferta reunion soy hemos quiero lo le esto eso todo hoy manana tambien hablo comento consulto equipo jefe vale perfecto claro llamo escribo te",
  it: "il lo la gli e lei suo sua sono siamo noi nostro per con non grazie buongiorno io mio mia una del della dei al alla in che questo questa favore saluti molto ma come quando abbiamo ho puo possiamo mi ci anche piu di cordiali nel fino gennaio febbraio aprile maggio giugno luglio settembre ottobre dicembre prossimo prossima settimana mese offerta sentiamoci salve vostra vostro dal si va bene parlo ne oggi domani tutto perfetto chiamo scrivo collega capo certo nostra",
  nl: "de het een en u uw is zijn wij we ons onze voor met niet geen bedankt dank hallo ik mijn mij van op dat die deze dit graag groet groeten maar als wanneer hebben heb kan kunnen ook nog te naar bij tot wel zou aan weer januari februari maart mei juni oktober week maand volgende contact interesse goedemorgen goedemiddag mail bent wil ja nee prima dan klinkt goed morgen vandaag bespreek collega laat alles er past wat",
  pt: "o os as e voce seu sua sao nos nosso nossa para com nao obrigado obrigada ola eu meu minha estou uma do da dos das ao em que este esta por favor cumprimentos muito mas como quando temos tenho pode podemos me um mais no na agora bom dia ate janeiro fevereiro abril maio junho julho setembro outubro novembro dezembro proximo proxima semana mes reuniao proposta voces consigo contacte sim isso tudo hoje amanha tambem falo equipe equipa chefe perfeito claro ligo vou lhe te bem",
};
const everyday = new Map<string, Known[]>();
for (const [language, words] of Object.entries(EVERYDAY) as [Known, string][]) for (const w of words.split(" ")) everyday.set(w, [...new Set([...(everyday.get(w) ?? []), language])]);

/**
 * The language a text is written in, by its everyday words; null when they don't say, or two languages say it equally.
 * A word counts once, and more when fewer languages use it.
 */
export function languageOf(text: string): Known | null {
  const score = new Map<Known, number>();
  let hits = 0;
  for (const word of new Set(fold(text.slice(0, 4000)).match(/[a-z]+(?:'[a-z]+)?/g))) {
    const of = everyday.get(word);
    if (!of) continue;
    hits++;
    for (const language of of) score.set(language, (score.get(language) ?? 0) + 1 / of.length ** 2);
  }
  const [first, second] = [...score].sort((a, b) => b[1] - a[1]);
  return first && hits >= 2 && first[1] >= 1 && first[1] > (second?.[1] ?? 0) * 1.2 ? first[0] : null;
}

/** The subject of a delivery failure, at its start: "Unzustellbar: …", "Non remis : …". */
export const FAILED_SUBJECT = new RegExp(`^\\W*(${[
  "unzustellbar|(e-?mail |nachricht )?(konnte |wurde )?nicht zugestellt|(ihre |die )?(e-?mail|nachricht) (konnte|wurde) nicht zugestellt|zustellung (fehlgeschlagen|nicht moglich)|fehler bei der zustellung",
  "non remis|non distribuable|message non (remis|distribue|delivre)|echec (de |d')?(la )?(remise|livraison|distribution)|votre message n'a pas (pu etre|ete) (remis|distribue)",
  "no se puede entregar|(mensaje |correo )?no entregado|no se (ha podido|pudo) entregar|error (en la|de) entrega|entrega fallida",
  "non recapitabile|(messaggio )?non (recapitato|consegnato)|mancat[oa] (recapito|consegna)|recapito non riuscito|impossibile (recapitare|consegnare)",
  "onbestelbaar|(bericht )?niet (af)?(geleverd|bezorgd)|kan niet worden (bezorgd|afgeleverd)|(aflevering|bezorging) mislukt",
  "(mensagem )?nao entregue|nao foi possivel entregar|falha na entrega|impossivel entregar",
].join("|")})(?![a-z])`);

/** The subject an automatic reply writes itself, never one that answers another email's. */
export const AUTO_SUBJECT = new RegExp(`(?<![a-z])(${[
  "automatische (antwort|ruckantwort|rueckantwort)|abwesenheits?(notiz|meldung|nachricht|benachrichtigung|assistent|agent)",
  "reponse automatique|message d'absence|absence du bureau|absente? du bureau",
  "respuesta automatica|fuera de (la )?oficina|mensaje de ausencia",
  "risposta automatica|fuori (sede|ufficio)|messaggio di assenza",
  "automatisch (antwoord|bericht)|automatische beantwoording|afwezigheids(bericht|melding)|buiten kantoor",
  "resposta automatica|fora do escritorio|mensagem de ausencia",
].join("|")})(?![a-z])|^\\W*(${
  // Everyday words, so only where they are what the subject says: "Im Urlaub bis 14.11.", never "Angebot im Urlaub".
  "((ich )?bin |je suis |estoy |sono |ik ben |estou )?(abwesen(d|heit)|nicht im bue?ro|ausser haus|im urlaub|absen(ce|te?)|en conges?|en vacances|ausen(cia|te)|de vacaciones|assen(za|te)|in ferie|afwezig|niet aanwezig|(met|op) vakantie|de ferias)"
})\\s*($|[:;,(–-]|bis|vom|jusqu|du |hasta|del |fino|dal |tot|van |ate |de \\d|\\d)`);

/** An automatic reply by its text, where the mailbox or CRM gives no header and the subject is only "Re: …". */
export const AUTO_SAID = new RegExp(`(?<![a-z])(${[
  "(bin|befinde mich) (ich )?(([^.!?\\n]|(?<=\\d)\\.){0,60} )?(nicht im (bue?ro|haus)|ausser haus|abwesend|im urlaub|in elternzeit|nicht erreichbar)|kein(en)? zugriff auf (meine )?(e-?)?mails|(e-?mail|nachricht)(en)? (wird|werden) nicht (automatisch )?weitergeleitet",
  "(je suis|je serai) (([^.!?\\n]|(?<=\\d)\\.){0,60} )?(absente?|en conges?|en vacances|hors du bureau|en deplacement)|acces limite a (mes|ma) (e-?mails|messagerie|courriels)",
  "(estoy|estare|me encuentro|me encontrare) (([^.!?\\n]|(?<=\\d)\\.){0,60} )?(fuera de (la )?oficina|ausente|de vacaciones|de baja|de viaje)|acceso limitado (al|a mi) correo",
  "(sono|saro) (([^.!?\\n]|(?<=\\d)\\.){0,60} )?(fuori (sede|ufficio)|assente|in ferie|in viaggio)|accesso limitato alla (posta|mail)",
  "(ben ik|ik ben) (([^.!?\\n]|(?<=\\d)\\.){0,60} )?(afwezig|niet (op kantoor|aanwezig|bereikbaar)|(met|op) (vakantie|verlof))|beperkt(e)? toegang tot mijn (e-?)?mail",
  "(estou|estarei|encontro-me) (([^.!?\\n]|(?<=\\d)\\.){0,60} )?(fora do escritorio|ausente|de ferias|de licenca)|acesso limitado ao (meu )?e-?mail",
].join("|")})(?![a-z])`);

/** A calendar's own answer to an invitation, which a header also calls automatic. */
export const CALENDAR_ANSWER = /^\W*(accepted|declined|tentative(ly accepted)?|angenommen|zugesagt|abgelehnt|abgesagt|mit vorbehalt|vorlaufig( angenommen)?|accepte|refuse|decline|provisoire|peut-etre|aceptad[oa]|rechazad[oa]|provisional|accettat[oa]|rifiutat[oa]|provvisorio|geaccepteerd|geweigerd|afgewezen|voorlopig|aceite|aceito|recusad[oa]|provisorio|talvez)\s*:/;

/** Words before the day someone is back, or the last day they are away. */
export const BACK_WORDS = /(?<![a-z])(back|return(ing)?|until|through|till|bis|ab|zurue?ck|wieder|jusqu'au|jusqu'a|retour|a partir (du|de|del|do)|a compter du|des le|hasta|regreso|regresare|vuelta|vuelvo|volvere|fino a[l]?|rientro|rientrero|tornero|dal|tot|terug|vanaf|ate|regresso|regressarei|volto|voltarei|retorno)(?![a-z])/g;

/** The line a mail program writes above the email it quotes: "Am … schrieb …:". */
export const WROTE = /(?<![a-z])(wrote|schrieb|a ecrit|escribio|ha scritto|schreef|het volgende geschreven|escreveu)(?![a-z])/;
/** A dividing line that says what follows is another email. */
export const DIVIDER = /^[-_=*]{2,}\s*(original message|ursprue?ngliche (nachricht|e-?mail)|urspr\. mitteilung|weitergeleitete nachricht|message (d'origine|original|transfere)|mensaje (original|reenviado)|messaggio (originale|inoltrato)|oorspronkelijk bericht|doorgestuurd bericht|mensagem (original|encaminhada))\s*[-_=*]{2,}$/;
/** The first label of the header block Outlook puts above the email it quotes, and the labels that follow it. */
export const FROM_LABEL = /^\*?(from|von|de|da|van)\s?:\*?\s*\S/;
export const NEXT_LABEL = /^\*?(sent|date|to|subject|gesendet|datum|an|betreff|envoye|a|objet|enviado( el| em)?|fecha|para|asunto|inviato|data|oggetto|verzonden|aan|onderwerp|assunto)\s?:/;

export type ReplyWord = "unsubscribe" | "not_interested" | "not_now" | "interested";
const any = (...parts: string[]) => new RegExp(`(?<![a-z])(${parts.join("|")})(?![a-z])`);
/** Where a request not to write ends: "no me escriba" asks for good, "no me escriba ahora" and "no me contacte por teléfono" don't. */
const END = "(?=$|,? (merci|svp|s'il|por favor|gracias|per favore|grazie|obrigad[oa]))";
const ES_VERBS = "escrib(a|as|an)|(contact|envi|llam|molest|mand)(e|es|en)", BY_PHONE = "(por telefono|per telefono|al telefono|por telefone|telefonic)";
const IT_BARE = "(mi|ci) (scriv(a|ete|ere|ano)|contatt(i|ate|are|ino)|mand(i|ate|are)|invi(i|ate|are)|chiam(i|ate|are))|contattatemi|scrivetemi|contattarmi|contattarci|scrivermi|scriverci|mandatemi|inviatemi|mandarmi|inviarmi|contattateci|scriveteci|chiamatemi|chiamarmi";
const IT_VERBS = `${IT_BARE}|(mi|ci) disturb(i|ate|are)|disturbatemi|disturbarmi`;
const PT_VERBS = "escrev(a|am|as)|(contact?|envi|mand|incomod)(e|em|es)|lig(ue|uem|ues)";
/** "Rufen Sie mich nicht mehr an, schreiben Sie lieber": no more calls, not no more emails. */
export const WRITE_INSTEAD = /(?<![a-z])(rufen|ruft|ruf|anrufen|appele[zr]|llam(e|en|ar)|chiam(i|ate|are|atemi|armi)|bel|belt|bellen|lig(ue|uem|ar))(?![a-z])[^,]{0,80}(,|(?<![a-z])(sondern|lieber|mais|pero|sino|mejor|ma|maar|mas|meglio|liever)(?![a-z])).{0,40}(?<![a-z])(schreib|mail|e-mail|ecri|escri|scriv|schrijf|escrev|correo)/;
/** What one sentence says, strongest first. `replies.ts` reads a reply a sentence at a time, folded and on one line. */
export const SAYS: ReadonlyArray<[ReplyWord, RegExp]> = [
  ["unsubscribe", any(
    // German
    "(an)?(schreib|kontaktier|mail|send|schick|ruf|belae?stig)[a-z]* (sie |ihr )?(bitte )?(mir|mich|uns) (bitte |kue?nftig |in zukunft )*(nicht mehr|nie wieder|nie mehr|nichts mehr|keine ([a-z]+ )?(e-?mails?|mails?|nachrichten|werbung|post|newsletter)( mehr)?|nicht( an)?$)(?! (als|vor|bis|diese|in dies))",
    "(mich|mir|uns) ([a-z]+ ){0,3}(nicht mehr|nie wieder|nicht lae?nger) (zu )?(anschreiben|kontaktieren|anrufen|schreiben|belae?stigen)|(moe?chten?|will|wollen|wue?nschen?) ([a-z]+ ){0,4}(nicht mehr|nicht weiter|nicht lae?nger) ([a-z]+ ){0,3}(angeschrieben|kontaktiert|angerufen|belae?stigt) werden",
    "(moe?chten?|will|wollen|wue?nschen?|bitte) ([a-z]+ ){0,4}keine (weiteren |weitere |[a-z]+ )?(e-?mails?|mails?|nachrichten|kontaktaufnahme|kontaktversuche|werbung|newsletter)|^keine (weiteren |weitere )?(e-?mails?|mails?|nachrichten|werbung|newsletter)( mehr)?( bitte)?$",
    "(entfernen|streichen|loe?schen) sie (bitte |umgehend |sofort )*(mich|uns|meine? ([a-z-]+ ){0,2}(daten|adresse|e-?mail|e-?mail-?adresse|kontaktdaten))|(nehmen|tragen) sie (bitte |umgehend |sofort )*(mich|uns|meine (daten|adresse|e-?mail(-?adresse)?|kontaktdaten)) (bitte )?(aus|von)|loe?schung meiner ([a-z-]+ ){0,2}(daten|adresse|e-?mail-?adresse|kontaktdaten)",
    "(mich|uns) (bitte )?(aus|von) (ihrem|ihrer|dem|der|diesem|dieser) [a-z-]*(verteiler|liste|newsletter) (loe?schen|entfernen|streichen|nehmen|austragen)|meine (daten|adresse|e-?mail-?adresse|kontaktdaten) (bitte )?(aus ([a-z]+ ){1,4})?(zu )?(loe?schen|entfernen)|bitte (abmelden|austragen)|mich (bitte )?(abmelden|austragen)|^(bitte )?nicht mehr (anrufen|schreiben|kontaktieren|mailen)|(lassen sie|lass|lasst) (mich|uns) (bitte )?in ruhe|hoe?r(en sie|t)? auf,? ([a-z]+ ){0,2}zu (schreiben|mailen|kontaktieren|schicken)",
    // French
    `ne (me|nous) (re)?(contactez|ecrivez|envoyez|relancez|sollicitez|derangez|appelez) (plus|jamais)(?! (avant|que))|ne m'(ecrivez|envoyez|appelez) (plus|jamais)(?! (avant|que))|ne (me |nous |m')(re)?(contactez|ecrivez|relancez|derangez) pas${END}|(ne souhait(e|ons)|ne veu(x|t)|ne voulons|merci de|priere de|demande de|veuillez|(vous|te) prie de) (plus|ne plus) (me |nous |m')?(contacter|ecrire|envoyer|solliciter|recevoir|relancer|appeler|etre (contacte|sollicite|derange))(e?s?)`,
    "(arretez|cessez|merci d'arreter|merci de cesser) (de |d')(me |m'|nous )?(ecrire|contacter|envoyer|solliciter|relancer|appeler|harceler)|(retirez|supprimez|enlevez|rayez|desinscrivez|desabonnez|effacez)[- ](moi|nous)( de|$|,| svp| s'il| merci)|laissez[- ](moi|nous) tranquilles?|me (desinscrire|desabonner|retirer de)|(supprim|effac|retir)(ez|er) (toutes )?(mes (donnees|coordonnees)|mon (adresse|e-?mail|nom|contact))",
    // Spanish
    `(no|nunca( mas)?|jamas) (me|nos) (vuelv(a|as|an) a (escribir|contactar|enviar|llamar|molestar|mandar)[a-z]*|(${ES_VERBS})( (mas|nunca|jamas)|( mas)? (correos?|e-?mails?|mensajes|publicidad|newsletters?)( mas)?${END}|${END}))(?! ${BY_PHONE})|deje[ns]? de (escribir|contactar|enviar|llamar|mandar|molestar)[a-z]*|(ya )?no (quiero|deseo|queremos|deseamos) (recibir( mas| nada|( mas)? (correos?|e-?mails?|mensajes|publicidad|newsletters?))|que (me|nos) (${ES_VERBS})( mas|${END}))(?! ${BY_PHONE})`,
    "(elimin|borr|quit|sac|suprim)[a-z]* (mis datos|mi (correo|direccion|contacto|email|nombre)|de (la|su|esta|sus) (lista|base|listas))|(darme|deme|denme|darnos) de baja|deje(n)?(me|nos) en paz",
    // Italian
    `(non|mai piu) (${IT_VERBS})( (piu|mai)(?! ${BY_PHONE})|( piu)? (altre |altri )?(e-?mail|mail|messaggi|pubblicita|newsletter|comunicazioni)( piu)?${END})|non (${IT_BARE})${END}|smett[a-z]+ di (scriver|contattar|mandar|inviar|chiamar)[a-z]*|non (voglio|desidero|vogliamo|desideriamo) (piu (ricevere|essere contattat[oiae])|ricevere (piu|altre|altri|e-?mail|mail|messaggi|pubblicita|newsletter|comunicazioni)|essere (piu |ri)?contattat[oiae]( piu|${END}))`,
    "(cancell|rimuov|elimin|togli)[a-z]* (i miei dati|il mio (indirizzo|contatto|nome|numero)|la mia (mail|email|e-mail))|(mi|ci) (tolga|toglie(te|r)|rimuova|cancelli|elimini) (da(l|lla|lle|gli|i)?|subito|per favore)(?![a-z])|(cancellatemi|rimuovetemi|cancellami|rimuovimi|cancellarmi|rimuovermi|toglietemi|toglimi|disiscrivermi|disiscrivetemi|disiscrivimi)|basta (con (le |queste )?)?(e-?mail|mail|messaggi)|lasciate(mi|ci) in pace",
    // Dutch
    "(mail|schrijf|contacteer|benader|bel|stuur|stuurt|mailt|benadert) (u |je )?(mij|me|ons) (alstublieft |aub |svp )?(niet meer|nooit meer|geen ([a-z-]+ )?meer)(?! dan)|(mij|me|ons|gelieve|wil|willen|wens|wensen) ([a-z]+ ){0,4}niet (meer|langer) (te )?(mailen|benaderen|benaderd|contacteren|schrijven|bellen|gebeld|gemaild)|(wil|willen|wens|wensen|graag|gelieve|stuur) ([a-z]+ ){0,4}geen ([a-z-]+ ){0,2}(e-?mails?|mails?|berichten|contact|reclame) ([a-z]+ ){0,2}meer|^geen (verdere )?(e-?mails?|mails?|berichten|contact)( meer)?( aub| svp| alstublieft)?$|neemt? ([a-z]+ ){0,2}(geen|nooit) ([a-z]+ )?contact (meer|weer)|geen contact meer ([a-z]+ ){0,3}op(nemen| te nemen)|stop met (mailen|bellen|schrijven)",
    "schrijf (mij|me|ons) ([a-z]+ ){0,3}uit|meld (mij|me|ons) ([a-z]+ ){0,3}af|haal (mij|me|ons) ([a-z]+ )?(van|uit) (de|uw|jullie|je|deze|het) [a-z-]*(lijst|bestand)|(verwijder|schrap|wis) ([a-z]+ )?(mij|me|ons|mijn (gegevens|adres|e-?mail(adres)?|naam))|mijn (gegevens|adres|e-?mail(adres)?) ([a-z]+ ){0,3}te (verwijderen|wissen)|(mij|me) (graag )?(uitschrijven|afmelden)|laat (mij|me|ons) met rust",
    // Portuguese
    `(nao|nunca mais) (me|nos) (volt(e|em|es) a (escrever|contact?ar|enviar|mandar|ligar)|(${PT_VERBS})( (mais|nunca)|( mais)? (e-?mails?|mensagens|publicidade|newsletters?)( mais)?${END}|${END}))(?! ${BY_PHONE})|nunca mais (me|nos) (${PT_VERBS})|(ja )?nao (quero|desejo|pretendo|queremos) (mais (receber|ser contact?ad[oa])|receber (mais|(e-?mails?|mensagens|publicidade|newsletters?))|ser contact?ad[oa]( mais|${END}))(?! ${BY_PHONE})|nao volt(e|em|es) a (escrever|contact?ar|enviar|mandar|ligar)-(me|nos)(?! ${BY_PHONE})|par(e|em) de (me |nos )?(escrever|contact?ar|enviar|mandar|ligar|incomodar)|deix(e|em) de (me |nos )?(escrever|contact?ar|enviar|mandar|ligar)`,
    "(remov|elimin|apag|retir|exclu)[a-z]* (os meus dados|meus dados|o meu (e-?mail|contact?o|nome)|meu (e-?mail|contat?o|nome))|(remova|remover|retire|retirar|tire|descadastre|descadastrar)m?-(me|nos)|me (remov|retir|descadastr)(a|e|am|em)|deixem?-(me|nos) em paz",
  )],
  ["not_interested", any(
    "kein(e|en|erlei)? (interesse|bedarf|verwendung)|nicht( (mehr|wirklich|besonders|weiter|daran))? interessiert|interessiert (mich|uns) nicht|nein,? (vielen )?danke|(habe|haben) (wir |ich )?(bereits|schon) (eine?n? )?(gute |andere |anderen )?(loe?sung|anbieter|partner|lieferanten|dienstleister)",
    "pas (du tout |vraiment )?interesse(e|s|es)?|n'(avons|ai) pas besoin|pas d'interet|non,? merci|sans interet|(avons|ai) deja (une solution|un (prestataire|fournisseur|outil|partenaire))|pas donner suite",
    "no (me|nos) interesa|no (estoy|estamos) interesad[oa]s?|no,? (muchas )?gracias|no (tenemos|tengo|hay) interes|no (lo |la )?necesit(o|amos)(?! mas)|ya (tenemos|contamos con) (una solucion|un proveedor|proveedor)",
    "non (sono|siamo) interessat[oiae]|non (mi|ci) interessa|no,? grazie|nessun interesse|non (abbiamo|ho) (bisogno|interesse)|abbiamo gia (una soluzione|un fornitore|un partner)",
    "geen (interesse|belangstelling|behoefte)|niet geinteresseerd|nee,? (dank|bedankt)|hebben (al|reeds) een (oplossing|leverancier|partner)",
    "nao (estou|estamos) interessad[oa]s?|nao (me|nos) interessa|nao,? (muito )?obrigad[oa]|nao (temos|tenho|ha) interesse|nao precis(o|amos)(?! de mais)|ja temos (uma solucao|um fornecedor|um parceiro)",
  )],
  ["not_now", any(
    "(jetzt|derzeit|aktuell|momentan|im moment|zur ?zeit|gerade|vorerst) (leider |eher |noch )?nicht(?=$|,| (relevant|geplant|moe?glich|interessant|passend|noe?tig|notwendig|erforderlich|aktuell|der richtige))|nicht (jetzt|im moment|aktuell|derzeit|zum jetzigen zeitpunkt)$|nicht der richtige (zeitpunkt|moment)|keine prioritae?t|(noch )?zu frue?h|(melden|meldet) (sie |euch )?(sich )?(bitte |gerne )*(bei (mir|uns) )?([a-z0-9]+ ){0,4}(wieder|spae?ter|noch ?mal|noch einmal|erneut)|(kommen|versuchen) sie ([a-z]+ ){0,5}(spae?ter|noch ?mal|noch einmal|erneut|wieder)",
    "pas (pour le moment|pour l'instant|maintenant|en ce moment|actuellement|cette annee|une priorite|le bon moment)|(revenez|reessayez|recontactez|relancez|rappelez)[- ]([a-z']+ ){0,4}plus tard|trop tot|une autre fois",
    "(ahora( mismo)?|de momento|por el momento|por ahora) no(?=$|,| (es|nos interesa))|no (ahora|por ahora|por el momento|de momento)$|no es (el|un buen|buen) momento|no es (una )?prioridad|(hablamos|hablemos|contact[a-z]*|escrib[a-z]*|llam[a-z]*|quizas?|tal vez|mejor) ([a-z]+ ){0,4}mas adelante|^mas adelante|demasiado pronto",
    "(ora|adesso|al momento|per ora|per il momento) no(?=$|,)|non (ora|adesso|al momento|per ora)$|non e (il momento( giusto)?|una priorita)|(sentiamoci|risentiamoci|ricontatt[a-z]*|riscriv[a-z]*|magari|forse|semmai) ([a-z]+ ){0,4}piu avanti|^piu avanti|troppo presto",
    "(nu|momenteel|op dit moment|voorlopig) (even |nog )?niet(?=$|,| (aan de orde|relevant|nodig|mogelijk|gepland|interessant))|niet (nu|op dit moment|aan de orde)|geen prioriteit|te vroeg|later (nog ?eens|nog een keer|weer)",
    "(agora|de momento|por agora|por enquanto|neste momento) nao(?=$|,| (e|nos interessa))|nao (agora|por agora|por enquanto|neste momento|de momento)$|nao e (uma )?prioridade|nao e (o|um) (bom )?momento|(fal[a-z]*|contact?[a-z]*|escrev[a-z]*|lig[a-z]*|talvez) ([a-z]+ ){0,4}mais (para a frente|adiante|tarde)|demasiado cedo|muito cedo",
  )],
  ["interested", any(
    "(bin|sind|wae?re|wae?ren) ([a-z]+ ){0,2}interessiert|(habe|haben|hae?tten?|besteht) ([a-z]+ ){0,3}interesse|klingt ([a-z]+ )?(gut|interessant|spannend|super|toll)|hoe?rt sich ([a-z]+ )?(gut|interessant|spannend) an|(lassen sie uns|gerne?) ([a-z0-9]+ ){0,5}(telefonieren|sprechen|treffen|austauschen|kennenlernen|termin)|(schicken|senden) sie (mir|uns) ([a-z]+ ){0,3}(mehr|infos?|informationen|unterlagen|details|angebot)|wann (passt|hae?tten sie|haben sie|koe?nnen wir|wae?re)",
    "(suis|sommes|serais|serions) ([a-z]+ ){0,2}interesse(e|s|es)?|(ca|cela) (m'|nous )interesse|(ca|cela) (a l'air|semble|parait) ([a-z]+ )?(interessant|bien|super)|volontiers|avec plaisir|(fixons|planifions|prenons|convenons d'?) ?(un )?(rendez-vous|rdv|appel)|envoyez[- ](moi|nous) ([a-z']+ ){0,3}(plus|infos|informations|details|documentation)|(en savoir|dites[- ]m'en|dites[- ]nous en) plus",
    "(estoy|estamos|estaria|estariamos) ([a-z]+ ){0,2}interesad[oa]s?|(me|nos) interesa(ria)?|(suena|parece|pinta) ([a-z]+ )?(bien|interesante|genial)|(agendemos|agendar|concertemos|fijemos) ([a-z]+ ){0,2}(llamada|reunion|cita)|(envie|envia|mande|manda)(me|nme|nos|nnos) ([a-z]+ ){0,3}(mas|info|informacion|detalles)|cuando (podemos|podriamos|le viene|te viene)",
    "(sono|siamo|sarei|saremmo) ([a-z]+ ){0,2}interessat[oiae]|(mi|ci) interess(a|erebbe)|(sembra|suona) ([a-z]+ )?(bene|interessante|ottimo)|sentiamoci|parliamone|fissiamo|volentieri|con piacere|(mi|ci) (mandi|invii|mandate|inviate) ([a-z]+ ){0,3}(maggiori|piu|altre|info|informazioni|dettagli)|(inviatemi|mandatemi|inviateci|mandateci) ([a-z]+ ){0,3}(maggiori|piu|altre|info|informazioni|dettagli)|quando (possiamo|potremmo)",
    "(ben|zijn) ([a-z]+ ){0,3}geinteresseerd|(heb|hebben) ([a-z]+ ){0,3}(interesse|belangstelling)|klinkt ([a-z]+ )?(goed|interessant|leuk)|(laten we|graag) ([a-z0-9]+ ){0,5}(bellen|afspreken|praten|afspraak|kennismaken|informatie)|(stuur|mail) (mij|me|ons) ([a-z]+ ){0,3}(meer|info|informatie)|wanneer (kunnen we|schikt|past|heeft u|heb je)",
    "(estou|estamos|estaria|estariamos) ([a-z]+ ){0,2}interessad[oa]s?|(me|nos) interessa|interessa-(me|nos)|(tenho|temos) interesse|(parece|soa) ([a-z-]+ )?(bem|bom|interessante|otimo)|(vamos|podemos) ([a-z]+ )?(falar|conversar|marcar|agendar)|(envie|enviem|mande)-(me|nos) ([a-z]+ ){0,3}(mais|informac[a-z]+|detalhes)|quando (podemos|poderiamos)",
  )],
];

/** A "no" for now, not for good: "derzeit kein Bedarf". */
export const FOR_NOW = any(
  "derzeit|aktuell|momentan|im moment|zur ?zeit|gerade|vorerst|dieses jahr|dieses quartal", "pour le moment|pour l'instant|actuellement|en ce moment|cette annee|ce trimestre", "por el momento|por ahora|ahora( mismo)?|actualmente|de momento|este ano|este trimestre",
  "al momento|per ora|per il momento|attualmente|adesso|quest'anno|questo trimestre", "op dit moment|momenteel|voorlopig|dit jaar|dit kwartaal", "por (agora|enquanto)|neste momento|atualmente",
);
/** Around today: "ne me contactez plus cette semaine". */
export const THIS_TIME = any("heute|(diese|die) woche|diesen monat", "aujourd'hui|cette semaine|ce mois(-ci)?", "hoy|esta semana|este mes", "oggi|questa settimana|questo mese", "vandaag|deze (week|maand)", "hoje|(esta|nesta) semana|(este|neste) mes");
/** To be taken off a list or deleted, which no day named with it puts off: "löschen Sie meine Daten bis 5. Januar". */
export const DELETES = /loe?sch|entfern|streich|verteiler|abmeld|austrag|supprim|effac|retir|desabonn|desinscri|liste?(?![a-z])|lista|elimin|borr|darme de baja|cancell|rimuov|disiscri|verwijder|uitschrijv|lijst|remov|apag|descadastr/;
/** Asking to be reached again. With a time in the same sentence that isn't a day, it is a "not now". */
export const REACH_AGAIN = any(
  "(melden|kontaktieren|schreiben|rufen|fragen|kommen|versuchen) sie|meldet euch|melde dich|sprechen wir", "(re)?(contactez|appelez|ecrivez|relancez|venez|essayez)([- ](moi|nous|vers))?|reparl[a-z]+", "(escrib|contact|llam|vuelv|intent)(a|e|an|en)(me|nos)?|hablamos",
  "(ricontatt|risenti|riscriv|richiam|scriv|contatt)[a-z]*|risentiamo", "(neem|mail|bel|schrijf|benader|probeer)|spreken we", "(contact?|escrev|volt|lig)(e|a|em|am|ue|uem)(-(me|nos))?|falamos",
);
/** By language, a sentence that only supposes: "Falls Sie mir nicht mehr schreiben wollen, …". "Wenn möglich" supposes nothing. */
export const SUPPOSES: Record<Known, RegExp> = {
  en: /\b(if|unless)\b(?! possible)/, de: /\b(wenn|falls|sofern)\b(?! (es )?(irgend )?moe?glich)/, fr: /\b(si(?!,)|au cas ou)\b(?! possible)/, es: /\b(si(?= [a-z])|en caso de)\b(?! es posible)/,
  it: /\b(se|qualora)\b(?! possibile)/, nl: /\b(als(?! (reactie|antwoord|klant|bedrijf|organisatie))|indien|mocht)\b(?! (dat |het )?(kan|mogelijk))/, pt: /\b(se(?! faz favor)|caso)\b(?! possivel)/,
};
/** The small print under a company's emails, which tells its own readers what to click. */
export const SMALL_PRINT = /(?<![a-z])(klick|cliquez|clic|clicc|klik|clique|click)/;
/** A "no" anywhere in a sentence leaves what else it says open, but for "kein Problem". */
export const NEGATES = /(?<![a-z])(nicht|kein[a-z]*|nie|pas|jamais|no|nunca|jamas|non|niet|geen|nooit|nao|not|don't|weder)(?![a-z]| (problem|probleem|de probleme|de souci|hay problema|problema|ha problema))/;
/** A first line that only greets. */
export const GREETING = /^(hallo|hi|hello|hey|dear|guten (tag|morgen|abend)|sehr geehrte[rs]?|liebe[rs]?|bonjour|bonsoir|hola|buen[oa]s (dias|tardes)|estimad[oa]s?|buongiorno|ciao|salve|gentile|goede(morgen|middag|n?dag)|beste|geachte|ola|bom dia|boa tarde|car[oa]|good (morning|afternoon))(?![a-z])[^.!?]{0,40}[,.!]?$/;
/** A first line that only says stop. */
export const ONLY_STOP = /^\W*((bitte|please|por favor|per favore|alstublieft|aub|svp|s'il vous plait|merci de) )?(stop+(p|pen|pt)?|arretez?|baja|pare|basta|abmelden|austragen|abbestellen|desinscription|desinscrire|desabonner|desabonnement|uitschrijven|afmelden|unsubscribe)(,? (bitte|please|por favor|per favore|alstublieft|aub|svp|s'il vous plait))?\W*$/;

type Other = Exclude<Known, "en">;
/** Month names as each language writes them, January first; the short form is only read next to a day. */
const MONTHS: Record<Other, [names: string, short: string]> = {
  de: ["januar|jaenner|janner februar|feber marz|maerz april mai juni juli august september oktober november dezember", "jan feb mrz|mar apr mai jun jul aug sept|sep okt nov dez"],
  fr: ["janvier fevrier mars avril mai juin juillet aout septembre octobre novembre decembre", "janv|jan fevr|fev mars avr mai juin juil aout sept|sep oct nov dec"],
  es: ["enero febrero marzo abril mayo junio julio agosto septiembre|setiembre octubre noviembre diciembre", "ene feb mar abr may jun jul ago sept|sep|set oct nov dic"],
  it: ["gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre", "gen feb mar apr mag giu lug ago sett|set ott nov dic"],
  nl: ["januari februari maart april mei juni juli augustus september oktober november december", "jan feb mrt apr mei jun jul aug sept|sep okt nov dec"],
  pt: ["janeiro fevereiro marco abril maio junho julho agosto setembro outubro novembro dezembro", "jan fev mar abr mai jun jul ago set out nov dez"],
};
const ENGLISH = "january february march april may june july august september october november december".split(" ");
/** A stop until some day or month: "ne plus me contacter avant le 20 janvier". "Vor drei Wochen" limits nothing. */
export const STOP_UNTIL = new RegExp(`(?<![a-z])(before|until|avant|jusqu'[a-z]+|bis|vor|hasta|antes|prima|fino|voor|tot|ate)( [a-z']+){0,2} (d'|dell')?(\\d{1,2}(?!\\d)(?! (tag|woche|monat|jahr|jour|semaine|mois|an|dia|semana|mes|ano|giorn|settiman|dag|week|weken|maand|jaar))|(${[...ENGLISH, ...Object.values(MONTHS).flatMap(([names]) => names.split(/[ |]/))].join("|")})(?![a-z]))`);

/**
 * How each language says when. `units` are a day, a week, a month, a quarter and a year; `numbers` the words for 1 to
 * 6, 9 and 12, then "a few". `next` stands before a unit and `coming` after it. The rest is what stands before a month.
 */
type Times = { numbers: string; units: string; into: string; next: string; coming: string; newYear: string; quarters: string; in: string; early: string; mid: string; late: string; after: string; until: string; notUntil: string };
const TIMES: Record<Other, Times> = {
  de: {
    numbers: "eine?[mnr]?,zwei,drei,vier,fue?nf,sechs,neun,zwoe?lf,(ein paar|einigen|wenigen)", units: "tag(e|en)?,wochen?,monat(e|en|s)?,quartal(e|en|s)?,jahr(e|en|s)?",
    into: "in|nach", next: "(im |das |in der |die |den )?(nae?chst|kommend)e[nsrm]?", coming: "", newYear: "(im|ins) neuen? jahr|nach (neujahr|dem jahreswechsel|den feiertagen)", quarters: "ersten zweiten dritten vierten",
    in: "ab|im|gegen", early: "(zu )?beginn( des)?|anfang", mid: "mitte", late: "ende", after: "nach( dem)?", until: "bis( zum)?", notUntil: "nicht vor|(erst|frue?hestens)( wieder)?( im| ab)?",
  },
  fr: {
    numbers: "une?,deux,trois,quatre,cinq,six,neuf,douze,quelques", units: "jours?,semaines?,mois,trimestres?,(ans?|annees?)",
    into: "dans|d'ici|apres", next: "", coming: "prochaine?", newYear: "(en|au) debut d'annee|apres (les fetes|le nouvel an)|a la nouvelle annee", quarters: "premier (deuxieme|second) troisieme quatrieme",
    in: "en|au mois de|a partir de|des|vers|courant", early: "(au |en )?debut( de)?", mid: "(a la )?mi-?", late: "(a la )?fin( de)?", after: "apres", until: "jusqu'(en|a)", notUntil: "pas avant",
  },
  es: {
    numbers: "una?,dos,tres,cuatro,cinco,seis,nueve,doce,un[oa]s( pocos| pocas)?", units: "dias?,semanas?,mes(es)?,trimestres?,anos?",
    into: "en|dentro de|tras|despues de", next: "(la |el )?proxim[oa]", coming: "que viene|proxim[oa]", newYear: "despues de (ano nuevo|las fiestas|reyes)|(en|con) el (nuevo ano|ano nuevo)", quarters: "primer segundo tercer cuarto",
    in: "en|a partir de|desde|para|hacia", early: "(a )?(principios|comienzos|inicios) de", mid: "(a )?mediados de", late: "(a )?(finales|fines) de", after: "despues de", until: "hasta", notUntil: "no antes de",
  },
  it: {
    numbers: "un[ao']?,due,tre,quattro,cinque,sei,nove,dodici,qualche", units: "giorn[oi],settiman[ae],mes[ei],trimestr[ei],ann[oi]",
    into: "tra|fra|dopo", next: "(la |il |l')?prossim[oa]", coming: "prossim[oa]", newYear: "(nel|con il) (nuovo anno|anno nuovo)|dopo (capodanno|le feste|l'epifania)", quarters: "primo secondo terzo quarto",
    in: "a|in|da|per|verso", early: "(a )?inizio( di)?", mid: "(a )?meta( di)?", late: "(a )?fine( di)?", after: "dopo", until: "fino a", notUntil: "non prima di",
  },
  nl: {
    numbers: "een,twee,drie,vier,vijf,zes,negen,twaalf,(een paar|enkele)", units: "dag(en)?,we(ek|ken),maand(en)?,kwarta(al|len),jaar",
    into: "over|na|binnen", next: "(de |het )?(volgende?|komende?)", coming: "", newYear: "in het nieuwe jaar|na (nieuwjaar|de feestdagen|de jaarwisseling)", quarters: "eerste tweede derde vierde",
    in: "in|vanaf|rond|per", early: "begin", mid: "half|medio|midden", late: "einde?", after: "na", until: "tot", notUntil: "niet voor|pas( weer)? in",
  },
  pt: {
    numbers: "uma?,(dois|duas),tres,quatro,cinco,seis,nove,doze,algu(ns|mas)", units: "dias?,semanas?,mes(es)?,trimestres?,anos?",
    into: "em|daqui a|dentro de|apos|depois de", next: "(na |no |a |o )?proxim[oa]", coming: "que vem|proxim[oa]", newYear: "(no|com o) (novo ano|ano novo)|(depois d[oa]s?|apos [oa]s?) (ano novo|festas)", quarters: "primeiro segundo terceiro quarto",
    in: "em|a partir de|para", early: "(no )?(inicio|comeco) de", mid: "(em )?meados de", late: "(no )?(fim|finais|final) de", after: "depois de|apos", until: "ate", notUntil: "nao antes de",
  },
};
const COUNT = [1, 2, 3, 4, 5, 6, 9, 12, 3], UNIT = ["day", "week", "month", "quarter", "year"];
const built = new Map<Other, [RegExp, string][]>();

function rewritesOf(language: Other): [RegExp, string][] {
  const known = built.get(language);
  if (known) return known;
  const t = TIMES[language], out: [RegExp, string][] = [];
  const quiet = (source: string) => source.replace(/\((?!\?)/g, "(?:");
  const add = (source: string, to: string) => out.push([new RegExp(`(?<![a-z\\d])${source}(?![a-z\\d])`, "g"), to]);
  add(`(?:${quiet(t.newYear)})`, "in the new year");
  const [names, short] = MONTHS[language].map((l) => l.split(" "));
  ENGLISH.forEach((month, i) => {
    add(`(\\d{1,2})(?:\\.|er|[eoaºª°])?\\s*(?:d[ei]\\s+)?(?:${names[i]}|${short[i]})\\.?(?:,?\\s+(?:del?\\s+)?(20\\d\\d))?`, `$1 ${month} $2`);
    // "Nicht vor März" before "vor", "Anfang März" before "im".
    for (const [before, to] of [[t.notUntil, "not until"], [t.early, "early"], [t.mid, "mid"], [t.late, "late"], [t.after, "after"], [t.until, "until"], [t.in, "in"]])
      add(`(?:${quiet(before)})\\s?(?:${names[i]})(?:\\s+(?:del?\\s+)?(20\\d\\d))?`, `${to} ${month} $1`);
  });
  const numbers = [...t.numbers.split(",").map((n, i) => [`(?:${quiet(n)})`, String(COUNT[i])]), ["(\\d{1,2})", "$1"]];
  t.units.split(",").map(quiet).forEach((unit, i) => {
    for (const [n, value] of numbers) add(`(?:${t.into})(?: (?:circa|etwa|environ|unos|ongeveer|cerca de|ca\\.?))? ${n} (?:${unit})`, `in ${value} ${UNIT[i]}s`);
    if (t.next) add(`(?:${quiet(t.next)}) (?:${unit})`, `next ${UNIT[i]}`);
    if (t.coming) add(`(?:(?:la|le|el|il|a|o|l') ?)?(?:${unit}) (?:${quiet(t.coming)})`, `next ${UNIT[i]}`);
  });
  const quarter = quiet(t.units.split(",")[3]);
  t.quarters.split(" ").forEach((q, i) => add(`(?:${quiet(q)}|${i + 1}(?:\\.|er|eme|[eoaºª°])?) (?:${quarter})`, `q${i + 1}`));
  if (language !== "de" && language !== "nl") add("t([1-4])", "q$1");
  built.set(language, out);
  return out;
}

/** The dates and times of a folded text in English's words for them: "im marz" is "in march", "dans trois mois" is "in 3 months". */
export function inEnglishTimes(folded: string, language: Known): string {
  const line = folded.replace(/\s+/g, " ");
  return language === "en" ? line : rewritesOf(language).reduce((text, [from, to]) => text.replace(from, to), line);
}
export const OTHER_LANGUAGES = Object.keys(TIMES) as Other[];
