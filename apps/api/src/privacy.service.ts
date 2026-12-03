import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { AppConfig } from '@daja/config';
import { TransactionManager, type Database, type DbClient } from '@daja/database';
import type { Logger } from '@daja/observability';
import { NovostiEmailService } from './novosti-email.service.js';
import { KOD_DOBRODOSLICE, PromotionsService } from './promotions.service.js';
import { ValidationFailedError } from '@daja/security';
import { CONFIG, DATABASE, LOGGER } from './tokens.js';
import { consumeLoginAttempt } from './login-attempts.js';
import {
  LEGAL_DOCUMENTS,
  LEGAL_POLICY_VERSION,
  PURCHASE_TERMS_VERSION,
  type LegalDocumentKind
} from './legal-policy-content.js';

const CONSENT_RETENTION_YEARS = 5;
const MARKETING_PROOF_RETENTION_YEARS = 3;
const NEWSLETTER_CONSENT_VERSION = '2026-11-26-newsletter-v1';

export interface ConsentCategories {
  preferences: boolean;
  externalGoogle: boolean;
  analytics: boolean;
}

export interface AlertContact {
  id: string;
  email: string;
  maskedEmail: string;
  managementToken: string;
  termsAccepted: boolean;
}

@Injectable()
export class PrivacyService {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(NovostiEmailService) private readonly email: NovostiEmailService,
    @Inject(PromotionsService) private readonly promotions: PromotionsService
  ) {}

  async currentPolicy(organizationId: string) {
    const result = await this.database.pool.query<{
      version: string;
      material: boolean;
      change_summary: string;
      effective_at: Date;
    }>(
      `SELECT version, material, change_summary, effective_at
       FROM privacy_policy_publications
       WHERE organization_id = $1 AND active
       ORDER BY published_at DESC
       LIMIT 1`,
      [organizationId]
    );
    // A historical admin publication must never label new source copy with an
    // old version or silently carry consent into newly described purposes.
    const publication = result.rows.find((row) => row.version === LEGAL_POLICY_VERSION);
    return {
      version: publication?.version ?? LEGAL_POLICY_VERSION,
      // A new optional storage purpose requires a choice on the current notice.
      material: publication?.material ?? true,
      changeSummary:
        publication?.change_summary ??
        'Dopunili smo opis analitike poseta i brzine sajta. U podešavanjima možete ponovo izabrati koje usluge želite.',
      effectiveAt: publication?.effective_at?.toISOString() ?? '2026-12-03T00:00:00.000Z',
      ready: LEGAL_DOCUMENTS.every((document) => document.ready),
      documents: LEGAL_DOCUMENTS
    };
  }

  async document(kind: LegalDocumentKind, organizationId: string) {
    const policy = await this.currentPolicy(organizationId);
    const document = LEGAL_DOCUMENTS.find((candidate) => candidate.kind === kind);
    if (!document) throw new ValidationFailedError('Pravni dokument nije pronađen.');
    const version =
      kind === 'terms' || kind === 'withdrawal' ? PURCHASE_TERMS_VERSION : policy.version;
    return { ...document, version, policyReady: policy.ready };
  }

  async recordConsent(input: {
    organizationId: string;
    receipt?: string | undefined;
    customerId?: string | null | undefined;
    policyVersion?: string | undefined;
    categories: ConsentCategories;
    action?: 'granted' | 'updated' | 'revoked' | 'policy_reset' | undefined;
    source?: string | undefined;
  }): Promise<{ receipt: string; version: string; categories: ConsentCategories }> {
    const policy = await this.currentPolicy(input.organizationId);
    if (input.policyVersion !== policy.version && Object.values(input.categories).some(Boolean)) {
      throw new ValidationFailedError(
        'Politika privatnosti je ažurirana. Osvežite stranicu i ponovo izaberite dozvole.'
      );
    }
    const receipt = validReceipt(input.receipt) ? input.receipt! : randomToken();
    const action = input.action ?? 'granted';
    const categories = {
      preferences: Boolean(input.categories.preferences),
      externalGoogle: Boolean(input.categories.externalGoogle),
      analytics: Boolean(input.categories.analytics)
    };
    await this.database.pool.query(
      `INSERT INTO privacy_consent_events (
         organization_id, receipt_hash, customer_id, policy_version,
         preferences_allowed, external_google_allowed, analytics_allowed, action, source, retain_until
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + interval '5 years')`,
      [
        input.organizationId,
        sha256(receipt),
        input.customerId ?? null,
        policy.version,
        categories.preferences,
        categories.externalGoogle,
        categories.analytics,
        action,
        input.source ?? 'storefront_web'
      ]
    );
    return { receipt, version: policy.version, categories };
  }

  async subscribeNewsletter(input: {
    signup?: { firstName: string; lastName: string; browserKey: string };
    organizationId: string;
    email: string;
    source: string;
    customerId?: string | null | undefined;
  }) {
    const email = normalizeEmail(input.email);
    if (input.signup)
      await consumeLoginAttempt(
        this.config,
        'welcome-account:' + input.organizationId + ':' + sha256(email)
      );
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const saved = await client.query<{ id: string }>(
        `INSERT INTO newsletter_subscribers (organization_id, email, source, active, consent_status,
           consent_version, consented_at)
         VALUES ($1,$2,$3,true,'explicit',$4,now())
         ON CONFLICT (organization_id, normalized_email) DO UPDATE SET
           active = true, source = EXCLUDED.source, consent_status = 'explicit',
           consent_version = EXCLUDED.consent_version, consented_at = now(),
           last_confirmation_hash = NULL, confirmation_token_hash = NULL,
           confirmation_expires_at = NULL, confirmed_at = NULL, welcome_queued_at = NULL,
           signup_first_name = NULL, signup_last_name = NULL, signup_browser_hash = NULL, signup_customer_id = NULL,
           revoked_at = NULL, updated_at = now()
         WHERE NOT newsletter_subscribers.active
         RETURNING id`,
        [input.organizationId, email, input.source, NEWSLETTER_CONSENT_VERSION]
      );
      const subscriber = saved.rows[0];
      if (subscriber) {
        await this.recordMarketingEvent(
          {
            organizationId: input.organizationId,
            contact: email,
            customerId: input.customerId,
            newsletterSubscriberId: subscriber.id,
            purpose: 'newsletter',
            action: 'granted',
            policyVersion: NEWSLETTER_CONSENT_VERSION,
            source: input.source
          },
          client
        );
      }
      if (subscriber || input.signup) {
        await this.queueWelcomeEmail(
          client,
          input.organizationId,
          email,
          input.customerId,
          input.signup
        );
      }
      return {
        active: true,
        alreadySubscribed: !subscriber,
        welcomeEmailQueued: Boolean(subscriber),
        requiresConfirmation: false
      };
    });
  }

  async sendNewsletterVerification(organizationId: string, address: string) {
    const email = normalizeEmail(address);
    await new TransactionManager(this.database.pool, this.logger).run((client) =>
      this.queueWelcomeEmail(client, organizationId, email)
    );
    return { status: 'queued' as const };
  }

  private async queueWelcomeEmail(
    client: DbClient,
    organizationId: string,
    email: string,
    customerId?: string | null,
    signup?: { firstName: string; lastName: string; browserKey: string }
  ) {
    const token = randomToken();
    const tokenHash = sha256(token);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const pending = await client.query<{ id: string; signup_customer_id: string | null }>(
      `UPDATE newsletter_subscribers SET confirmation_token_hash = $3,
           confirmation_expires_at = $4, welcome_queued_at = now(), updated_at = now(),
           signup_first_name = $5, signup_last_name = $6, signup_browser_hash = $7,
           signup_customer_id = (SELECT id FROM customers WHERE $5::text IS NOT NULL
             AND organization_id = $1 AND normalized_email = $2 AND deleted_at IS NULL)
         WHERE organization_id = $1 AND normalized_email = $2 AND active
           AND (signup_first_name IS NULL OR $5::text IS NOT NULL OR confirmation_expires_at <= now())
           AND (welcome_queued_at IS NULL OR welcome_queued_at <= now() - interval '1 minute'
                OR (signup_first_name IS NULL AND $5::text IS NOT NULL))
           AND ($5::text IS NOT NULL OR confirmed_at IS NULL OR confirmed_at <= now() - interval '1 minute')
         RETURNING id, signup_customer_id`,
      [
        organizationId,
        email,
        tokenHash,
        expiresAt,
        signup?.firstName ?? null,
        signup?.lastName ?? null,
        signup ? sha256(signup.browserKey) : null
      ]
    );
    const subscriber = pending.rows[0];
    if (!subscriber) return;
    const url = new URL('/newsletter-confirm', this.config.STOREFRONT_PUBLIC_BASE_URL);
    if (signup) url.hash = new URLSearchParams({ welcome: token }).toString();
    else url.searchParams.set('token', token);
    const code = await this.welcomeCodeFor(
      { organizationId, email, customerId: subscriber.signup_customer_id ?? customerId },
      client
    );
    await this.email.posaljiPorukuDobrodoslice(
      {
        recipient: email,
        accountSignup: Boolean(signup),
        confirmationUrl: url.toString(),
        tokenHash,
        expiresAt,
        odjavaUrl: this.odjavaUrlNovosti(subscriber.id),
        newsletterSubscriberId: subscriber.id,
        ...(code ? { kodDobrodoslice: code } : {})
      },
      client
    );
  }

  async confirmNewsletter(
    organizationId: string,
    token: string,
    client: DbClient,
    signup?: { email?: string | undefined; browserKey?: string | undefined }
  ) {
    const found = await client.query<{
      id: string;
      email: string;
      organization_id: string;
      consent_version: string;
      active: boolean;
      repeated: boolean;
      signup_first_name: string | null;
      signup_last_name: string | null;
      signup_customer_id: string | null;
    }>(
      `SELECT *, (last_confirmation_hash = $1 AND active AND confirmed_at > now() - interval '24 hours') AS repeated
       FROM newsletter_subscribers WHERE organization_id = $2 AND (
         ($3::text IS NULL AND $4::text IS NULL AND signup_first_name IS NULL) OR
         ((normalized_email = $3 OR signup_browser_hash = $4) AND signup_first_name IS NOT NULL AND confirmation_token_hash = $1)
       ) AND (
         (confirmation_token_hash = $1 AND confirmation_expires_at > now() AND revoked_at IS NULL)
         OR (last_confirmation_hash = $1 AND active AND confirmed_at > now() - interval '24 hours'))
       FOR UPDATE`,
      [
        sha256(token),
        organizationId,
        signup?.email?.trim().toLowerCase() ?? null,
        signup?.browserKey ? sha256(signup.browserKey) : null
      ]
    );
    const subscriber = found.rows[0];
    if (!subscriber)
      throw new ValidationFailedError(
        'Link je istekao ili je povučen. Zatražite novi verifikacioni link.'
      );
    if (!subscriber.repeated) {
      await client.query(
        `UPDATE newsletter_subscribers SET active = true, confirmed_at = now(), updated_at = now(),
        last_confirmation_hash = confirmation_token_hash, confirmation_token_hash = NULL, confirmation_expires_at = NULL,
        signup_first_name = NULL, signup_last_name = NULL, signup_customer_id = NULL, signup_browser_hash = NULL,
        revoked_at = NULL WHERE id = $1`,
        [subscriber.id]
      );
      if (!subscriber.active) {
        await this.recordMarketingEvent(
          {
            organizationId,
            contact: subscriber.email,
            newsletterSubscriberId: subscriber.id,
            purpose: 'newsletter',
            action: 'granted',
            policyVersion: subscriber.consent_version,
            source: 'email_confirmation'
          },
          client
        );
      }
    }
    return subscriber;
  }

  async welcomeCodeFor(
    input: {
      organizationId: string;
      email: string;
      customerId?: string | null | undefined;
    },
    client: DbClient = this.database.pool
  ): Promise<string | null> {
    const result = await client.query<{ has_orders: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM orders
         WHERE organization_id = $1
           AND deleted_at IS NULL
           AND (
             lower(customer_email) = $2
             OR ($3::uuid IS NOT NULL AND customer_id = $3::uuid)
           )
       ) AS has_orders`,
      [input.organizationId, normalizeEmail(input.email), input.customerId ?? null]
    );
    return result.rows[0]?.has_orders === false &&
      (await this.promotions.welcomeCodeAvailable(input.organizationId, KOD_DOBRODOSLICE, client))
      ? KOD_DOBRODOSLICE
      : null;
  }

  async newsletterStatus(input: { organizationId: string; email: string | null | undefined }) {
    if (!input.email) return { active: false };
    const result = await this.database.pool.query<{ active: boolean }>(
      `SELECT active FROM newsletter_subscribers
       WHERE organization_id = $1 AND normalized_email = lower($2)
       LIMIT 1`,
      [input.organizationId, normalizeEmail(input.email)]
    );
    return { active: result.rows[0]?.active === true };
  }

  async newsletterSubscriber(input: { organizationId: string; email: string }) {
    const result = await this.database.pool.query<{ id: string; active: boolean }>(
      `SELECT id, active FROM newsletter_subscribers
       WHERE organization_id = $1 AND normalized_email = lower($2)
       LIMIT 1`,
      [input.organizationId, normalizeEmail(input.email)]
    );
    return result.rows[0] ?? null;
  }

  async unsubscribeNewsletterById(input: {
    organizationId: string;
    subscriberId: string;
    source: string;
    customerId?: string | null | undefined;
  }): Promise<boolean> {
    const result = await this.database.pool.query<{
      id: string;
      email: string;
      customer_id: string | null;
    }>(
      `UPDATE newsletter_subscribers
       SET active = false, revoked_at = COALESCE(revoked_at, now()), updated_at = now(),
           confirmation_token_hash = NULL, confirmation_expires_at = NULL, last_confirmation_hash = NULL,
           signup_first_name = NULL, signup_last_name = NULL, signup_customer_id = NULL, signup_browser_hash = NULL
       WHERE organization_id = $1 AND id = $2 AND (active OR confirmation_token_hash IS NOT NULL)
       RETURNING id, email, NULL::uuid AS customer_id`,
      [input.organizationId, input.subscriberId]
    );
    const row = result.rows[0];
    if (!row) return false;
    await this.recordMarketingEvent({
      organizationId: input.organizationId,
      contact: row.email,
      customerId: input.customerId,
      newsletterSubscriberId: row.id,
      purpose: 'newsletter',
      action: 'revoked',
      source: input.source
    });
    return true;
  }

  async unsubscribeNewsletterToken(token: string): Promise<boolean> {
    const subscriberId = this.verifySignedToken('newsletter', token);
    const row = await this.database.pool.query<{ organization_id: string }>(
      `SELECT organization_id FROM newsletter_subscribers WHERE id = $1 LIMIT 1`,
      [subscriberId]
    );
    const organizationId = row.rows[0]?.organization_id;
    if (!organizationId) return false;
    return this.unsubscribeNewsletterById({
      organizationId,
      subscriberId,
      source: 'email_unsubscribe'
    });
  }

  async resolveAlertContact(input: {
    organizationId: string;
    email?: string | undefined;
    managementToken?: string | undefined;
    acceptedTerms?: boolean | undefined;
    policyVersion?: string | undefined;
  }): Promise<AlertContact> {
    if (input.managementToken) {
      const current = await this.alertContactByToken(input.organizationId, input.managementToken);
      if (!current.termsAccepted && input.acceptedTerms !== true) {
        throw new ValidationFailedError('Potvrdite uslove korišćenja i politiku privatnosti.');
      }
      if (!current.termsAccepted && input.acceptedTerms === true) {
        await this.database.pool.query(
          `UPDATE product_alert_contacts
           SET terms_accepted_at = now(), policy_version = $3, updated_at = now()
           WHERE organization_id = $1 AND id = $2`,
          [input.organizationId, current.id, input.policyVersion ?? LEGAL_POLICY_VERSION]
        );
        current.termsAccepted = true;
      }
      return current;
    }

    throw new ValidationFailedError(
      'Potvrdite email preko linka iz poruke pre upravljanja obaveštenjima.'
    );
  }

  async alertContactByToken(
    organizationId: string,
    managementToken: string,
    client: DbClient = this.database.pool
  ): Promise<AlertContact> {
    const result = await client.query<{
      id: string;
      email: string;
      terms_accepted_at: Date | null;
    }>(
      `SELECT id, email, terms_accepted_at
       FROM product_alert_contacts
       WHERE organization_id = $1 AND management_token_hash = $2 AND verified_at IS NOT NULL
       LIMIT 1`,
      [organizationId, sha256(managementToken)]
    );
    const row = result.rows[0];
    if (!row) throw new ValidationFailedError('Sačuvani podaci za obaveštenje više nisu dostupni.');
    return {
      id: row.id,
      email: row.email,
      maskedEmail: maskEmail(row.email),
      managementToken,
      termsAccepted: row.terms_accepted_at !== null
    };
  }

  async recordProductAlertConsent(
    input: {
      organizationId: string;
      contact: string;
      customerId?: string | null | undefined;
      subscriptionId: string;
      policyVersion?: string | undefined;
      source: string;
    },
    client: DbClient = this.database.pool
  ): Promise<void> {
    await this.recordMarketingEvent(
      {
        organizationId: input.organizationId,
        contact: input.contact,
        customerId: input.customerId,
        productAlertSubscriptionId: input.subscriptionId,
        purpose: 'product_alert',
        action: 'granted',
        policyVersion: input.policyVersion,
        source: input.source
      },
      client
    );
  }

  async revokeProductAlertSubscription(input: {
    organizationId: string;
    subscriptionId: string;
    source: string;
    customerId?: string | null | undefined;
    customerEmail?: string | null | undefined;
  }): Promise<boolean> {
    const result = await this.database.pool.query<{
      id: string;
      email: string | null;
      phone: string | null;
    }>(
      `UPDATE product_alert_subscriptions
       SET active = false, revoked_at = COALESCE(revoked_at, now()), updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND (active OR revoked_at IS NULL)
         AND ($3::uuid IS NULL OR customer_id = $3 OR normalized_email = lower($4))
       RETURNING id, email, phone`,
      [
        input.organizationId,
        input.subscriptionId,
        input.customerId ?? null,
        input.customerEmail ?? null
      ]
    );
    const row = result.rows[0];
    if (!row) return false;
    await this.recordMarketingEvent({
      organizationId: input.organizationId,
      contact: row.email ?? row.phone ?? '',
      customerId: input.customerId,
      productAlertSubscriptionId: row.id,
      purpose: 'product_alert',
      action: 'revoked',
      source: input.source
    });
    return true;
  }

  async unsubscribeEmailAlerts(
    input: {
      organizationId: string;
      customerId?: string;
      email?: string | null;
      productId?: string;
      variantId?: string;
      source: string;
    },
    transaction?: DbClient
  ): Promise<number> {
    const revoke = async (client: DbClient) => {
      if (input.email) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          'wishlist-email:' + input.organizationId + ':' + input.email.toLowerCase()
        ]);
        if (!input.productId && !input.variantId) {
          await client.query(
            `DELETE FROM wishlist_alert_preferences
            WHERE organization_id=$1 AND channel='email' AND contact=lower($2)`,
            [input.organizationId, input.email]
          );
        }
        await client.query(
          `UPDATE product_alert_confirmations SET expires_at=now()
          WHERE organization_id=$1 AND email=lower($2) AND used_at IS NULL AND expires_at>now()
            AND ($3::text IS NULL OR intent->>'productId'=$3)
            AND ($4::text IS NULL OR intent->>'variantId'=$4)`,
          [input.organizationId, input.email, input.productId ?? null, input.variantId ?? null]
        );
      }
      const rows = await client.query<{ id: string; email: string }>(
        `UPDATE product_alert_subscriptions
         SET active=false, revoked_at=now(), updated_at=now()
         WHERE id IN (
           SELECT id FROM product_alert_subscriptions
           WHERE organization_id=$1 AND delivery_channel='email' AND revoked_at IS NULL
             AND (customer_id=$2 OR normalized_email=lower($3))
             AND ($4::uuid IS NULL OR product_id=$4) AND ($5::uuid IS NULL OR variant_id=$5)
           ORDER BY product_id, variant_id, id FOR UPDATE
         )
         RETURNING id,email`,
        [
          input.organizationId,
          input.customerId ?? null,
          input.email ?? null,
          input.productId ?? null,
          input.variantId ?? null
        ]
      );
      for (const row of rows.rows) {
        await this.recordMarketingEvent(
          {
            organizationId: input.organizationId,
            contact: row.email,
            customerId: input.customerId,
            productAlertSubscriptionId: row.id,
            purpose: 'product_alert',
            action: 'revoked',
            source: input.source
          },
          client
        );
      }
      return rows.rows.length;
    };
    return transaction
      ? revoke(transaction)
      : new TransactionManager(this.database.pool, this.logger).run(revoke);
  }

  async unsubscribeProductAlertToken(
    token: string,
    scope: 'subscription' | 'watch' | 'all' = 'subscription'
  ): Promise<boolean> {
    const subscriptionId = this.verifySignedToken('product_alert', token);
    const result = await this.database.pool.query<{
      organization_id: string;
      email: string | null;
      product_id: string;
      variant_id: string;
    }>(
      `SELECT organization_id,email,product_id,variant_id FROM product_alert_subscriptions
        WHERE id=$1`,
      [subscriptionId]
    );
    const row = result.rows[0];
    if (!row) return false;
    if (scope === 'subscription')
      return this.revokeProductAlertSubscription({
        organizationId: row.organization_id,
        subscriptionId,
        source: 'email_unsubscribe'
      });
    if (!row.email) return false;
    return (
      (await this.unsubscribeEmailAlerts({
        organizationId: row.organization_id,
        email: row.email,
        ...(scope === 'watch' ? { productId: row.product_id, variantId: row.variant_id } : {}),
        source: scope === 'all' ? 'email_unsubscribe_all' : 'email_unsubscribe'
      })) > 0
    );
  }

  async customerSnapshot(input: {
    organizationId: string;
    customerId: string;
    email: string | null;
  }) {
    const [newsletter, alerts] = await Promise.all([
      this.newsletterStatus({ organizationId: input.organizationId, email: input.email }),
      this.database.pool.query<{
        id: string;
        product_id: string;
        variant_id: string;
        alert_type: 'back_in_stock' | 'price_change';
        created_at: Date;
        product_name: string;
        variant_name: string | null;
        product_slug: string;
        brand_name: string | null;
        price: number | null;
        currency: string | null;
        image_url: string | null;
      }>(
        `SELECT alert.id, alert.product_id, alert.variant_id, alert.alert_type, alert.created_at,
                    product.name AS product_name, variant.name AS variant_name, product.slug AS product_slug, brand.name AS brand_name,
                    COALESCE(active_sale.amount_minor, variant.current_price_amount)::double precision / 100 AS price,
                    variant.currency, product_image.public_url AS image_url
             FROM product_alert_subscriptions alert
             JOIN products product
               ON product.id = alert.product_id AND product.organization_id = alert.organization_id
             JOIN product_variants variant
               ON variant.id = alert.variant_id AND variant.organization_id = alert.organization_id
             LEFT JOIN brands brand
               ON brand.id = product.brand_id AND brand.organization_id = product.organization_id
             LEFT JOIN LATERAL (
               SELECT price.amount_minor
               FROM variant_prices price
               WHERE price.organization_id = variant.organization_id AND price.variant_id = variant.id
                 AND price.price_type = 'sale' AND price.valid_from <= now()
                 AND price.cancelled_at IS NULL
                 AND (price.valid_until IS NULL OR price.valid_until > now())
               ORDER BY price.valid_from DESC, price.created_at DESC
               LIMIT 1
             ) active_sale ON true
             LEFT JOIN LATERAL (
               SELECT media.public_url
               FROM product_media link
               JOIN media_assets media ON media.id = link.media_asset_id AND media.status = 'ready'
               WHERE link.organization_id = product.organization_id AND link.product_id = product.id
               ORDER BY link.is_primary DESC, link.position ASC, link.id
               LIMIT 1
             ) product_image ON true
             WHERE alert.organization_id = $1 AND alert.active AND alert.delivery_channel='email' AND alert.revoked_at IS NULL
               AND (alert.customer_id = $2 OR alert.normalized_email = lower($3))
             ORDER BY alert.created_at DESC`,
        [input.organizationId, input.customerId, input.email]
      )
    ]);
    return {
      newsletter,
      alerts: alerts.rows.map((row) => ({
        id: row.id,
        channel: 'email' as const,
        productId: row.product_id,
        variantId: row.variant_id,
        type: row.alert_type,
        createdAt: row.created_at,
        name: [row.product_name, row.variant_name !== row.product_name ? row.variant_name : null]
          .filter(Boolean)
          .join(' — '),
        slug: row.product_slug,
        brand: row.brand_name,
        price: row.price,
        currency: row.currency,
        image: row.image_url
      }))
    };
  }

  odjavaUrlNovosti(subscriberId: string): string {
    return `${this.apiBase()}/privacy/unsubscribe/newsletter?token=${encodeURIComponent(
      this.signedToken('newsletter', subscriberId)
    )}`;
  }

  productAlertUnsubscribeUrl(subscriptionId: string): string {
    return `${this.apiBase()}/privacy/unsubscribe/product-alert?token=${encodeURIComponent(
      this.signedToken('product_alert', subscriptionId)
    )}`;
  }

  private async recordMarketingEvent(
    input: {
      organizationId: string;
      contact: string;
      customerId?: string | null | undefined;
      newsletterSubscriberId?: string | undefined;
      productAlertSubscriptionId?: string | undefined;
      purpose: 'newsletter' | 'product_alert';
      action: 'granted' | 'renewed' | 'revoked' | 'legacy';
      policyVersion?: string | undefined;
      source: string;
    },
    client: DbClient = this.database.pool
  ): Promise<void> {
    const subjectEmailHash = sha256(
      input.contact.includes('@')
        ? normalizeEmail(input.contact)
        : input.contact.replace(/[\s()-]/g, '')
    );
    await client.query(
      `INSERT INTO marketing_consent_events (
         organization_id, subject_email_hash, customer_id, newsletter_subscriber_id,
         product_alert_subscription_id, purpose, action, policy_version, source, retain_until
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                 CASE WHEN $10 THEN now() + interval '3 years' ELSE NULL END)`,
      [
        input.organizationId,
        subjectEmailHash,
        input.customerId ?? null,
        input.newsletterSubscriberId ?? null,
        input.productAlertSubscriptionId ?? null,
        input.purpose,
        input.action,
        input.policyVersion ?? null,
        input.source,
        input.action === 'revoked'
      ]
    );
    // Consent evidence is append-only. The revocation event carries its own
    // three-year retention deadline instead of rewriting the earlier grant.
  }

  private apiBase(): string {
    const base = this.config.API_PUBLIC_BASE_URL.replace(/\/$/, '').replace(/\/api\/v1$/, '');
    return `${base}/api/v1`;
  }

  private signedToken(kind: 'newsletter' | 'product_alert', id: string): string {
    const signature = createHmac('sha256', this.signingSecret())
      .update(`${kind}:${id}`)
      .digest('base64url');
    return `${id}.${signature}`;
  }

  private verifySignedToken(kind: 'newsletter' | 'product_alert', token: string): string {
    const [id, signature, ...extra] = token.split('.');
    if (!id || !signature || extra.length || !isUuid(id)) {
      throw new ValidationFailedError('Link za odjavu nije važeći.');
    }
    const expected = createHmac('sha256', this.signingSecret())
      .update(`${kind}:${id}`)
      .digest('base64url');
    const provided = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (provided.length !== expectedBuffer.length || !timingSafeEqual(provided, expectedBuffer)) {
      throw new ValidationFailedError('Link za odjavu nije važeći.');
    }
    return id;
  }

  private signingSecret(): string {
    const secret = this.config.PRIVACY_TOKEN_SECRET || this.config.JWT_ACCESS_SECRET;
    if (!secret) throw new Error('PRIVACY_TOKEN_SECRET or JWT_ACCESS_SECRET is required.');
    return secret;
  }
}

function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

function validReceipt(value: string | undefined): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{24,160}$/.test(value);
}

function normalizeEmail(value: string | undefined | null): string {
  const email = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationFailedError('Unesite ispravnu email adresu.');
  }
  return email;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function maskEmail(value: string): string {
  const [local = '', domain = ''] = value.split('@');
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${'•'.repeat(Math.max(1, local.length - visible.length))}@${domain}`;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export const PRIVACY_RETENTION = {
  consentYears: CONSENT_RETENTION_YEARS,
  marketingProofYears: MARKETING_PROOF_RETENTION_YEARS
};
