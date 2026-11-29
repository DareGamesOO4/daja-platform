# WhatsApp notifications — 05.11.2026

## Priprema prelaska na v2

- `STOP` i `STOP NOVOSTI` gase novosti. `STOP CENE` gasi sva praćenja cena i
  automatsko uključivanje budućih favorita. `STOP SVE` gasi sve WhatsApp pretplate.
  Dosadašnji `STOP SATOVI` ostaje prečica za `STOP CENE`.
- `STOP SAT <šifra>` radi i pre prve poruke o ceni. `MOJI SATOVI` prikazuje
  aktivne šifre, po deset po strani. `STOP SAT` poslat kao odgovor radi za
  konkretnu prijavu iz poruke. Nova prijava ima novu šifru. Šifre se prikazuju
  i na nalogu sa potvrđenim brojem. Engleske komande su `STOP NEWS`,
  `STOP PRICES`, `STOP ALL`, `STOP WATCH`, `MY WATCHES` i `HELP`.
- Kupac može da zatraži odjavu i preko podrške. Osoblje sa pravom
  `promotions.write` evidentira zahtev u WhatsApp admin panelu nakon
  provere broja i obima zahteva. Ova radnja ne šalje reklamne poruke.
- [Uputstvo za unos šablona v2 i redosled dugmadi](WHATSAPP_SETUP.md).
  API proverava dostupnost šablona za svaku vrstu obaveštenja.
  Odjava iz dolaznog webhooka radi i dok slanje čeka.
  Za primaoce starih poruka čuva se značenje odjave iz tih poruka.
- Dopuna 24.11.2026: javno obaveštenje i politika usvajaju rokove iz migracije 126.
  Periodično čišćenje više ne zavisi od `WHATSAPP_RETENTION_APPROVED`. Završena
  slanja uklanjaju se nakon 90 dana od promene statusa; opozvane pretplate nakon
  90 dana i uklanjanja povezanih slanja; heširani dokaz do 12 meseci od odjave.
  Postojeći `WHATSAPP_RETENTION_HMAC_KEY` ostaje; kada nije podešen, ključ se
  izvodi iz privatnog signing secret-a sa posebnim kontekstom. Ne menjati ključ
  bez plana migracije. Heš je pseudonimizacija, ne anonimni podatak.
  Detalji i otvorene poslovne obaveze: [LEGAL_COMPLIANCE.md](LEGAL_COMPLIANCE.md).
- Na odobrenom test broju potvrdi newsletter, jedan ručno izabran sat
  i praćenje Liste želja. Sa `MOJI SATOVI` uzmi šifru i odjavi jedan sat
  pre prve promene cene. Proveri da pogrešna ili stara šifra ne dira drugu
  prijavu. Proveri odvojeno obe akcije dugmadi, `STOP CENE` uz newsletter
  koji ostaje aktivan i `STOP SVE`. Osveži nalog nakon odjave i proveri
  pretplate i red. Test šablona se šalje samo na test broj.

## Istorija v1

13.11.2026: WhatsApp Manager lists both language versions of the newsletter and
price-change templates as Active (Quality pending). The two notification flags
were enabled on the Render API. Meta still refuses creation of the Authentication
template, and WhatsApp back-in-stock remains disabled. Delivery and deployment
completion were not checked.

Cloud API notifications are separate from OTP and email. Existing email/SMS consent
is never reused. Production activation remains gated by explicit flags and secrets.

User scope update: WhatsApp back-in-stock alerts are disabled. The unfinished
stock template was abandoned, not submitted. `WHATSAPP_STOCK_ALERTS_ENABLED=false`
gates public capabilities, new subscriptions, scanning and outbound attempts.
The notification approval flag covers the four Marketing templates for the
newsletter and price-change alerts in sr/en.

## Consent and unsubscribe

The storefront newsletter forms and product-alert dialog use
`POST /whatsapp/subscriptions/request` (phone, language sr/en, purpose newsletter /
price_change / back_in_stock, explicit consent, policy version; product/variant IDs
required for product alerts). Only Serbian recipient numbers are accepted initially.
Price alerts on the product page can also be activated by an explicit request from the
authenticated account that owns the exact verified number. The server checks the current
customer record. New numbers can be verified using the existing phone code flow.

For the inbound confirmation flow, the server returns a 30-minute `wa.me` link. No outbound message is sent to an
unverified number. Sending `DAJA <token>` from the entered number activates that
exact subscription. The database stores only the SHA-256 token hash. A short
confirmation reply is queued in the customer's language for a fresh inbound opt-in.

The account and wishlist expose separate controls per exact watch and channel.
Wishlist opt-in follows current and future favorites on the selected verified
contact. Removing a favorite revokes only alerts created by wishlist tracking.
An individually enabled alert stays active until explicitly revoked. A per-watch
opt-out stays in effect while the watch remains on the list. Removing and adding
the watch again is a new wishlist entry. All-watch opt-out turns off automatic
tracking for that channel. Historic subscriptions retain their previous scope. In WhatsApp, reply to a specific
watch notification with `STOP SAT` or `STOP WATCH` to revoke alerts for that watch.
Send `STOP SATOVI` or `STOP WATCHES` to revoke all watch alerts without revoking
newsletters. The current approved templates still carry the generic STOP text.

Inbound STOP / ODJAVA / UNSUBSCRIBE / PREKINI revokes all WhatsApp subscriptions for
that phone and organization, cancels pending deliveries, and leaves email and OTP
untouched. Consent changes and outbound sends share a phone advisory lock. An
already accepted/in-flight message cannot be recalled. New subscriptions require
a fresh opt-in; replayed or already-used confirmation messages do not reactivate them.

## Delivery and admin

Migration 103 stores consent, immutable campaign keys, queued messages and webhook
receipts/statuses. The API process scans up to 100 active product subscriptions
per tick in rotation; compares effective regular/sale price; checks published
products and inventory; queues changed-price or one-shot back-in-stock alerts.
Polling observes the current state, not every intermediate price/stock transition.
Back-in-stock delivery is consumed once Meta accepts it, not on proven delivery.

The API consumes one message per 15-second tick. Multiple instances claim separate
rows with SKIP LOCKED. An attempt is committed as `sending` before the network
call; interrupted/ambiguous sends become `unknown` and are not automatically retried.
Explicit Graph 4xx errors become `failed`; raw provider errors, phones and tokens
are not exposed. Queued messages expire after 23 hours. The shared Redis notification
budget defaults to 100 attempts per rolling 24 hours, independent of OTP's budget;
Redis data loss can reset it. Failed/unknown messages need operator investigation
and a fresh deliberate campaign/subscription after fixing the cause.

`accepted` means Meta accepted the request, not delivery. Signed status callbacks
advance to sent/delivered/read or failed; out-of-order statuses are retained even
if received before the send response is stored. Webhook receipts expire in 30 days;
unconfirmed expired subscription intents are removed after one day.

Admin WhatsApp tab requires `promotions.write`. It shows subscriber counts and the
last 30 outcomes, supports language-specific newsletter text, preview and explicit
send to confirmed recipients of that language. `POST /admin/whatsapp/campaigns`
accepts a UUID campaignId, language and campaign text. Repeating the
same campaign ID cannot enqueue a second copy. No campaign was actually sent.

## Webhook

Use the direct callback URL:
`https://daja-platform-api.onrender.com/api/v1/whatsapp/webhook`

GET verifies a separate verification token and returns the raw hub.challenge.
POST verifies X-Hub-Signature-256 with the Meta app secret over the original body
bytes before parsing; processes only the configured phone-number ID. Only this
exact GET/POST callback bypasses the DAJA edge key. All public subscriptions and
staff endpoints keep normal gateway/authentication/CSRF protection. A callback
on the browser storefront URL will encounter browser CSRF handling; use the direct
Render callback above. No customer or staff session is needed by Meta.

## Configuration

See `.env.example` and [WHATSAPP_SETUP.md](WHATSAPP_SETUP.md). Both OTP and
notifications remain disabled until their own approval/enable flags are set.
The notification approval flag means newsletter and price-change templates in
both languages are approved. Stock alerts require separate explicit enablement
and an approved stock template if the user requests them later. An OTP-only setup
can be enabled separately, but Meta currently refuses to create its template.

No tests, build, actual sending, migration execution or deployment-completion
verification were performed for this change, per the user's instructions.

Provider references:

- https://www.postman.com/meta/whatsapp-business-platform/request/o65u5m5/send-message-template-text
- https://whatsapp.github.io/WhatsApp-Nodejs-SDK/api-reference/webhooks/start/

## Price templates and delivery limits

- Serbian regular-price decreases use `daja_price_regular_decrease_v1` after the price event's debounce window.
- Set `WHATSAPP_SALE_START_TEMPLATE_APPROVED=true` after Meta approves the Serbian `daja_price_sale_start_v1` template for this WhatsApp account.
- The active generic price template is `daja_price_change_v1`. The API also supports `daja_price_change_v2` when explicitly configured and marked approved. If Meta rejects v2 as unavailable, the API uses v1 with its four body parameters. Price alerts, sign-up confirmations and WhatsApp verification codes use Serbian on both storefront locales.
- Newsletter campaigns target confirmed subscribers once per phone number. Serbian is the admin default. English remains a manual choice and uses the approved English newsletter template.
- Templates with a product photo upload a JPEG to Meta and use the returned media ID. The API tries the primary product WebP derivative first, then the source image and the next product photo if needed.
- After Meta approves `daja_price_regular_increase_coupon_v1`, set `WHATSAPP_WISHLIST_PRICE_COUPON_TEMPLATE_APPROVED=true` together with `WHATSAPP_WISHLIST_PRICE_COUPONS_ENABLED=true`. Coupon enrollment also requires separate customer consent.

### Active DAJA templates checked in WhatsApp Manager on 28 November 2026

| Template                                    | Language | API components                                                                                                                                     |
| ------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daja_newsletter_v2`                        | sr, en   | One body parameter. SR has a dynamic site link at index 0. EN has opt-out quick replies at indexes 0 and 1.                                        |
| `daja_newsletter_v1`                        | sr, en   | One body parameter. Select through `WHATSAPP_NEWSLETTER_TEMPLATE`.                                                                                 |
| `daja_price_change_v1`                      | sr, en   | Model, previous price, new price and product link. A plain STOP following a v1 price notification with current consent revokes the matching watch. |
| `daja_price_regular_decrease_v1`            | sr       | Image, four body parameters and product link at index 0.                                                                                           |
| `daja_price_sale_start_v1`                  | sr       | Image, five body parameters including the end date and product link at index 0.                                                                    |
| `daja_price_regular_increase_coupon_v1`     | sr       | Image, eight body parameters, copy code at index 0 and product link at index 1. New codes have 14 characters.                                      |
| `daja_nova_porudzbina`                      | sr       | Eight body parameters. The template has no media header.                                                                                           |
| `daja_kontakt_upit`, `daja_racunar_offline` | sr       | Static internal alerts with their configured recipients.                                                                                           |

The account also lists Meta's onboarding test template. OTP and back-in-stock templates were absent from the active list.
The API and standalone worker use the same row-locked coupon scan. Existing email alerts keep their own dispatch state.

- Each recipient has a rolling 24-hour cap of five marketing attempts, one newsletter and one standard price alert per variant. Replies to inbound commands use their own limits. Obsolete prices and messages over the recipient limit are cancelled. Reaching the store-wide quota delays an otherwise eligible message until the quota resets or the message expires.
