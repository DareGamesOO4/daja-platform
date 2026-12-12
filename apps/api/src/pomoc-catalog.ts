import type { Database } from '@daja/database';

// Keyset pagination is on products so a page never cuts a variant group in two.
export async function pomocCatalog(
  database: Database,
  organizationId: string,
  after: string | null
) {
  const { rows } = await database.pool.query<{ id: string; [key: string]: unknown }>(
    `WITH page AS MATERIALIZED (
       SELECT id,name,slug,description,external_id,brand_id,primary_category_id,department_id,
              published,active,seo,features,updated_at
       FROM products WHERE organization_id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR id>$2)
       ORDER BY id LIMIT 51
     )
     SELECT p.id,p.name,p.slug,p.description,p.external_id AS "externalId",p.published,p.active,
            p.seo,p.features,p.updated_at AS "updatedAt",b.name AS brand,d.slug AS department,c.name AS category,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'sku',v.sku,
              'gender',v.gender,'price',v.current_price_amount/100.0,'specs',v.attributes,'published',v.published,
              'active',v.active) ORDER BY v.created_at,v.id) FROM product_variants v
              WHERE v.organization_id=$1 AND v.product_id=p.id AND v.deleted_at IS NULL),'[]') AS variants,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('url',m.public_url,'variantId',pm.variant_id)
              ORDER BY pm.is_primary DESC,pm.position,pm.id) FROM product_media pm
              JOIN media_assets m ON m.id=pm.media_asset_id AND m.organization_id=$1
              WHERE pm.organization_id=$1 AND pm.product_id=p.id AND m.public_url IS NOT NULL),'[]') AS images,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('provider',s.provider_code,'url',s.url) ORDER BY s.provider_code)
              FROM supplier_product_links s WHERE s.organization_id=$1 AND s.product_id=p.id),'[]') AS sources
     FROM page p LEFT JOIN brands b ON b.id=p.brand_id LEFT JOIN departments d ON d.id=p.department_id
     LEFT JOIN categories c ON c.id=p.primary_category_id ORDER BY p.id`,
    [organizationId, after]
  );
  const items = rows.slice(0, 50);
  return { items, nextCursor: rows.length > 50 ? items[49]?.id : null };
}
