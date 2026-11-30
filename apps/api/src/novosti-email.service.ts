import { Injectable, Inject } from '@nestjs/common';
import type { AppConfig } from '@daja/config';
import { CONFIG } from './tokens.js';
import { EmailDeliveryService } from './email-delivery.service.js';
import type { DbClient } from '@daja/database';
import { brandedEmail, emailPreheader } from '@daja/shared';

// Use the same hash and expiry that the caller persisted for the token.
interface EmailLinkProof {
  tokenHash: string;
  expiresAt: Date;
}

@Injectable()
export class NovostiEmailService {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly delivery: EmailDeliveryService
  ) {}

  async sendLoginCode(
    input: EmailLinkProof & { recipient: string; code: string },
    client?: DbClient
  ) {
    const note =
      'Kod važi 10 minuta i može se iskoristiti jednom. Ako niste tražili prijavu, zanemarite poruku.';
    await this.posaljiEmail(
      {
        recipient: input.recipient,
        fromEmail: dajaShopSender(this.config.SES_ACCOUNT_FROM_EMAIL || this.config.SES_FROM_EMAIL),
        subject: 'Vaš kod za prijavu na DajaShop',
        text: 'Vaš kod za prijavu: ' + input.code + '\n\n' + note,
        html: brandedEmail({
          siteUrl: this.config.STOREFRONT_PUBLIC_BASE_URL,
          eyebrow: 'VAŠ DAJASHOP NALOG',
          title: 'Kod za prijavu',
          content:
            '<p>Unesite ovaj kod na stranici za prijavu.</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px">' +
            escapeHtml(input.code) +
            '</p><p>' +
            note +
            '</p>'
        }),
        tag: 'customer-login-code',
        linkTokenHash: input.tokenHash,
        expiresAt: input.expiresAt
      },
      client
    );
  }

  async posaljiPotvrduEmailAdrese(
    input: {
      recipient: string;
      verificationUrl: string;
    } & EmailLinkProof,
    client?: DbClient
  ): Promise<void> {
    await this.posaljiEmail(
      {
        recipient: input.recipient,
        fromEmail: dajaShopSender(this.config.SES_ACCOUNT_FROM_EMAIL || this.config.SES_FROM_EMAIL),
        subject: 'Potvrdite email adresu za DajaShop nalog',
        text: `Otvorite ovaj link da potvrdite email adresu za svoj DajaShop nalog: ${input.verificationUrl}\n\nLink važi 15 minuta.`,
        html: brandedEmail({
          siteUrl: this.config.STOREFRONT_PUBLIC_BASE_URL,
          eyebrow: 'VAŠ DAJASHOP NALOG',
          title: 'Potvrdite email adresu.',
          content:
            '<p>Dobro došli u DajaShop. Potvrdite email adresu svog naloga.</p><p>Link važi 15 minuta i može da se iskoristi jednom. Ako niste tražili verifikaciju, zanemarite ovu poruku.</p>',
          button: { label: 'Potvrdi email adresu', url: input.verificationUrl }
        }),
        expiresAt: input.expiresAt,
        tag: 'potvrda-email-adrese',
        linkTokenHash: input.tokenHash
      },
      client
    );
  }

  async posaljiLinkZaPromenuLozinke(
    input: {
      recipient: string;
      resetUrl: string;
    } & EmailLinkProof,
    client?: DbClient
  ): Promise<void> {
    const resetUrl = escapeHtml(input.resetUrl);
    const emailAssetUrl = (path: string) =>
      escapeHtml(new URL(path, this.config.STOREFRONT_PUBLIC_BASE_URL).toString());
    await this.posaljiEmail(
      {
        recipient: input.recipient,
        fromEmail: dajaShopSender(this.config.SES_ACCOUNT_FROM_EMAIL || this.config.SES_FROM_EMAIL),
        subject: 'Promena lozinke za DajaShop nalog',
        text: `Otvorite ovaj link da postavite novu lozinku za svoj DajaShop nalog: ${input.resetUrl}\n\nLink važi 30 minuta i može da se iskoristi samo jednom. Ako niste vi zatražili promenu lozinke, slobodno zanemarite ovu poruku.`,
        html: htmlPromenaLozinke({
          resetUrl,
          logoUrl: emailAssetUrl('/images/dajashop-email-logo.png'),
          darkLogoUrl: emailAssetUrl('/images/dajashop-email-logo-dark.png'),
          contactUrl: emailAssetUrl('/contact')
        }),
        expiresAt: input.expiresAt,
        tag: 'promena-lozinke',
        linkTokenHash: input.tokenHash
      },
      client
    );
  }

  async posaljiPorukuDobrodoslice(
    input: EmailLinkProof & {
      recipient: string;
      confirmationUrl: string;
      odjavaUrl: string;
      kodDobrodoslice?: string;
      accountSignup?: boolean;
      newsletterSubscriberId: string;
    },
    client?: DbClient
  ): Promise<void> {
    await this.posaljiEmail(
      {
        recipient: input.recipient,
        fromEmail: dajaShopSender(this.config.SES_FROM_EMAIL),
        subject: 'Stigli ste na pravo vreme.',
        text: tekstDobrodoslice({ ...input, shopUrl: this.config.STOREFRONT_PUBLIC_BASE_URL }),
        html: htmlDobrodoslice({ ...input, shopUrl: this.config.STOREFRONT_PUBLIC_BASE_URL }),
        tag: 'novosti-potvrda',
        expiresAt: input.expiresAt,
        linkTokenHash: input.tokenHash,
        unsubscribeUrl: input.odjavaUrl,
        newsletterSubscriberId: input.newsletterSubscriberId
      },
      client
    );
  }

  private async posaljiEmail(
    input: {
      recipient: string;
      fromEmail?: string;
      subject: string;
      text: string;
      html: string;
      tag: string;
      linkTokenHash?: string;
      expiresAt?: Date;
      unsubscribeUrl?: string;
      newsletterSubscriberId?: string;
    },
    client?: DbClient
  ): Promise<void> {
    await this.delivery.send(
      {
        recipients: [input.recipient],
        subject: input.subject,
        text: input.text,
        html: input.html,
        tag: input.tag,
        ...(input.linkTokenHash ? { linkTokenHash: input.linkTokenHash } : {}),
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        ...(input.unsubscribeUrl ? { unsubscribeUrl: input.unsubscribeUrl } : {}),
        ...(input.newsletterSubscriberId
          ? { newsletterSubscriberId: input.newsletterSubscriberId }
          : {}),
        ...(input.fromEmail ? { fromEmail: input.fromEmail } : {})
      },
      client
    );
  }
}

function htmlPromenaLozinke(input: {
  resetUrl: string;
  logoUrl: string;
  darkLogoUrl: string;
  contactUrl: string;
}): string {
  const { resetUrl, logoUrl, darkLogoUrl, contactUrl } = input;
  const currentYear = new Date().getFullYear();
  return (
    '<!doctype html><html lang="sr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    '<style>:root{color-scheme:light dark;supported-color-schemes:light dark}.reset-logo-dark{display:none !important;max-height:0 !important;overflow:hidden !important}@media only screen and (max-width:640px){.reset-shell{width:100% !important}.reset-outer{padding:0 !important}.reset-header{padding:20px 20px 14px !important}.reset-content{padding:28px 20px 32px !important}.reset-footer{padding:20px !important}.reset-button{display:block !important;text-align:center !important}.reset-logo{width:124px !important;height:auto !important}}@media (prefers-color-scheme:dark){.reset-body,.reset-page,.reset-outer{background:#27272a !important}.reset-shell{background:#2c2c2e !important}.reset-header{background:#18181b !important;border-color:#48484a !important}.reset-logo-light{display:none !important;max-height:0 !important;overflow:hidden !important}.reset-logo-dark{display:block !important;max-height:none !important;overflow:visible !important}.reset-content h1,.reset-content p,.reset-content td,.reset-content a,.reset-security-value{color:#fafafa !important}.reset-copy,.reset-eyebrow,.reset-security-label,.reset-community-copy,.reset-footer{color:#d4d4d8 !important}.reset-security-card,.reset-security-card td{background-color:#3a3a3c !important;background-image:linear-gradient(#3a3a3c,#3a3a3c) !important}.reset-security-card{border-color:#48484a !important}.reset-community{border-color:#48484a !important}.reset-button-cell{background-color:#111111 !important}.reset-button{color:#ffffff !important}.reset-footer{background:#353538 !important;border-color:#48484a !important}}</style>' +
    '</head><body class="reset-body" style="margin:0;padding:0;background:#f7f7f8;color:#111111;font-family:Arial,Helvetica,sans-serif">' +
    emailPreheader('Postavite novu lozinku. Link važi 30 minuta.') +
    '' +
    '<table class="reset-page" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#f7f7f8"><tr><td class="reset-outer" align="center" style="padding:32px 16px">' +
    '<table class="reset-shell" role="presentation" width="640" cellspacing="0" cellpadding="0" border="0" style="width:640px;max-width:640px;background:#ffffff">' +
    '<tr><td class="reset-header" align="center" bgcolor="#ffffff" style="padding:20px 44px 14px;background-color:#ffffff;border-bottom:1px solid #e5e7eb">' +
    '<img class="reset-logo reset-logo-light" src="' +
    logoUrl +
    '" alt="DajaShop" width="132" height="95" style="display:block;width:132px;height:auto;border:0;margin:0 auto" />' +
    '<img class="reset-logo reset-logo-dark" src="' +
    darkLogoUrl +
    '" alt="DajaShop" width="132" height="95" style="display:none;width:132px;height:auto;border:0;margin:0 auto;max-height:0;overflow:hidden" />' +
    '<p class="reset-eyebrow" style="margin:8px 0 0;color:#e30613;font-size:11px;font-weight:800;letter-spacing:0.1em">BEZBEDNOST NALOGA</p>' +
    '</td></tr><tr><td class="reset-content" align="center" style="padding:30px 44px 34px">' +
    '<h1 style="margin:0 0 10px;color:#111111;font-size:30px;line-height:1.18;font-weight:800">Postavite novu lozinku.</h1>' +
    '<p class="reset-copy" style="margin:0;color:#52525b;font-size:16px;line-height:1.6">Zatražili ste promenu lozinke za svoj DajaShop nalog. Kliknite na dugme ispod da postavite novu lozinku.</p>' +
    '<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:26px auto 28px"><tr><td class="reset-button-cell" align="center" bgcolor="#111111" style="background-color:#111111;border-radius:6px"><a class="reset-button" href="' +
    resetUrl +
    '" style="display:inline-block;padding:15px 25px;color:#ffffff;font-size:14px;font-weight:800;line-height:1.2;letter-spacing:0.03em;text-decoration:none">POSTAVI NOVU LOZINKU&nbsp;&rarr;</a></td></tr></table>' +
    '<table class="reset-security-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#fafafa" style="width:100%;border-collapse:collapse;background-color:#fafafa;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden"><tr><td align="center" bgcolor="#fafafa" style="padding:18px 22px;background-color:#fafafa">' +
    '<p class="reset-security-label" style="margin:0 0 5px;color:#27272a;font-size:13px;line-height:1.4;font-weight:700">Vreme za postavljanje nove lozinke</p>' +
    '<p class="reset-security-value" style="margin:0;color:#71717a;font-size:13px;line-height:1.55">Link važi 30 minuta. Kada istekne, možete zatražiti novi.</p>' +
    '</td></tr></table>' +
    '<p class="reset-copy" style="margin:22px 0 0;color:#52525b;font-size:14px;line-height:1.65;text-align:left">Ako niste vi zatražili promenu lozinke, slobodno zanemarite ovu poruku. Vaša postojeća lozinka ostaje nepromenjena.</p>' +
    '<p class="reset-copy" style="margin:16px 0 0;color:#52525b;font-size:13px;line-height:1.6;text-align:left">Ako dugme ne radi, kopirajte ovaj link u pregledač:<br><a href="' +
    resetUrl +
    '" style="color:#52525b;text-decoration:underline;word-break:break-all">' +
    resetUrl +
    '</a></p>' +
    '<p class="reset-copy" style="margin:24px 0 0;font-size:14px;line-height:1.6">Potrebna vam je pomoć? <a href="' +
    contactUrl +
    '" style="color:inherit">Kontaktirajte DajaShop</a>.</p>' +
    '</td></tr><tr><td class="reset-footer" align="center" bgcolor="#fafafa" style="padding:20px 44px;background-color:#fafafa;border-top:1px solid #e5e7eb;color:#71717a;font-size:12px;line-height:1.55;text-align:center">Ovu poruku ste dobili jer je zatražena promena lozinke za vaš DajaShop nalog.<br>Ako zahtev niste poslali vi, možete slobodno zanemariti ovu poruku.<br><br>© ' +
    currentYear +
    ' DajaShop. Sva prava zadržana.</td></tr>' +
    '</table></td></tr></table></body></html>'
  );
}

interface WelcomeEmailContent {
  accountSignup?: boolean;
  kodDobrodoslice?: string;
  shopUrl: string;
  odjavaUrl: string;
  confirmationUrl: string;
}

function verificationInstruction(hasCode: boolean, accountSignup?: boolean) {
  if (accountSignup)
    return (
      'Kliknite na „Verifikuj email“ da potvrdite adresu i prijavite se na svoj DajaShop nalog.' +
      (hasCode ? ' Time aktivirate kupon za prvu porudžbinu.' : '') +
      ' Link važi 24 sata. Za sledeću prijavu dobićete kod emailom, a možete dodati i lozinku.'
    );
  return hasCode
    ? 'Da biste aktivirali kupon, kliknite na dugme „Verifikuj email“. Link važi 24 sata.'
    : 'Da biste potvrdili svoju email adresu, kliknite na dugme „Verifikuj email“. Link važi 24 sata.';
}

function tekstDobrodoslice(input: WelcomeEmailContent): string {
  const uputstvoZaKod = input.kodDobrodoslice
    ? [
        'Kako se koristi:',
        '1. Otvorite ' + input.shopUrl + ' i dodajte artikle u korpu.',
        '2. Prijavite se na DajaShop nalog sa potvrđenom email adresom i koristite tu adresu za porudžbinu.',
        '3. Kod se može automatski primeniti pri otvaranju korpe. Ako se ne prikaže, unesite ga ručno u polje „Kod”.',
        '4. Uslovi koda se proveravaju ponovo pri završetku porudžbine.',
        ''
      ]
    : [];
  return [
    'Dobro došli u DajaShop!',
    '',
    'Hvala što želite da ostanemo u kontaktu.',
    '',
    ...(input.kodDobrodoslice ? ['Vaš kod za prvu porudžbinu: ' + input.kodDobrodoslice, ''] : []),
    verificationInstruction(Boolean(input.kodDobrodoslice), input.accountSignup),
    'Verifikuj email: ' + input.confirmationUrl,
    '',
    ...uputstvoZaKod,
    'Od nas možete očekivati novitete, informacije o dostupnosti i korisne savete za izbor i održavanje sata.',
    '',
    'Odjava od ovakvih poruka: ' + input.odjavaUrl
  ].join('\n');
}

function htmlDobrodoslice(input: WelcomeEmailContent): string {
  const kodDobrodoslice = input.kodDobrodoslice ? escapeHtml(input.kodDobrodoslice) : '';
  const odjavaUrl = escapeHtml(input.odjavaUrl);
  const verifikacija =
    '<p class="welcome-copy" style="margin:16px 0;color:#52525b;font-size:15px;line-height:1.6">' +
    verificationInstruction(Boolean(input.kodDobrodoslice), input.accountSignup) +
    '</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;margin:0 0 16px"><tr><td bgcolor="#18181b" align="center"><a class="welcome-button" href="' +
    escapeHtml(input.confirmationUrl) +
    '" style="display:block;text-align:center;background:#18181b;color:#ffffff;padding:15px 12px;text-decoration:none;font-size:15px;font-weight:700">Verifikuj email</a></td></tr></table>';
  const deoSaKodom = input.kodDobrodoslice
    ? '<p class="welcome-copy" style="margin:0;color:#52525b;font-size:16px;line-height:1.6">Za prvu porudžbinu pripremili smo vam kod dobrodošlice.</p>' +
      '<table class="welcome-code-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f4f4f5" style="width:100%;margin:24px 0;background-color:#f4f4f5;border:1px solid #e4e4e7"><tr><td align="center" bgcolor="#f4f4f5" style="padding:20px;background-color:#f4f4f5">' +
      '<p style="margin:0 0 7px;color:#71717a;font-size:11px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase">KOD DOBRODOŠLICE</p>' +
      '<p style="margin:0;color:#18181b;font-family:Arial,Helvetica,sans-serif;font-size:24px;letter-spacing:0.12em;font-weight:800">' +
      kodDobrodoslice +
      '</p></td></tr></table>' +
      verifikacija +
      '<section class="welcome-section" style="margin:28px 0;padding-top:20px;border-top:1px solid #e4e4e7">' +
      '<h2 style="margin:0 0 10px;color:#18181b;font-size:16px;line-height:1.35;font-weight:700">Kako se koristi kod</h2>' +
      '<table class="welcome-steps" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f4f4f5" style="width:100%;border-collapse:collapse;background-color:#f4f4f5">' +
      korakHtml('1', 'Dodajte željene artikle u korpu.') +
      korakHtml(
        '2',
        'Prijavite se na DajaShop nalog sa potvrđenom email adresom i koristite tu adresu za porudžbinu.'
      ) +
      korakHtml(
        '3',
        'Kod se može automatski primeniti pri ulasku u korpu. Ako se ne prikaže, unesite ga ručno u polje „Kod”.'
      ) +
      korakHtml('4', 'Uslovi koda se proveravaju ponovo pri završetku porudžbine.') +
      '</table></section>'
    : '<p class="welcome-copy" style="margin:0;color:#52525b;font-size:16px;line-height:1.6">Drago nam je što ste sa nama. Pratićemo vas kroz novitete, informacije o dostupnosti i korisne savete.</p>';
  return (
    '<!doctype html><html lang="sr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    '<style>:root{color-scheme:light dark;supported-color-schemes:light dark}.welcome-logo-dark{display:none!important;max-height:0;overflow:hidden}@media only screen and (max-width:640px){.welcome-shell{width:100% !important}.welcome-outer{padding:0 !important}.welcome-header{padding:24px 20px !important}.welcome-content{padding:28px 20px !important}.welcome-footer{padding:20px !important}.welcome-step-number{width:28px !important}}@media (prefers-color-scheme:dark){.welcome-logo-light{display:none!important}.welcome-logo-dark{display:block!important;max-height:none!important;overflow:visible!important}.welcome-body,.welcome-page,.welcome-outer,.welcome-shell,.welcome-header,.welcome-footer{background:#2c2c2e !important}.welcome-header,.welcome-footer,.welcome-section{border-color:#48484a !important}.welcome-content h1,.welcome-content h2,.welcome-content p,.welcome-content td,.welcome-content a,.welcome-brand{color:#fafafa !important}.welcome-copy,.welcome-footer,.welcome-eyebrow,.welcome-step-number{color:#c7c7cc !important}.welcome-code-card,.welcome-code-card td,.welcome-steps,.welcome-steps td{background-color:#3a3a3c !important;background-image:linear-gradient(#3a3a3c,#3a3a3c) !important}.welcome-code-card,.welcome-steps td{border-color:#48484a !important}.welcome-content a.welcome-button{background:#fafafa !important;color:#2c2c2e !important}}</style>' +
    '</head><body class="welcome-body" style="margin:0;padding:0;background:#f4f4f5;color:#18181b;font-family:Arial,Helvetica,sans-serif">' +
    emailPreheader('Dobro došli u DajaShop novosti i ponude.') +
    '' +
    '<table class="welcome-page" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#f4f4f5"><tr><td class="welcome-outer" align="center" style="padding:32px 16px">' +
    '<table class="welcome-shell" role="presentation" width="640" cellspacing="0" cellpadding="0" border="0" style="width:640px;max-width:640px;background:#ffffff">' +
    '<tr><td class="welcome-header" style="padding:28px 44px;border-bottom:1px solid #e4e4e7">' +
    '<img class="welcome-logo-light" src="' +
    escapeHtml(new URL('/images/dajashop-email-logo.png', input.shopUrl).toString()) +
    '" alt="DajaShop" width="106" style="display:block;width:106px;height:auto;border:0"><img class="welcome-logo-dark" src="' +
    escapeHtml(new URL('/images/dajashop-email-logo-dark.png', input.shopUrl).toString()) +
    '" alt="DajaShop" width="106" style="display:none;width:106px;height:auto;border:0;max-height:0;overflow:hidden">' +
    '<p class="welcome-eyebrow" style="margin:8px 0 0;color:#71717a;font-size:12px;font-weight:700;letter-spacing:0.08em">DOBRO DOŠLI</p>' +
    '</td></tr><tr><td class="welcome-content" style="padding:38px 44px">' +
    '<h1 style="margin:0 0 12px;color:#18181b;font-size:26px;line-height:1.25;font-weight:700">Dobro došli u DajaShop.</h1>' +
    deoSaKodom +
    (input.kodDobrodoslice ? '' : verifikacija) +
    '<section class="welcome-section" style="margin:28px 0 0;padding-top:20px;border-top:1px solid #e4e4e7">' +
    '<h2 style="margin:0 0 8px;color:#18181b;font-size:16px;line-height:1.35;font-weight:700">Šta možete da očekujete</h2>' +
    '<p class="welcome-copy" style="margin:0;color:#52525b;font-size:14px;line-height:1.65">Novitete iz ponude, informacije o dostupnosti i korisne savete za izbor i održavanje sata.</p>' +
    '</section>' +
    '</td></tr><tr><td class="welcome-footer" style="padding:20px 44px;border-top:1px solid #e4e4e7;color:#71717a;font-size:12px;line-height:1.55">' +
    'Ne želite više ovakve poruke? <a href="' +
    odjavaUrl +
    '" style="color:#52525b;text-decoration:underline">Odjavite se</a>.<br>DajaShop' +
    '</td></tr></table></td></tr></table></body></html>'
  );
}

function korakHtml(number: string, text: string): string {
  return (
    '<tr><td class="welcome-step-number" width="36" valign="top" bgcolor="#f4f4f5" style="width:36px;padding:12px 0 12px 14px;background-color:#f4f4f5;color:#71717a;font-size:13px;font-weight:800">' +
    number +
    '</td><td valign="top" bgcolor="#f4f4f5" style="padding:12px 14px 12px 0;background-color:#f4f4f5;color:#27272a;font-size:14px;line-height:1.55">' +
    text +
    '</td></tr>'
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    };
    return entities[character] ?? character;
  });
}

function dajaShopSender(configuredSender: string): string {
  const match = configuredSender.match(/<([^>]+)>/);
  const address = (match?.[1] || configuredSender).trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) ? `DajaShop <${address}>` : configuredSender;
}
