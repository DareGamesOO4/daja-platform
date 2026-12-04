import { createHash } from 'node:crypto';
import { publicCatalogValue } from './catalog-public.js';
/* eslint-disable @typescript-eslint/no-unsafe-return */
import type pg from 'pg';
import type { QueryResultRow } from 'pg';
import {
  ResourceConflictError,
  ResourceNotFoundError,
  TenantAccessDeniedError,
  ValidationFailedError,
  VersionConflictError
} from '@daja/security';
import type { RequestContext, SystemRequestContext } from '@daja/shared';

export interface ProductRecord {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  description: string | null;
  itemCondition: 'new' | 'used' | 'refurbished';
  departmentId: string | null;
  brandId: string | null;
  primaryCategoryId: string | null;
  seo: Record<string, string>;
  features: Array<{ title: string; subtitle?: string | undefined }>;
  model3DUrl: string | null;
  marketingFlags: string[];
  active: boolean;
  published: boolean;
  legacyFirestoreId: string | null;
  externalId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface VariantRecord {
  id: string;
  organizationId: string;
  productId: string;
  sku: string | null;
  barcode: string | null;
  mpn: string | null;
  name: string | null;
  posName: string | null;
  labelSku: string | null;
  gender: string | null;
  currentPriceAmount: number;
  currency: string;
  attributes: Record<string, unknown>;
  active: boolean;
  published: boolean;
  version: number;
}

// Stored on a variant for warehouse/RFID handling only. These fields must not
// be exposed as catalog specifications or in a public product payload.
const INTERNAL_CATALOG_ATTRIBUTE_KEYS = [
  'additional_barcodes',
  '_additionalBarcodes',
  'additionalbarcodes',
  'rfid_piece_placements',
  '_rfidPiecePlacements',
  'rfidpieceplacements',
  '_catalog_import',
  'supplier_sku',
  'sourceUrl',
  'source_url',
  'supplierUrl',
  'supplier_url'
];

function productMediaSelection(variantSelected: boolean) {
  const order = 'pm.is_primary DESC, pm.position ASC, pm.id';
  return {
    filter: variantSelected ? 'AND (pm.variant_id = v.id OR pm.variant_id IS NULL)' : '',
    order: variantSelected ? '(pm.variant_id IS NOT NULL) DESC, ' + order : order
  };
}

interface PublicProductFilters {
  brand?: string | undefined;
  category?: string | undefined;
  gender?: string | undefined;
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  query?: string | undefined;
  cursor?: string | undefined;
  limit: number;
  sort?: string | undefined;
  productIds?: string[] | undefined;
  variantIds?: string[] | undefined;
  thumbnailOnly?: boolean | undefined;
  relatedTo?: string | undefined;
  includeHidden?: boolean | undefined;
  hiddenWatches?: { contributorId?: string | undefined } | undefined;
}

export class CatalogRepository {
  constructor(private readonly client: Pick<pg.Pool | pg.PoolClient, 'query'>) {}

  async listPublicProducts(
    ctx: Pick<RequestContext, 'organizationId'>,
    filters: PublicProductFilters
  ): Promise<{ items: PublicProductCard[]; nextCursor: string | null }> {
    const { items, nextCursor } = await this.readPublicProducts(ctx, filters);
    return { items, nextCursor };
  }

  async publicVariantGroup(
    ctx: Pick<RequestContext, 'organizationId'>,
    slug: string,
    thumbnailOnly: boolean
  ) {
    const { items, sourceKey } = await this.readPublicProducts(
      ctx,
      { limit: null, thumbnailOnly },
      slug
    );
    if (sourceKey === null) return null;
    const groupId = items.length
      ? createHash('sha256').update(`${ctx.organizationId}:${sourceKey}`).digest('hex').slice(0, 40)
      : null;
    if (!thumbnailOnly) return { items, groupId };
    // The selector needs a thumbnail and traits for colors or battery packs.
    // Full galleries and inventory belong to the selected product.
    const choices = items.map((item) => ({
      productId: item.productId,
      name: item.name,
      slug: item.slug,
      brand: item.brand,
      department: item.department,
      attributes: item.attributes,
      thumbnailUrl: item.thumbnailUrl || item.primaryImageUrl,
      price: item.price,
      salePrice: item.salePrice,
      currency: item.currency,
      saleValidUntil: item.saleValidUntil,
      nextSaleStartsAt: item.nextSaleStartsAt
    }));
    return { items: choices, groupId };
  }

  private async readPublicProducts(
    ctx: Pick<RequestContext, 'organizationId'>,
    filters: Omit<PublicProductFilters, 'limit'> & { limit: number | null },
    groupSlug?: string
  ) {
    const params: unknown[] = [
      ctx.organizationId,
      filters.limit === null ? null : filters.limit + 1
    ];
    const where = ['p.organization_id = $1', 'p.deleted_at IS NULL', 'v.deleted_at IS NULL'];
    if (filters.hiddenWatches) {
      params.push(filters.hiddenWatches.contributorId ?? null);
      where.push(`((p.active AND p.published AND v.active AND v.published) OR (NOT (p.active AND p.published) AND d.slug='satovi'
        AND ($${params.length}::uuid IS NULL OR p.created_by_user_id=$${params.length})))`);
    } else {
      where.push('v.active', 'v.published');
      if (!filters.includeHidden) where.push('p.active', 'p.published');
    }
    if (filters.relatedTo) {
      const source = (
        await this.client.query<{
          id: string;
          brand_id: string | null;
          department_id: string | null;
          gender: string | null;
          price: number;
          currency: string;
        }>(
          `SELECT p.id, p.brand_id, p.department_id, v.gender, v.currency,
                COALESCE(sale.amount_minor, v.current_price_amount) AS price
         FROM products p
         JOIN LATERAL (
           SELECT * FROM product_variants pv
           WHERE pv.organization_id = p.organization_id AND pv.product_id = p.id
             AND pv.deleted_at IS NULL AND pv.active AND pv.published
           ORDER BY pv.current_price_amount, pv.id LIMIT 1
         ) v ON true
         LEFT JOIN LATERAL (
           SELECT vp.amount_minor FROM variant_prices vp
           WHERE vp.organization_id = p.organization_id AND vp.variant_id = v.id
             AND vp.price_type = 'sale' AND vp.valid_from <= now() AND vp.cancelled_at IS NULL
             AND (vp.valid_until IS NULL OR vp.valid_until > now())
           ORDER BY vp.valid_from DESC, vp.created_at DESC LIMIT 1
         ) sale ON true
         WHERE p.organization_id = $1 AND p.slug = $2
           AND p.deleted_at IS NULL AND p.active AND p.published`,
          [ctx.organizationId, filters.relatedTo]
        )
      ).rows[0];
      if (!source) return { items: [], nextCursor: null, sourceKey: null };
      params.push(
        source.id,
        source.brand_id,
        source.department_id,
        source.gender || '',
        source.currency,
        Math.max(0, Number(source.price) - 100_000),
        Number(source.price) + 100_000
      );
      const start = params.length - 6;
      where.push(
        `p.id <> $${start}::uuid`,
        `p.brand_id IS NOT DISTINCT FROM $${start + 1}::uuid`,
        `p.department_id IS NOT DISTINCT FROM $${start + 2}::uuid`,
        `COALESCE(v.gender, '') = $${start + 3}`,
        `v.currency = $${start + 4}`,
        `COALESCE(active_sale.amount_minor, v.current_price_amount) BETWEEN $${start + 5} AND $${start + 6}`
      );
    }
    if (filters.brand) {
      params.push(filters.brand);
      where.push(`b.slug = $${params.length}`);
    }
    if (filters.productIds) {
      params.push(filters.productIds);
      where.push(`p.id = ANY($${params.length}::uuid[])`);
    }
    if (filters.category) {
      params.push(filters.category);
      where.push(`c.slug = $${params.length}`);
    }
    if (filters.gender) {
      params.push(filters.gender);
      where.push(`v.gender = $${params.length}`);
    }
    if (filters.minPrice !== undefined) {
      params.push(filters.minPrice);
      where.push(`v.current_price_amount >= $${params.length}`);
    }
    if (filters.maxPrice !== undefined) {
      params.push(filters.maxPrice);
      where.push(`v.current_price_amount <= $${params.length}`);
    }
    if (filters.query) {
      params.push(`%${filters.query.trim().toLowerCase()}%`);
      where.push(
        `(p.normalized_name LIKE $${params.length} OR v.normalized_sku LIKE upper($${params.length}) OR b.normalized_name LIKE $${params.length})`
      );
    }
    const orderDirection = filters.sort === 'price_asc' ? 'ASC' : 'DESC';
    const publicationDate = 'COALESCE(p.published_at, p.created_at)';
    const newest = filters.sort === 'newest';
    const orderDate = newest ? publicationDate : 'p.updated_at';
    const cursorKey = newest ? 'publishedAt' : 'updatedAt';
    const cursor = decodeCatalogCursor(filters.cursor, cursorKey);
    if (cursor) {
      params.push(cursor.date, cursor.id);
      where.push(
        `(${orderDate}, p.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`
      );
    }
    params.push(INTERNAL_CATALOG_ATTRIBUTE_KEYS);
    const internalAttributesParam = params.length;
    const selectedVariants = filters.variantIds?.length ? params.push(filters.variantIds) : null;
    const media = productMediaSelection(Boolean(selectedVariants));

    const groupParam = groupSlug ? params.push(groupSlug) : null;
    if (groupParam) where.push('p.id = ANY(source.sibling_ids)');
    const cards = `SELECT p.id AS product_id, v.id AS variant_id, p.name, p.slug,
              p.brand_id, p.primary_category_id, p.marketing_flags, p.features,
              p.active AS product_active, p.published AS product_published, d.slug AS department,
              b.name AS brand, c.name AS category,
              v.gender, COALESCE(v.attributes, '{}'::jsonb) - $${internalAttributesParam}::text[] AS attributes,
              v.current_price_amount AS regular_price,
              COALESCE(active_sale.amount_minor, v.current_price_amount) AS price,
              active_sale.amount_minor AS sale_price,
              active_sale.valid_until AS sale_valid_until,
              (SELECT MIN(vp.valid_from) FROM variant_prices vp
               WHERE vp.organization_id = p.organization_id AND vp.variant_id = v.id
                 AND vp.price_type = 'sale' AND vp.cancelled_at IS NULL AND vp.valid_from > now()) AS next_sale_starts_at, v.currency,
              COALESCE(inv.quantity, 0) AS available_quantity,
              COALESCE(media.items, '[]'::jsonb) AS images,
              media.primary_image_url,
              media.thumbnail_url,
              to_char(${publicationDate} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_at,
              p.updated_at::text AS updated_at
       FROM products p
       JOIN LATERAL (
         SELECT *
         FROM product_variants pv
         WHERE pv.product_id = p.id AND pv.organization_id = p.organization_id
           AND pv.deleted_at IS NULL AND ((pv.active AND pv.published)${filters.hiddenWatches ? ' OR NOT (p.active AND p.published)' : ''})
           ${selectedVariants ? `AND pv.id=ANY($${selectedVariants}::uuid[])` : ''}
         ORDER BY (pv.active AND pv.published) DESC, pv.current_price_amount ${orderDirection}, pv.id
         LIMIT 1
       ) v ON true
       LEFT JOIN LATERAL (
         SELECT vp.amount_minor, vp.valid_until
         FROM variant_prices vp
         WHERE vp.organization_id = p.organization_id AND vp.variant_id = v.id
           AND vp.price_type = 'sale' AND vp.valid_from <= now()
           AND vp.cancelled_at IS NULL
           AND (vp.valid_until IS NULL OR vp.valid_until > now())
         ORDER BY vp.valid_from DESC, vp.created_at DESC
         LIMIT 1
       ) active_sale ON true
       LEFT JOIN brands b ON b.id = p.brand_id AND b.organization_id = p.organization_id AND b.deleted_at IS NULL
       LEFT JOIN categories c ON c.id = p.primary_category_id AND c.organization_id = p.organization_id AND c.deleted_at IS NULL
       LEFT JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id AND d.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT SUM(quantity)::integer AS quantity
         FROM inventory_balances ib
         WHERE ib.organization_id = p.organization_id AND ib.variant_id = v.id
       ) inv ON true
       LEFT JOIN LATERAL (
         ${
           filters.thumbnailOnly
             ? `SELECT '[]'::jsonb AS items, ma.public_url AS primary_image_url,
           coalesce((SELECT md.public_url FROM media_derivatives md
             WHERE md.media_asset_id=ma.id AND md.mime_type=ma.mime_type
             ORDER BY md.width ASC LIMIT 1), ma.public_url) AS thumbnail_url
         FROM product_media pm JOIN media_assets ma ON ma.id=pm.media_asset_id AND ma.status='ready'
         WHERE pm.organization_id=p.organization_id AND pm.product_id=p.id ${media.filter}
         ORDER BY ${media.order} LIMIT 1`
             : `SELECT
           jsonb_agg(
             jsonb_build_object(
               'linkId', pm.id,
               'mediaId', pm.media_asset_id,
               'url', ma.public_url,
               'thumb', COALESCE(thumb.public_url, ma.public_url),
               'sources', thumb.sources,
               'role', pm.role,
               'position', pm.position,
               'isPrimary', pm.is_primary,
               'altText', pm.alt_text
             )
             ORDER BY ${media.order}
           ) FILTER (WHERE ma.id IS NOT NULL) AS items,
           (array_agg(ma.public_url ORDER BY ${media.order}))[1] AS primary_image_url,
           (array_agg(COALESCE(thumb.public_url, ma.public_url) ORDER BY ${media.order}))[1] AS thumbnail_url
         FROM product_media pm
         JOIN media_assets ma ON ma.id = pm.media_asset_id AND ma.status = 'ready'
         LEFT JOIN LATERAL (
           SELECT (array_agg(md.public_url ORDER BY md.width ASC))[1] AS public_url,
             jsonb_agg(jsonb_build_object('url', md.public_url, 'width', md.width) ORDER BY md.width)
               FILTER (WHERE md.width <= 768) AS sources
           FROM media_derivatives md
           WHERE md.media_asset_id = pm.media_asset_id AND md.mime_type = ma.mime_type
         ) thumb ON true
         WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id ${media.filter}`
         }
       ) media ON true
       WHERE ${where.join(' AND ')}
       ORDER BY ${orderDate} DESC, p.id DESC
       LIMIT $2`;
    // A visible singleton returns one empty row. Missing/private sources return none.
    // Membership, publication, prices and images all come from the same snapshot.
    const sql = groupParam
      ? `WITH source AS MATERIALIZED (
      SELECT m.source_key, ARRAY(
        SELECT sibling.product_id FROM storefront_variant_memberships sibling
        WHERE sibling.organization_id=$1 AND sibling.member_keys @> ARRAY[m.source_key]
          AND sibling.product_id<>m.product_id AND m.member_keys @> ARRAY[m.source_key]
      ) AS sibling_ids
      FROM products p
      JOIN storefront_variant_memberships m ON m.organization_id=p.organization_id AND m.product_id=p.id
      WHERE p.organization_id=$1 AND p.slug=$${groupParam} AND p.deleted_at IS NULL AND p.active AND p.published
        AND EXISTS (SELECT 1 FROM product_variants v WHERE v.organization_id=p.organization_id
          AND v.product_id=p.id AND v.active AND v.published AND v.deleted_at IS NULL)
    ) SELECT source.source_key, card.* FROM source LEFT JOIN LATERAL (${cards}) card ON true`
      : cards;
    const result = await this.client.query<PublicProductRow & { source_key?: string }>(sql, params);
    const rows =
      filters.limit === null
        ? result.rows.filter((row) => row.product_id)
        : result.rows.slice(0, filters.limit);
    const lastRow = rows.at(-1);
    return {
      sourceKey: result.rows[0]?.source_key ?? null,
      items: rows.map(
        (row) => publicCatalogValue(mapPublicProduct(row)) as ReturnType<typeof mapPublicProduct>
      ),
      nextCursor:
        filters.limit !== null && result.rows.length > filters.limit && lastRow
          ? encodeCatalogCursor(
              cursorKey,
              newest ? lastRow.published_at : lastRow.updated_at,
              lastRow.product_id
            )
          : null
    };
  }

  async getPublicProductBySlug(
    ctx: Pick<RequestContext, 'organizationId'>,
    slug: string,
    hiddenWatches?: { contributorId?: string | undefined },
    variantId?: string
  ) {
    const variantParam = hiddenWatches ? '$5' : '$4';
    const media = productMediaSelection(Boolean(variantId));
    const result = await this.client.query(
      `SELECT p.id, p.name, p.slug, p.description, p.brand_id, p.primary_category_id,
              p.active, p.published, p.version, p.created_at, p.updated_at,
              p.department_id, p.seo, p.features, p.model_3d_url, p.marketing_flags,
              p.item_condition, p.item_condition AS "itemCondition", d.slug AS department, b.name AS brand_name, c.name AS category_name,
              v.id AS "variantId", v.sku, v.barcode, v.mpn, v.currency,
              v.current_price_amount AS "regularPrice",
              COALESCE(active_sale.amount_minor, v.current_price_amount) AS price,
              active_sale.amount_minor AS "salePrice",
              active_sale.valid_until AS "saleValidUntil",
              (SELECT MIN(vp.valid_from) FROM variant_prices vp
               WHERE vp.organization_id = p.organization_id AND vp.variant_id = v.id
                 AND vp.price_type = 'sale' AND vp.cancelled_at IS NULL AND vp.valid_from > now()) AS "nextSaleStartsAt",
              COALESCE(inventory.quantity, 0) AS "availableQuantity",
              (COALESCE(inventory.quantity, 0) > 0) AS "inStock",
              jsonb_build_object(
                'availableQuantity', COALESCE(inventory.quantity, 0),
                'inStock', (COALESCE(inventory.quantity, 0) > 0)
              ) AS availability,
              COALESCE(variants.items, '[]'::jsonb) AS variants,
              COALESCE(media.items, '[]'::jsonb) AS images,
              media.primary_image_url AS "primaryImageUrl",
              media.thumbnail_url AS "thumbnailUrl"
       FROM products p
       LEFT JOIN brands b ON b.id = p.brand_id AND b.organization_id = p.organization_id
       LEFT JOIN categories c ON c.id = p.primary_category_id AND c.organization_id = p.organization_id
       LEFT JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id AND d.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT pv.*
         FROM product_variants pv
         WHERE pv.product_id = p.id AND pv.organization_id = p.organization_id
           AND pv.deleted_at IS NULL AND ((pv.active AND pv.published)${hiddenWatches ? ' OR NOT (p.active AND p.published)' : ''})
           ${variantId ? `AND pv.id=${variantParam}::uuid` : ''}
         ORDER BY (pv.active AND pv.published) DESC, pv.current_price_amount, pv.id
         LIMIT 1
       ) v ON true
       LEFT JOIN LATERAL (
         SELECT vp.amount_minor, vp.valid_until
         FROM variant_prices vp
         WHERE vp.organization_id = p.organization_id AND vp.variant_id = v.id
           AND vp.price_type = 'sale' AND vp.valid_from <= now()
           AND vp.cancelled_at IS NULL
           AND (vp.valid_until IS NULL OR vp.valid_until > now())
         ORDER BY vp.valid_from DESC, vp.created_at DESC
         LIMIT 1
       ) active_sale ON true
       LEFT JOIN LATERAL (
         SELECT SUM(ib.quantity)::integer AS quantity
         FROM inventory_balances ib
         JOIN product_variants inventory_variant
           ON inventory_variant.id = ib.variant_id
          AND inventory_variant.organization_id = ib.organization_id
          AND inventory_variant.product_id = p.id
          AND inventory_variant.deleted_at IS NULL
          AND inventory_variant.active
          AND inventory_variant.published
         WHERE ib.organization_id = p.organization_id
           ${variantId ? 'AND ib.variant_id=v.id' : ''}
       ) inventory ON true
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(
           jsonb_set(
             to_jsonb(pv) - 'pos_name' - 'label_sku',
             '{attributes}',
             COALESCE(pv.attributes, '{}'::jsonb) - $3::text[]
           )
           ORDER BY (pv.id=v.id) DESC,pv.current_price_amount,pv.id
         ) AS items
         FROM product_variants pv
         WHERE pv.product_id = p.id AND pv.organization_id = p.organization_id
           AND pv.deleted_at IS NULL AND pv.active AND pv.published
       ) variants ON true
       LEFT JOIN LATERAL (
         SELECT
           jsonb_agg(
             jsonb_build_object(
               'linkId', pm.id,
               'mediaId', pm.media_asset_id,
               'url', ma.public_url,
               'width', ma.width,
               'thumb', COALESCE(thumb.public_url, ma.public_url),
               'sources', thumb.sources,
               'role', pm.role,
               'position', pm.position,
               'isPrimary', pm.is_primary,
               'altText', pm.alt_text
             )
             ORDER BY ${media.order}
           ) FILTER (WHERE ma.id IS NOT NULL) AS items,
           (array_agg(ma.public_url ORDER BY ${media.order}))[1] AS primary_image_url,
           (array_agg(COALESCE(thumb.public_url, ma.public_url) ORDER BY ${media.order}))[1] AS thumbnail_url
         FROM product_media pm
         JOIN media_assets ma ON ma.id = pm.media_asset_id AND ma.status = 'ready'
         LEFT JOIN LATERAL (
           SELECT (array_agg(md.public_url ORDER BY md.width ASC))[1] AS public_url,
             jsonb_agg(jsonb_build_object('url', md.public_url, 'width', md.width) ORDER BY md.width)
               FILTER (WHERE md.width <= 768) AS sources
           FROM media_derivatives md
           WHERE md.media_asset_id = pm.media_asset_id AND md.mime_type = ma.mime_type
         ) thumb ON true
         WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id ${media.filter}
       ) media ON true
       WHERE p.organization_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
         AND ${
           hiddenWatches
             ? "(d.slug='satovi' AND ($4::uuid IS NULL OR p.created_by_user_id=$4))"
             : "(p.published AND (p.active OR d.slug='satovi'))"
         }
         ${variantId ? 'AND v.id IS NOT NULL' : ''}
       LIMIT 1`,
      [
        ctx.organizationId,
        slug,
        INTERNAL_CATALOG_ATTRIBUTE_KEYS,
        ...(hiddenWatches ? [hiddenWatches.contributorId ?? null] : []),
        ...(variantId ? [variantId] : [])
      ]
    );
    const product = result.rows[0] as Record<string, unknown> | undefined;
    if (!product) return null;

    const reviewStats = await this.client.query<{
      rating_count: number;
      average_rating: number | null;
    }>(
      `SELECT count(*)::int AS rating_count, avg(rating)::numeric(3,2) AS average_rating
       FROM product_reviews
       WHERE organization_id = $1 AND product_id = $2
         AND status = 'published' AND deleted_at IS NULL`,
      [ctx.organizationId, product.id]
    );
    const reviews = await this.client.query<{
      id: string;
      user_name: string;
      rating: number;
      comment: string;
      created_at: Date;
    }>(
      `SELECT id, user_name, rating, comment, created_at
       FROM product_reviews
       WHERE organization_id = $1 AND product_id = $2
         AND status = 'published' AND deleted_at IS NULL
       ORDER BY created_at DESC
       LIMIT 20`,
      [ctx.organizationId, product.id]
    );
    const publishedReviews = reviews.rows.map((review) => ({
      id: review.id,
      userName: review.user_name,
      rating: review.rating,
      comment: review.comment,
      createdAt: review.created_at
    }));
    const ratingCount = Number(reviewStats.rows[0]?.rating_count ?? 0);
    const averageRating =
      reviewStats.rows[0]?.average_rating === null ||
      reviewStats.rows[0]?.average_rating === undefined
        ? null
        : Number(Number(reviewStats.rows[0].average_rating).toFixed(1));

    return {
      ...(publicCatalogValue(product) as typeof product),
      procurementUnavailable: product.active === false,
      ...(product.active === false
        ? {
            inStock: false,
            availableQuantity: 0,
            availability: { inStock: false, availableQuantity: 0 }
          }
        : {}),
      reviews: publishedReviews,
      reviewSummary: ratingCount ? { ratingCount, averageRating } : null
    };
  }

  async getPublicProductRedirect(
    ctx: Pick<RequestContext, 'organizationId'>,
    oldSlug: string
  ): Promise<string | null> {
    const result = await this.client.query<{ redirect_to: string }>(
      `SELECT p.slug AS redirect_to
       FROM product_slug_redirects r
       JOIN products p ON p.id = r.product_id AND p.organization_id = r.organization_id
       WHERE r.organization_id = $1 AND r.old_slug = $2
         AND p.deleted_at IS NULL AND p.published
         AND (p.active OR EXISTS (
           SELECT 1 FROM departments d WHERE d.organization_id=p.organization_id
             AND d.id=p.department_id AND d.deleted_at IS NULL AND d.slug='satovi'
         ))
       LIMIT 1`,
      [ctx.organizationId, oldSlug]
    );
    return result.rows[0]?.redirect_to ?? null;
  }

  async listBrands(ctx: Pick<RequestContext, 'organizationId'>) {
    const result = await this.client.query(
      `SELECT id, name, slug, active, version
       FROM brands
       WHERE organization_id = $1 AND deleted_at IS NULL AND active
       ORDER BY normalized_name`,
      [ctx.organizationId]
    );
    return result.rows;
  }

  async listCategories(ctx: Pick<RequestContext, 'organizationId'>) {
    const result = await this.client.query(
      `SELECT id, parent_id AS "parentId", name, slug, sort_order AS "sortOrder", active, version
       FROM categories
       WHERE organization_id = $1 AND deleted_at IS NULL AND active
       ORDER BY parent_id NULLS FIRST, sort_order, name`,
      [ctx.organizationId]
    );
    return result.rows;
  }

  async createProduct(
    ctx: Pick<RequestContext, 'organizationId'>,
    input: {
      name: string;
      slug: string;
      description?: string | null | undefined;
      itemCondition?: 'new' | 'used' | 'refurbished' | undefined;
      departmentId?: string | null | undefined;
      brandId?: string | null | undefined;
      primaryCategoryId?: string | null | undefined;
      seo?: Record<string, string> | undefined;
      features?: Array<{ title: string; subtitle?: string | undefined }> | undefined;
      model3DUrl?: string | null | undefined;
      marketingFlags?: string[] | undefined;
      published?: boolean | undefined;
      active?: boolean | undefined;
      legacyFirestoreId?: string | null | undefined;
      externalId?: string | null | undefined;
    }
  ): Promise<ProductRecord> {
    if (input.published && !input.departmentId) {
      throw new ValidationFailedError('A department is required before publishing a product');
    }
    await this.assertCatalogHierarchy(
      ctx.organizationId,
      input.departmentId,
      input.brandId,
      input.primaryCategoryId
    );
    try {
      const result = await this.client.query<ProductRow>(
        `INSERT INTO products (organization_id, name, slug, description, item_condition, department_id, brand_id, primary_category_id, seo, features, model_3d_url, marketing_flags, active, published, legacy_firestore_id, external_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12::jsonb, $13, $14, $15, $16)
         RETURNING *`,
        [
          ctx.organizationId,
          input.name,
          input.slug,
          input.description ?? null,
          input.itemCondition ?? 'new',
          input.departmentId ?? null,
          input.brandId ?? null,
          input.primaryCategoryId ?? null,
          JSON.stringify(input.seo ?? {}),
          JSON.stringify(input.features ?? []),
          input.model3DUrl ?? null,
          JSON.stringify(input.marketingFlags ?? []),
          input.active ?? true,
          input.published ?? true,
          input.legacyFirestoreId ?? null,
          input.externalId ?? null
        ]
      );
      return mapProduct(requireRow(result));
    } catch (error) {
      throwConflictForUnique(error, 'Product slug, legacy id, or external id already exists');
    }
  }

  async getProduct(
    ctx: Pick<RequestContext, 'organizationId'>,
    id: string
  ): Promise<ProductRecord> {
    const result = await this.client.query<ProductRow>(
      `SELECT * FROM products WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, id]
    );
    if (result.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
    return mapProduct(requireRow(result));
  }

  async patchProduct(
    ctx: Pick<RequestContext, 'organizationId'>,
    id: string,
    input: Partial<{
      expectedVersion: number | undefined;
      name: string | undefined;
      slug: string | undefined;
      description: string | null | undefined;
      itemCondition: 'new' | 'used' | 'refurbished' | undefined;
      departmentId: string | null | undefined;
      brandId: string | null | undefined;
      primaryCategoryId: string | null | undefined;
      seo: Record<string, string> | undefined;
      features: Array<{ title: string; subtitle?: string | undefined }> | undefined;
      model3DUrl: string | null | undefined;
      marketingFlags: string[] | undefined;
      active: boolean | undefined;
      published: boolean | undefined;
    }>
  ): Promise<ProductRecord> {
    const current = await this.getProduct(ctx, id);
    if (input.expectedVersion !== undefined && current.version !== input.expectedVersion) {
      throw new VersionConflictError();
    }
    const next = { ...current, ...input };
    if (input.published === true && !next.departmentId) {
      throw new ValidationFailedError('A department is required before publishing a product');
    }
    if (
      input.departmentId !== undefined ||
      input.brandId !== undefined ||
      input.primaryCategoryId !== undefined
    ) {
      await this.assertCatalogHierarchy(
        ctx.organizationId,
        next.departmentId,
        next.brandId,
        next.primaryCategoryId
      );
    }
    try {
      const result = await this.client.query<ProductRow>(
        `UPDATE products
         SET name = $3, slug = $4, description = $5, item_condition = $6, department_id = $7, brand_id = $8, primary_category_id = $9,
             seo = $10::jsonb, features = $11::jsonb, model_3d_url = $12, marketing_flags = $13::jsonb, active = $14, published = $15, version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL AND version = $16
         RETURNING *`,
        [
          ctx.organizationId,
          id,
          next.name,
          next.slug,
          next.description,
          next.itemCondition,
          next.departmentId,
          next.brandId,
          next.primaryCategoryId,
          JSON.stringify(next.seo),
          JSON.stringify(next.features),
          next.model3DUrl,
          JSON.stringify(next.marketingFlags),
          next.active,
          next.published,
          current.version
        ]
      );
      if (result.rowCount !== 1) throw new VersionConflictError();
      return mapProduct(requireRow(result));
    } catch (error) {
      throwConflictForUnique(error, 'Product slug already exists');
    }
  }

  async softDeleteProduct(ctx: Pick<RequestContext, 'organizationId'>, id: string): Promise<void> {
    const result = await this.client.query(
      `UPDATE products
       SET deleted_at = now(), active = false, published = false, version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, id]
    );
    if (result.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
    // A catalog variant cannot remain sellable or syncable after its parent
    // product was removed. Keeping it active created orphan rows that were
    // invisible to the canonical catalog but could leak through integrations.
    await this.client.query(
      `UPDATE product_variants
       SET deleted_at = now(), active = false, published = false,
           version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND product_id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, id]
    );
  }

  async createVariant(
    ctx: RequestContext | SystemRequestContext,
    productId: string,
    input: {
      sku?: string | null | undefined;
      barcode?: string | null | undefined;
      mpn?: string | null | undefined;
      name?: string | null | undefined;
      posName?: string | null | undefined;
      labelSku?: string | null | undefined;
      gender?: string | null | undefined;
      currentPriceAmount: number;
      currency: string;
      attributes?: Record<string, unknown> | undefined;
      active?: boolean | undefined;
      published?: boolean | undefined;
    }
  ): Promise<VariantRecord> {
    await this.getProduct(ctx, productId);
    const variantName = input.name?.trim() || null;
    try {
      const result = await this.client.query<VariantRow>(
        `INSERT INTO product_variants (organization_id, product_id, sku, barcode, mpn, name, gender, current_price_amount, currency, attributes, active, published, pos_name, label_sku)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14)
         RETURNING *`,
        [
          ctx.organizationId,
          productId,
          input.sku,
          input.barcode ?? null,
          input.mpn ?? null,
          variantName,
          input.gender ?? null,
          input.currentPriceAmount,
          input.currency,
          JSON.stringify(input.attributes ?? {}),
          input.active ?? true,
          input.published ?? false,
          input.posName?.trim() || null,
          input.labelSku?.trim() || null
        ]
      );
      const variant = mapVariant(requireRow(result));
      await this.client.query(
        `INSERT INTO variant_prices (organization_id, variant_id, amount_minor, currency, price_type, created_by)
         VALUES ($1, $2, $3, $4, 'sell', $5)`,
        [ctx.organizationId, variant.id, variant.currentPriceAmount, variant.currency, ctx.userId]
      );
      return variant;
    } catch (error) {
      throwConflictForUnique(error, 'Variant SKU or barcode already exists');
    }
  }

  async patchVariant(
    ctx: RequestContext,
    id: string,
    input: Partial<{
      expectedVersion: number | undefined;
      sku: string | null | undefined;
      barcode: string | null | undefined;
      mpn: string | null | undefined;
      name: string | null | undefined;
      posName: string | null | undefined;
      labelSku: string | null | undefined;
      gender: string | null | undefined;
      currentPriceAmount: number | undefined;
      currency: string | undefined;
      attributes: Record<string, unknown> | undefined;
      active: boolean | undefined;
      published: boolean | undefined;
    }>
  ): Promise<{ before: VariantRecord; after: VariantRecord; priceChanged: boolean }> {
    const before = await this.getVariant(ctx, id);
    if (input.expectedVersion !== undefined && before.version !== input.expectedVersion) {
      throw new VersionConflictError();
    }
    const next = { ...before, ...input };
    const priceChanged =
      input.currentPriceAmount !== undefined &&
      input.currentPriceAmount !== before.currentPriceAmount;
    try {
      const result = await this.client.query<VariantRow>(
        `UPDATE product_variants
         SET sku = $3, barcode = $4, mpn = $5, name = $6, gender = $7, current_price_amount = $8,
             currency = $9, attributes = $10::jsonb, active = $11, published = $12, pos_name = $14, label_sku = $15,
             version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL AND version = $13
         RETURNING *`,
        [
          ctx.organizationId,
          id,
          next.sku,
          next.barcode,
          next.mpn,
          next.name,
          next.gender,
          next.currentPriceAmount,
          next.currency,
          JSON.stringify(next.attributes),
          next.active,
          next.published,
          before.version,
          next.posName?.trim() || null,
          next.labelSku?.trim() || null
        ]
      );
      if (result.rowCount !== 1) throw new VersionConflictError();
      const after = mapVariant(requireRow(result));
      if (priceChanged) {
        await this.client.query(
          `UPDATE variant_prices
           SET valid_until = now()
           WHERE organization_id = $1 AND variant_id = $2 AND price_type = 'sell' AND valid_until IS NULL`,
          [ctx.organizationId, id]
        );
        await this.client.query(
          `INSERT INTO variant_prices (organization_id, variant_id, amount_minor, currency, price_type, created_by)
           VALUES ($1, $2, $3, $4, 'sell', $5)`,
          [ctx.organizationId, id, after.currentPriceAmount, after.currency, ctx.userId]
        );
      }
      return { before, after, priceChanged };
    } catch (error) {
      throwConflictForUnique(error, 'Variant SKU or barcode already exists');
    }
  }

  async getVariant(
    ctx: Pick<RequestContext, 'organizationId'>,
    id: string
  ): Promise<VariantRecord> {
    const result = await this.client.query<VariantRow>(
      `SELECT * FROM product_variants WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, id]
    );
    if (result.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
    return mapVariant(requireRow(result));
  }

  private async assertCatalogHierarchy(
    organizationId: string,
    departmentId: string | null | undefined,
    brandId: string | null | undefined,
    categoryId: string | null | undefined
  ): Promise<void> {
    if (departmentId) {
      const result = await this.client.query(
        `SELECT 1 FROM departments WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL AND active`,
        [organizationId, departmentId]
      );
      if (result.rowCount !== 1)
        throw new ValidationFailedError('Department does not belong to organization');
    }
    if (brandId) {
      const result = await this.client.query(
        `SELECT 1 FROM brands WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
         AND ($3::uuid IS NULL OR department_id = $3::uuid)`,
        [organizationId, brandId, departmentId ?? null]
      );
      if (result.rowCount !== 1) {
        throw new ValidationFailedError('Brand does not belong to organization');
      }
    }
    if (categoryId) {
      const result = await this.client.query(
        `SELECT 1 FROM categories WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
         AND ($3::uuid IS NULL OR department_id = $3::uuid)
         AND ($4::uuid IS NULL OR brand_id IS NULL OR brand_id = $4::uuid)`,
        [organizationId, categoryId, departmentId ?? null, brandId ?? null]
      );
      if (result.rowCount !== 1) {
        throw new ValidationFailedError('Category does not belong to organization');
      }
    }
  }
}

export interface PublicProductCard {
  productId: string;
  variantId: string;
  name: string;
  slug: string;
  brandId: string | null;
  primaryCategoryId: string | null;
  department: string | null;
  marketingFlags: string[];
  isVisible: boolean;
  published: boolean;
  publishedAt: string;
  features?: ProductRecord['features'];
  brand: string | null;
  category: string | null;
  gender: string | null;
  attributes: Record<string, unknown>;
  price: number;
  salePrice: number | null;
  saleValidUntil: string | null;
  nextSaleStartsAt: string | null;
  currency: string;
  availability: { inStock: boolean; availableQuantity: number };
  images: PublicProductImage[];
  primaryImageUrl: string | null;
  thumbnailUrl: string | null;
}

export interface PublicProductImage {
  width?: number | null;
  sources?: Array<{ url: string; width: number }>;
  url: string;
  thumb: string | null;
  role: string;
  position: number;
  isPrimary: boolean;
  altText: string | null;
}

interface PublicProductRow {
  product_id: string;
  variant_id: string;
  name: string;
  slug: string;
  brand_id: string | null;
  primary_category_id: string | null;
  department: string | null;
  marketing_flags: string[];
  features: ProductRecord['features'] | null;
  product_active: boolean;
  product_published: boolean;
  brand: string | null;
  category: string | null;
  gender: string | null;
  attributes: Record<string, unknown>;
  price: number;
  regular_price: number;
  sale_price: number | null;
  sale_valid_until: Date | null;
  next_sale_starts_at: Date | null;
  currency: string;
  available_quantity: number | null;
  images: PublicProductImage[];
  primary_image_url: string | null;
  thumbnail_url: string | null;
  published_at: string;
  updated_at: string;
}

interface ProductRow {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  description: string | null;
  item_condition: 'new' | 'used' | 'refurbished';
  department_id: string | null;
  brand_id: string | null;
  primary_category_id: string | null;
  seo: Record<string, string>;
  features: Array<{ title: string; subtitle?: string | undefined }>;
  model_3d_url: string | null;
  marketing_flags: string[];
  active: boolean;
  published: boolean;
  legacy_firestore_id: string | null;
  external_id: string | null;
  version: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface VariantRow {
  id: string;
  organization_id: string;
  product_id: string;
  sku: string | null;
  barcode: string | null;
  mpn: string | null;
  name: string | null;
  pos_name: string | null;
  label_sku: string | null;
  gender: string | null;
  current_price_amount: number;
  currency: string;
  attributes: Record<string, unknown>;
  active: boolean;
  published: boolean;
  version: string;
}

function requireRow<T extends QueryResultRow>(result: pg.QueryResult<T>): T {
  const row = result.rows[0];
  if (!row) {
    throw new ResourceNotFoundError('database row');
  }
  return row;
}

function mapProduct(row: ProductRow): ProductRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    itemCondition: row.item_condition,
    departmentId: row.department_id,
    brandId: row.brand_id,
    primaryCategoryId: row.primary_category_id,
    seo: row.seo ?? {},
    features: row.features ?? [],
    model3DUrl: row.model_3d_url,
    marketingFlags: row.marketing_flags ?? [],
    active: row.active,
    published: row.published,
    legacyFirestoreId: row.legacy_firestore_id,
    externalId: row.external_id,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at
  };
}

function mapVariant(row: VariantRow): VariantRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    productId: row.product_id,
    sku: row.sku,
    barcode: row.barcode,
    mpn: row.mpn,
    name: row.name,
    posName: row.pos_name,
    labelSku: row.label_sku,
    gender: row.gender,
    currentPriceAmount: row.current_price_amount,
    currency: row.currency,
    attributes: row.attributes,
    active: row.active,
    published: row.published,
    version: Number(row.version)
  };
}

function mapPublicProduct(row: PublicProductRow): PublicProductCard {
  const availableQuantity = row.available_quantity ?? 0;
  return {
    productId: row.product_id,
    variantId: row.variant_id,
    name: row.name,
    slug: row.slug,
    brandId: row.brand_id,
    primaryCategoryId: row.primary_category_id,
    department: row.department,
    marketingFlags: row.marketing_flags ?? [],
    isVisible: row.product_active,
    published: row.product_published,
    publishedAt: row.published_at,
    features: (row.features ?? []).filter(
      (feature) =>
        feature.title && !feature.title.startsWith('_') && !/^rfid\b/i.test(feature.title)
    ),
    brand: row.brand,
    category: row.category,
    gender: row.gender,
    attributes: row.attributes,
    price: row.regular_price,
    salePrice: row.sale_price === null ? null : row.price,
    saleValidUntil: row.sale_valid_until?.toISOString() ?? null,
    nextSaleStartsAt: row.next_sale_starts_at?.toISOString() ?? null,
    currency: row.currency,
    availability: { inStock: availableQuantity > 0, availableQuantity },
    images: row.images,
    primaryImageUrl: row.primary_image_url,
    thumbnailUrl: row.thumbnail_url
  };
}

export function encodeCatalogCursor(
  key: 'publishedAt' | 'updatedAt',
  date: string,
  id: string
): string {
  return Buffer.from(JSON.stringify({ [key]: date, id })).toString('base64url');
}

export function decodeCatalogCursor(
  cursor: string | undefined,
  key: 'publishedAt' | 'updatedAt'
): { date: string; id: string } | null {
  if (!cursor) {
    return null;
  }
  try {
    const data: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!data || typeof data !== 'object') return null;
    const parsed = data as Record<string, unknown>;
    return typeof parsed[key] === 'string' && typeof parsed?.id === 'string'
      ? { date: parsed[key], id: parsed.id }
      : null;
  } catch {
    throw new ValidationFailedError('Invalid cursor');
  }
}

function throwConflictForUnique(error: unknown, message: string): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
    throw new ResourceConflictError(message);
  }
  throw error;
}
