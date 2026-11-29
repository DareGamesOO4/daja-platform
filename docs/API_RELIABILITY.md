# Pouzdanost API-ja i isporuka

Zajednički API koriste prodavnica, web admin, Electron, Android i Studio. Prefiks je `/api/v1`. Liveness i readiness su na `/health/live` i `/health/ready`.

## Pristup i ugovori

| Površina                                  | Identitet i opseg                                            | Kontrola                                                                                                                                                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Katalog, pretraga i javne slike           | Posetilac                                                    | Samo objavljena polja i javne verzije slika. Keš, ETag i ograničen period zastarelosti.                                                                                                                                                             |
| Nalog, adrese, korpa, istorija porudžbina | Kupac i njegova organizacija                                 | Serverski utvrđen ID kupca. Privatni odgovori imaju `no-store`.                                                                                                                                                                                     |
| Checkout                                  | Kupac ili gost                                               | Web koristi `POST /orders/attempt` i `GET /orders/attempt`. Isti ključ i dokaz se čuvaju tokom sesije taba. Pokušaj i porudžbina se upisuju u istoj transakciji. Baza čuva vezu dok postoji porudžbina. Stari `POST /orders` postoji tokom prelaza. |
| Admin porudžbine                          | `orders.read` za listu i realtime, `orders.write` za promenu | Organizacija dolazi iz sesije. `expectedVersion` štiti prikaz administratora od zastarelog upisa. Prelazni zahtevi bez verzije beleže poseban događaj.                                                                                              |
| Katalog, bulk, izvoz i mediji             | Staff dozvola po radnji                                      | Bulk status i otkazivanje proveravaju organizaciju i podnosioca ili vlasnika. Metapodaci i potpisani uploadovi medija proveravaju organizaciju. Uvozi sa URL-a imaju limit, rok i proveru odredišta.                                                |
| RFID sync i offline                       | Aktivna sesija uređaja                                       | `sync.read` ili `sync.write`, dozvole komandi, opseg lokacije i potpisani offline paket. Potvrda prethodno upisanog popisa može se ponoviti nakon isteka paketa, uz isti nalog, uređaj i važeće pravo.                                              |
| Socket.IO                                 | Kupac, staff, uređaj ili javni katalog                       | Sobe odvajaju organizacije i domen. Za porudžbine važi `orders.read`. Stanice i sesije čitanja imaju proveru vlasništva ili uređaja.                                                                                                                |
| Studio, SQS i Meta                        | Radni token, AWS identitet ili Meta potpis                   | Studio ima posebne rute. Meta potpis se proverava nad izvornim telom. SQS feedback koristi ID isporuke i postojeća pravila ponavljanja.                                                                                                             |

Repozitorijum čuva OpenAPI iz kontrolera i detaljnije šeme za kritične tokove. CI ponovo generiše ugovor u memoriji, proverava podudarnost i poredi dokumentovane operacije, šeme i odgovore sa baznim commitom. Prikladan redosled izmene je kod, generisanje ugovora i beleška o promeni klijentima.

## Gateway, keš i rokovi

- Browser ide preko Pages proxyja, nativni klijenti preko `api.dajashop.rs`. Oba šalju isti format `X-Request-Id` i prosleđuju samo očekivana zaglavlja. Origin zaštita koristi konfigurisan edge ključ. Direktni izuzeci su health i zasebno autentikovan Meta callback. Aktivne vrednosti `EDGE_ENFORCEMENT`, dozvoljenih origin-a i proxy hopova pripadaju konfiguraciji okruženja.
- Browser mutacije koriste dozvoljen origin i CSRF. Privatni HTTP i websocket odgovori pripadaju identitetu sesije. Redis limiti pokrivaju globalni, mrežni i korisnički opseg. Proxy ključevi, tokeni, tela i parametri sa ličnim podacima ostaju van logova.
- Checkout koristi do 8 s za readiness ili pojedinačnu proveru potvrde, do 25 s za slanje i do 50 s za jednu korisničku radnju. Posle nejasnog ishoda pristup je oporavak sa istim ključem. Ako rezervna verzija API-ja nema podršku za pokušaje, web zadržava korpu.
- Javni katalog može kratko da prikaže poslednji keširani rezultat. Cena i dostupnost se ponovo utvrđuju kroz serverska pravila porudžbine. Invalidaciju proveravati kroz web admin, sync i media događaje. Pri dodavanju druge API instance unapred obezbediti deljenu realtime dostavu i proveriti reconnect.

## Merenja i postupanje pri kvaru

| Tok                 | Signal                                                                                                              | Odgovornost i prvi korak                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Checkout            | Status i `durationMs` po ruti, `checkout.attempt` sa `created` ili `replayed`, `checkout.legacy_submission`         | Backend i web. Povezati `requestId` sa prijavom kupca, proveriti upis i red obaveštenja pre bilo kakvog ponovnog slanja.                         |
| Sync                | `sync.push`, broj događaja, konflikti i starost najstarije klijentske promene                                       | RFID i backend. Uporediti lokalni outbox, reviziju i scope. Sačuvati lokalne podatke dok se rešava konflikt.                                     |
| Email i WhatsApp    | Starost reda, neuspeh, nejasan ishod i provider feedback                                                            | Operater slanja. Prvo povezati lokalni ID sa SES/SQS ili Meta statusom. Kod nejasnog ishoda utvrditi prihvatanje kod provajdera pre ponavljanja. |
| Mediji i dobavljači | `oldestPendingAt`, `requiresReview`, status Studio workera, vreme sledećeg posla i greške u statistikama dobavljača | Operater kataloga. Proveriti status izvora i lease, zatim obnoviti obradu kroz postojeće retry kontrole.                                         |
| Katalog             | p50/p95 po ruti, `Server-Timing`, `responseBytes`, SQL vreme i RSS procesa                                          | Web i backend. Beležiti hladan i topao keš sa istim upitom i skupom podataka. Odabrati indeks, keš ili upit prema rezultatu merenja.             |

Dogovoriti pragove i imenovane operatere posle početnog merenja. Zabeležiti period, volumen, procenat dobrih ishoda i tretman klijentskih validacionih grešaka pre usvajanja SLO-a. Postojeće lokalne mere i uslovi ne predstavljaju produkcijske ciljeve.

## Objava i oporavak

1. Prvo uvesti backend dozvole. Zatim aditivne API izmene pa web koji koristi nove ugovore. Stariji Electron i Android treba da mogu da izvrše prijavu, pull/push i potvrdu popisa uz postojeći format. Starije odgovore porudžbina i GET verifikaciju povlačiti kad pozivaoci pređu na nove ugovore.
2. Za rollback checkouta izabrati prethodni stabilni backend koji podržava pokušaje, pa vratiti odgovarajući web. Vraćanje koda čuva zapise potvrđenih porudžbina, pokušaja, redova i offline dokaza. Kritične podatke ne prepravljati tokom rollbacka koda.
3. Pre rizične migracije potvrditi restore u praznu izolovanu bazu. Evidentirati datum kopije, ciljeve za gubitak podataka (RPO) i trajanje prekida (RTO), izmereno trajanje i rezultat prijave, checkouta i synca. Potvrditi dostupnost originala u R2 za oporavak medija. Produkcijske ciljeve i vlasništvo evidentirati u evidenciji operacija.

Postupak za izolovani restore je u [BACKUP-RESTORE.md](BACKUP-RESTORE.md).
