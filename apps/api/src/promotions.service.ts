import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import type { CustomerPrincipal, Database } from '@daja/database';
import { ValidationFailedError } from '@daja/security';
import { DATABASE } from './tokens.js';

type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export const KOD_DOBRODOSLICE = 'DOBRODOSLI10';
type CustomerTargetType = 'include' | 'exclude';
type DiscountType = 'percentage' | 'fixed' | 'free_shipping';

export interface PromotionScope {
  productIds: string[];
  variantIds: string[];
  categoryIds: string[];
  brandIds: string[];
  departmentIds: string[];
  specifications: Array<{
    specKeyId: string;
    specKeySlug?: string | undefined;
    specKeyName?: string | undefined;
    value: string;
    operator: 'equals' | 'contains';
  }>;
}

export interface PromotionInput {
  code: string;
  name: string;
  description?: string | null | undefined;
  internalNote?: string | null | undefined;
  active?: boolean | undefined;
  discountType: DiscountType;
  discountValue: number;
  maxDiscountAmount?: number | null | undefined;
  appliesTo?: 'eligible_items' | 'order' | undefined;
  minOrderAmount?: number | null | undefined;
  minEligibleQuantity?: number | null | undefined;
  startsAt?: string | null | undefined;
  endsAt?: string | null | undefined;
  totalUsageLimit?: number | null | undefined;
  perCustomerUsageLimit?: number | null | undefined;
  loginRequirement?: 'any' | 'authenticated' | 'guest' | undefined;
  requiresVerifiedEmail?: boolean | undefined;
  requiresNewsletter?: boolean | undefined;
  firstOrderOnly?: boolean | undefined;
  minCustomerOrderCount?: number | null | undefined;
  maxCustomerOrderCount?: number | null | undefined;
  minCustomerLifetimeSpend?: number | null | undefined;
  allowedShippingMethods?: Array<'courier' | 'pickup'> | undefined;
  allowedPaymentMethods?: Array<'cod' | 'pickup'> | undefined;
  productRules?:
    { include?: Partial<PromotionScope>; exclude?: Partial<PromotionScope> } | undefined;
  customerTargets?: { include?: string[]; exclude?: string[] } | undefined;
}

interface PromotionRow {
  id: string;
  organization_id: string;
  code: string;
  name: string;
  description: string;
  internal_note: string;
  active: boolean;
  discount_type: DiscountType;
  discount_value: number;
  protected_unit_price: number | null;
  max_discount_amount: number | null;
  applies_to: 'eligible_items' | 'order';
  min_order_amount: number;
  min_eligible_quantity: number;
  starts_at: Date | string | null;
  ends_at: Date | string | null;
  total_usage_limit: number | null;
  uses_count: number;
  per_customer_usage_limit: number | null;
  login_requirement: 'any' | 'authenticated' | 'guest';
  requires_verified_email: boolean;
  requires_newsletter: boolean;
  first_order_only: boolean;
  min_customer_order_count: number | null;
  max_customer_order_count: number | null;
  min_customer_lifetime_spend: number | null;
  allowed_shipping_methods: unknown;
  allowed_payment_methods: unknown;
  product_rules: unknown;
  created_by_user_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  customer_targets?: unknown;
}

interface CanonicalCartLine {
  productId: string;
  variantId: string;
  legacyProductId: string | null;
  name: string;
  slug: string;
  brand: string;
  sku: string;
  image: string;
  thumb: string;
  categoryId: string | null;
  brandId: string | null;
  departmentId: string | null;
  priceMinor: number;
  quantity: number;
  attributes: Record<string, unknown>;
  specificationValues: Record<string, unknown>;
}

export interface PromotionResolution {
  promotionId: string | null;
  code: string | null;
  discountAmount: number;
  discountAmountMinor: number;
  freeShipping: boolean;
  subtotalAmount: number | null;
  subtotalAmountMinor: number | null;
  eligibleSubtotalAmount: number | null;
  eligibleSubtotalAmountMinor: number | null;
}

@Injectable()
export class PromotionsService {
  constructor(@Inject(DATABASE) private readonly database: Database) {}

  async welcomeCodeAvailable(
    organizationId: string,
    code: string,
    client: Queryable = this.database.pool
  ): Promise<boolean> {
    const result = await client.query(
      `SELECT id FROM promotions WHERE organization_id=$1 AND code=$2
         AND deleted_at IS NULL AND active
         AND (starts_at IS NULL OR starts_at <= now())
         AND (ends_at IS NULL OR ends_at > now())
         AND (total_usage_limit IS NULL OR uses_count < total_usage_limit)`,
      [organizationId, code]
    );
    return result.rows.length > 0;
  }

  async list(organizationId: string) {
    const result = await this.database.pool.query<PromotionRow>(
      `SELECT p.*, COALESCE(targets.customer_targets, '[]'::jsonb) AS customer_targets
       FROM promotions p
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(
                  jsonb_build_object(
                    'customerId', target.customer_id,
                    'type', target.target_type,
                    'displayName', customer.display_name,
                    'email', customer.email
                  ) ORDER BY target.target_type, customer.display_name, customer.email
                ) AS customer_targets
         FROM promotion_customer_targets target
         LEFT JOIN customers customer
           ON customer.id = target.customer_id
          AND customer.organization_id = p.organization_id
         WHERE target.promotion_id = p.id
       ) targets ON true
       WHERE p.organization_id = $1 AND p.deleted_at IS NULL
       ORDER BY p.created_at DESC, p.name ASC`,
      [organizationId]
    );
    return result.rows.map(serializePromotion);
  }

  async audience(organizationId: string, limit = 500) {
    const result = await this.database.pool.query<Record<string, unknown>>(
      `SELECT c.id,
              c.display_name AS "displayName",
              c.email,
              c.active,
              c.email_verified AS "emailVerified",
              c.created_at AS "createdAt",
              EXISTS (
                SELECT 1 FROM newsletter_subscribers newsletter
                WHERE newsletter.organization_id = c.organization_id
                  AND newsletter.normalized_email = c.normalized_email
                  AND newsletter.active
              ) AS "newsletterSubscribed",
              COALESCE(order_stats.order_count, 0)::integer AS "orderCount",
              COALESCE(order_stats.lifetime_spend, 0)::integer AS "lifetimeSpendMinor"
       FROM customers c
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::integer AS order_count,
                COALESCE(SUM(total_amount), 0)::integer AS lifetime_spend
         FROM orders customer_orders
         WHERE customer_orders.organization_id = c.organization_id
           AND customer_orders.deleted_at IS NULL
           AND (customer_orders.customer_id = c.id OR lower(customer_orders.customer_email) = c.normalized_email)
       ) order_stats ON true
       WHERE c.organization_id = $1 AND c.deleted_at IS NULL
       ORDER BY c.created_at DESC
       LIMIT $2`,
      [organizationId, Math.max(1, Math.min(limit, 1_000))]
    );
    return result.rows;
  }

  async create(organizationId: string, actorUserId: string | undefined, input: PromotionInput) {
    const prepared = preparePromotion(input);
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.assertCustomerTargets(client, organizationId, prepared.customerTargets);
      const result = await client.query<PromotionRow>(
        `INSERT INTO promotions (
           organization_id, code, name, description, internal_note, active,
           discount_type, discount_value, max_discount_amount, applies_to,
           min_order_amount, min_eligible_quantity, starts_at, ends_at,
           total_usage_limit, per_customer_usage_limit, login_requirement,
           requires_verified_email, requires_newsletter, first_order_only,
           min_customer_order_count, max_customer_order_count, min_customer_lifetime_spend,
           allowed_shipping_methods, allowed_payment_methods, product_rules, created_by_user_id
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17, $18, $19, $20, $21, $22, $23, $24::jsonb, $25::jsonb, $26::jsonb, $27
         )
         RETURNING *`,
        promotionValues(organizationId, actorUserId, prepared)
      );
      const promotion = result.rows[0];
      if (!promotion) throw new ValidationFailedError('Promo kod nije sačuvan.');
      await this.replaceCustomerTargets(client, promotion.id, prepared.customerTargets);
      await client.query('COMMIT');
      return serializePromotion({
        ...promotion,
        customer_targets: targetsToDisplay(prepared.customerTargets)
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async update(
    organizationId: string,
    promotionId: string,
    actorUserId: string | undefined,
    input: PromotionInput
  ) {
    const prepared = preparePromotion(input);
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<PromotionRow>(
        `SELECT * FROM promotions WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [organizationId, promotionId]
      );
      if (!existing.rows[0]) throw new ValidationFailedError('Promo kod nije pronađen.');
      if (existing.rows[0].protected_unit_price !== null) {
        throw new ValidationFailedError(
          'Lični kupon je vezan za već poslatu ponudu i ne može da se menja.'
        );
      }
      await this.assertCustomerTargets(client, organizationId, prepared.customerTargets);
      const result = await client.query<PromotionRow>(
        `UPDATE promotions
         SET code = $3, name = $4, description = $5, internal_note = $6, active = $7,
             discount_type = $8, discount_value = $9, max_discount_amount = $10, applies_to = $11,
             min_order_amount = $12, min_eligible_quantity = $13, starts_at = $14, ends_at = $15,
             total_usage_limit = $16, per_customer_usage_limit = $17, login_requirement = $18,
             requires_verified_email = $19, requires_newsletter = $20, first_order_only = $21,
             min_customer_order_count = $22, max_customer_order_count = $23,
             min_customer_lifetime_spend = $24, allowed_shipping_methods = $25::jsonb,
             allowed_payment_methods = $26::jsonb, product_rules = $27::jsonb,
             created_by_user_id = COALESCE($28, created_by_user_id), updated_at = now()
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
         RETURNING *`,
        [organizationId, promotionId, ...promotionValuesWithoutOrganization(actorUserId, prepared)]
      );
      const promotion = result.rows[0];
      if (!promotion) throw new ValidationFailedError('Promo kod nije pronađen.');
      await this.replaceCustomerTargets(client, promotion.id, prepared.customerTargets);
      await client.query('COMMIT');
      return serializePromotion({
        ...promotion,
        customer_targets: targetsToDisplay(prepared.customerTargets)
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async archive(organizationId: string, promotionId: string) {
    const result = await this.database.pool.query(
      `UPDATE promotions
       SET active = false, deleted_at = now(), updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [organizationId, promotionId]
    );
    if (result.rowCount !== 1) throw new ValidationFailedError('Promo kod nije pronađen.');
    return { deleted: true };
  }

  async duplicate(organizationId: string, actorUserId: string | undefined, promotionId: string) {
    const result = await this.database.pool.query<PromotionRow>(
      `SELECT p.*, COALESCE(targets.customer_targets, '[]'::jsonb) AS customer_targets
       FROM promotions p
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object('customerId', target.customer_id, 'type', target.target_type)) AS customer_targets
         FROM promotion_customer_targets target WHERE target.promotion_id = p.id
       ) targets ON true
       WHERE p.organization_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`,
      [organizationId, promotionId]
    );
    const source = result.rows[0];
    if (!source) throw new ValidationFailedError('Promo kod nije pronađen.');
    const sourceTargets = parseTargets(source.customer_targets);
    const copyCode = await this.nextCopyCode(organizationId, source.code);
    return this.create(organizationId, actorUserId, {
      code: copyCode,
      name: `${source.name} (kopija)`,
      description: source.description,
      internalNote: source.internal_note,
      active: false,
      discountType: source.discount_type,
      discountValue:
        source.discount_type === 'fixed' ? source.discount_value / 100 : source.discount_value,
      maxDiscountAmount:
        source.max_discount_amount === null ? null : source.max_discount_amount / 100,
      appliesTo: source.applies_to,
      minOrderAmount: source.min_order_amount / 100,
      minEligibleQuantity: source.min_eligible_quantity,
      startsAt: dateString(source.starts_at),
      endsAt: dateString(source.ends_at),
      totalUsageLimit: source.total_usage_limit,
      perCustomerUsageLimit: source.per_customer_usage_limit,
      loginRequirement: source.login_requirement,
      requiresVerifiedEmail: source.requires_verified_email,
      requiresNewsletter: source.requires_newsletter,
      firstOrderOnly: source.first_order_only,
      minCustomerOrderCount: source.min_customer_order_count,
      maxCustomerOrderCount: source.max_customer_order_count,
      minCustomerLifetimeSpend:
        source.min_customer_lifetime_spend === null
          ? null
          : source.min_customer_lifetime_spend / 100,
      allowedShippingMethods: stringArray(source.allowed_shipping_methods) as Array<
        'courier' | 'pickup'
      >,
      allowedPaymentMethods: stringArray(source.allowed_payment_methods) as Array<'cod' | 'pickup'>,
      productRules: parseProductRules(source.product_rules),
      customerTargets: sourceTargets
    });
  }

  async priceCart(
    organizationId: string,
    items: Array<Record<string, unknown>>,
    client: Queryable = this.database.pool
  ) {
    const lines = await canonicalCartLines(client, organizationId, items);
    const variants = new Map(
      lines.filter((line) => !line.legacyProductId).map((line) => [line.variantId, line])
    );
    const products = new Map(
      lines.filter((line) => line.legacyProductId).map((line) => [line.legacyProductId, line])
    );
    const pricedItems = items.map((item) => {
      const variantId = typeof item.variantId === 'string' ? item.variantId.toLowerCase() : null;
      const rawProductId = item.productId ?? item.id;
      const productId = typeof rawProductId === 'string' ? rawProductId.toLowerCase() : '';
      const line = variantId ? variants.get(variantId) : products.get(productId);
      if (!line || (productId && productId !== line.productId)) {
        throw new ValidationFailedError('Proizvod i varijanta iz korpe se ne podudaraju.');
      }
      const quantity = Number(item.qty ?? item.quantity ?? 1);
      return {
        id: line.productId,
        productId: line.productId,
        variantId: line.variantId,
        name: line.name,
        slug: line.slug,
        brand: line.brand,
        sku: line.sku,
        image: line.image,
        thumb: line.thumb,
        price: line.priceMinor / 100,
        qty: quantity,
        quantity,
        ...(item.engraving ? { engraving: item.engraving } : {})
      };
    });
    const subtotalMinor = lines.reduce((sum, line) => sum + line.priceMinor * line.quantity, 0);
    if (
      !Number.isSafeInteger(subtotalMinor) ||
      subtotalMinor < 0 ||
      subtotalMinor > 2_147_483_647
    ) {
      throw new ValidationFailedError('Iznos porudžbine je van dozvoljenog opsega.');
    }
    return { items: pricedItems, lines, subtotalMinor };
  }

  async resolve(
    input: {
      organizationId: string;
      customer: CustomerPrincipal | null;
      code: string | null | undefined;
      items: Array<Record<string, unknown>>;
      welcomeToken?: string | undefined;
      checkoutEmail?: string | undefined;
      shippingMethod?: 'courier' | 'pickup' | undefined;
      paymentMethod?: 'cod' | 'pickup' | undefined;
    },
    client: Queryable = this.database.pool,
    lockPromotion = false,
    pricedLines?: CanonicalCartLine[]
  ): Promise<PromotionResolution> {
    const code = input.code?.trim().toUpperCase();
    if (!code) return emptyResolution();

    const rowResult = await client.query<PromotionRow>(
      `SELECT * FROM promotions
       WHERE organization_id = $1 AND code = $2 AND deleted_at IS NULL
       ${lockPromotion ? 'FOR UPDATE' : ''}`,
      [input.organizationId, code]
    );
    const promotion = rowResult.rows[0];
    if (!promotion) throw new ValidationFailedError('Promo kod ne postoji.');
    if (!promotion.active) throw new ValidationFailedError('Promo kod nije aktivan.');
    const now = Date.now();
    if (promotion.starts_at && new Date(promotion.starts_at).getTime() > now) {
      throw new ValidationFailedError('Promo kod još nije počeo da važi.');
    }
    if (promotion.ends_at && new Date(promotion.ends_at).getTime() <= now) {
      throw new ValidationFailedError('Promo kod je istekao.');
    }
    if (
      promotion.total_usage_limit !== null &&
      promotion.uses_count >= promotion.total_usage_limit
    ) {
      throw new ValidationFailedError('Promo kod je dostigao ukupan broj dozvoljenih korišćenja.');
    }

    let welcomeEmail: string | undefined;
    if (code === KOD_DOBRODOSLICE) {
      const tokenHash =
        input.welcomeToken && /^[a-zA-Z0-9_-]{24,160}$/.test(input.welcomeToken)
          ? createHash('sha256').update(input.welcomeToken).digest('hex')
          : null;
      const accountEmail = input.customer?.emailVerified
        ? input.customer.email?.trim().toLowerCase()
        : null;
      const verified = await client.query<{ normalized_email: string }>(
        `SELECT normalized_email FROM newsletter_subscribers
         WHERE organization_id = $1 AND active AND revoked_at IS NULL
           AND last_confirmation_hash IS NOT NULL AND confirmed_at IS NOT NULL
           AND ((last_confirmation_hash = $2 AND confirmed_at > now() - interval '30 days')
                OR normalized_email = $3)
           AND ($4::text IS NULL OR normalized_email = $4)
         ORDER BY (normalized_email = $3) DESC NULLS LAST LIMIT 1
         ${lockPromotion ? 'FOR SHARE' : ''}`,
        [
          input.organizationId,
          tokenHash,
          accountEmail ?? null,
          input.checkoutEmail?.trim().toLowerCase() ?? null
        ]
      );
      welcomeEmail = verified.rows[0]?.normalized_email;
      if (!welcomeEmail) {
        throw new ValidationFailedError(
          'Kliknite na „Verifikuj email“ u poruci dobrodošlice i koristite istu email adresu pri kupovini.'
        );
      }
    }
    await this.assertAudience(promotion, input.customer, client, welcomeEmail);
    this.assertCheckoutRules(promotion, input.shippingMethod, input.paymentMethod);

    const lines =
      pricedLines ?? (await canonicalCartLines(client, input.organizationId, input.items));
    const subtotalMinor = lines.reduce((sum, item) => sum + item.priceMinor * item.quantity, 0);
    const protectedPrice = promotion.protected_unit_price;
    const coupon =
      protectedPrice === null
        ? undefined
        : (
            await client.query<{ variant_id: string }>(
              `SELECT variant_id FROM wishlist_price_coupons
       WHERE promotion_id=$1 AND customer_id=$2 AND activated_at IS NOT NULL`,
              [promotion.id, input.customer?.customerId ?? null]
            )
          ).rows[0];
    if (protectedPrice !== null && (!coupon || promotion.uses_count >= 1)) {
      throw new ValidationFailedError('Lični promo kod nije dostupan na ovom nalogu.');
    }
    const rules = parseProductRules(promotion.product_rules);
    const eligible = lines.filter((line) => isEligible(line, rules));
    const eligibleQuantity = eligible.reduce((sum, item) => sum + item.quantity, 0);
    if (!eligible.length || eligibleQuantity < promotion.min_eligible_quantity) {
      throw new ValidationFailedError('Korpa ne ispunjava uslove za proizvode ovog promo koda.');
    }
    const eligibleSubtotalMinor = eligible.reduce(
      (sum, item) => sum + item.priceMinor * item.quantity,
      0
    );
    const hasProductScope = scopeHasRules(rules.include) || scopeHasRules(rules.exclude);
    // A threshold for a product-scoped promotion must be met by the scoped
    // items themselves. An unrelated item can never make a Daniel Klein,
    // category, variant, or specification promotion eligible.
    const qualifyingSubtotalMinor = hasProductScope ? eligibleSubtotalMinor : subtotalMinor;
    if (qualifyingSubtotalMinor < promotion.min_order_amount) {
      throw new ValidationFailedError(
        hasProductScope
          ? `Odgovarajući artikli za promo kod moraju imati zbir od najmanje ${formatRsd(promotion.min_order_amount)}.`
          : `Promo kod važi za porudžbine od najmanje ${formatRsd(promotion.min_order_amount)}.`
      );
    }
    const discountBaseMinor =
      promotion.applies_to === 'order' ? subtotalMinor : eligibleSubtotalMinor;
    let discountAmountMinor = 0;
    if (promotion.discount_type === 'percentage') {
      discountAmountMinor = Math.round(discountBaseMinor * (promotion.discount_value / 100));
    }
    if (coupon && protectedPrice !== null) {
      // A personal price-protection code covers exactly one eligible watch.
      const watch = eligible.find((line) => line.variantId === coupon.variant_id);
      if (!watch)
        throw new ValidationFailedError('Lični promo kod važi samo za sat naveden u poruci.');
      discountAmountMinor = Math.max(0, watch.priceMinor - protectedPrice);
      if (discountAmountMinor === 0) {
        throw new ValidationFailedError(
          'Cena sata je već jednaka ili niža od cene koju garantuje promo kod.'
        );
      }
    } else if (promotion.discount_type === 'fixed') {
      discountAmountMinor = Math.min(discountBaseMinor, promotion.discount_value);
    }
    if (!coupon && promotion.max_discount_amount !== null) {
      discountAmountMinor = Math.min(discountAmountMinor, promotion.max_discount_amount);
    }

    return {
      promotionId: promotion.id,
      code: promotion.code,
      discountAmount: discountAmountMinor / 100,
      discountAmountMinor,
      freeShipping: promotion.discount_type === 'free_shipping',
      subtotalAmount: subtotalMinor / 100,
      subtotalAmountMinor: subtotalMinor,
      eligibleSubtotalAmount: eligibleSubtotalMinor / 100,
      eligibleSubtotalAmountMinor: eligibleSubtotalMinor
    };
  }

  async consume(
    input: {
      organizationId: string;
      resolution: PromotionResolution;
      customer: CustomerPrincipal | null;
      orderId: string;
    },
    client: Queryable
  ) {
    if (!input.resolution.promotionId || !input.resolution.code) return;
    const promotion = await client.query<PromotionRow>(
      `SELECT * FROM promotions
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [input.organizationId, input.resolution.promotionId]
    );
    const row = promotion.rows[0];
    if (!row?.active) throw new ValidationFailedError('Promo kod više nije aktivan.');
    if (row.total_usage_limit !== null && row.uses_count >= row.total_usage_limit) {
      throw new ValidationFailedError('Promo kod je upravo dostigao limit korišćenja.');
    }
    if (input.customer && row.per_customer_usage_limit !== null) {
      const used = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM promotion_redemptions
         WHERE organization_id = $1 AND promotion_id = $2 AND customer_id = $3`,
        [input.organizationId, row.id, input.customer.customerId]
      );
      if (Number(used.rows[0]?.count ?? 0) >= row.per_customer_usage_limit) {
        throw new ValidationFailedError('Dostigli ste limit korišćenja ovog promo koda.');
      }
    }
    await client.query(
      `UPDATE promotions SET uses_count = uses_count + 1, updated_at = now() WHERE id = $1`,
      [row.id]
    );
    await client.query(
      `INSERT INTO promotion_redemptions (
         organization_id, promotion_id, order_id, customer_id, code, discount_amount, free_shipping
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.organizationId,
        row.id,
        input.orderId,
        input.customer?.customerId ?? null,
        row.code,
        input.resolution.discountAmountMinor,
        input.resolution.freeShipping
      ]
    );
  }

  private async assertAudience(
    promotion: PromotionRow,
    customer: CustomerPrincipal | null,
    client: Queryable,
    welcomeEmail?: string
  ) {
    if (promotion.login_requirement === 'authenticated' && !customer && !welcomeEmail) {
      throw new ValidationFailedError('Prijavite se da biste koristili ovaj promo kod.');
    }
    if (promotion.login_requirement === 'guest' && customer) {
      throw new ValidationFailedError('Ovaj promo kod važi samo za kupovinu bez prijave.');
    }
    const targets = await client.query<{ customer_id: string; target_type: CustomerTargetType }>(
      `SELECT customer_id, target_type FROM promotion_customer_targets WHERE promotion_id = $1`,
      [promotion.id]
    );
    const included = targets.rows.filter((target) => target.target_type === 'include');
    const excluded = targets.rows.filter((target) => target.target_type === 'exclude');
    if (included.length && !customer) {
      throw new ValidationFailedError('Ovaj promo kod važi samo za odabrane korisnike.');
    }
    if (
      included.length &&
      !included.some((target) => target.customer_id === customer?.customerId)
    ) {
      throw new ValidationFailedError('Vaš nalog nema pravo na ovaj promo kod.');
    }
    if (excluded.some((target) => target.customer_id === customer?.customerId)) {
      throw new ValidationFailedError('Vaš nalog nema pravo na ovaj promo kod.');
    }

    const customerRuleRequired =
      promotion.requires_verified_email ||
      promotion.requires_newsletter ||
      promotion.first_order_only ||
      promotion.per_customer_usage_limit !== null ||
      promotion.min_customer_order_count !== null ||
      promotion.max_customer_order_count !== null ||
      promotion.min_customer_lifetime_spend !== null;
    if (!customerRuleRequired) return;
    if (!customer && !welcomeEmail)
      throw new ValidationFailedError('Prijavite se da biste koristili ovaj promo kod.');

    const status = await client.query<{
      email_verified: boolean;
      newsletter_subscribed: boolean;
      order_count: string;
      lifetime_spend: string;
    }>(
      `WITH account AS (
         SELECT id, normalized_email, email_verified FROM customers
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
         FOR UPDATE
       ), contact AS (
         SELECT id, COALESCE($3, normalized_email) AS normalized_email,
           ($3::text IS NOT NULL OR email_verified) AS email_verified FROM account
         UNION ALL
         SELECT NULL::uuid, $3, true WHERE $3 IS NOT NULL AND $2::uuid IS NULL
       )
       SELECT c.email_verified,
              EXISTS (
                SELECT 1 FROM newsletter_subscribers newsletter
                WHERE newsletter.organization_id = $1
                  AND newsletter.normalized_email = c.normalized_email
                  AND newsletter.active
              ) AS newsletter_subscribed,
              (
                SELECT COUNT(*) FROM orders customer_orders
                WHERE customer_orders.organization_id = $1
                  AND customer_orders.deleted_at IS NULL
                  AND (customer_orders.customer_id = c.id OR lower(customer_orders.customer_email) = c.normalized_email)
              )::text AS order_count,
              (
                SELECT COALESCE(SUM(total_amount), 0) FROM orders customer_orders
                WHERE customer_orders.organization_id = $1
                  AND customer_orders.deleted_at IS NULL
                  AND (customer_orders.customer_id = c.id OR lower(customer_orders.customer_email) = c.normalized_email)
              )::text AS lifetime_spend
       FROM contact c`,
      [promotion.organization_id, customer?.customerId ?? null, welcomeEmail ?? null]
    );
    const customerStatus = status.rows[0];
    if (!customerStatus) throw new ValidationFailedError('Korisnički nalog nije dostupan.');
    const orderCount = Number(customerStatus.order_count);
    const lifetimeSpend = Number(customerStatus.lifetime_spend);
    const missingRequirements: string[] = [];
    if (promotion.requires_verified_email && !customerStatus.email_verified) {
      missingRequirements.push('Za ovaj promo kod potrebno je da verifikujete email adresu.');
    }
    if (promotion.requires_newsletter && !customerStatus.newsletter_subscribed) {
      missingRequirements.push(
        'Za ovaj promo kod potrebna je aktivna prijava na newsletter sa istom email adresom.'
      );
    }
    if (promotion.first_order_only && orderCount > 0) {
      missingRequirements.push(
        'Promo kod važi samo za prvu porudžbinu, a već imate prethodnu porudžbinu.'
      );
    }
    if (missingRequirements.length) throw new ValidationFailedError(missingRequirements.join(' '));
    if (welcomeEmail && promotion.per_customer_usage_limit !== null) {
      const used = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM promotion_redemptions pr
         JOIN orders o ON o.id = pr.order_id AND o.organization_id = pr.organization_id
         WHERE pr.organization_id = $1 AND pr.promotion_id = $2 AND lower(o.customer_email) = $3`,
        [promotion.organization_id, promotion.id, welcomeEmail]
      );
      if (Number(used.rows[0]?.count ?? 0) >= promotion.per_customer_usage_limit) {
        throw new ValidationFailedError('Dostigli ste limit korišćenja ovog promo koda.');
      }
    }
    if (
      promotion.min_customer_order_count !== null &&
      orderCount < promotion.min_customer_order_count
    ) {
      throw new ValidationFailedError(
        'Nalog nema dovoljan broj prethodnih porudžbina za ovaj promo kod.'
      );
    }
    if (
      promotion.max_customer_order_count !== null &&
      orderCount > promotion.max_customer_order_count
    ) {
      throw new ValidationFailedError('Nalog ima previše prethodnih porudžbina za ovaj promo kod.');
    }
    if (
      promotion.min_customer_lifetime_spend !== null &&
      lifetimeSpend < promotion.min_customer_lifetime_spend
    ) {
      throw new ValidationFailedError('Nalog nema dovoljan prethodni promet za ovaj promo kod.');
    }
  }

  private assertCheckoutRules(
    promotion: PromotionRow,
    shippingMethod?: 'courier' | 'pickup',
    paymentMethod?: 'cod' | 'pickup'
  ) {
    const shippingMethods = stringArray(promotion.allowed_shipping_methods);
    const paymentMethods = stringArray(promotion.allowed_payment_methods);
    if (shippingMethod && shippingMethods.length && !shippingMethods.includes(shippingMethod)) {
      throw new ValidationFailedError('Promo kod ne važi za izabrani način dostave.');
    }
    if (paymentMethod && paymentMethods.length && !paymentMethods.includes(paymentMethod)) {
      throw new ValidationFailedError('Promo kod ne važi za izabrani način plaćanja.');
    }
  }

  private async assertCustomerTargets(
    client: Queryable,
    organizationId: string,
    targets: { include: string[]; exclude: string[] }
  ) {
    const ids = [...new Set([...targets.include, ...targets.exclude])];
    if (!ids.length) return;
    if (targets.include.some((id) => targets.exclude.includes(id))) {
      throw new ValidationFailedError('Korisnik ne može istovremeno biti uključen i isključen.');
    }
    const result = await client.query<{ id: string }>(
      `SELECT id FROM customers WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [organizationId, ids]
    );
    if (result.rows.length !== ids.length) {
      throw new ValidationFailedError('Jedan ili više odabranih korisnika ne postoje.');
    }
  }

  private async replaceCustomerTargets(
    client: Queryable,
    promotionId: string,
    targets: { include: string[]; exclude: string[] }
  ) {
    await client.query(`DELETE FROM promotion_customer_targets WHERE promotion_id = $1`, [
      promotionId
    ]);
    for (const targetType of ['include', 'exclude'] as const) {
      for (const customerId of targets[targetType]) {
        await client.query(
          `INSERT INTO promotion_customer_targets (promotion_id, customer_id, target_type)
           VALUES ($1, $2, $3)`,
          [promotionId, customerId, targetType]
        );
      }
    }
  }

  private async nextCopyCode(organizationId: string, sourceCode: string) {
    for (let index = 1; index < 100; index += 1) {
      const suffix = `-${index}`;
      const candidate = `${sourceCode.slice(0, 40 - suffix.length)}${suffix}`;
      const existing = await this.database.pool.query(
        `SELECT 1 FROM promotions WHERE organization_id = $1 AND code = $2 AND deleted_at IS NULL`,
        [organizationId, candidate]
      );
      if (!existing.rowCount) return candidate;
    }
    throw new ValidationFailedError('Nije moguće napraviti jedinstvenu kopiju promo koda.');
  }
}

function preparePromotion(input: PromotionInput) {
  const discountType = input.discountType;
  const discountValue =
    discountType === 'fixed'
      ? moneyToMinor(input.discountValue, 'Iznos popusta')
      : discountType === 'free_shipping'
        ? 0
        : integerInRange(input.discountValue, 1, 100, 'Procenat popusta');
  const startsAt = parseDate(input.startsAt, 'Datum početka');
  const endsAt = parseDate(input.endsAt, 'Datum završetka');
  if (startsAt && endsAt && endsAt <= startsAt) {
    throw new ValidationFailedError('Datum završetka mora biti nakon datuma početka.');
  }
  const minOrders = optionalInteger(
    input.minCustomerOrderCount,
    'Minimalan broj porudžbina',
    false
  );
  const maxOrders = optionalInteger(
    input.maxCustomerOrderCount,
    'Maksimalan broj porudžbina',
    false
  );
  if (minOrders !== null && maxOrders !== null && maxOrders < minOrders) {
    throw new ValidationFailedError('Maksimalan broj porudžbina ne može biti manji od minimalnog.');
  }
  const loginRequirement = input.loginRequirement ?? 'any';
  const perCustomerUsageLimit = optionalInteger(
    input.perCustomerUsageLimit,
    'Limit po korisniku',
    true
  );
  if (
    loginRequirement === 'guest' &&
    (perCustomerUsageLimit !== null ||
      input.firstOrderOnly ||
      minOrders !== null ||
      maxOrders !== null)
  ) {
    throw new ValidationFailedError(
      'Pravilo za goste se ne može kombinovati sa pravilima istorije korisnika.'
    );
  }
  const productRules = normalizeProductRules(input.productRules);
  const customerTargets = {
    include: uniqueIds(input.customerTargets?.include),
    exclude: uniqueIds(input.customerTargets?.exclude)
  };
  if (
    loginRequirement === 'guest' &&
    (input.requiresVerifiedEmail || input.requiresNewsletter || customerTargets.include.length)
  ) {
    throw new ValidationFailedError(
      'Pravila za goste ne mogu zahtevati nalog, newsletter ili odabrane korisnike.'
    );
  }
  return {
    code: normalizeCode(input.code),
    name: requiredText(input.name, 'Naziv promocije', 160),
    description: optionalText(input.description, 2_000),
    internalNote: optionalText(input.internalNote, 2_000),
    active: input.active !== false,
    discountType,
    discountValue,
    maxDiscountAmount:
      discountType === 'percentage'
        ? optionalMoneyToMinor(input.maxDiscountAmount, 'Maksimalan popust')
        : null,
    appliesTo: input.appliesTo ?? 'eligible_items',
    minOrderAmount:
      optionalMoneyToMinor(input.minOrderAmount, 'Minimalna vrednost porudžbine') ?? 0,
    minEligibleQuantity: optionalInteger(input.minEligibleQuantity, 'Minimalna količina') ?? 1,
    startsAt,
    endsAt,
    totalUsageLimit: optionalInteger(input.totalUsageLimit, 'Ukupan limit korišćenja', true),
    perCustomerUsageLimit,
    loginRequirement,
    requiresVerifiedEmail: Boolean(input.requiresVerifiedEmail),
    requiresNewsletter: Boolean(input.requiresNewsletter),
    firstOrderOnly: Boolean(input.firstOrderOnly),
    minCustomerOrderCount: minOrders,
    maxCustomerOrderCount: maxOrders,
    minCustomerLifetimeSpend: optionalMoneyToMinor(
      input.minCustomerLifetimeSpend,
      'Minimalan prethodni promet'
    ),
    allowedShippingMethods: uniqueStrings(input.allowedShippingMethods, ['courier', 'pickup']),
    allowedPaymentMethods: uniqueStrings(input.allowedPaymentMethods, ['cod', 'pickup']),
    productRules,
    customerTargets
  };
}

function promotionValues(
  organizationId: string,
  actorUserId: string | undefined,
  value: ReturnType<typeof preparePromotion>
) {
  return [organizationId, ...promotionValuesWithoutOrganization(actorUserId, value)];
}

function promotionValuesWithoutOrganization(
  actorUserId: string | undefined,
  value: ReturnType<typeof preparePromotion>
) {
  return [
    value.code,
    value.name,
    value.description,
    value.internalNote,
    value.active,
    value.discountType,
    value.discountValue,
    value.maxDiscountAmount,
    value.appliesTo,
    value.minOrderAmount,
    value.minEligibleQuantity,
    value.startsAt,
    value.endsAt,
    value.totalUsageLimit,
    value.perCustomerUsageLimit,
    value.loginRequirement,
    value.requiresVerifiedEmail,
    value.requiresNewsletter,
    value.firstOrderOnly,
    value.minCustomerOrderCount,
    value.maxCustomerOrderCount,
    value.minCustomerLifetimeSpend,
    JSON.stringify(value.allowedShippingMethods),
    JSON.stringify(value.allowedPaymentMethods),
    JSON.stringify(value.productRules),
    actorUserId ?? null
  ];
}

async function canonicalCartLines(
  client: Queryable,
  organizationId: string,
  items: Array<Record<string, unknown>>
): Promise<CanonicalCartLine[]> {
  const variantQuantities = new Map<string, number>();
  const legacyProductQuantities = new Map<string, number>();
  for (const item of items) {
    const variantId = typeof item.variantId === 'string' ? item.variantId.toLowerCase() : null;
    const productId =
      typeof item.productId === 'string'
        ? item.productId.toLowerCase()
        : typeof item.id === 'string'
          ? item.id.toLowerCase()
          : null;
    const quantity = Number(item.qty ?? item.quantity ?? 1);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 200) {
      throw new ValidationFailedError('Korpa sadrži neispravan proizvod ili količinu.');
    }
    if (variantId && !isUuid(variantId)) {
      throw new ValidationFailedError('Korpa sadrži neispravnu varijantu proizvoda.');
    }
    if (variantId) {
      variantQuantities.set(variantId, (variantQuantities.get(variantId) ?? 0) + quantity);
      continue;
    }
    // Older carts saved only the product id. Resolve those items to the same
    // lowest-priced published variant used by the public catalog, so a valid
    // promotion never fails solely because a visitor has an older cart.
    if (productId && isUuid(productId)) {
      legacyProductQuantities.set(
        productId,
        (legacyProductQuantities.get(productId) ?? 0) + quantity
      );
      continue;
    }
    throw new ValidationFailedError('Korpa sadrži neispravan proizvod ili količinu.');
  }
  if (!variantQuantities.size && !legacyProductQuantities.size) {
    throw new ValidationFailedError('Korpa je prazna.');
  }
  const variantIds = [...variantQuantities.keys()];
  const legacyProductIds = [...legacyProductQuantities.keys()];
  const result = await client.query<{
    product_id: string;
    variant_id: string;
    legacy_product_id: string | null;
    name: string;
    slug: string;
    brand: string | null;
    sku: string | null;
    image: string | null;
    thumb: string | null;
    category_id: string | null;
    brand_id: string | null;
    department_id: string | null;
    price_minor: number;
    attributes: Record<string, unknown>;
    specification_values: Record<string, unknown>;
  }>(
    `WITH requested_variants AS (
       SELECT unnest($2::uuid[]) AS variant_id
     ),
     requested_legacy_products AS (
       SELECT unnest($3::uuid[]) AS product_id
     ),
     selected_variants AS (
       SELECT requested_variants.variant_id, NULL::uuid AS legacy_product_id
       FROM requested_variants
       UNION ALL
       SELECT fallback_variant.id AS variant_id, requested_legacy_products.product_id AS legacy_product_id
       FROM requested_legacy_products
       JOIN products fallback_product
         ON fallback_product.id = requested_legacy_products.product_id
        AND fallback_product.organization_id = $1
       JOIN LATERAL (
         SELECT pv.id
         FROM product_variants pv
         WHERE pv.organization_id = fallback_product.organization_id
           AND pv.product_id = fallback_product.id
           AND pv.deleted_at IS NULL AND pv.active AND pv.published
         ORDER BY pv.current_price_amount, pv.id
         LIMIT 1
       ) fallback_variant ON true
     )
     SELECT p.id AS product_id,
            v.id AS variant_id,
            selected_variants.legacy_product_id,
            p.name,
            p.slug,
            brand.name AS brand,
            v.sku,
            primary_asset.public_url AS image,
            thumb.public_url AS thumb,
            p.primary_category_id AS category_id,
            p.brand_id AS brand_id,
            p.department_id AS department_id,
            COALESCE(active_sale.amount_minor, v.current_price_amount) AS price_minor,
            v.attributes,
            COALESCE(specifications.values, '{}'::jsonb) AS specification_values
     FROM selected_variants
     JOIN product_variants v
       ON v.id = selected_variants.variant_id AND v.organization_id = $1
     JOIN products p
       ON p.id = v.product_id AND p.organization_id = v.organization_id
     LEFT JOIN brands brand
       ON brand.id = p.brand_id AND brand.organization_id = p.organization_id
     LEFT JOIN LATERAL (
       SELECT ma.id, ma.public_url
       FROM product_media pm
       JOIN media_assets ma
         ON ma.id = pm.media_asset_id AND ma.organization_id = pm.organization_id
        AND ma.status = 'ready' AND ma.deleted_at IS NULL
       WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id
         AND (pm.variant_id IS NULL OR pm.variant_id = v.id)
       ORDER BY pm.is_primary DESC, pm.position ASC, pm.id
       LIMIT 1
     ) primary_asset ON true
     LEFT JOIN LATERAL (
       SELECT md.public_url
       FROM media_derivatives md
       WHERE md.media_asset_id = primary_asset.id AND md.organization_id = p.organization_id
       ORDER BY (md.mime_type = 'image/webp') DESC, md.width ASC, md.id
       LIMIT 1
     ) thumb ON true
     LEFT JOIN LATERAL (
       SELECT amount_minor FROM variant_prices
       WHERE organization_id = v.organization_id
         AND variant_id = v.id
         AND price_type = 'sale'
         AND cancelled_at IS NULL
         AND valid_from <= now()
         AND (valid_until IS NULL OR valid_until > now())
       ORDER BY valid_from DESC, created_at DESC
       LIMIT 1
     ) active_sale ON true
     LEFT JOIN LATERAL (
       SELECT jsonb_object_agg(spec_key_id::text, lower(value)) AS values
       FROM variant_specification_values
       WHERE organization_id = v.organization_id AND variant_id = v.id
     ) specifications ON true
     WHERE v.deleted_at IS NULL AND v.active AND v.published
       AND p.deleted_at IS NULL AND p.active AND p.published`,
    [organizationId, variantIds, legacyProductIds]
  );
  if (result.rows.length !== variantIds.length + legacyProductIds.length) {
    throw new ValidationFailedError('Jedan ili više proizvoda iz korpe više nisu dostupni.');
  }
  return result.rows.map((row) => {
    const quantity = row.legacy_product_id
      ? legacyProductQuantities.get(row.legacy_product_id)
      : variantQuantities.get(row.variant_id);
    const priceMinor = Number(row.price_minor);
    if (!Number.isSafeInteger(priceMinor) || priceMinor < 0) {
      throw new ValidationFailedError('Cena proizvoda nije ispravna.');
    }
    return {
      productId: row.product_id,
      variantId: row.variant_id,
      legacyProductId: row.legacy_product_id,
      name: row.name,
      slug: row.slug,
      brand: row.brand ?? '',
      sku: row.sku ?? '',
      image: row.image ?? '',
      thumb: row.thumb ?? '',
      categoryId: row.category_id,
      brandId: row.brand_id,
      departmentId: row.department_id,
      priceMinor,
      quantity: quantity ?? 0,
      attributes: asObject(row.attributes),
      specificationValues: asObject(row.specification_values)
    };
  });
}

function isEligible(
  line: CanonicalCartLine,
  rules: { include: PromotionScope; exclude: PromotionScope }
) {
  const included = !scopeHasRules(rules.include) || matchesScope(line, rules.include);
  const excluded = scopeHasRules(rules.exclude) && matchesScope(line, rules.exclude);
  return included && !excluded;
}

function scopeHasRules(scope: PromotionScope) {
  return Boolean(
    scope.productIds.length ||
    scope.variantIds.length ||
    scope.categoryIds.length ||
    scope.brandIds.length ||
    scope.departmentIds.length ||
    scope.specifications.length
  );
}

function matchesScope(line: CanonicalCartLine, scope: PromotionScope) {
  const dimensions: boolean[] = [];
  if (scope.productIds.length) dimensions.push(scope.productIds.includes(line.productId));
  if (scope.variantIds.length) dimensions.push(scope.variantIds.includes(line.variantId));
  if (scope.categoryIds.length)
    dimensions.push(Boolean(line.categoryId && scope.categoryIds.includes(line.categoryId)));
  if (scope.brandIds.length)
    dimensions.push(Boolean(line.brandId && scope.brandIds.includes(line.brandId)));
  if (scope.departmentIds.length)
    dimensions.push(Boolean(line.departmentId && scope.departmentIds.includes(line.departmentId)));
  if (scope.specifications.length) {
    dimensions.push(scope.specifications.every((rule) => specificationMatches(line, rule)));
  }
  if (!dimensions.length) return false;
  return dimensions.every(Boolean);
}

function specificationMatches(
  line: CanonicalCartLine,
  rule: PromotionScope['specifications'][number]
) {
  const raw =
    line.specificationValues[rule.specKeyId] ??
    line.attributes[rule.specKeyId] ??
    (rule.specKeySlug ? line.attributes[rule.specKeySlug] : undefined) ??
    (rule.specKeyName ? line.attributes[rule.specKeyName] : undefined);
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return false;
  const actual = String(raw).trim().toLocaleLowerCase('sr-RS');
  const expected = rule.value.trim().toLocaleLowerCase('sr-RS');
  return rule.operator === 'contains' ? actual.includes(expected) : actual === expected;
}

function normalizeProductRules(input: PromotionInput['productRules']) {
  return {
    include: normalizeScope(input?.include),
    exclude: normalizeScope(input?.exclude)
  };
}

function normalizeScope(scope: Partial<PromotionScope> | undefined): PromotionScope {
  const specifications: PromotionScope['specifications'] = (scope?.specifications ?? []).map(
    (rule) => {
      if (!isUuid(rule.specKeyId) || !String(rule.value ?? '').trim()) {
        throw new ValidationFailedError('Pravilo specifikacije nije ispravno.');
      }
      return {
        specKeyId: rule.specKeyId,
        ...(typeof rule.specKeySlug === 'string' && rule.specKeySlug.trim()
          ? { specKeySlug: rule.specKeySlug.trim().slice(0, 120) }
          : {}),
        ...(typeof rule.specKeyName === 'string' && rule.specKeyName.trim()
          ? { specKeyName: rule.specKeyName.trim().slice(0, 240) }
          : {}),
        value: String(rule.value).trim().slice(0, 240),
        operator: rule.operator === 'contains' ? ('contains' as const) : ('equals' as const)
      };
    }
  );
  return {
    productIds: uniqueIds(scope?.productIds),
    variantIds: uniqueIds(scope?.variantIds),
    categoryIds: uniqueIds(scope?.categoryIds),
    brandIds: uniqueIds(scope?.brandIds),
    departmentIds: uniqueIds(scope?.departmentIds),
    specifications
  };
}

function parseProductRules(value: unknown) {
  const raw = asObject(value);
  return normalizeProductRules({
    include: asObject(raw.include),
    exclude: asObject(raw.exclude)
  });
}

function parseTargets(value: unknown) {
  const targets = Array.isArray(value) ? value : [];
  const result = { include: [] as string[], exclude: [] as string[] };
  targets.forEach((target) => {
    const row = asObject(target);
    const type = row.type;
    const customerId = row.customerId;
    if (
      (type === 'include' || type === 'exclude') &&
      typeof customerId === 'string' &&
      isUuid(customerId)
    ) {
      result[type].push(customerId);
    }
  });
  return result;
}

function serializePromotion(row: PromotionRow) {
  const customerTargets = Array.isArray(row.customer_targets) ? row.customer_targets : [];
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    internalNote: row.internal_note,
    active: row.active,
    discountType: row.discount_type,
    discountValue: row.discount_type === 'fixed' ? row.discount_value / 100 : row.discount_value,
    maxDiscountAmount: row.max_discount_amount === null ? null : row.max_discount_amount / 100,
    appliesTo: row.applies_to,
    minOrderAmount: row.min_order_amount / 100,
    minEligibleQuantity: row.min_eligible_quantity,
    startsAt: dateString(row.starts_at),
    endsAt: dateString(row.ends_at),
    totalUsageLimit: row.total_usage_limit,
    usesCount: row.uses_count,
    perCustomerUsageLimit: row.per_customer_usage_limit,
    loginRequirement: row.login_requirement,
    requiresVerifiedEmail: row.requires_verified_email,
    requiresNewsletter: row.requires_newsletter,
    firstOrderOnly: row.first_order_only,
    minCustomerOrderCount: row.min_customer_order_count,
    maxCustomerOrderCount: row.max_customer_order_count,
    minCustomerLifetimeSpend:
      row.min_customer_lifetime_spend === null ? null : row.min_customer_lifetime_spend / 100,
    allowedShippingMethods: stringArray(row.allowed_shipping_methods),
    allowedPaymentMethods: stringArray(row.allowed_payment_methods),
    productRules: parseProductRules(row.product_rules),
    customerTargets,
    createdAt: dateString(row.created_at),
    updatedAt: dateString(row.updated_at)
  };
}

function targetsToDisplay(targets: { include: string[]; exclude: string[] }) {
  return ['include', 'exclude'].flatMap((type) =>
    targets[type as CustomerTargetType].map((customerId) => ({ customerId, type }))
  );
}

function emptyResolution(): PromotionResolution {
  return {
    promotionId: null,
    code: null,
    discountAmount: 0,
    discountAmountMinor: 0,
    freeShipping: false,
    subtotalAmount: null,
    subtotalAmountMinor: null,
    eligibleSubtotalAmount: null,
    eligibleSubtotalAmountMinor: null
  };
}

function normalizeCode(value: string) {
  const code = String(value ?? '')
    .trim()
    .toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(code)) {
    throw new ValidationFailedError('Kod mora imati 3–40 slova, brojeva, crticu ili donju crtu.');
  }
  return code;
}

function requiredText(value: string, label: string, maxLength: number) {
  const text = String(value ?? '').trim();
  if (!text || text.length > maxLength) throw new ValidationFailedError(`${label} nije ispravan.`);
  return text;
}

function optionalText(value: string | null | undefined, maxLength: number) {
  return String(value ?? '')
    .trim()
    .slice(0, maxLength);
}

function parseDate(value: string | null | undefined, label: string) {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new ValidationFailedError(`${label} nije ispravan.`);
  return parsed;
}

function dateString(value: Date | string | null | undefined) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function moneyToMinor(value: number, label: string) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
    throw new ValidationFailedError(`${label} mora biti pozitivan iznos.`);
  }
  return Math.round(amount * 100);
}

function optionalMoneyToMinor(value: number | null | undefined, label: string) {
  if (value === null || value === undefined) return null;
  return moneyToMinor(value, label);
}

function integerInRange(value: number, min: number, max: number, label: string) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ValidationFailedError(`${label} nije ispravan.`);
  }
  return parsed;
}

function optionalInteger(value: number | null | undefined, label: string, strictlyPositive = true) {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  const min = strictlyPositive ? 1 : 0;
  if (!Number.isInteger(parsed) || parsed < min || parsed > 1_000_000) {
    throw new ValidationFailedError(`${label} nije ispravan.`);
  }
  return parsed;
}

function uniqueStrings(value: readonly string[] | undefined, allowed: string[]) {
  const values = [...new Set((value ?? []).filter((item) => typeof item === 'string'))];
  if (values.some((item) => !allowed.includes(item))) {
    throw new ValidationFailedError('Izabrana opcija nije podržana.');
  }
  return values;
}

function uniqueIds(value: readonly string[] | undefined) {
  const ids = [...new Set((value ?? []).filter((item) => typeof item === 'string'))];
  if (ids.some((id) => !isUuid(id))) throw new ValidationFailedError('Izabrani ID nije ispravan.');
  return ids;
}

function stringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function formatRsd(amountMinor: number) {
  return `${Math.round(amountMinor / 100).toLocaleString('sr-RS')} RSD`;
}
