import { rawEmailAddress, type AppConfig } from '@daja/config';
import { brandedEmail, emailEscape } from '@daja/shared';
import type { DbClient } from '@daja/database';

export async function canSendPolicyEmail(client: DbClient, organizationId: string, userId: string) {
  const user = await client.query(
    `SELECT 1 FROM users WHERE organization_id = $1 AND id = $2 AND active
     AND normalized_email = $3`,
    [organizationId, userId, 'dajashopnis@gmail.com']
  );
  return user.rowCount === 1;
}

export function policyChangeEmail(
  config: AppConfig,
  publication: { version: string; change_summary: string; effective_at: Date }
) {
  const policyUrl = new URL('/privacy', config.STOREFRONT_PUBLIC_BASE_URL).toString();
  return {
    tag: 'privacy-policy-change',
    fromEmail: `DajaShop <${rawEmailAddress(config.SES_FROM_EMAIL)}>`,
    replyTo: config.SES_REPLY_TO_EMAIL ? [config.SES_REPLY_TO_EMAIL] : [],
    subject: 'Važno obaveštenje o politici privatnosti | DajaShop',
    text: [
      'Objavili smo bitnu izmenu politike privatnosti i kolačića.',
      'Sažetak: ' + publication.change_summary,
      'Verzija: ' + publication.version,
      'Pročitajte dokument: ' + policyUrl
    ].join('\n'),
    html: brandedEmail({
      siteUrl: config.STOREFRONT_PUBLIC_BASE_URL,
      eyebrow: 'VAŽNO OBAVEŠTENJE',
      title: 'Izmena politike privatnosti',
      content:
        '<p>Objavili smo bitnu izmenu politike privatnosti i kolačića.</p><p><strong>Sažetak:</strong> ' +
        emailEscape(publication.change_summary) +
        '</p><p>Verzija ' +
        emailEscape(publication.version) +
        ' · primena ' +
        emailEscape(
          publication.effective_at.toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })
        ) +
        '</p>',
      button: { label: 'Pogledajte politiku', url: policyUrl }
    })
  };
}
