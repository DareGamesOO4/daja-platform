# Uputstva za rad

- Ne pokretati testove; štedeti tokene.
- Kada se završe tražene izmene, uraditi commit i push. Navesti naziv commita i projekat.
- Novu verziju Android aplikacije instalirati ako je uređaj povezan; ako nije, preskočiti.
- Ne proveravati da li je deploy završen.

Pre commita formatiraj izmenjene fajlove koje podržava Prettier i pokreni ESLint za izmenjene TypeScript i JavaScript fajlove. Kada menjaš HTTP rute ili njihove šeme, pokreni `npm run openapi:generate` i uključi ažurirani ugovor u isti commit.

Pre svakog push-a iz korena ovog projekta pokreni `npm run security:deps`, čak i kada menjaš samo SQL ili dokumentaciju. CI proverava verzije iz `package-lock.json` prema aktuelnim bezbednosnim prijavama. Ako audit prijavi ranjiv paket, ciljano ažuriraj taj paket ili zavisnost koja ga uvodi, ponovi audit i uključi ispravku u commit. Ako nema kompatibilne zakrpe, prijavi prepreku korisniku i zadrži postojeći CI prag.

## Jezici i valute web prodavnice

Prodavnica `dajashopweb` podržava srpski/engleski i prikaz RSD/EUR/USD/BAM/MKD/CHF. Kada dodaješ novu poruku namenjenu kupcima, u istom zadatku dopuni njen engleski prevod u web projektu (`src/localization/en.json`). Ne menjaj interne identifikatore ili vrednosti API parametara zbog jezika prikaza. Cene i porudžbine ostaju u osnovnoj valuti RSD; javni endpoint `GET /api/v1/public/catalog/exchange-rates` služi informativnom preračunu prikaza. `rates` sadrži jedinice strane valute za 1 RSD; `eurRsdRate` se zadržava za postojeći prikaz dobavljačkih cena.

Za strane valute koristiti zvaničnu važeću srednju kursnu listu NBS (`CurrentMiddleRate`), sa datumom liste i proverom svakog dana po vremenu u Beogradu. Poštovati broj jedinica za koji NBS navodi kurs. Sitemap sadrži srpske i `/en` URL-ove uz uzajamne hreflang veze; pri invalidaciji obuhvatiti i aktuelnu verziju sitemap keša.

## Mapa projekata i infrastrukture

Ovaj repozitorijum sadrži zajednički backend za prodavnicu `dajashopweb` i desktop/Android aplikaciju `RFIDDaja`.

Pre rada na infrastrukturi, integracijama, mejlovima, sinhronizaciji, medijima, Renderu ili Cloudflare-u pročitaj [docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md). Tu su mapa sva tri projekta, nazivi i ID-jevi resursa, API adrese, veze i putanje do odgovarajućeg koda. Dokument je u repozitorijumu i dostupan je bez Codex memorije ili pristupa drugim lokalnim projektima.

Mapa je snimak od 28.10.2026, a ne dokaz trenutnog stanja. Kada zadatak zavisi od aktivne konfiguracije, pročitaj odgovarajući izvor ili resurs preko dostupnog Render/Cloudflare/AWS konektora. Ne zaključuj da je worker aktivan samo zato što postoji u render.yaml. SES ostaje u sandboxu dok korisnik ne zatraži drugačije. Ne čuvaj tajne u dokumentaciji.
