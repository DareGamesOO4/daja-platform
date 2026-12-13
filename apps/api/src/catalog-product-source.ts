import { catalogRequestTiming } from '@daja/database';
import type { Pool } from 'pg';
import { CatalogRepository, type PublicProductCard } from '@daja/database';
import { createHash } from 'node:crypto';
import { catalogChangeKey } from './public-catalog-cache.js';

export interface Product {
  id: string;
  name: string;
  slug: string;
  department: string;
  brand: string | null;
  category: string | null;
  gender: string | null;
  price: number;
  attributes: Record<string, unknown>;
  features: Array<{ title: string }>;
  active: boolean;
  published: boolean;
  publicationTime: number;
  updatedMicros: number;
}
export async function productsSnapshot(
  pool: Pick<Pool, 'query'>,
  organizationId: string,
  department?: string,
  includeHidden = false,
  limit?: number,
  productIds?: string[]
): Promise<Product[]> {
  // Filter/sort metadata stays on the server. Only selected cards load media.
  const result = await pool.query<Product>(
    `SELECT p.id, p.name, p.slug, COALESCE(d.slug,'satovi') AS department,
    b.name AS brand, c.name AS category, v.gender, v.current_price_amount::double precision / 100 AS price,
    COALESCE(v.attributes,'{}'::jsonb) AS attributes, COALESCE(p.features,'[]'::jsonb) AS features,
    p.active, p.published, (EXTRACT(EPOCH FROM p.updated_at) * 1000000)::float8 AS "updatedMicros",
    EXTRACT(EPOCH FROM COALESCE(p.casio_import_sort_at, p.published_at, p.created_at))::double precision AS "publicationTime"
    FROM products p
    JOIN LATERAL (SELECT pv.gender, pv.current_price_amount, pv.attributes FROM product_variants pv
      WHERE pv.organization_id=p.organization_id AND pv.product_id=p.id AND pv.deleted_at IS NULL AND pv.active AND pv.published
      ORDER BY pv.current_price_amount DESC, pv.id LIMIT 1) v ON true
    LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id AND d.deleted_at IS NULL
    LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id AND b.deleted_at IS NULL
    LEFT JOIN categories c ON c.id=p.primary_category_id AND c.organization_id=p.organization_id AND c.deleted_at IS NULL
    WHERE p.organization_id=$1 AND p.deleted_at IS NULL AND ($3::boolean OR (p.active AND p.published))
      AND ($2::text IS NULL OR COALESCE(d.slug,'satovi')=$2)
      ${productIds ? 'AND p.id = ANY($5::uuid[])' : ''}
    ORDER BY p.updated_at DESC, p.id DESC LIMIT $4`,
    [
      organizationId,
      department ?? null,
      includeHidden,
      limit ?? null,
      ...(productIds ? [productIds] : [])
    ]
  );
  return result.rows;
}
export async function loadCards(
  pool: Pick<Pool, 'query'>,
  organizationId: string,
  ids: string[],
  includeHidden: boolean
) {
  if (!ids.length) return [];
  const result = await new CatalogRepository(pool).listPublicProducts(
    { organizationId },
    { productIds: ids, limit: ids.length, includeHidden }
  );
  const order = new Map(ids.map((id, index) => [id, index]));
  // Preserve card galleries, prices, availability and cart identity, without
  // serializing every specification and feature twice in the initial HTML.
  return result.items
    .sort((a, b) => order.get(a.productId)! - order.get(b.productId)!)
    .map((card) => compactCatalogCard(organizationId, card));
}

export function compactCatalogCard(
  organizationId: string,
  card: PublicProductCard,
  version?: string
) {
  const end = catalogRequestTiming.getStore()?.begin('card_cpu');
  try {
    const { attributes: _attributes, features: _features, ...compact } = card;
    const value = {
      ...compact,
      catalogChangeKey: catalogChangeKey(organizationId, card.productId),
      images: compact.images.map((image) => ({
        url: image.url,
        thumb: image.thumb,
        sources: image.sources
      }))
    };
    return {
      ...value,
      cardVersion:
        version ??
        createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 22)
    };
  } finally {
    end?.();
  }
}
