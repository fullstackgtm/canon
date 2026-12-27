// GENERATED from engine/src/freeEmailDomains.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
/**
 * The mail providers people have a personal address at. An address there says nothing about where someone works, so no
 * company is made from it and nobody there is taken for a colleague. This is the only such list: the app, the browser,
 * the engine and the record service (through scripts/sync-object-core.ts, so it imports nothing) all read it.
 *
 * Whole domains, never a pattern: live.example or orange.example may be anyone's company, and a provider's own staff
 * mostly write from another domain (orange.com, comcast.com), which is left out. Lists that stay apart answer
 * something else: whose mail servers an address uses (convex/lib/email/ownMailbox.ts), and pages that are no company's
 * own site (convex/lib/objects/sharedSites.ts, extensions/canoncrm/resolve.ts).
 */
const domains = (list: string) => list.trim().split(/\s+/);
const endings = (name: string, list: string) => domains(list).map((ending) => `${name}.${ending}`);

/** Addresses only ever given out as mailboxes. Nobody means one of these as their company's website. */
export const MAILBOX_ONLY_DOMAINS: ReadonlySet<string> = new Set([
  ...domains("gmail.com googlemail.com icloud.com me.com mac.com msn.com passport.com windowslive.com proton.me protonmail.com protonmail.ch pm.me ymail.com rocketmail.com myyahoo.com aim.com"),
  ...endings("hotmail", "com at be bg ca ch cl co cz de dk es fi fr gr hu ie it jp lt lv my nl no ph pt ro rs ru se sg sk co.id co.il co.in co.jp co.kr co.nz co.th co.uk co.za com.ar com.au com.br com.hk com.mx com.my com.tr com.tw com.vn"),
  ...endings("outlook", "com at be bg ca ch cl cz de dk es fr hu ie in it jp kr lv my nl ph pt ro sa se sg sk co.id co.il co.nz co.th co.uk com.ar com.au com.br com.gr com.hr com.pe com.tr com.vn"),
  ...endings("live", "com at be ca ch cl cn de dk fi fr hk ie in it jp nl no ph pt ru se co.kr co.uk co.za com.ar com.au com.co com.mx com.my com.pe com.ph com.pk com.pt com.sg"),
  ...endings("yahoo", "com at be bg ca ch cl cn cz de dk ee es fi fr gr hr hu ie in it lt lv nl no pl pt ro rs se si sk co.hu co.id co.il co.in co.jp co.kr co.nz co.th co.uk co.za com.ar com.au com.br com.cn com.co com.hk com.hr com.mx com.my com.pe com.ph com.pk com.sg com.tr com.tw com.ua com.ve com.vn"),
  ...endings("aol", "com at be co.uk com.ar com.au com.br com.mx de dk es fi fr it jp nl pl se"),
]);

/** Every personal mail domain: the ones above, and providers who also run a company's site at theirs. */
export const FREE_EMAIL_DOMAINS: Set<string> = new Set([
  ...MAILBOX_ONLY_DOMAINS,
  // Mail services anyone can sign up to.
  ...endings("gmx", "com net org de at ch li eu biz info us fr es co.uk"),
  ...endings("zoho", "com eu in com.au com.cn jp"), ...endings("zohomail", "com eu in com.au jp"),
  ...domains(`
    mail.com email.com usa.com post.com myself.com consultant.com engineer.com techie.com iname.com europe.com inbox.com
    fastmail.com fastmail.fm fastmail.net fastmail.co.uk fastmail.de fastmail.fr fastmail.jp fastmail.to fastmail.us sent.com messagingengine.com
    hey.com tuta.com tuta.io tutamail.com tutanota.com tutanota.de keemail.me hushmail.com hush.com runbox.com startmail.com mailfence.com
    posteo.de posteo.net posteo.eu mailbox.org disroot.org riseup.net duck.com mozmail.com privaterelay.appleid.com
    lycos.com excite.com netscape.net compuserve.com rediffmail.com rediff.com sify.com
  `),
  // Germany, Austria, Switzerland.
  ...domains(`
    web.de t-online.de freenet.de arcor.de online.de email.de mail.de vodafonemail.de kabelmail.de unitybox.de unity-mail.de netcologne.de ewetel.net
    aon.at chello.at a1.net inode.at utanet.at bluewin.ch hispeed.ch sunrise.ch swissonline.ch
  `),
  // France, Belgium, the Netherlands, Luxembourg.
  ...domains(`
    orange.fr wanadoo.fr free.fr laposte.net sfr.fr neuf.fr bbox.fr numericable.fr aliceadsl.fr club-internet.fr cegetel.net voila.fr noos.fr 9online.fr
    skynet.be telenet.be proximus.be scarlet.be pandora.be belgacom.net pt.lu
    ziggo.nl kpnmail.nl kpnplanet.nl planet.nl home.nl hetnet.nl xs4all.nl casema.nl quicknet.nl upcmail.nl chello.nl telfort.nl zonnet.nl tele2.nl zeelandnet.nl
  `),
  // Italy, Spain, Portugal, Greece.
  ...domains(`
    libero.it virgilio.it alice.it tim.it tin.it tiscali.it inwind.it iol.it blu.it giallo.it fastwebnet.it email.it
    telefonica.net terra.es ono.com wanadoo.es orange.es movistar.es sapo.pt netcabo.pt clix.pt iol.pt mail.telepac.pt otenet.gr forthnet.gr hol.gr in.gr
  `),
  // Britain and Ireland.
  ...domains(`
    btinternet.com btopenworld.com talk21.com sky.com virginmedia.com virgin.net ntlworld.com blueyonder.co.uk talktalk.net tiscali.co.uk
    plus.net freeserve.co.uk lineone.net tesco.net o2.co.uk mail.co.uk eircom.net iol.ie
  `),
  // The Nordic and Baltic countries.
  ...domains(`
    telia.com comhem.se bredband.net spray.se tele2.se bahnhof.se online.no getmail.no broadpark.no mail.dk jubii.dk youmail.dk stofanet.dk
    luukku.com suomi24.fi elisanet.fi kolumbus.fi pp.inet.fi simnet.is inbox.lv inbox.lt mail.ee hot.ee
  `),
  // Central and eastern Europe, Turkey.
  ...domains(`
    wp.pl o2.pl onet.pl onet.eu op.pl vp.pl interia.pl interia.eu poczta.onet.pl poczta.fm gazeta.pl tlen.pl
    seznam.cz email.cz post.cz centrum.cz atlas.cz volny.cz azet.sk centrum.sk zoznam.sk post.sk
    freemail.hu citromail.hu t-online.hu abv.bg mail.bg dir.bg net.hr siol.net mynet.com
    mail.ru bk.ru inbox.ru list.ru internet.ru rambler.ru ya.ru yandex.ru yandex.com yandex.by yandex.kz yandex.ua ukr.net i.ua meta.ua bigmir.net tut.by
  `),
  // The United States and Canada.
  ...domains(`
    comcast.net verizon.net att.net sbcglobal.net bellsouth.net ameritech.net pacbell.net swbell.net prodigy.net cox.net charter.net spectrum.net
    rr.com roadrunner.com twc.com optonline.net optimum.net earthlink.net mindspring.com juno.com netzero.net netzero.com peoplepc.com
    frontier.com frontiernet.net windstream.net centurylink.net embarqmail.com q.com suddenlink.net mediacombb.net cableone.net wowway.com rcn.com tds.net hughes.net
    rogers.com shaw.ca sympatico.ca bell.net telus.net videotron.ca cogeco.ca eastlink.ca sasktel.net mts.net
  `),
  // Latin America, Africa and the Middle East.
  ...domains(`
    uol.com.br bol.com.br terra.com.br ig.com.br globo.com globomail.com r7.com oi.com.br prodigy.net.mx fibertel.com.ar arnet.com.ar speedy.com.ar vtr.net
    mweb.co.za telkomsa.net webmail.co.za vodamail.co.za walla.com walla.co.il netvision.net.il bezeqint.net maktoob.com emirates.net.ae
  `),
  // Asia and the Pacific.
  ...domains(`
    qq.com foxmail.com 163.com 126.com yeah.net sina.com sina.cn sohu.com 139.com 189.cn aliyun.com 21cn.com tom.com
    naver.com hanmail.net daum.net kakao.com nate.com docomo.ne.jp ezweb.ne.jp au.com softbank.ne.jp i.softbank.jp nifty.com biglobe.ne.jp ocn.ne.jp ybb.ne.jp excite.co.jp
    hinet.net pchome.com.tw netvigator.com singnet.com.sg
    bigpond.com bigpond.net.au optusnet.com.au iinet.net.au internode.on.net tpg.com.au dodo.com.au westnet.com.au ozemail.com.au xtra.co.nz slingshot.co.nz orcon.net.nz
  `),
]);
