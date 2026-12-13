# DAJA — mapa infrastrukture i veza

## DAJA Pomoć, 13.12.2026.

Ručna optimizacija specifikacija satova koristi potpisani `GET /api/v1/pomoc/watch-specifications` na istom API-ju. Čita raspored, pravila izbora, ponuđene odgovore i broj varijanti po odgovoru iz DajaShop urednika. DAJA Pomoć čuva lokalni snimak i menja ga samo na zahtev administratora.

Lokalni dashboard sluša na `127.0.0.1:4382`. TV galerija se otvara bez prijave. Poseban lokalni nalog `admin` otključava katalog i Excel izvoz. Lozinka i privatni ključ uređaja zaštićeni su Windows DPAPI-jem. Lokalni servis čita `GET https://api.dajashop.rs/api/v1/pomoc/catalog` potpisivanjem konkretne stranice kratkotrajnim Ed25519 potpisom. Čitač u backendu izvršava SELECT upite za DAJA katalog. Javni ključ se može zameniti preko `DAJA_POMOC_READ_PUBLIC_KEY`, a vrednost `disabled` isključuje pristup. Radne slike, nacrti i tabele čuvaju se na računaru.

Privremeni online pristup u projektu `daja-pomoc` pokreće `Pokreni online.cmd`, a gasi `Zaustavi online.cmd`. Cloudflare Quick Tunnel vodi do zasebnog procesa na dinamičkom portu adrese `127.0.0.1`. Koristi istu bazu, a preko HTTPS-a traži prijavu lokalnog admina i za galeriju i specifikacije. Aktivacija ostaje samo na računaru. Nova sesija tunela dobija novu adresu na `trycloudflare.com`. Link je u lokalnom `data/online-link.txt`. DNS prodavnice se ne menja.

## AWS potvrde o mejlovima, 03.12.2026.

SNS tema `dajashop-email-feedback` u regionu `eu-north-1` koristi potpisani HTTPS prijem na `/api/v1/email/ses-feedback`. Šablon pretplate i reda za neuspele isporuke je `daja-platform/infra/ses-feedback-webhook.json`. Worker čita postojeći SQS red do potvrđene obrade prve webhook poruke i pražnjenja reda. Stanje prelaza čuva tabela `ses_feedback_webhooks`.

## Dopuna: pravni tekstovi, 24.11.2026.

- Izvor opštih pravnih tekstova je `daja-platform/apps/api/src/legal-policy-content.ts`,
  sa usklađenom web kopijom i sr/en prevodom u `dajashopweb`. Verzija je
  `2026-11-23-privacy-storage-v1`: `/privacy`, `/cookies`, `/terms`, `/withdrawal`.
  Posebno WhatsApp obaveštenje koristi isti kontakt `info@dajashop.rs`.
- Implementirani rokovi i preostale poslovne/ugovorne obaveze opisani su u
  `daja-platform/docs/LEGAL_COMPLIANCE.md`. Tekst nije potvrda potpune pravne
  usklađenosti. Ovom dopunom nije menjana cloud topologija niti proveren deploy.

## Dopuna: Stilius preko DAJA Studio, 18.11.2026.

- Red za Stilius (`qandq`) je u Render API-ju. Na Windows računarima
  DAJA Studio otvara stranice artikala u instaliranom Edge-u ili Chrome-u
  i šalje redovnu cenu u EUR i potvrđeno stanje kroz namenski worker API.
- Oba računara mogu da preuzimaju poslove iz istog reda. Server dodeljuje
  po jednu proveru i posle prekida omogućava da je preuzme drugi računar.
  Automatska pauza se ukida kada Studio potvrdi pristup i podatke živog artikla.

## Dopuna: produkcijsko slanje mejlova, 16.11.2026.

- SES u `eu-north-1` ima produkcijsku kvotu 50.000 primalaca u 24 sata i 14 slanja u sekundi.
- SNS odredište `dajashop-feedback` u konfiguraciji `my-first-configuration-set` objavljuje i `SEND`, uz postojeće `DELIVERY`, `DELIVERY_DELAY`, `BOUNCE`, `COMPLAINT`, `REJECT` i `RENDERING_FAILURE`.
- `daja-platform-api` ima podešenu vezu sa funkcijom `sendDajaEmail` u Firebase projektu `dajashop-sms`. Funkcija koristi iCloud SMTP. Backend preko SES oznake `daja_delivery_id` povezuje događaje sa redom i posle SES timeouta čeka 60 sekundi na potvrdu pre prelaska na iCloud. Produkcijska dostava preko rezerve nije isprobana.

## Dopuna: ravni folderi novih slika, 06.11.2026.

- Novi upload i uvoz slike preko linka sa slug/index metapodacima koriste
  slug/slug-slika-N/ bez dodatnih source, media-ID ili revision podfoldera.
- Original je privremeni fajl u istom folderu. Posle nocne obrade i ciscenja
  ostaje pet fajlova: pocetni veliki AVIF, njegova kopija uz veliki WebP,
  mali AVIF i mali WebP. Raspored obrade i kvalitet ostaju nepromenjeni.
- Media ID i oznaka pokusaja nalaze se u imenima fajlova radi nepromenljivih
  URL-ova i bezbednog brisanja/zamene. Nema brisanja celog foldera po indeksu.
- Samo nove slike imaju metadata.storageLayout=flat-v1. Postojece slike i
  vec zapoceti upload-i zadrzavaju stare putanje; nema migracije R2 objekata.
- Izvor: daja-platform/packages/database/src/media.ts i
  apps/api/src/remote-media.service.ts. Bez testova i provere zavrsetka deploy-a.

## Dopuna: WhatsApp API povezan, Authentication blokiran, 05.11.2026.

- Nova Meta aplikacija DajaShop Poruke, ID 1444767067083457, uspesno je Published.
  Novi WABA 1888317035945342 ima registrovan API broj +381641262425 i potvrdjeni
  Phone Number ID 1329253216947689. Stari/probni +1 broj nije koriscen za integraciju.
- Meta je validirala callback https://daja-platform-api.onrender.com/api/v1/whatsapp/webhook,
  messages v27.0 je Subscribed, a novi WABA je potvrdio Successfully subscribed to
  webhooks. API token, App Secret, verify token i OTP HMAC kljuc sacuvani su na
  Render API servisu; Graph slanje v25.0. Tajne nisu u dokumentaciji/Git-u.
- Newsletter i promena cene imaju podnete sr/en Marketing predloske, sva cetiri
  In review. OTP daja_verification_v1 NIJE kreiran: Meta vraca This WhatsApp
  business account does not have permission to create message template.
- Business Verification firme je In review; Meta navodi oko dva radna dana.
  To je moguc uzrok OTP zabrane, ali Meta greska ne potvrdjuje tacan preduslov.
  Novi WABA u Business Support Home nema prikazanu policy violation stavku.
  Posle verifikacije ponoviti OTP zahtev, pa Meta podrska ako zabrana ostane.
- Korisnik je odobrio WhatsApp obavestenje o privatnosti/brisanje podataka na
  https://dajashop.rs/whatsapp-privacy (sr/en), povezano sa Meta aplikacijom.
  Opsta politika sajta /privacy pripremljena je u izvoru 23.11.2026; videti dopunu na vrhu.
- Korisnik je zatim iskljucio WhatsApp povratak na stanje. Njegov nezavrseni
  predlozak nije podnet. WHATSAPP_STOCK_ALERTS_ENABLED=false blokira njegov web
  izbor, nove pretplate, skeniranje i slanje. Za newsletter/promenu cene potrebna
  su samo njihova cetiri odobrena jezicka predloska. OTP je odvojeno ogranicen.
- Slanje ostaje iskljuceno do Meta odobrenja (approval/enabled=false). Nema testova,
  slanja probnih poruka iz naseg koda ili provere zavrsetka deploy-a. Svi Meta
  koraci sa uslovima/pristupom radjeni su uz korisnikovu izricitu potvrdu.

## Dopuna: novi WhatsApp nalog i kod za obavestenja, 05.11.2026.

- Korisnik je promenio nalog. U Meta konzoli je potvrdjen Daja Shop, WABA
  1888317035945342, status Approved, broj +381641262425, Phone Profile ID 1329253216947689. Tip je WhatsApp Business App; broj prikazuje Offline.
  Stara blokada 2239869233236176 nije status ovog novog naloga. Cloud API sender
  ID, pristupni token, aplikacija i predlosci jos nisu potvrdjeni.
- Backend migracija 103 i WhatsAppNotificationsService dodaju odvojene WhatsApp
  pretplate: kupac salje pripremljenu DAJA token poruku sa svog broja; tek tada
  se aktivira izabrana saglasnost. STOP gasi WhatsApp novosti/obavestenja i red.
  Postojece email pretplate, SMS i OTP saglasnosti nisu prebacivane.
- API proces ima trajni red, slanje predlozaka za novosti/promenu cene/povratak
  na stanje, sr/en, dnevni limit, evidenciju prihvatanja/isporuke i potpisan webhook.
  Nepoznati ishodi se ne ponavljaju automatski. Web ima WhatsApp potvrdu pretplate
  i admin karticu za pregled/slanje newsletter kampanja (promotions.write).
- Meta callback je direktno https://daja-platform-api.onrender.com/api/v1/whatsapp/webhook
  (GET verify token, POST HMAC-SHA256 originalnih bajtova). Samo ovaj callback je
  izuzet iz edge kljuca; ostale rute zadrzavaju gateway/CSRF/autentikaciju.
- OTP i obavestenja ostaju iskljuceni do Meta konfiguracije/odobrenja. Nije vrseno
  stvarno slanje, aktivacija tajni, testovi, build, migracija ili provera deploy-a.
  Android nije povezan. Vodic: daja-platform/docs/WHATSAPP_SETUP.md i
  docs/WHATSAPP_NOTIFICATIONS.md. Korisnik radi Meta podesavanja.

## Dopuna: WhatsApp verifikacija i Meta blokada, 04.11.2026.

- Prijava telefonom i povezivanje broja u web profilu nude SMS i WhatsApp.
  Kanal se prikazuje pre slanja i pri unosu koda. SMS ostaje podrazumevan
  za verifikaciju; WhatsApp je podrazumevan samo u newsletter/alert izboru.
- Backend ima odvojen WhatsApp OTP servis preko Meta Cloud API-ja. Sestocifren
  kod vazi 5 minuta; Redis cuva samo HMAC uz nasumican challenge, vezan za
  organizaciju/broj/svrhu/kupca i HttpOnly browser nonce. Najvise 5 pokusaja,
  atomska jednokratna potrosnja; zajednicki SMS/WhatsApp cooldown od 60 sekundi.
  Dodatni globalni limit je 100 WhatsApp OTP pokusaja slanja / 24 sata od
  prve potrosnje (podesiv). Nema automatskog retry-a ili SMS fallback-a.
- WhatsApp dostupnost zahteva ukljucenu konfiguraciju, odobrene sr/en OTP
  predloske, tajni API token, stvarni phone-number ID i zaseban OTP HMAC kljuc.
  Nista od toga nije aktivirano na Renderu. Tajne nisu upisane u repozitorijum.
  Konfiguracija/aktivacija: daja-platform/docs/WHATSAPP_OTP.md.
- Pokusaj kreiranja daja_verification_v1 (Authentication, copy code, en,
  istek/validity 5 minuta) Meta je odbila: restricted from creating a new template.
  Predlozak NIJE kreiran/odobren. Srpska verzija ostaje pripremljena u dokumentu.
- Business Support Home potvrdjuje da je Messaging account 2239869233236176
  Disabled od 04.11.2026, Duration Permanent, Terms of Acceptable Use. Omogucen
  je Request review; zahtev nije poslat bez korisnikovog naloga za to.
  Ovo ima prednost nad ranijim statusom Approved/Pending u istoriji ispod.
- API/worker TypeScript i web build prolaze. Bez testova, stvarnih OTP poruka
  ili provere deploy-a. Android uredjaj nije povezan; mobilni/desktop izvor
  nema zaseban SMS OTP tok. Korisnicka IDE cache izmena nije dirana.

## Dopuna: izbor kanala obavestenja, 04.11.2026.

- Newsletter (prozor, footer i nova prijava u nalogu) i obavestenja o artiklima
  prikazuju WhatsApp/SMS/Email; WhatsApp je unapred oznacen. Pre potvrde se
  prikazuju izabrani kanal, kontakt i objasnjenje da WhatsApp nije SMS.
- Ovo je priprema korisnickog izbora, NE aktivacija SMS/WhatsApp slanja.
  Mobilni kanali imaju vidljivo obavestenje da jos nisu dostupni i blokiranu
  potvrdu; email double opt-in ostaje dostupan. API odbija nepodrzane kanale
  pre upisa, bez tihog prebacivanja newsletter zahteva na email.
- Meta portfolio DajaShop ima dopunjene poslovne podatke. WhatsApp profil je
  kreiran opcijom Use a display name only; poslednje vidjeno stanje Pending.
  Korisnik je zatim odobrio WhatsApp/Cloud API uslove i kreiran je Messaging
  account DajaShop (2239869233236176), status Approved. Korisnik je dodao
  payment method; billing prikazuje EUR i dug 0,00 EUR (04.11.2026).
  Predlosci daja_newsletter_v1 (sr, body: tekst novosti) i daja_price_drop_v1
  (sr, body: proizvod/stara cena/nova cena/URL) poslati su kao Marketing i
  imaju status In review. Oba sadrze odjavu odgovorom STOP; obrada odgovora
  i serverska integracija slanja tek treba da se implementiraju. WhatsApp
  profil je poslednji put vidjen kao Pending. Nema aktiviranog slanja.
  Firebase Phone sluzi za proveru identiteta, ne marketing slanje.
- Postojece pretplate i njihove saglasnosti nisu menjane. Izbor kanala ne
  predstavlja saglasnost za dodatni marketing i ne prijavljuje kupca samostalno.
- Bez testova i provere deploy-a. Android uredjaj nije povezan.

## Dopuna: oporavak prekinutih upload-a i ograničeni noćni retry, 03.11.2026.

- Brisanje artikla briše njegove `product_media` veze i u istoj transakciji
  tombstonuje slike koje više nisu korišćene, uklanja njihov noćni posao i trajno
  zakazuje R2 brisanje. Aktivna noćna obrada proverava lease i stanje asset-a pre
  objave; obrisana slika se ne vraća u katalog.
- Web red fajlova se čuva u IndexedDB pregledača, vezan za admin korisnika i artikal/nacrt.
  Posle restarta taba red nastavlja upload istog media ID-a; API izdaje novi
  15-minutni PUT URL i idempotentno dovršava već gotov prenos. Bez interneta red
  čeka browser `online` događaj. Fajlovi su lokalni tom pregledaču/računaru.
- Zaboravljeni `pending_upload`, `uploaded` i `failed` image asset-i bez veza i
  noćnog posla čiste se nakon 24 h. Noćni poslovi su server-side; lease se oporavlja
  posle restarta. Link-import koristi jedinstven ID zahteva da retry ne napravi
  duplikat ako je server već završio pre izgubljenog odgovora.
- Noćna obrada se zaustavlja posle 8 neuspešnih pokušaja, čuva grešku u admin
  kartici i čeka ručni retry koji resetuje brojač. Svaki pokušaj koristi jedinstvene
  WebP ključeve; neuspešno neposredno brisanje ide u trajni R2 cleanup red.
- Ne pokretati testove ili proveru deploy-a bez zasebnog zahteva; ovo opisuje tok
  u kodu i migraciji 101, a ne potvrđuje runtime rezultat.

## Dopuna: zasebna admin kartica za slike, 03.11.2026.

- Slike i obavestenja je zasebna kartica u admin navigaciji, sa brojem novih
  poruka na samoj kartici. Nema sklopivog panela iznad ostalih admin kartica.
  Pozadinski monitor/brojac i plutajuce obavestenje ostaju dok je admin otvoren.
- Pregledi: sve poruke, problemi, nocni red, resene poruke. Pretraga po proizvodu,
  fajlu ili ID-u slike; filteri statusa/faze/neprocitanih; sortiranje po starosti
  i broju pokusaja. API filtrira pre paginacije, najvise 20 redova po strani.
- Izbor prikazanih redova omogucava grupno zakazivanje ponovnog pokusaja, citanje
  poruka i zatvaranje neuspelih pocetnih upload poruka. Grupni zahtevi idu redom,
  ne pokrecu paralelne enkodere i postuju prava/zakljucavanje pojedinacnih API akcija.
- CSV izvoz obuhvata samo prikazane redove i stiti tekstualne celije od izvrsavanja
  formula. Dostupni su otvaranje javne optimizovane slike, rucno osvezavanje i
  ukljucivanje/iskljucivanje automatskog osvezavanja aktivne kartice.
- Nocna obrada i dalje samo 03:00-07:00 Europe/Belgrade, jedna slika istovremeno.
  Kompresija i velicina izlaznih slika nisu menjani ovim UI/API dopunama.
- Provera: API/worker TypeScript i web build; bez testova i provere deploy-a.

## Dopuna: admin obavestenja o slikama, 03.11.2026.

- Admin dashboard ima sklopivi panel Slike i obavestenja na svim svojim karticama.
  Nova poruka otvara i plutajuce obavestenje sa dugmetom Pogledaj poruke.
  Brojac novih poruka, problemi, nocni red i istorija prikazuju proizvod/sliku,
  bezbedan opis greske, vreme, pokusaje i stanje. Velika AVIF ostaje preview dok
  nocni posao ceka. Panel osvezava podatke na 30 s samo dok je stranica vidljiva.
- Migracija 100_media_processing_alerts cuva greske i oznake procitanog po korisniku.
  Nova greska iste slike ponovo postaje neprocitana. I automatski resene greske
  ostaju u istoriji i broje se kao nove dok ih korisnik ne procita. Istekao lease
  posle restarta se prijavljuje pri sledecem otvaranju/osvezavanju admina.
- API /admin/media-processing: summary/list/read, zakazivanje ponovnog pokusaja,
  prijava neuspelog prenosa i zatvaranje poruke za neuspesan pocetni upload.
  Citanje zahteva catalog.read; retry/close/report zahtevaju media.upload.
  Sve je ograniceno na organizaciju; retry i zatvaranje beleze se u auditu.
- Retry samo vraca sacuvani nocni posao u red za 03:00-07:00 Europe/Belgrade;
  ne uvodi paralelne enkodere niti obradu dodatnih verzija usred dana.
  Ako pocetni prenos nema sacuvan izvor, poruka vodi na proizvod za novo dodavanje.
- Pune exception poruke, potpisani R2 URL-ovi, izvorni URL i tajne ne izlaze u inbox.
  Uspeh/uklanjanje zatvara nocnu gresku; neuspesan privremeni upload ostavlja
  obavestenje i posle cleanup-a dok ga korisnik ne zatvori. Zatvaranje poruke
  ne oznacava sliku kao uspesno obradjenu. Slanje email/SMS/WhatsApp poruka nije dodato.
- Provera: TypeScript API/worker i web build; bez testova i provere deploy-a.

## Dopuna: velika AVIF odmah, preostala tri fajla nocu, 03.11.2026.

- Ova dopuna zamenjuje prethodnu sinhronu izradu cetiri verzije za nove slike.
  Upload/link uvoz odmah generise samo veliki AVIF (do 2048 px, quality 65,
  effort 4). Taj URL se koristi i za preview/thumbnail dok ostatak nije spreman.
- Migracija 099_media_derivative_jobs dodaje trajan posao po media asset-u.
  Izvorni fajl ostaje u R2 do zavrsetka reda, bez blob-ova u PostgreSQL-u.
- API MediaDerivativesService radi svakog dana od 03:00 do 07:00 u vremenskoj
  zoni Europe/Belgrade (automatski letnje/zimsko vreme). Generise tacno tri
  preostala fajla: veliki WebP, mali WebP i mali AVIF. Ne kodira ponovo veliki AVIF.
- Jedan globalni Redis lease deli se sa interaktivnim uploadom; jedan posao
  odjednom, bez cekanja/konverzije u DB transakciji i bez novog placenog servisa.
  U 07:00 prekida se aktivno kodiranje; nezavrseni posao nastavlja sledece noci.
- SQL lease/ponavljanje obnavljaju red posle restarta/greske. Brisanje slike uklanja
  i njen posao/izvor. Naknadni worker ne vraca obrisane slike u katalog.
- Tek kada su tri fajla upisana u R2, kratka transakcija objavljuje komplet,
  osvezava korpu/listu zelja i upisuje trajno osvezavanje kataloga/sync-a.
  Originalni AVIF URL ostaje validan; privremeni izvor brise postojeci cleanup red.
- Kompresija ostaje WebP 75 / AVIF 65, effort 4 i WebP smartSubsample=true.
  Ne koristi se brze kodiranje koje bi povecalo izlazne fajlove. Postojece slike
  nisu masovno ponovo kodirane. Privremeno se zadrzava vise izvornih fajlova u R2.
- Provera: API/worker TypeScript i web build; bez testova ili provere deploy-a.

## Dopuna: serijska obrada slika, 03.11.2026.

- Radnik moze da izabere/prevuce sve slike ili nalepi vise linkova; web salje
  samo jednu sliku do kraja obrade, ostale cekaju lokalno. Redosled, glavna slika,
  alt tekst, ponavljanje i blokada cuvanja dok postoje nezavrseni poslovi ostaju.
- API/worker koriste zajednicki Redis lease za ceo media postupak pre preuzimanja
  izvora. Jedan posao globalno; lokalno do cetiri cekajuca callback-a, najvise 20 s
  cekanja, pa 503 za ponavljanje. Nema cekanja u otvorenoj DB transakciji.
- Izvor se dekodira jednom u raster do 2048 px. WebP i AVIF ostaju na effort=4,
  WebP smartSubsample=true, kvalitet 75/65 i thumbnail 512 px. Po zahtevu korisnika
  nije uvedeno brze kodiranje koje bi uvecalo fajlove.
- Izolovani Linux enkoder radi u vremenskim prozorima 40/200 ms i sa nizim
  prioritetom, jednim threadom, bez Sharp cache-a. To nije cgroup/hard CPU limit.
  Gubitak lease-a prekida enkoder. BullMQ media concurrency je 1.
- Pozadinski catalog/bulk/supplier dispatcher ustupa API dok traje media posao.
  Catalog delivery cuva SQL projekciju migracijom 098, pa poziva Redis van
  transakcije i ponavlja preostali deo bez dupliranja DB projekcije.
- Logovi pokazuju 25P03 prekide idle transakcija; nije dokazano restartovanje
  samog PostgreSQL servera. CPU prosek od 5 minuta ne dokazuje niti iskljucuje
  kratki vrh od 90%. Nisu menjani Render planovi niti dodavani placeni servisi.
- Provera: TypeScript API/worker i web build; bez testova i provere deploy-a.

## Dopuna: novi Firebase projekat za SMS, 03.11.2026.

- Novi projekat `dajashop-sms` / DajaShop SMS pripada nalogu `dajashopnis@gmail.com`.
  Stari `daja-shop-site` i postojeca Google OAuth prijava nisu menjani.
- Firebase Phone provider je ukljucen uz korisnikovo odobrenje; domen je
  `dajashop.rs`, SMS region allowlist samo Srbija (RS). Web i backend tok su
  pripremljeni; Firebase potpisan dokaz vezuje se za DAJA jednokratni izazov.
- Korisnik je odobrio/zavrsio Blaze billing; konzola potvrdjuje Blaze plan.
  Render API ima novu Firebase web konfiguraciju i `FIREBASE_PHONE_ENABLED=true`.
  Probni billing predlog je bio Firebase Payment i upozorenje 5 USD (nije limit);
  konacna sacuvana vrednost upozorenja nije ponovo citana.
- AWS SMS ostaje iskljucen. SMS obavestenja o proizvodima nisu ponovo ukljucena.
- Korisnik se prijavio na Facebook; Meta je odbila kreiranje poslovnog portfolija
  jer je Facebook nalog previse nov i trazi pokusaj za sat vremena.
  WhatsApp provajder nije aktiviran. Detalji: daja-platform/docs/FIREBASE_PHONE.md.
- Build weba i API/worker-a prolazi; bez testova, slanja SMS-a ili provere deploy-a.

## Dopuna: AWS SMS uklonjen, 03.11.2026.

- Po zahtevu korisnika SNS SMS slanje uklonjeno je iz API-ja i workera; novi
  SMS provajder nije uveden. Web ne nudi SMS autentifikaciju ili SMS obavestenja.
- Render API SMS credentials su ispraznjeni. IAM korisnik aplikacije ima eksplicitnu
  zabranu sns:Publish i sms-voice:SendTextMessage; SES/SQS email dozvole ostaju.
- AWS SMS ostaje u sandboxu; sender ID, verifikovani broj i logovi nisu obrisani.
  Postojece SMS pretplate u bazi su sacuvane, bez lazne oznake isporuke.
- SES email je odvojen: zahtev za produkciju poslat je 03.11.2026. kao Marketing;
  zadnje vidjeno stanje Under review. Stara sandbox uputstva ispod su istorijska.
- Testovi, nove SMS poruke i provera zavrsetka deploy-a nisu radjeni.
  Detalji implementacije: daja-platform/docs/SMS.md.

## Aktuelna dopuna: zaštićen API i web sesije, 31.10.2026.

Ova dopuna ima prednost nad istorijskim snimkom ispod. Detalji, prethodne revizije,
privatne kopije i bezbedan povratak opisani su u `docs/EDGE_SESSION_ROLLOUT.md`.

- Sajt koristi isti origin: `https://dajashop.rs/api/v1` i `/socket.io`, kroz Pages
  Worker projekta `dajashopweb`. Browser sesije koriste HttpOnly/Secure host-only
  kolačiće, CSRF i Origin proveru; tokeni se ne vraćaju novom web-u u JSON-u.
- Android, desktop i RFID PWA koriste `https://api.dajashop.rs/api/v1` i WebSocket
  na tom originu, preko novog Worker-a `daja-api-gateway`. Native bearer ugovor ostaje.
- Worker custom domain: `api.dajashop.rs`, ID `1b1c6f60eed844474c799fdad177ee732d6f94df`.
  `workers.dev` i preview pristup za gateway su isključeni.
- Render origin ostaje `https://daja-platform-api.onrender.com`. U režimu
  `EDGE_ENFORCEMENT=enforce` poslovni HTTP i Engine.IO zahtevi bez serverskog
  dokaza se odbijaju. Health probe ostaju dostupne i ne dele potrošivu kvotu sa javnim zahtevima; readiness grupiše provere na 2 s.
- `EDGE_SHARED_SECRET` je serverska tajna na Render API-ju, Pages-u i API Worker-u.
  Vrednost nije deo dokumentacije, frontend build promenljivih ili Git-a.
  Render `BROWSER_SESSIONS_ENABLED=true`; ove promenljive se upravljaju kroz
  service environment, bez prepisivanja ostalih vrednosti ili Google redirect URI-ja.
- Proveren početak Google prijave koristi postojeći callback na `dajashop.rs`, uz
  dodatni HttpOnly browser nonce. Potpun Google/admin login zahteva zasebnu proveru
  stvarnim nalogom; ovim pregledom nije izvršen.
- Customer sesije pre cookie prelaska se opozivaju migracijom 090; RFID device
  sesije ostaju. Očekivana je ponovna prijava web korisnika.
- Nije uveden novi CAPTCHA ekran, promenjen katalog/korpa, niti menjana SES sandbox
  odluka ili email infrastruktura. Sam serverski dokaz nije mrežno skrivanje origin IP-a.

Potvrđeni su gateway HTTP 200 i javni WebSocket preko oba nova ulaza, i odbijanje
odgovarajućih direktnih Render zahteva. Rad fizičkog RFID uređaja i uspešan
Google/admin login nisu potvrđeni. Pre/posle merenja su laboratorijska, sa jednog računara.

## Dopuna izvornog koda: passkey i uklanjanje prethodnog provajdera, 31.10.2026.

- Web customer passkey rute sada imaju SimpleWebAuthn verifikaciju, Redis jednokratne izazove i PostgreSQL javne ključeve. Migracija 091 dodaje RP/binding metapodatke i uklanja penzionisani OAuth provajder i njegove veze, bez brisanja kupaca ili porudžbina.
- Passkey se dodaje iz nedavno prijavljenog naloga sa potvrđenim emailom. Prijava zahteva user verification i koristi postojeće HttpOnly browser sesije. Browser prolaz sada prosleđuje i __Host-daja_passkey nonce cookie.
- Passkey prijava je za storefront kupce; razmena za administrativnu/staff sesiju i dalje zahteva Google. Native RFID Google/bearer tok nije promenjen.
- Cloudflare Pages dajashopweb: uklonjen je VITE_FACEBOOK_APP_ID iz production konfiguracije; ostale promenljive su provereno očuvane. Preview nije imao takve promenljive.
- Lokalno su provereni virtuelni autentikator, PostgreSQL mehanizam i kompajlirani handler-i. Produkcijsko izvršavanje migracije, fizički autentikator i završetak deploy-a nisu proveravani. Detalji su u docs/AUTH_PASSKEYS.md u web/backend projektima.

## Istorijski snimak infrastrukture, 28.10.2026.

Pregled: 28.10.2026, Europe/Belgrade. Izvori: uspešni read-only pozivi Render, Cloudflare i AWS konektora, PostgreSQL SELECT nad šemom i zbirnim email stanjem, lokalni izvorni kod i odabrana javna podešavanja. Ovo je snimak stanja, ne potvrda rada svih funkcija.

Tokom izvornog pregleda nisu menjani kod, infrastruktura, DNS, tajne, baze ni podešavanja. Nisu pokretani testovi, aplikacije, migracije, slanje mejlova ili instalacija na Android. Nije proveravan završetak deploya. Korisnik je zatim zatražio da mapa bude sačuvana i u sva tri repozitorijuma: ovaj dokument je ta verzija podsetnika, a korenski AGENTS.md i README vode do njega. Ova dokumentaciona dopuna ne potvrđuje novu produkcijsku konfiguraciju.

## Kako koristiti ovaj podsetnik

Prvo pročitaj ovu mapu kada zadatak uključuje više DAJA projekata ili cloud servise. Izvori i ID-jevi ispod pomažu da pronađeš odgovarajući resurs; proveri njegovo trenutno stanje samo kada je to potrebno za zadatak. Kada menjaš samu mapu zajedničkih veza, uskladi kopije docs/INFRASTRUCTURE.md u sva tri repozitorijuma. Za trenutno stanje koda koristi datoteke koje zaista postoje u checkoutu, a datum pregleda ne predstavljaj kao današnju proveru.

## Kako je povezano

```mermaid
flowchart TD
  DNS[Cloudflare DNS: dajashop.rs] --> P[Pages: dajashopweb]
  P --> SSR[React stranice i SSR Worker]
  SSR --> API[Render: daja-platform-api]
  WEB[Kupac i web admin] --> API
  DESK[RFIDDaja desktop: Electron i SQLite] -->|HTTP sinhronizacija| API
  AND[RFIDDaja Android: Capacitor i Dexie] -->|HTTP i offline paketi| API
  API --> PG[Render PostgreSQL: daja]
  API --> REDIS[Render Redis / Valkey]
  API -->|potpisan upload| R2[R2: dajashop-images]
  CDN[cdn.dajashop.rs: image Worker] --> R2
  API --> OUT[email_deliveries u PostgreSQL]
  OUT -. predviđen potrošač u kodu .-> W[daja-platform-worker: nije pronađen u dostupnom Render spisku]
  W -. slanje .-> SES[AWS SES: eu-north-1, sandbox]
  SES --> SNS[SNS: dajashop-email-feedback]
  SNS --> SQS[SQS feedback i DLQ]
  SQS -. predviđeno čitanje .-> W
```

Pune strelice prikazuju potvrđene konfiguracione veze ili veze u izvorima. Isprekidane označavaju deo koji postoji u kodu, čije pokretanje na Renderu ovim pregledom nije potvrđeno. Dijagram ne predstavlja izvršen funkcionalni test.

## Repozitorijumi i vlasništvo nad kodom

| Projekat                     | Lokalni direktorijum                   | GitHub                       | Lokalni HEAD tokom pregleda |
| ---------------------------- | -------------------------------------- | ---------------------------- | --------------------------- |
| RFID desktop / Android / PWA | `C:\Users\09081\Desktop\RFIDDaja`      | `DareGamesOO4/RFIDDaja`      | `326a0ba`                   |
| Zajednički backend           | `C:\Users\09081\Desktop\daja-platform` | `DareGamesOO4/daja-platform` | `e18f9af`                   |
| Prodavnica i web admin       | `C:\Users\09081\Desktop\dajashopweb`   | `dajashop/dajashopweb`       | `377b6ab`                   |

Sva tri lokalna checkouta su na grani `main`. HEAD je lokalni podatak; nije utvrđivano koja se revizija trenutno izvršava u cloudu. Nisu pronađeni lokalni AGENTS.md u pretraženim projektima; važe korisnikova uputstva iz razgovora.

Tokom izvornog pregleda zatečene promene ostale su netaknute: RFID `apps/mobile/.idea/caches/deviceStreaming.xml` i web `.env.example`. Backend je bio čist. Naknadna dopuna repozitorijuma obuhvata samo ovu mapu, AGENTS.md i README veze; ona ne menja ponašanje sistema.

## Render — potvrđeno na nalogu

Workspace: **Dejan's workspace**, nalog `dajashopnis@gmail.com`, ID `tea-d9vm88ojo6nc73aq8fag`. Resursi ispod dele environment ID `evm-da06q9m7bikc73egt4fg` i region Frankfurt.

| Resurs                   | ID / adresa                                                          | Uloga i konfiguracija                                                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daja-platform-api`      | `srv-da06vne7bikc73eh7h40`; `https://daja-platform-api.onrender.com` | Jedini servis vraćen u dostupnom spisku. Repo `DareGamesOO4/daja-platform`, grana `main`, automatski deploy na commit. Docker: `./apps/api/Dockerfile`. Plan `0.5c-512mb`, jedna instanca. Health putanja `/health/ready`. |
| `daja-platform-postgres` | `dpg-da06q9gjo6nc73ds1gjg-a`                                         | PostgreSQL 18, baza `daja`, plan `0.1c-256mb`, disk 1 GB. Bez HA i read replica; autoscaling diska isključen. Connection pool: `none`.                                                                                     |
| `daja-platform-redis`    | `red-da073mmgekts7399hu7g`                                           | Valkey/Redis kompatibilan servis 8.1.4, free plan, `noeviction`, persistence `off`; koristi se za redove i povezane backend funkcije prema kodu.                                                                           |

PostgreSQL metadata SELECT vratio je 124 osnovne tabele. Grupišu se u katalog i medije; korisnike, prava i sesije; kupce, korpu, porudžbine i promocije; RFID, stanje i lokacije; sinhronizaciju, offline pakete i konflikte; saglasnosti, newsletter i email outbox. Nisu čitani podaci kupaca ili sadržaj porudžbina.

**Bitna razlika između koda i vidljivih resursa:** `render.yaml` definiše `daja-platform-worker`, ali dostupni `list_services` nije ga vratio. Tabele `email_worker_health` i `email_deliveries` su tokom SELECT pregleda bile prazne. To nije dokaz da mejlovi funkcionišu, niti konačan dokaz da worker ne postoji negde van obuhvata ovog konektora. Ne pretpostavljati da je produkcijsko slanje završeno samo zato što kod postoji.

Render konektor u ovom trenutku nudi izmenu env promenljivih, ali nema namenski read alat za njihove vrednosti. Produkcijske vrednosti `DATABASE_URL`, `REDIS_URL`, SES i R2 tajni, javne organizacije i signing tajne zato nisu potvrđene. Zajednički environment i odgovarajuća šema nisu dokaz tačne vrednosti env veza API-ja.

## Cloudflare — potvrđeno na nalogu

Account: **Dajashopnis@gmail.com's Account**, ID `10bd3bdfe4417a769f8efd8d3f54bc74`. Zona `dajashop.rs`: `14941bb3ea06a7d1ff0db8e99533f328`, status `active`.

| Resurs                                       | Veza                                   | Konfiguracija                                                                                                                                                                                                              |
| -------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pages `dajashopweb`                          | `dajashop.rs`, `dajashopweb.pages.dev` | GitHub `dajashop/dajashopweb`, produkcijska grana `main`; `npm run build`, izlaz `dist`; Functions uključen. ID `ae3657bc-8ae9-4c69-b273-4cdbccf2c4ec`.                                                                    |
| Pages `dajashop`                             | `dajashop.pages.dev`                   | Isti GitHub repo, produkcijska grana ovog projekta je `staging/daja-platform-api`; isti build i izlaz. ID `7bee3ced-2871-4d31-98f0-6a60ff101a8f`. Sam naziv polja production ne znači da ovaj projekat služi glavni domen. |
| Worker `dajashop-r2-image-worker-production` | Custom domain `cdn.dajashop.rs`        | Jedini zaseban Worker u vraćenom spisku; handler `fetch`, bez cron rasporeda. Binding `DAJASHOP_IMAGES` → `dajashop-images`. Postoji secret binding `R2_AUTH_TOKEN`; vrednost nije čitana niti sačuvana.                   |
| R2 `dajashop-images`                         | Slike i mediji                         | Jedini bucket u vraćenom spisku. Nema direktan R2 custom domain: CDN domen pripada Workeru. CORS dozvoljava PUT sa `dajashop.rs`, `www.dajashop.rs`, `dajashop.pages.dev`, uz `Content-Type`; izlaže ETag.                 |

Pages `dajashopweb` ima potvrđene produkcijske vrednosti:

- `DAJA_API_BASE_URL=https://daja-platform-api.onrender.com/api/v1` za SSR runtime.
- `VITE_DAJA_API_BASE_URL=https://daja-platform-api.onrender.com/api/v1` za browser build.
- Postoji `VITE_DAJA_WS_URL`; njegova vrednost ovim pozivom nije izložena. Postoje poslovni/SEO podaci, Google Maps, Analytics i admin email konfiguracioni nazivi. Ključevi i tokeni nisu kopirani u podsetnik.
- Oba projekta imaju prazne preview env liste u vraćenom podešavanju. U `dajashop` production env spisku vraćen je samo `VITE_ADMIN_EMAILS`; stvarno ponašanje tog staging sajta nije proveravano.

Vraćeni inventari D1, Queues, Hyperdrive i KV su prazni. Cloudflare Email Routing je `enabled=false`, status `unconfigured`. Nema potvrđenog Cloudflare sistema koji preuzima nove porudžbine i šalje email kada Render nije dostupan. Pages SSR funkcija nije prikazana kao zaseban Worker u Workers spisku; vidi se kroz Pages `uses_functions` i lokalni build.

### DNS i HTTP podešavanja

- Apex `dajashop.rs` je proxied CNAME na `dajashopweb.pages.dev`.
- `www` i wildcard imaju dodatne proxied A zapise `194.9.94.85` i `194.9.94.86`.
- U Cloudflare dynamic redirects postoji uključeno pravilo 301 sa HTTPS `www.*` na adresu bez `www`, uz očuvanje query stringa. Zato sama A vrednost za www ne opisuje krajnje odredište zahteva.
- Standardni Worker routes spisak i Page Rules spisak su prazni. `cdn` je povezan zasebnim Worker Custom Domain podešavanjem.
- `always_use_https=on`, `automatic_https_rewrites=on`, `ssl=full`, `min_tls_version=1.0`, `security_level=medium`, `browser_check=on`, HTTP/3 i Brotli uključeni; `cache_level=aggressive`.
- SSL mode i minimum TLS su zabeleženi kao zatečeno stanje. Ništa nije menjano i nije rađen bezbednosni ili TLS test. Prisustvo managed rulesetova u inventaru samo po sebi nije potvrda pojedinačne primene svakog pravila.

## Ponašanje prema izvorima

### Sajt

`dajashopweb` koristi React/Vite. `scripts/build.mjs` pravi browser assets i `dist/_worker.js` iz `src/ssr/worker.js` za Pages advanced mode. SSR učitava javni katalog iz Render API-ja, a `/sitemap.xml` i `/merchant-feed.xml` prosleđuje backendu. Privatne stranice i email linkovi imaju posebne cache/robots politike u kodu. Ovo nije nezavisna kopija poslovnog backenda.

Browser API klijent `src/services/apiClient.js` podrazumevano koristi Render `/api/v1`. Kreiranje porudžbine je POST `/orders` u `src/services/dajaPlatform.js`; u pregledanom toku nema Cloudflare rezervne predaje. Socket.IO koristi `/realtime` na API originu. Admin, kupci, katalog, porudžbine i mediji dele ovaj backend.

Za upload slika browser prvo traži potpisan upload kroz `/media/uploads`, radi PUT na vraćenu adresu, pa prijavljuje završetak. Backend kod čuva metapodatke u PostgreSQL, koristi R2 S3 API, a worker kod obrađuje izvedene slike. Lokalni `MEDIA_PUBLIC_BASE_URL` je `https://cdn.dajashop.rs/images`; ovo nije pročitana vrednost Render produkcijskog env-a.

### Desktop i Android

`RFIDDaja` desktop je Electron aplikacija. `src/main/index.ts` otvara lokalnu SQLite bazu `daja-shop-rfid.sqlite`, formira `HttpCloudClient` i uključuje sync transport kada je omogućen. Lokalni `.env` ima `DAJA_SYNC_ENABLED=1`, isti Render API i organization ID `00000000-0000-4000-8000-000000000101`. Ove vrednosti se odnose na ovaj checkout, ne na svaki instalirani uređaj.

`src/main/local-runtime/network/http-cloud-client.ts` koristi `/auth`, `/sync/push`, `/sync/pull`, `/sync/bootstrap`, offline inventuru i medije. Lokalni sync worker obrađuje `sync_outbox`, retry/backoff, server revision i konflikte. U backendu `sync.controller.ts` koristi `OperationalSyncProjector` i objavljuje promene kataloga/realtime događaje. Time promene iz aplikacije mogu da stignu u zajednički model koji čita sajt, uz validacije i dozvole.

Android je Capacitor aplikacija `rs.dajashop.modernrfid` / Modern RFID. `apps/mobile/src/cloud/mobile-platform-client.ts` ima isti podrazumevani Render API; koristi prijavu, `/sync/bootstrap` i potpisane offline inventurne pakete. `apps/mobile/src/offline/mobile-repository.ts` koristi Dexie/IndexedDB. Native RFID sloj je u `packages/rfid-mobile`; desktop ima TCP, YRM100 serial i ESP32/Wi-Fi adaptere. Stvarna povezanost čitača, telefona i sinhronizacija nisu proveravane.

U RFID repozitorijumu postoje i `apps/web` PWA i `apps/server` izvori. Njihovo prisustvo ne znači da je taj zasebni Node server trenutno postavljen na Render; u dostupnom Render inventaru vidi se `daja-platform-api` iz drugog repozitorijuma.

## Email i AWS veza

Potvrđeno za SES `eu-north-1`: slanje omogućeno, stanje `HEALTHY`, `ProductionAccessEnabled=false` — **sandbox je nameran zahtev korisnika**. Kvota u trenutku čitanja: 200/24h, 1/s. `dajashop.rs` i DKIM su uspešno potvrđeni; MAIL FROM `bounce.dajashop.rs` je uspešan.

DNS ima tri SES DKIM CNAME zapisa, `bounce.dajashop.rs` MX ka `feedback-smtp.eu-north-1.amazonses.com`, SPF `v=spf1 include:amazonses.com -all` na bounce poddomenu, apex SPF `v=spf1 -all`, DMARC `v=DMARC1; p=reject; sp=reject; adkim=s; aspf=r;`.

Configuration set `my-first-configuration-set` šalje BOUNCE, COMPLAINT, DELIVERY, DELIVERY_DELAY, REJECT i RENDERING_FAILURE u uključen SNS destination `dajashop-feedback` → topic `arn:aws:sns:eu-north-1:877348951940:dajashop-email-feedback`. Potvrđena SQS pretplata ima RawMessageDelivery=true. Glavni SQS red `dajashop-email-feedback` vodi u `dajashop-email-feedback-dlq` posle 5 neuspešnih prijema; oba čuvaju poruke 14 dana. Nisu preuzimane poruke iz redova.

U kodu API upisuje `email_deliveries` kroz `EmailDeliveryService`; posebni Node worker šalje preko SES i obrađuje SQS feedback. Njegov start zahteva Redis, PostgreSQL i migracije, a isti proces ima BullMQ/media poslove. To nije postojeći Cloudflare image Worker. `CONTACT_NOTIFICATION_EMAIL` u `render.yaml` je `cvelenis42@yahoo.com`; definisani pošiljaoci su `nalog@dajashop.rs` i `porudzbine@dajashop.rs`. Produkcijske Render vrednosti nisu proverene.

## Šta sledeći put prvo pogledati

1. Za sajt/SSR: Pages projekat **dajashopweb**, zatim `dajashopweb/scripts/build.mjs`, `src/ssr/worker.js`, `src/services/apiClient.js`.
2. Za zajedničke podatke: Render API i `daja-platform/apps/api/src`; PostgreSQL sadrži zajedničku šemu, Redis služi pozadinskim funkcijama prema kodu.
3. Za desktop/Android: `RFIDDaja/src/main/index.ts`, `src/main/local-runtime/network/http-cloud-client.ts`, `apps/mobile/src/cloud/mobile-platform-client.ts` i oba lokalna skladišta.
4. Za slike: R2 bucket + Worker Custom Domain `cdn.dajashop.rs`; `dajashopweb/wrangler.toml` opisuje image Worker, ne Pages i ne email fallback.
5. Za mejlove: prvo utvrditi gde se izvršava consumer `daja-platform-worker`; ne pretpostavljati spremno slanje na osnovu `render.yaml` ili praznog outboxa. SES ostaviti u sandboxu dok korisnik ne traži drugačije.
6. Za budući Render → Cloudflare fallback: trenutno postoji samo dogovorena ideja. Potrebni su zaseban trajan rezervni zahtev i jedinstveni request ID koji poštuju oba puta. Izostao Render odgovor nije dokaz da porudžbina nije već upisana. Ne tretirati browser cene/zalihe kao potvrđene niti zaobilaziti poslovne validacije.

Identifikatori, endpointi i nalazi su snimak stanja od 28.10.2026. Pre kasnijih izmena ponovo pročitati odgovarajući resurs. Lozinke, pristupni ključevi i vrednosti tajni nisu deo ove mape.

## Lokalna optimizacija slika proizvoda

Kada je na Render API servisu podešen MEDIA_LOCAL_WORKER_TOKEN_HASH, novi uploadi slika proizvoda i uvozi sa URL-a za javnu organizaciju čuvaju original u R2 i otvaraju posao za DAJA Windows worker. Original je privremeni prikaz. Worker preuzima posao preko zaštićenog API domena, pravi četiri verzije iz originala i šalje ih direktno u R2. Ključeve određuje postojeći format skladištenja. Server proverava sve četiri verzije pre objavljivanja i osvežavanja kataloga.

Lokalni worker ima prednost. Posao koji čeka najmanje sedam dana može da preuzme postojeća Render obrada od 03:00 do 07:00 po vremenu u Srbiji kada lokalni worker nije dostupan. Stari poslovi zadržavaju prethodni tok. Migracija 104 razlikuje lokalne od starih poslova.
