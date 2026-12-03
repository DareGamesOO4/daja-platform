import type { PublicProductCard } from '@daja/database';
import type { Pool } from 'pg';
import { z } from 'zod';
import { catalogGeneration } from './catalog-generation.js';
import { compactCatalogCard, loadCards } from './catalog-product-source.js';

export const watchAnswers = z.object({
  gender: z.enum(['MUŠKI', 'ŽENSKI', 'Unisex']).optional(),
  stil: z.enum(['Poslovni', 'Casual', 'Sportski']).optional(),
  budzet: z.enum(['0-10000', '0-20000', '0-40000']).optional(),
  brand: z.enum(['CASIO', 'DANIEL KLEIN', 'Q&Q']).optional(),
  precnik: z.enum(['<36mm', '36-40mm', '40-44mm']).optional(),
  narukvica: z.enum(['Čelik', 'Koža', 'Silikon']).optional(),
  higher: z.literal('1').optional()
});
type Answers = z.infer<typeof watchAnswers>;
type Candidate = {
  id: string;
  name: string;
  category: string | null;
  brand: string | null;
  gender: string | null;
  attributes: Record<string, unknown>;
  price: number;
  family: string;
};
const normalize = (v: unknown) =>
  (typeof v === 'string' ? v : '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const styles = {
  Poslovni: ['poslov', 'dress', 'classic', 'elegant', 'business'],
  Casual: ['casual', 'daily', 'everyday', 'svakodnev', 'urban'],
  Sportski: ['sport', 'g shock', 'gshock', 'chrono', 'active']
};
const bands = {
  Čelik: ['celik', 'steel', 'inox', 'stainless'],
  Koža: ['koza', 'leather'],
  Silikon: ['silikon', 'silicone', 'resin', 'rubber']
};

function relevance(p: Candidate, a: Answers) {
  if (a.brand && normalize(a.brand) !== normalize(p.brand)) return -1;
  const gender = normalize(p.gender);
  if (a.gender && gender !== normalize(a.gender) && gender !== 'unisex') return -1;
  const specs = Object.entries(p.attributes || {}).map(
    ([k, v]) => [normalize(k), String(v)] as const
  );
  const spec = (key: RegExp) => specs.find(([k]) => key.test(k))?.[1] ?? '';
  const style = normalize([spec(/^(stil|style|dizajn)$/), p.category, p.name].join(' '));
  const strap = normalize(spec(/^(narukvica|kais|kais narukvica|bracelet|strap|band)( |$)/));
  if (a.stil && !styles[a.stil].some((token) => style.includes(token))) return -1;
  if (a.narukvica && !bands[a.narukvica].some((token) => strap.includes(token))) return -1;
  if (a.precnik) {
    const raw = spec(/^(precnik|diameter|case diameter)( |$)/).replace(/,/g, '.');
    const values = raw.match(/\d+(?:\.\d+)?/g)?.map(Number) || [];
    const mm = values.length > 1 && /[-–]/.test(raw) ? (values[0]! + values[1]!) / 2 : values[0];
    if (
      !mm ||
      (a.precnik === '<36mm'
        ? mm >= 36
        : a.precnik === '36-40mm'
          ? mm < 36 || mm > 40
          : mm < 40 || mm > 44)
    )
      return -1;
  }
  return a.gender && gender === normalize(a.gender) ? 2 : 1;
}

function choose(candidates: Candidate[], answers: Answers) {
  const limit = answers.budzet ? Number(answers.budzet.split('-')[1]) : Infinity;
  const scored = candidates
    .map((p) => ({ p, score: relevance(p, answers) }))
    .filter((x) => x.score >= 0);
  const within = scored.filter((x) => x.p.price <= limit);
  const above = scored.filter((x) => x.p.price > limit);
  const hasHigher = !within.length && above.length > 0;
  const ranked = (answers.higher && hasHigher ? above : within).sort(
    (a, b) => b.score - a.score || a.p.price - b.p.price || a.p.id.localeCompare(b.p.id)
  );
  const seen = new Set<string>();
  const picks: string[] = [];
  for (const score of new Set(ranked.map((item) => item.score))) {
    const duplicates: string[] = [];
    for (const { p, score: value } of ranked) {
      if (value !== score) continue;
      if (seen.has(p.family)) duplicates.push(p.id);
      else {
        seen.add(p.family);
        picks.push(p.id);
      }
      if (picks.length === 6) return { ids: picks, hasHigher };
    }
    picks.push(...duplicates.slice(0, 6 - picks.length));
    if (picks.length === 6) break;
  }
  return { ids: picks, hasHigher };
}

export async function recommendWatches(pool: Pool, org: string, answers: Answers) {
  const g = catalogGeneration.getStore();
  const client = await pool.connect();
  try {
    // Price, stock and returned cards must agree even when an import commits mid-request.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const projected = g?.org === org;
    const rows = projected
      ? (
          await client.query<Candidate>(
            `SELECT product_id AS id,plan->>'name' AS name,
          plan->>'category' AS category,plan->>'brand' AS brand,plan->>'gender' AS gender,
          plan->'attributes' AS attributes,(plan->>'price')::float8 AS price,
          CASE WHEN member_keys @> ARRAY[source_key] THEN source_key ELSE product_id::text END AS family
          FROM public_catalog_records WHERE organization_id=$1 AND generation=$2 AND department='satovi'
          AND plan IS NOT NULL AND card IS NOT NULL AND (card->'availability'->>'inStock')::boolean`,
            [org, g.id]
          )
        ).rows
      : (
          await client.query<Candidate>(
            `SELECT p.id,p.name,b.name AS brand,c.name AS category,v.gender,
          v.attributes,coalesce(sale.amount_minor,v.current_price_amount)::float8 / 100 AS price,
          coalesce(m.source_key,p.id::text) AS family FROM products p
          JOIN LATERAL (SELECT pv.id,pv.gender,pv.attributes,pv.current_price_amount FROM product_variants pv
            WHERE pv.organization_id=p.organization_id AND pv.product_id=p.id AND pv.active AND pv.published
            AND pv.deleted_at IS NULL ORDER BY pv.current_price_amount DESC,pv.id LIMIT 1) v ON true
          LEFT JOIN departments d ON d.organization_id=p.organization_id AND d.id=p.department_id AND d.deleted_at IS NULL
          LEFT JOIN brands b ON b.organization_id=p.organization_id AND b.id=p.brand_id AND b.deleted_at IS NULL
          LEFT JOIN categories c ON c.organization_id=p.organization_id AND c.id=p.primary_category_id AND c.deleted_at IS NULL
          LEFT JOIN storefront_variant_memberships m ON m.organization_id=p.organization_id AND m.product_id=p.id
            AND m.member_keys @> ARRAY[m.source_key]
          LEFT JOIN LATERAL (SELECT amount_minor FROM variant_prices vp WHERE vp.organization_id=p.organization_id
            AND vp.variant_id=v.id AND vp.price_type='sale' AND vp.cancelled_at IS NULL AND vp.valid_from<=now()
            AND (vp.valid_until IS NULL OR vp.valid_until>now()) ORDER BY vp.valid_from DESC,vp.created_at DESC LIMIT 1) sale ON true
          WHERE p.organization_id=$1 AND p.active AND p.published AND p.deleted_at IS NULL AND coalesce(d.slug,'satovi')='satovi'
            AND (SELECT sum(quantity) FROM inventory_balances WHERE organization_id=p.organization_id AND variant_id=v.id)>0`,
            [org]
          )
        ).rows;
    const { ids, hasHigher } = choose(rows, answers);
    const items = projected
      ? (
          await client.query<{ card: PublicProductCard }>(
            `SELECT card FROM public_catalog_records WHERE organization_id=$1
          AND generation=$2 AND product_id=ANY($3::uuid[]) ORDER BY array_position($3::uuid[],product_id)`,
            [org, g.id, ids]
          )
        ).rows.map((row) => compactCatalogCard(org, row.card))
      : await loadCards(client, org, ids, false);
    await client.query('COMMIT');
    return { items, hasHigher };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
