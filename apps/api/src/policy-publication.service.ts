import { Inject, Injectable } from '@nestjs/common';
import type { AppConfig } from '@daja/config';
import type { Logger } from '@daja/observability';
import { TransactionManager, type Database } from '@daja/database';
import { TenantAccessDeniedError, ValidationFailedError } from '@daja/security';
import { LEGAL_DOCUMENTS, LEGAL_POLICY_VERSION } from './legal-policy-content.js';
import { CONFIG, DATABASE, LOGGER } from './tokens.js';
import { canSendPolicyEmail, policyChangeEmail } from './policy-change-email.js';

@Injectable()
export class PolicyPublicationService {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}

  async list(organizationId: string, userId: string) {
    const canSend = await canSendPolicyEmail(this.database.pool, organizationId, userId);
    const result = await this.database.pool.query<{
      id: string;
      version: string;
      material: boolean;
      active: boolean;
      change_summary: string;
      published_at: Date;
      effective_at: Date;
      recipient_count: string;
      sent_count: string;
      notification_requested_at: Date | null;
    }>(
      `SELECT publication.id, publication.version, publication.material, publication.active,
              publication.change_summary, publication.published_at, publication.effective_at, publication.notification_requested_at,
              count(delivery.id) FILTER (WHERE delivery.last_error IS DISTINCT FROM 'Owner request required')::text AS recipient_count,
              count(delivery.id) FILTER (WHERE delivery.status = 'sent')::text AS sent_count
       FROM privacy_policy_publications publication
       LEFT JOIN policy_notification_deliveries delivery ON delivery.publication_id = publication.id
       WHERE publication.organization_id = $1
       GROUP BY publication.id
       ORDER BY publication.published_at DESC`,
      [organizationId]
    );
    return result.rows.map((row) => ({
      id: row.id,
      canSend,
      notificationRequestedAt: row.notification_requested_at,
      version: row.version,
      material: row.material,
      active: row.active,
      changeSummary: row.change_summary,
      publishedAt: row.published_at,
      effectiveAt: row.effective_at,
      recipientCount: Number(row.recipient_count),
      sentCount: Number(row.sent_count)
    }));
  }

  async publish(input: {
    organizationId: string;
    userId: string;
    version: string;
    material: boolean;
    changeSummary: string;
    effectiveAt?: Date;
  }) {
    if (input.version !== LEGAL_POLICY_VERSION) {
      throw new ValidationFailedError(
        'Izabrana verzija pravnog teksta nije deo trenutno deployovanog paketa.'
      );
    }
    if (!LEGAL_DOCUMENTS.every((document) => document.ready)) {
      throw new ValidationFailedError(
        'Pravni tekst je i dalje nacrt i ne može se objaviti na produkciji.'
      );
    }
    if (!input.changeSummary.trim()) {
      throw new ValidationFailedError('Upišite sažetak izmene politike.');
    }

    const client = await this.database.pool.connect();
    let publicationId = '';
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE privacy_policy_publications
         SET active = false
         WHERE organization_id = $1 AND active`,
        [input.organizationId]
      );
      const publication = await client.query<{ id: string }>(
        `INSERT INTO privacy_policy_publications (
           organization_id, version, change_summary, material, active, published_by_user_id, effective_at
         ) VALUES ($1, $2, $3, $4, true, $5, $6)
         ON CONFLICT (organization_id, version) DO UPDATE
         SET change_summary = EXCLUDED.change_summary,
             material = EXCLUDED.material,
             active = true,
             published_by_user_id = EXCLUDED.published_by_user_id,
             published_at = now(),
             effective_at = EXCLUDED.effective_at
         RETURNING id`,
        [
          input.organizationId,
          input.version,
          input.changeSummary.trim(),
          input.material,
          input.userId,
          input.effectiveAt ?? new Date()
        ]
      );
      publicationId = publication.rows[0]?.id ?? '';
      if (!publicationId) throw new ValidationFailedError('Objava politike nije sačuvana.');

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    return { publicationId, recipientCount: 0, material: input.material };
  }

  async sendNotification(organizationId: string, userId: string, id: string, publishedAt: string) {
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      if (!(await canSendPolicyEmail(client, organizationId, userId)))
        throw new TenantAccessDeniedError();
      const { rows } = await client.query<{
        version: string;
        change_summary: string;
        effective_at: Date;
        notification_requested_at: Date | null;
      }>(
        `SELECT version, change_summary, effective_at, notification_requested_at
         FROM privacy_policy_publications WHERE organization_id = $1 AND id = $2 AND active
           AND date_trunc('milliseconds', published_at) = $3::timestamptz FOR UPDATE`,
        [organizationId, id, publishedAt]
      );
      const publication = rows[0];
      if (!publication) throw new ValidationFailedError('Objava je promenjena. Osvežite pregled.');
      if (publication.notification_requested_at)
        return { alreadyRequested: true, recipientCount: 0 };

      // Store the reviewed message and audience together, so a retry cannot duplicate a campaign.
      const mail = policyChangeEmail(this.config, publication);
      const queued = await client.query(
        `WITH recipients AS (
           SELECT normalized_email AS email, 'customer'::text AS kind FROM customers
           WHERE organization_id = $1 AND active AND deleted_at IS NULL AND email_verified AND email IS NOT NULL
           UNION ALL
           SELECT normalized_email, 'newsletter' FROM newsletter_subscribers
           WHERE organization_id = $1 AND active
         ), audience AS (
           SELECT DISTINCT ON (email) email, kind FROM recipients
           WHERE email IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_suppressions s WHERE s.email = recipients.email)
           ORDER BY email, kind
         ), deliveries AS (
           INSERT INTO policy_notification_deliveries AS prior (publication_id, recipient_email, recipient_kind, status)
           SELECT $2, email, kind, 'sending' FROM audience
           ON CONFLICT (publication_id, normalized_email) DO UPDATE
             SET status = 'sending', last_error = NULL
             WHERE prior.status = 'failed' AND prior.last_error = 'Owner request required'
           RETURNING id, normalized_email
         )
         INSERT INTO email_deliveries (organization_id, recipient, tag, deduplication_key, payload)
         SELECT $1, normalized_email, 'privacy-policy-change', 'manual-policy:' || id::text,
           $3::jsonb || jsonb_build_object('policySendMode','manual','organizationId',$1::uuid,
             'policyDeliveryId',id,'recipients',jsonb_build_array(normalized_email))
         FROM deliveries`,
        [organizationId, id, JSON.stringify(mail)]
      );
      await client.query(
        'UPDATE privacy_policy_publications SET notification_requested_at=now(), notification_requested_by=$2 WHERE id=$1',
        [id, userId]
      );
      return { alreadyRequested: false, recipientCount: queued.rowCount ?? 0 };
    });
  }
}
