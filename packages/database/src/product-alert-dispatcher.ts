import type { AppConfig } from '@daja/config';
import type { Logger } from '@daja/observability';
import { brandedEmail, emailPreheader } from '@daja/shared';
import { StorefrontRepository, type ProductAlertNotification } from './storefront.js';
import { TransactionManager } from './transaction.js';
import type { Database, DbClient } from './pool.js';
import type { QueuedEmail } from './email.js';

type PriceAlertEventKind = 'sale_started' | 'regular_price_drop' | 'regular_price_increase';
export const WISHLIST_PRICE_COUPON_TEMPLATE = 'daja_price_regular_increase_coupon_v1';
export const WISHLIST_PRICE_COUPON_CONSENT = 'wishlist-price-coupon-v1';

interface PriceAlertEvent {
  kind: PriceAlertEventKind;
  previousPriceAmount: number;
  currentPriceAmount: number;
  saleValidFrom?: Date;
  saleValidUntil?: Date;
}

export class ProductAlertDispatcher {
  private dispatchingDueSales = false;
  private dispatchingDueRegularPrices = false;
  constructor(
    private readonly config: AppConfig,
    private readonly database: Database,
    private readonly logger: Logger,
    private readonly delivery: { send(input: QueuedEmail, client?: DbClient): Promise<void> },
    private readonly sms: {
      send(input: { phone: string; message: string; tag: string }): Promise<void>;
    },
    private readonly privacy: { productAlertUnsubscribeUrl(subscriptionId: string): string }
  ) {}

  async dispatchDueBackInStock(): Promise<void> {
    // Catch up after API interruption or a failed enqueue following an inventory commit.
    const targets = await this.database.pool.query<{ organization_id: string; variant_id: string }>(
      `SELECT s.organization_id, s.variant_id FROM product_alert_subscriptions s
       JOIN product_variants v ON v.id = s.variant_id AND v.organization_id = s.organization_id
       JOIN products p ON p.id = s.product_id AND p.organization_id = s.organization_id
       WHERE s.active AND s.alert_type = 'back_in_stock' AND s.delivery_channel = 'email' AND s.revoked_at IS NULL
         AND v.active AND v.published AND v.deleted_at IS NULL AND p.active AND p.published AND p.deleted_at IS NULL
         AND (SELECT COALESCE(sum(b.quantity), 0) FROM inventory_balances b
           WHERE b.organization_id = s.organization_id AND b.variant_id = s.variant_id) > 0
       GROUP BY s.organization_id, s.variant_id ORDER BY min(s.created_at) LIMIT 100`
    );
    for (const target of targets.rows) {
      try {
        await this.notifyBackInStock({
          organizationId: target.organization_id,
          variantId: target.variant_id,
          deliveryChannel: 'email'
        });
      } catch (error) {
        this.logger.error(
          { err: error, variantId: target.variant_id },
          'Back-in-stock catch-up failed'
        );
      }
    }
  }

  async notifyBackInStock(input: {
    organizationId: string;
    variantId: string;
    deliveryChannel?: 'email';
  }): Promise<void> {
    const sms = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const alerts = await new StorefrontRepository(client).claimBackInStockProductAlerts(input);
        for (const alert of alerts)
          if (alert.deliveryChannel !== 'sms') await this.sendBackInStockEmail(alert, client);
        return alerts.filter((alert) => alert.deliveryChannel === 'sms');
      }
    );
    await Promise.all(sms.map((alert) => this.sendBackInStockSms(alert)));
  }

  notifyPriceChanged(_input: {
    organizationId: string;
    variantId: string;
    previousPriceAmount: number;
    currentPriceAmount: number;
  }): Promise<void> {
    // The database trigger has queued (or refreshed) exactly one debounced
    // event for this variant. The minute scheduler sends it only after the
    // ten-minute quiet period and after it verifies the price is still current.
    return Promise.resolve();
  }

  async dispatchDueRegularPriceChanges(): Promise<void> {
    if (this.dispatchingDueRegularPrices) return;
    this.dispatchingDueRegularPrices = true;
    try {
      const organizationId = this.config.PUBLIC_ORGANIZATION_ID;
      if (
        organizationId &&
        this.config.WHATSAPP_WISHLIST_PRICE_COUPONS_ENABLED &&
        this.config.WHATSAPP_WISHLIST_PRICE_COUPON_TEMPLATE_APPROVED
      ) {
        await new TransactionManager(this.database.pool, this.logger)
          .run((client) =>
            ProductAlertDispatcher.queueDueWishlistPriceCoupons(client, organizationId)
          )
          .catch((error) =>
            this.logger.error({ err: error }, 'Unable to queue WhatsApp wishlist coupons')
          );
      }
      const sms: Array<() => Promise<void>> = [];
      await new TransactionManager(this.database.pool, this.logger).run(async (client) => {
        const changes = await new StorefrontRepository(client).claimDueRegularPriceAlerts();
        await Promise.all(
          changes.map(async (change) => {
            await this.sendPriceAlertEvent(
              change.organizationId,
              change.variantId,
              {
                kind:
                  change.previousPriceAmount > change.currentPriceAmount
                    ? 'regular_price_drop'
                    : 'regular_price_increase',
                previousPriceAmount: change.previousPriceAmount,
                currentPriceAmount: change.currentPriceAmount
              },
              client,
              sms
            );
          })
        );
      });
      await Promise.all(sms.map((send) => send()));
    } catch (error) {
      this.logger.error({ err: error }, 'Unable to dispatch due regular price alerts');
    } finally {
      this.dispatchingDueRegularPrices = false;
    }
  }

  static async queueDueWishlistPriceCoupons(client: DbClient, organizationId: string) {
    const events = await client.query<{ id: string }>(
      `WITH due AS (
      SELECT id FROM product_regular_price_alert_events
      WHERE organization_id=$1 AND available_at<=now() AND created_at>now()-interval '6 hours'
        AND whatsapp_coupon_checked_at IS NULL AND superseded_at IS NULL
        AND previous_price_amount>0 AND current_price_amount>previous_price_amount
      ORDER BY available_at,id LIMIT 25 FOR UPDATE SKIP LOCKED
    )
    UPDATE product_regular_price_alert_events e SET whatsapp_coupon_checked_at=now()
    FROM due WHERE e.id=due.id RETURNING e.id`,
      [organizationId]
    );
    for (const event of events.rows)
      await ProductAlertDispatcher.queueWishlistPriceCoupons(client, event.id);
  }

  private static async queueWishlistPriceCoupons(client: DbClient, eventId: string) {
    await client.query(
      `WITH eligible_price AS (
      SELECT e.*, v.product_id, v.name AS variant_name, v.currency, p.name,
        e.current_price_amount - e.previous_price_amount AS discount
      FROM product_regular_price_alert_events e
      JOIN product_variants v ON v.id = e.variant_id AND v.organization_id = e.organization_id
      JOIN products p ON p.id = v.product_id AND p.organization_id = e.organization_id
      WHERE e.id = $1 AND v.current_price_amount = e.current_price_amount AND v.currency = 'RSD'
        AND v.active AND v.published AND v.deleted_at IS NULL AND p.active AND p.published AND p.deleted_at IS NULL
        AND p.published_at <= e.created_at - interval '30 days'
        AND NOT EXISTS (
          SELECT 1 FROM product_regular_price_alert_events h
          WHERE h.organization_id = e.organization_id AND h.variant_id = e.variant_id
            AND h.created_at BETWEEN e.created_at - interval '30 days' AND e.created_at
            AND least(h.previous_price_amount, h.current_price_amount) < e.previous_price_amount
        ) AND NOT EXISTS (
          SELECT 1 FROM variant_prices sale WHERE sale.organization_id = e.organization_id AND sale.variant_id = e.variant_id
            AND sale.price_type = 'sale' AND sale.valid_from <= now()
            AND least(sale.valid_until, coalesce(sale.cancelled_at, sale.valid_until)) > e.created_at - interval '30 days'
            AND (sale.amount_minor < e.previous_price_amount OR
              (sale.cancelled_at IS NULL AND sale.valid_until > now() AND sale.amount_minor < e.current_price_amount))
        )
    ), candidates AS MATERIALIZED (
      SELECT DISTINCT ON (c.id) e.*, c.id AS customer_id, s.id AS subscription_id, s.watch_code,
        gen_random_uuid() AS promotion_id, upper(encode(gen_random_bytes(7), 'hex')) AS code
      FROM eligible_price e
      JOIN customer_wishlist_items w ON w.organization_id = e.organization_id AND w.product_id = e.product_id
        AND (nullif(w.item_snapshot->>'variantId', '') IS NULL OR w.item_snapshot->>'variantId' = e.variant_id::text)
      JOIN customers c ON c.id = w.customer_id AND c.organization_id = e.organization_id
        AND c.active AND c.deleted_at IS NULL AND c.phone_verified
      JOIN wishlist_alert_preferences pref ON pref.organization_id = e.organization_id AND pref.customer_id = c.id
        AND pref.channel = 'whatsapp' AND pref.contact = c.phone
        AND pref.price_coupon_consent_at <= e.created_at AND pref.price_coupon_consent_version = $3
      JOIN whatsapp_subscriptions s ON s.organization_id = e.organization_id AND s.wishlist_customer_id = c.id
        AND s.phone = c.phone AND s.variant_id = e.variant_id AND s.purpose = 'price_change'
        AND s.active AND s.revoked_at IS NULL AND s.confirmed_at IS NOT NULL AND s.watch_code IS NOT NULL
      WHERE NOT EXISTS (SELECT 1 FROM wishlist_price_coupons x WHERE x.price_event_id = e.id AND x.customer_id = c.id)
      ORDER BY c.id, s.id
    ), codes AS (
      INSERT INTO promotions (id, organization_id, code, name, active, discount_type, discount_value,
        protected_unit_price, login_requirement, total_usage_limit, per_customer_usage_limit, product_rules)
      SELECT promotion_id, organization_id, code, 'Lični kupon za sat sa liste želja', false, 'fixed', discount,
        previous_price_amount, 'authenticated', 1, 1, jsonb_build_object('include', jsonb_build_object('variantIds', jsonb_build_array(variant_id)))
      FROM candidates RETURNING id
    ), targets AS (
      INSERT INTO promotion_customer_targets (promotion_id, customer_id, target_type)
      SELECT c.promotion_id, c.customer_id, 'include' FROM candidates c JOIN codes ON codes.id = c.promotion_id
    ), messages AS (
      INSERT INTO whatsapp_deliveries (subscription_id, dedupe_key, template_name, parameters, expires_at)
      SELECT c.subscription_id, 'price-coupon:' || c.id || ':' || c.customer_id, $2,
        jsonb_build_array(left(concat_ws(' — ', c.name, nullif(c.variant_name, c.name)), 160),
          c.previous_price_amount, c.current_price_amount, c.discount, c.code, c.watch_code::text),
        now() + interval '6 hours'
      FROM candidates c JOIN codes ON codes.id = c.promotion_id
      RETURNING id, dedupe_key
    )
    INSERT INTO wishlist_price_coupons (price_event_id, customer_id, promotion_id, delivery_id, variant_id, regular_price_at_issue)
    SELECT c.id, c.customer_id, c.promotion_id, m.id, c.variant_id, c.current_price_amount FROM candidates c
    JOIN messages m ON m.dedupe_key = 'price-coupon:' || c.id || ':' || c.customer_id`,
      [eventId, WISHLIST_PRICE_COUPON_TEMPLATE, WISHLIST_PRICE_COUPON_CONSENT]
    );
  }

  async dispatchDueSaleStarts(): Promise<void> {
    if (this.dispatchingDueSales) return;
    this.dispatchingDueSales = true;
    try {
      const sms: Array<() => Promise<void>> = [];
      await new TransactionManager(this.database.pool, this.logger).run(async (client) => {
        const sales = await new StorefrontRepository(client).claimDueSalePriceAlerts();
        await Promise.all(
          sales.map((sale) =>
            this.sendPriceAlertEvent(
              sale.organizationId,
              sale.variantId,
              {
                kind: 'sale_started',
                previousPriceAmount: sale.regularPriceAmount,
                currentPriceAmount: sale.salePriceAmount,
                saleValidFrom: sale.validFrom,
                saleValidUntil: sale.validUntil
              },
              client,
              sms
            )
          )
        );
      });
      await Promise.all(sms.map((send) => send()));
    } catch (error) {
      this.logger.error({ err: error }, 'Unable to dispatch due sale price alerts');
    } finally {
      this.dispatchingDueSales = false;
    }
  }

  private async sendBackInStockEmail(
    alert: ProductAlertNotification,
    client?: DbClient
  ): Promise<void> {
    if (!alert.email) return;
    const name = productName(alert);
    const url = this.productUrl(alert.slug);
    await this.delivery.send(
      {
        organizationId: alert.organizationId,
        recipients: [alert.email],
        fromEmail: this.fromEmail(),
        subject: `${name} je ponovo na stanju | DajaShop`,
        text: [
          `Dobre vesti — ${name} je ponovo na stanju.`,
          `Trenutna cena: ${formatMoney(alert.currentPriceAmount, alert.currency)}.`,
          '',
          `Pogledajte proizvod: ${url}`,
          `Odjava od ovog obaveštenja: ${this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId)}`
        ].join('\n'),
        html: emailPage({
          title: 'Ponovo je na stanju',
          introduction: `Artikal <strong>${escapeHtml(name)}</strong>, za koji ste tražili obaveštenje, ponovo je dostupan.`,
          price: formatMoney(alert.currentPriceAmount, alert.currency),
          buttonLabel: 'Pogledajte proizvod',
          url,
          unsubscribeUrl: this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId),
          siteUrl: this.config.STOREFRONT_PUBLIC_BASE_URL
        }),
        productAlertSubscriptionId: alert.subscriptionId,
        unsubscribeUrl: this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId),
        tag: 'product-back-in-stock'
      },
      client
    );
  }

  private async sendPriceAlertEvent(
    organizationId: string,
    variantId: string,
    event: PriceAlertEvent,
    client: DbClient,
    sms: Array<() => Promise<void>>
  ): Promise<void> {
    const alerts = await new StorefrontRepository(client).claimPriceChangeProductAlerts({
      organizationId,
      variantId,
      previousPriceAmount: event.previousPriceAmount,
      currentPriceAmount: event.currentPriceAmount
    });
    for (const alert of alerts) {
      if (alert.deliveryChannel === 'sms') sms.push(() => this.sendPriceChangeSms(alert, event));
      else await this.sendPriceChangeEmail(alert, event, client);
    }
  }

  private async sendPriceChangeEmail(
    alert: ProductAlertNotification,
    event: PriceAlertEvent,
    client?: DbClient
  ): Promise<void> {
    if (!alert.email) return;
    const name = productName(alert);
    const url = this.productUrl(alert.slug);
    const previousPriceAmount = event.previousPriceAmount;
    const oldPrice = formatMoney(previousPriceAmount, alert.currency);
    const currentPrice = formatMoney(event.currentPriceAmount, alert.currency);
    const priceDropped = previousPriceAmount > event.currentPriceAmount;
    const savings = priceDropped
      ? formatMoney(previousPriceAmount - event.currentPriceAmount, alert.currency)
      : undefined;
    const discountPercent =
      priceDropped && previousPriceAmount > 0
        ? Math.round(((previousPriceAmount - event.currentPriceAmount) / previousPriceAmount) * 100)
        : undefined;
    const previousPriceLabel = event.kind === 'sale_started' ? 'Redovna cena' : 'Prethodna cena';
    const currentPriceLabel = event.kind === 'sale_started' ? 'Akcijska cena' : 'Nova cena';
    const brandUrl = this.brandUrl(alert.brand);
    await this.delivery.send(
      {
        organizationId: alert.organizationId,
        recipients: [alert.email],
        fromEmail: this.fromEmail(),
        subject: priceAlertSubject(event.kind, name),
        text: [
          priceAlertHeading(event.kind, name),
          `${previousPriceLabel}: ${oldPrice}`,
          `${currentPriceLabel}: ${currentPrice}`,
          ...(savings ? [`Ušteda: ${savings}`] : []),
          ...(event.saleValidFrom && event.saleValidUntil
            ? [
                `Akcija važi od ${formatSaleDate(event.saleValidFrom)} do ${formatSaleDate(event.saleValidUntil)}.`
              ]
            : []),
          '',
          `Pogledajte proizvod: ${url}`,
          `Odjava od ovog obaveštenja: ${this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId)}`
        ].join('\n'),
        html: priceChangeEmail({
          productName: name,
          brand: alert.brand,
          model: alert.variantName?.trim() || alert.sku,
          ...(brandUrl ? { brandUrl } : {}),
          emailAssetBaseUrl: this.emailAssetBaseUrl(),
          freeShippingThreshold: formatMoney(
            this.config.STOREFRONT_FREE_SHIPPING_THRESHOLD_RSD,
            alert.currency
          ),
          imageUrl: alert.imageUrl,
          previousPrice: oldPrice,
          currentPrice,
          ...(savings ? { savings } : {}),
          ...(discountPercent ? { discountPercent } : {}),
          kind: event.kind,
          ...(event.saleValidFrom ? { saleValidFrom: event.saleValidFrom } : {}),
          ...(event.saleValidUntil ? { saleValidUntil: event.saleValidUntil } : {}),
          url,
          unsubscribeUrl: this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId)
        }),
        productAlertSubscriptionId: alert.subscriptionId,
        unsubscribeUrl: this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId),
        tag: event.kind === 'sale_started' ? 'product-sale-start' : 'product-regular-price-change'
      },
      client
    );
  }

  private async sendBackInStockSms(alert: ProductAlertNotification): Promise<void> {
    if (!alert.phone) return;
    const name = productName(alert);
    const url = this.productUrl(alert.slug);
    await this.sms.send({
      phone: alert.phone,
      message: [
        `DajaShop: ${name} je ponovo na stanju.`,
        `Cena: ${formatMoney(alert.currentPriceAmount, alert.currency)}.`,
        url,
        `Odjava: ${this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId)}`
      ].join('\n'),
      tag: 'product-back-in-stock'
    });
  }

  private async sendPriceChangeSms(
    alert: ProductAlertNotification,
    event: PriceAlertEvent
  ): Promise<void> {
    if (!alert.phone) return;
    const name = productName(alert);
    const url = this.productUrl(alert.slug);
    const oldPrice = formatMoney(event.previousPriceAmount, alert.currency);
    const currentPrice = formatMoney(event.currentPriceAmount, alert.currency);
    await this.sms.send({
      phone: alert.phone,
      message: [
        `DajaShop: ${priceAlertHeading(event.kind, name)}`,
        `Pre: ${oldPrice}. Sada: ${currentPrice}.`,
        ...(event.saleValidUntil ? [`Akcija do: ${formatSaleDate(event.saleValidUntil)}.`] : []),
        url,
        `Odjava: ${this.privacy.productAlertUnsubscribeUrl(alert.subscriptionId)}`
      ].join('\n'),
      tag: event.kind === 'sale_started' ? 'product-sale-start' : 'product-regular-price-change'
    });
  }

  private productUrl(slug: string): string {
    return `${this.config.STOREFRONT_PUBLIC_BASE_URL.replace(/\/$/, '')}/product/${encodeURIComponent(slug)}`;
  }

  private brandUrl(brand: string | null): string | undefined {
    const normalizedBrand = brand?.trim();
    if (!normalizedBrand) return undefined;
    return `${this.config.STOREFRONT_PUBLIC_BASE_URL.replace(/\/$/, '')}/catalog?brand=${encodeURIComponent(normalizedBrand)}`;
  }

  private emailAssetBaseUrl(): string {
    return `${this.config.STOREFRONT_PUBLIC_BASE_URL.replace(/\/$/, '')}/images/email`;
  }

  private fromEmail(): string {
    const configured = this.config.SES_FROM_EMAIL;
    const address = rawEmailAddress(configured);
    return address ? `DajaShop <${address}>` : configured;
  }
}

function emailPage(input: {
  title: string;
  introduction: string;
  price: string;
  buttonLabel: string;
  url: string;
  unsubscribeUrl: string;
  siteUrl: string;
}): string {
  return brandedEmail({
    siteUrl: input.siteUrl,
    eyebrow: 'OBAVEŠTENJE O ARTIKLU',
    title: input.title,
    content:
      '<p>' +
      input.introduction +
      '</p><p style="font-size:28px;font-weight:bold">' +
      escapeHtml(input.price) +
      '</p>',
    button: { label: input.buttonLabel, url: input.url },
    unsubscribeUrl: input.unsubscribeUrl
  });
}

function priceChangeEmail(input: {
  productName: string;
  brand: string | null;
  model?: string | null;
  brandUrl?: string;
  emailAssetBaseUrl: string;
  freeShippingThreshold: string;
  imageUrl: string | null;
  previousPrice: string;
  currentPrice: string;
  savings?: string;
  discountPercent?: number;
  kind: PriceAlertEventKind;
  saleValidFrom?: Date;
  saleValidUntil?: Date;
  url: string;
  unsubscribeUrl: string;
}): string {
  const productName = escapeHtml(input.productName);
  const brand = input.brand?.trim() ? escapeHtml(input.brand.trim()) : '';
  const model = input.model?.trim() ? escapeHtml(input.model.trim()) : '';
  const url = escapeHtml(input.url);
  const brandUrl = input.brandUrl ? escapeHtml(input.brandUrl) : '';
  const emailAssetBaseUrl = escapeHtml(input.emailAssetBaseUrl.replace(/\/$/, ''));
  const unsubscribeUrl = escapeHtml(input.unsubscribeUrl);
  const saleStarted = input.kind === 'sale_started';
  const priceDropped = saleStarted || input.kind === 'regular_price_drop';
  const priceMessage = saleStarted
    ? 'Cena koju ste čekali je sada na akciji.'
    : priceDropped
      ? 'Redovna cena proizvoda koji pratite je sada niža.'
      : 'Redovna cena proizvoda koji pratite je upravo ažurirana.';
  const priceLabel = saleStarted
    ? 'AKCIJSKA CENA'
    : priceDropped
      ? 'NOVA, NIŽA REDOVNA CENA'
      : 'NOVA REDOVNA CENA';
  const buttonLabel = 'POGLEDAJ ARTIKAL →';
  const headline = saleStarted
    ? 'Dobra vest! 🎉'
    : priceDropped
      ? 'Dobra vest! 🎉'
      : 'Cena je ažurirana.';
  const brandBadge = brand
    ? '<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 13px"><tr><td bgcolor="#eef1f5" style="padding:6px 10px;background-color:#eef1f5;border-radius:7px">' +
      (brandUrl
        ? '<a href="' +
          brandUrl +
          '" style="color:#4b5563;font-size:11px;font-weight:800;letter-spacing:0.06em;text-decoration:none">' +
          brand +
          '</a>'
        : '<p style="margin:0;color:#4b5563;font-size:11px;font-weight:800;letter-spacing:0.06em">' +
          brand +
          '</p>') +
      '</td></tr></table>'
    : '';
  const modelBlock = model
    ? '<p class="price-model" style="margin:0 0 20px;color:#6b7280;font-size:20px;line-height:1.3;font-weight:400">' +
      model +
      '</p>'
    : '';
  const heroCopy = saleStarted
    ? 'Artikal koji pratite je sada <strong style="color:#e30613">na akciji.</strong>'
    : priceDropped
      ? 'Cena artikla koji pratite je sada <strong style="color:#e30613">niža.</strong>'
      : 'Redovna cena artikla koji pratite je upravo ažurirana.';
  const savingsBlock = input.savings
    ? '<tr><td class="price-savings" colspan="' +
      (input.discountPercent ? '2' : '1') +
      '" bgcolor="#f7f8fc" style="padding:0 14px 14px;background-color:#f7f8fc">' +
      '<p style="margin:0;color:#16853a;font-size:11px;font-weight:800;letter-spacing:0.04em">◇ UŠTEDA: ' +
      escapeHtml(input.savings) +
      '</p></td></tr>'
    : '';
  const discountBlock = input.discountPercent
    ? '<td class="price-discount-cell" align="center" valign="middle" width="82" bgcolor="#f7f8fc" style="width:82px;padding:12px 10px 12px 0;background-color:#f7f8fc"><table class="price-discount" role="presentation" width="72" height="66" cellspacing="0" cellpadding="0" border="0" bgcolor="#e30613" style="width:72px;height:66px;background-color:#e30613;border-radius:8px"><tr><td align="center" valign="middle" bgcolor="#e30613" style="width:72px;height:66px;background-color:#e30613;border-radius:8px">' +
      '<p style="margin:0;color:#ffffff;font-size:20px;line-height:1;font-weight:800">-' +
      input.discountPercent +
      '%</p><p style="margin:5px 0 0;color:#ffffff;font-size:10px;line-height:1;font-weight:800;letter-spacing:0.05em">' +
      (saleStarted ? 'POPUST' : 'NIŽA CENA') +
      '</p></td></tr></table></td>'
    : '';
  const urgencyBlock = priceDropped
    ? '<table class="price-drop-badge" role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto 16px"><tr><td bgcolor="#fdebed" style="padding:7px 10px;background-color:#fdebed;border-radius:14px">' +
      '<p style="margin:0;color:#e30613;font-size:11px;font-weight:800;letter-spacing:0.1em">' +
      (saleStarted ? 'AKCIJA JE POČELA' : 'CENA JE PALA') +
      '</p></td></tr></table>'
    : '';
  const salePeriodBlock =
    saleStarted && input.saleValidFrom && input.saleValidUntil
      ? '<p class="price-sale-period" style="margin:12px 0 0;color:#71717a;font-size:11px;line-height:1.45">Akcija traje od ' +
        escapeHtml(formatSaleDate(input.saleValidFrom)) +
        ' do ' +
        escapeHtml(formatSaleDate(input.saleValidUntil)) +
        '.</p>'
      : '';
  const productFeatureBlock = ''; // Only verified catalog specifications belong in customer emails.
  const benefitsBlock =
    '<table class="price-benefits" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f8f8fa" style="width:100%;margin:30px 0 0;background-color:#f8f8fa;border-radius:10px;overflow:hidden"><tr>' +
    '<td class="price-benefit" width="24%" valign="top" style="width:24%;padding:16px 10px 14px">' +
    '<img src="' +
    emailAssetBaseUrl +
    '/benefit-delivery.png" alt="" width="20" height="20" style="display:block;width:20px;height:20px;border:0;margin:0 0 8px" /><p class="price-benefit-title" style="margin:0;color:#111111;font-size:10px;line-height:1.25;font-weight:800">Besplatna dostava</p><p class="price-benefit-copy" style="margin:4px 0 0;color:#52525b;font-size:10px;line-height:1.35">za porudžbine<br>od ' +
    escapeHtml(input.freeShippingThreshold) +
    '</p></td>' +
    '<td class="price-benefit-divider" width="1" valign="middle" style="width:1px;padding:0"><table role="presentation" width="1" height="44" cellspacing="0" cellpadding="0" border="0" style="width:1px;height:44px"><tr><td bgcolor="#e1e3e8" style="width:1px;height:44px;background-color:#e1e3e8;font-size:0;line-height:0">&nbsp;</td></tr></table></td>' +
    '<td class="price-benefit" width="24%" valign="top" style="width:24%;padding:16px 10px 14px">' +
    '<img src="' +
    emailAssetBaseUrl +
    '/benefit-warranty.png" alt="" width="20" height="20" style="display:block;width:20px;height:20px;border:0;margin:0 0 8px" /><p class="price-benefit-title" style="margin:0;color:#111111;font-size:10px;line-height:1.25;font-weight:800">Podaci o garanciji</p><p class="price-benefit-copy" style="margin:4px 0 0;color:#52525b;font-size:10px;line-height:1.35">u opisu<br>izabranog artikla</p></td>' +
    '<td class="price-benefit-divider" width="1" valign="middle" style="width:1px;padding:0"><table role="presentation" width="1" height="44" cellspacing="0" cellpadding="0" border="0" style="width:1px;height:44px"><tr><td bgcolor="#e1e3e8" style="width:1px;height:44px;background-color:#e1e3e8;font-size:0;line-height:0">&nbsp;</td></tr></table></td>' +
    '<td class="price-benefit" width="24%" valign="top" style="width:24%;padding:16px 10px 14px">' +
    '<img src="' +
    emailAssetBaseUrl +
    '/benefit-return.png" alt="" width="20" height="20" style="display:block;width:20px;height:20px;border:0;margin:0 0 8px" /><p class="price-benefit-title" style="margin:0;color:#111111;font-size:10px;line-height:1.25;font-weight:800">Jednostavan povrat</p><p class="price-benefit-copy" style="margin:4px 0 0;color:#52525b;font-size:10px;line-height:1.35">14 dana pravo na<br>povrat</p></td>' +
    '<td class="price-benefit-divider" width="1" valign="middle" style="width:1px;padding:0"><table role="presentation" width="1" height="44" cellspacing="0" cellpadding="0" border="0" style="width:1px;height:44px"><tr><td bgcolor="#e1e3e8" style="width:1px;height:44px;background-color:#e1e3e8;font-size:0;line-height:0">&nbsp;</td></tr></table></td>' +
    '<td class="price-benefit" width="24%" valign="top" style="width:24%;padding:16px 10px 14px">' +
    '<img src="' +
    emailAssetBaseUrl +
    '/benefit-support.png" alt="" width="20" height="20" style="display:block;width:20px;height:20px;border:0;margin:0 0 8px" /><p class="price-benefit-title" style="margin:0;color:#111111;font-size:10px;line-height:1.25;font-weight:800">Korisnička podrška</p><p class="price-benefit-copy" style="margin:4px 0 0;color:#52525b;font-size:10px;line-height:1.35">Tu smo za vas<br>svakog dana</p></td>' +
    '</tr></table>';
  const communityBlock =
    '<table class="price-community" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;margin:20px 0 0"><tr><td align="center">' +
    '<p style="margin:0;color:#27272a;font-size:15px;line-height:1.4">Hvala što ste deo DajaShop zajednice!</p>' +
    '<p style="margin:12px 0 0;font-size:13px"><a href="' +
    escapeHtml(new URL('/contact', input.url).toString()) +
    '" style="color:inherit">Kontaktirajte DajaShop</a></p></td></tr></table>';

  return (
    '<!doctype html><html lang="sr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    '<style>:root{color-scheme:light dark;supported-color-schemes:light dark}.price-logo-dark{display:none!important;max-height:0;overflow:hidden}@media only screen and (max-width:640px){.price-shell{width:100% !important}.price-outer{padding:0 !important}.price-header{padding:24px 20px 8px !important}.price-content{padding:28px 20px !important}.price-footer{padding:20px !important}.price-product-top{padding:18px 16px 0 !important}.price-product-media,.price-product-info{display:block !important;width:auto !important}.price-product-media{padding:12px 0 6px !important}.price-product-info{padding:18px 4px 20px !important}.price-image-frame{width:220px !important;height:240px !important}.price-product-image{width:190px !important;height:226px !important}.price-button{display:block !important;text-align:center !important}.price-link{word-break:break-all !important}.price-product-feature{display:block !important;width:auto !important;padding-left:10px !important;border-bottom:1px solid #e5e7eb !important}.price-product-feature-divider,.price-benefit-divider{display:none !important}.price-product-feature:last-child,.price-benefit:last-child{border-bottom:0 !important}.price-benefit{display:block !important;width:auto !important;border-right:0 !important;border-bottom:1px solid #e5e7eb !important}}@media (prefers-color-scheme:dark){.price-logo-light{display:none!important}.price-logo-dark{display:block!important;max-height:none!important;overflow:visible!important}.price-body,.price-page,.price-outer{background:#27272a !important}.price-shell,.price-header{background:#2c2c2e !important}.price-footer{background:#353538 !important;border-color:#48484a !important}.price-product-card{border-color:#48484a !important}.price-content h1,.price-content h2,.price-content p,.price-content td,.price-content a,.price-brand,.price-product-name,.price-current,.price-price-label{color:#fafafa !important}.price-copy,.price-footer,.price-eyebrow,.price-product-copy,.price-old,.price-link,.price-sale-period{color:#d4d4d8 !important}.price-product-card,.price-product-card td,.price-product-media,.price-image-frame,.price-image-frame td,.price-summary,.price-summary td,.price-benefits,.price-benefits td{background-color:#3a3a3c !important;background-image:linear-gradient(#3a3a3c,#3a3a3c) !important}.price-benefit-copy,.price-social-copy{color:#d4d4d8 !important}.price-savings{background-color:#3a3a3c !important}.price-savings p{color:#b8f0c7 !important}.price-drop-badge td{background-color:#4d1c24 !important}.price-discount,.price-discount td,.price-button-cell{background-color:#e30613 !important}.price-button{color:#ffffff !important}}</style>' +
    '</head><body class="price-body" style="margin:0;padding:0;background:#f7f7f8;color:#18181b;font-family:Arial,Helvetica,sans-serif">' +
    emailPreheader('Novosti o ceni artikla koji pratite na DajaShop-u.') +
    '' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">' +
    priceMessage +
    '</div><table class="price-page" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#f7f7f8"><tr><td class="price-outer" align="center" style="padding:32px 16px">' +
    '<table class="price-shell" role="presentation" width="640" cellspacing="0" cellpadding="0" border="0" style="width:640px;max-width:640px;background:#ffffff">' +
    '<tr><td class="price-header" align="center" bgcolor="#ffffff" style="padding:26px 44px 8px;background-color:#ffffff">' +
    '<table role="presentation" align="center" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" valign="middle" bgcolor="#fdebed" style="width:46px;height:46px;background-color:#fdebed;border-radius:23px"><p style="margin:0;color:#e30613;font-size:20px;line-height:46px">🔔</p></td></tr></table>' +
    '<img class="price-logo-light" src="' +
    escapeHtml(new URL('/images/dajashop-email-logo.png', input.url).toString()) +
    '" alt="DajaShop" width="106" style="display:block;width:106px;height:auto;border:0;margin:14px auto 0"><img class="price-logo-dark" src="' +
    escapeHtml(new URL('/images/dajashop-email-logo-dark.png', input.url).toString()) +
    '" alt="DajaShop" width="106" style="display:none;width:106px;height:auto;border:0;margin:14px auto 0;max-height:0;overflow:hidden">' +
    '<p class="price-eyebrow" style="margin:7px 0 0;color:#6b7280;font-size:11px;font-weight:800;letter-spacing:0.08em">OBAVEŠTENJE O CENI</p>' +
    '</td></tr><tr><td class="price-content" align="center" style="padding:24px 44px 38px">' +
    urgencyBlock +
    '<h1 style="margin:0 0 8px;color:#111111;font-size:30px;line-height:1.16;font-weight:800">' +
    headline +
    '</h1><p class="price-copy" style="margin:0 0 28px;color:#52525b;font-size:16px;line-height:1.6">' +
    heroCopy +
    '</p>' +
    '<table class="price-product-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="width:100%;border-collapse:collapse;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:16px;overflow:hidden"><tr><td class="price-product-top" style="padding:24px 24px 0">' +
    '<table class="price-product-detail" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%"><tr>' +
    '<td class="price-product-media" width="214" align="center" valign="middle" bgcolor="#ffffff" style="width:214px;padding:20px 0 20px 20px;background-color:#ffffff;border-radius:16px 0 0 16px">' +
    '<table class="price-image-frame" role="presentation" width="188" height="230" cellspacing="0" cellpadding="0" border="0" bgcolor="#f8f9fb" style="width:188px;height:230px;background-color:#f8f9fb;border-radius:12px"><tr><td align="center" valign="middle" bgcolor="#f8f9fb" style="background-color:#f8f9fb;border-radius:12px">' +
    productAlertImageHtml(input.imageUrl, input.productName) +
    '</td></tr></table></td><td class="price-product-info" valign="middle" bgcolor="#ffffff" style="padding:28px 26px 28px 20px;background-color:#ffffff;border-radius:0 16px 16px 0">' +
    brandBadge +
    '<h2 class="price-product-name" style="margin:0 0 4px;color:#111111;font-size:24px;line-height:1.2;font-weight:800">' +
    productName +
    '</h2>' +
    modelBlock +
    '<table class="price-summary" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f7f8fc" style="width:100%;background-color:#f7f8fc;border:1px solid #edf0f4;border-radius:10px;overflow:hidden"><tr><td class="price-summary-main" valign="middle" bgcolor="#f7f8fc" style="padding:16px 14px;background-color:#f7f8fc;border-radius:10px 0 0 10px">' +
    '<p class="price-old-label" style="margin:0 0 4px;color:#737782;font-size:10px;font-weight:800;letter-spacing:0.05em">STARA CENA</p>' +
    '<p class="price-old" style="margin:0 0 15px;color:#71717a;font-size:17px;line-height:1.2;text-decoration:line-through">' +
    escapeHtml(input.previousPrice) +
    '</p><p class="price-price-label" style="margin:0 0 4px;color:#e30613;font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase">' +
    priceLabel +
    '</p><p class="price-current" style="margin:0;color:#111111;font-size:30px;line-height:1.12;font-weight:800">' +
    escapeHtml(input.currentPrice) +
    '</p></td>' +
    discountBlock +
    '</tr>' +
    savingsBlock +
    '</table>' +
    '</td></tr></table></td></tr>' +
    productFeatureBlock +
    '<tr><td class="price-product-action" align="center" style="padding:18px 24px 16px"><table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto"><tr><td class="price-button-cell" align="center" bgcolor="#e30613" style="background-color:#e30613;border-radius:6px"><a class="price-button" href="' +
    url +
    '" style="display:inline-block;padding:15px 24px;color:#ffffff;font-size:15px;font-weight:800;line-height:1.2;text-decoration:none">' +
    buttonLabel +
    '</a></td></tr></table>' +
    salePeriodBlock +
    '</td></tr></table>' +
    benefitsBlock +
    communityBlock +
    '</td></tr><tr><td class="price-footer" bgcolor="#fafafa" style="padding:20px 44px;background-color:#fafafa;border-top:1px solid #e5e7eb;color:#71717a;font-size:12px;line-height:1.55">' +
    'Ovu poruku ste dobili jer ste zatražili obaveštenje o ceni. <a href="' +
    unsubscribeUrl +
    '" style="color:#e30613;text-decoration:underline">Odjavite se</a>.<br>DajaShop' +
    '</td></tr></table></td></tr></table></body></html>'
  );
}

function priceAlertSubject(kind: PriceAlertEventKind, productName: string): string {
  if (kind === 'sale_started') return `Akcija je počela: ${productName} | DajaShop`;
  if (kind === 'regular_price_drop') return `Cena je niža: ${productName} | DajaShop`;
  return `Nova redovna cena: ${productName} | DajaShop`;
}

function priceAlertHeading(kind: PriceAlertEventKind, productName: string): string {
  if (kind === 'sale_started') return `Akcija za ${productName} je počela.`;
  if (kind === 'regular_price_drop') return `Redovna cena za ${productName} je sada niža.`;
  return `Redovna cena za ${productName} je promenjena.`;
}

function formatSaleDate(value: Date): string {
  return new Intl.DateTimeFormat('sr-RS', {
    timeZone: 'Europe/Belgrade',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(value);
}

function productAlertImageHtml(imageUrl: string | null, productName: string): string {
  if (imageUrl) {
    return (
      '<img class="price-product-image" src="' +
      escapeHtml(imageUrl) +
      '" alt="' +
      escapeHtml(productName) +
      '" width="188" height="226" style="display:block;width:188px;height:226px;border:0;margin:0 auto;border-radius:10px;object-fit:contain" />'
    );
  }
  return '<p style="margin:0;color:#e30613;font-size:13px;font-weight:800;letter-spacing:0.12em">DAJASHOP</p>';
}

function productName(alert: ProductAlertNotification): string {
  return [alert.brand, alert.productName].filter(Boolean).join(' ');
}

function formatMoney(amountMinor: number, currency: string): string {
  return new Intl.NumberFormat('sr-RS', {
    style: 'currency',
    currency: currency || 'RSD',
    maximumFractionDigits: 2
  }).format(amountMinor / 100);
}

function rawEmailAddress(value: string | undefined): string {
  const match = /<([^>]+)>/.exec(value ?? '');
  const address = (match?.[1] ?? value ?? '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) ? address : '';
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
