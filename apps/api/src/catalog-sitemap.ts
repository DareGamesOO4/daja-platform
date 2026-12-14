import type { Pool } from 'pg';

// A product stays in the same file when another product is edited or published.
export const sitemapParts = [
  'index',
  'pages',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  'a',
  'b',
  'c',
  'd',
  'e',
  'f'
] as const;
export type SitemapPart = (typeof sitemapParts)[number];

export function sitemapCacheKey(org: string, part: SitemapPart) {
  return `catalog:sitemap:v12:${part}:${org}`;
}

export function sitemapCacheKeys(org: string) {
  return [
    `catalog:sitemap:${org}`,
    ...Array.from({ length: 10 }, (_, i) => `catalog:sitemap:v${i + 2}:${org}`),
    ...sitemapParts.map((part) => sitemapCacheKey(org, part))
  ];
}

const publishedProducts = `
  FROM products p
  LEFT JOIN departments d ON d.id = p.department_id
    AND d.organization_id = p.organization_id AND d.deleted_at IS NULL
  WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND p.published
    AND (p.active OR d.slug = 'satovi')`;

export async function sitemapIndex(pool: Pool, org: string, siteUrl: string) {
  const { rows } = await pool.query<{ prefix: string }>(
    `SELECT DISTINCT left(p.id::text, 1) AS prefix ${publishedProducts} ORDER BY prefix`,
    [org]
  );
  const paths = [
    '/sitemap-pages.xml',
    ...rows.map(({ prefix }) => `/sitemap-products-${prefix}.xml`)
  ];
  const links = paths.map((path) => `<sitemap><loc>${siteUrl}${path}</loc></sitemap>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${links}</sitemapindex>`;
}

export async function sitemapProducts(
  pool: Pool,
  org: string,
  prefix: Exclude<SitemapPart, 'index' | 'pages'>
) {
  const { rows } = await pool.query<{ slug: string; updated_at: Date; image: string | null }>(
    `SELECT p.slug, p.updated_at,
       (SELECT ma.public_url FROM product_media pm
        JOIN media_assets ma ON ma.id = pm.media_asset_id AND ma.status = 'ready'
        WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id
          AND ma.public_url IS NOT NULL AND ma.public_url <> ''
        ORDER BY pm.is_primary DESC, pm.position, pm.id LIMIT 1) AS image
     ${publishedProducts}
       AND p.id BETWEEN $2::uuid AND $3::uuid
     ORDER BY p.id`,
    [
      org,
      `${prefix}0000000-0000-0000-0000-000000000000`,
      `${prefix}fffffff-ffff-ffff-ffff-ffffffffffff`
    ]
  );
  return rows;
}
