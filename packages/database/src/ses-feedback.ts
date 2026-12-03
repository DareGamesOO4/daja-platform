import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

// Both transports commit the receipt and its side effects before acknowledging AWS.
export async function recordSesFeedback(
  pool: Pool,
  body: string,
  notificationId: string,
  webhook?: { topicArn: string; timestamp: string }
): Promise<void> {
  const event = parseSesFeedback(body);
  const kind = event.kind;
  const recipients = event.suppressedRecipients;
  const fingerprint = 'ses:' + createHash('sha256').update(body).digest('hex');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO email_feedback_events (event_id, event_type, ses_message_id)
      SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM email_feedback_events WHERE event_id = $4)
      ON CONFLICT DO NOTHING RETURNING event_id`,
      [fingerprint, kind, event.messageId, notificationId]
    );
    if (inserted.rowCount) {
      if (event.deliveryId && ['Send', 'Delivery', 'DeliveryDelay'].includes(kind)) {
        await client.query(
          `WITH previous AS (
            SELECT id, (payload->>'policyDeliveryId')::uuid AS policy_id FROM email_deliveries
            WHERE id = $1 AND attempts > 0 AND status IN ('pending', 'sending', 'sent') FOR UPDATE
          ), accepted AS (
            UPDATE email_deliveries d SET status = 'sent', sent_at = COALESCE(sent_at, now()),
              ses_message_id = COALESCE(ses_message_id, $2),
              ses_delivered_at = CASE WHEN $3 = 'Delivery' THEN COALESCE(ses_delivered_at, $4::timestamptz, now()) ELSE ses_delivered_at END,
              locked_until = NULL, last_error = NULL, payload = '{}'::jsonb
            FROM previous WHERE d.id = previous.id RETURNING previous.policy_id
          ) UPDATE policy_notification_deliveries SET status = 'sent', sent_at = COALESCE(sent_at, now()), last_error = NULL
          WHERE id = (SELECT policy_id FROM accepted)`,
          [event.deliveryId, event.messageId, kind, event.deliveredAt ?? null]
        );
      }
      for (const recipient of recipients ?? []) {
        const email = recipient;
        await client.query(
          `INSERT INTO email_suppressions (email, reason) VALUES ($1,$2)
          ON CONFLICT (email) DO UPDATE SET reason = EXCLUDED.reason`,
          [email, kind === 'Complaint' ? 'COMPLAINT' : 'BOUNCE']
        );
        const emailHash = createHash('sha256').update(email).digest('hex');
        await client.query(
          `WITH revoked AS (
          UPDATE newsletter_subscribers SET active = false, revoked_at = now(),
            confirmation_token_hash = NULL, confirmation_expires_at = NULL, last_confirmation_hash = NULL,
            signup_first_name = NULL, signup_last_name = NULL, signup_browser_hash = NULL, signup_customer_id = NULL, updated_at = now()
          WHERE normalized_email = $1 AND (active OR confirmation_token_hash IS NOT NULL)
          RETURNING id, organization_id
        ) INSERT INTO marketing_consent_events (organization_id, subject_email_hash,
            newsletter_subscriber_id, purpose, action, source, retain_until)
          SELECT organization_id, $2, id, 'newsletter', 'revoked', 'ses_feedback', now() + interval '3 years' FROM revoked`,
          [email, emailHash]
        );
        await client.query(
          `WITH revoked AS (
          UPDATE product_alert_subscriptions SET active = false, revoked_at = now(), updated_at = now()
          WHERE lower(email) = $1 AND revoked_at IS NULL RETURNING id, organization_id, customer_id
        ) INSERT INTO marketing_consent_events (organization_id, subject_email_hash, customer_id,
            product_alert_subscription_id, purpose, action, source, retain_until)
          SELECT organization_id, $2, customer_id, id, 'product_alert', 'revoked', 'ses_feedback',
            now() + interval '3 years' FROM revoked`,
          [email, emailHash]
        );
      }
    }
    if (webhook) {
      await client.query(
        `UPDATE ses_feedback_webhooks SET active_since=now()
         WHERE topic_arn=$1 AND subscribed AND active_since IS NULL AND subscription_changed_at <= $2::timestamptz`,
        [webhook.topicArn, webhook.timestamp]
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

interface SesFeedback {
  kind: string;
  messageId: string;
  suppressedRecipients: string[];
  deliveryId?: string;
  deliveredAt?: string;
}

function parseSesFeedback(body: string): SesFeedback {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error('Invalid SES JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Invalid SES event');
  const event = parsed as {
    eventType?: unknown;
    notificationType?: unknown;
    mail?: { messageId?: unknown; tags?: Record<string, unknown> };
    bounce?: { bounceType?: unknown; bouncedRecipients?: unknown };
    delivery?: { timestamp?: unknown };
    complaint?: { complainedRecipients?: unknown };
  };
  const kind = event.notificationType || event.eventType;
  if (
    typeof kind !== 'string' ||
    ![
      'Bounce',
      'Complaint',
      'Delivery',
      'DeliveryDelay',
      'Reject',
      'Rendering Failure',
      'RenderingFailure',
      'Send',
      'Open',
      'Click',
      'Subscription'
    ].includes(kind) ||
    typeof event.mail?.messageId !== 'string' ||
    !event.mail.messageId.trim()
  ) {
    throw new Error('Invalid SES feedback envelope');
  }
  if (
    kind === 'Bounce' &&
    !['Permanent', 'Transient', 'Undetermined'].includes(String(event.bounce?.bounceType))
  ) {
    throw new Error('Invalid SES bounce type');
  }
  const affected =
    kind === 'Complaint'
      ? event.complaint?.complainedRecipients
      : kind === 'Bounce'
        ? event.bounce?.bouncedRecipients
        : [];
  if (!Array.isArray(affected) || (['Bounce', 'Complaint'].includes(kind) && !affected.length)) {
    throw new Error('Invalid SES feedback recipients');
  }
  const recipients = affected.map((value: unknown) => {
    const address =
      value && typeof value === 'object'
        ? (value as { emailAddress?: unknown }).emailAddress
        : null;
    if (typeof address !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.trim())) {
      throw new Error('Invalid SES feedback address');
    }
    return address.trim().toLowerCase();
  });
  const deliveryTags = event.mail.tags?.daja_delivery_id;
  const deliveryId =
    Array.isArray(deliveryTags) &&
    typeof deliveryTags[0] === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(deliveryTags[0])
      ? deliveryTags[0]
      : undefined;
  return {
    kind,
    messageId: event.mail.messageId,
    ...(kind === 'Delivery' &&
    typeof event.delivery?.timestamp === 'string' &&
    Number.isFinite(Date.parse(event.delivery.timestamp))
      ? { deliveredAt: new Date(event.delivery.timestamp).toISOString() }
      : {}),
    ...(deliveryId ? { deliveryId } : {}),
    suppressedRecipients:
      kind === 'Complaint' || (kind === 'Bounce' && event.bounce?.bounceType === 'Permanent')
        ? [...new Set(recipients)]
        : []
  };
}
