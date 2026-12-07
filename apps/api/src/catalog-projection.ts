import { catalogRequestTiming } from '@daja/database';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  CatalogRepository,
  decodeCatalogCursor,
  encodeCatalogCursor,
  type PublicProductCard
} from '@daja/database';
import { compactCatalogCard, productsSnapshot, type Product } from './catalog-product-source.js';

type Detail = Record<string, unknown>;
type Card = ReturnType<typeof compactCatalogCard>;
import { catalogChangeKey, catalogEntry } from './public-catalog-cache.js';
import type { CatalogGeneration } from './catalog-generation.js';
export { catalogGeneration, type CatalogGeneration } from './catalog-generation.js';
const batchSize = 16;
const keyFor = (g: CatalogGeneration, id: string, version: string) =>
  `catalog:card:v1:${g.org}:${id}:${version}`;

export async function projectedCards(
  pool: Pool,
  g: CatalogGeneration,
  ids: string[]
): Promise<Card[]> {
  if (!ids.length) return [];
  const { rows } = await pool.query<{ product_id: string; card_tag: string }>(
    'SELECT product_id,card_tag FROM public_catalog_records WHERE organization_id=$1 AND generation=$2 AND product_id=ANY($3) AND card IS NOT NULL',
    [g.org, g.id, ids]
  );
  if (!rows.length) return [];
  const cache = g.redis.client;
  const keys = rows.map((row) => keyFor(g, row.product_id, row.card_tag));
  let hits: (string | null)[] = [];
  if (cache.status === 'ready') {
    const end = catalogRequestTiming.getStore()?.begin('redis_cards');
    let timer: NodeJS.Timeout | undefined;
    try {
      hits = await Promise.race([
        cache.mget(...keys),
        new Promise<[]>((resolve) => {
          timer = setTimeout(() => resolve([]), 150).unref();
        })
      ]);
    } catch {
      /* PostgreSQL remains authoritative during Redis failover. */
    } finally {
      end?.();
      clearTimeout(timer);
    }
  }
  const found = new Map<string, Card>();
  const missing: string[] = [];
  rows.forEach((row, index) => {
    const encoded = hits[index];
    if (encoded) {
      try {
        const card = JSON.parse(encoded) as Card;
        if (card.productId === row.product_id && card.cardVersion === row.card_tag) {
          found.set(row.product_id, card);
          return;
        }
      } catch {
        /* Refill an unreadable derivative from the durable copy. */
      }
    }
    missing.push(row.product_id);
  });
  if (missing.length) {
    const result = await pool.query<{ card: PublicProductCard; card_tag: string }>(
      'SELECT card,card_tag FROM public_catalog_records WHERE organization_id=$1 AND generation=$2 AND product_id=ANY($3) AND card IS NOT NULL',
      [g.org, g.id, missing]
    );
    const pipe = cache.status === 'ready' ? cache.pipeline() : null;
    for (const row of result.rows) {
      const card = { ...compactCatalogCard(g.org, row.card), cardVersion: row.card_tag };
      found.set(card.productId, card);
      // Superseded immutable Redis entries eventually drain. PostgreSQL has no expiry.
      pipe?.set(keyFor(g, card.productId, row.card_tag), JSON.stringify(card), 'EX', 172800);
    }
    if (pipe) void pipe.exec().catch(() => {});
  }
  return ids.flatMap((id) => found.get(id) ?? []);
}

export async function projectedGroup(
  pool: Pool,
  g: CatalogGeneration,
  slug: string,
  thumbnail: boolean
) {
  const result = await pool.query<{ source_key: string; card: PublicProductCard | null }>(
    `
    SELECT p.source_key,s.card FROM public_catalog_records p LEFT JOIN LATERAL (
      SELECT card,modified,product_id FROM public_catalog_records r WHERE r.organization_id=p.organization_id AND r.generation=p.generation
        AND r.card IS NOT NULL AND r.product_id<>p.product_id AND p.member_keys @> ARRAY[p.source_key]
        AND r.member_keys @> ARRAY[p.source_key] ORDER BY r.modified DESC,r.product_id DESC
    ) s ON true WHERE p.organization_id=$1 AND p.generation=$2 AND p.slug=$3 AND p.card IS NOT NULL AND p.source_key IS NOT NULL
    ORDER BY s.modified DESC,s.product_id DESC`,
    [g.org, g.id, slug]
  );
  if (!result.rows.length) return null;
  const cards = result.rows.flatMap((row) =>
    row.card ? [{ ...row.card, catalogChangeKey: catalogChangeKey(g.org, row.card.productId) }] : []
  );
  const items = thumbnail
    ? cards.map((card) => ({
        catalogChangeKey: card.catalogChangeKey,
        productId: card.productId,
        name: card.name,
        slug: card.slug,
        brand: card.brand,
        department: card.department,
        attributes: card.attributes,
        thumbnailUrl: card.thumbnailUrl || card.primaryImageUrl,
        price: card.price,
        salePrice: card.salePrice,
        currency: card.currency,
        saleValidUntil: card.saleValidUntil,
        nextSaleStartsAt: card.nextSaleStartsAt
      }))
    : cards;
  const groupId = items.length
    ? createHash('sha256')
        .update(g.org + ':' + result.rows[0]!.source_key)
        .digest('hex')
        .slice(0, 40)
    : null;
  return { items, groupId };
}

export async function projectedRelated(pool: Pool, g: CatalogGeneration, slug: string) {
  const { rows } = await pool.query<{ card: PublicProductCard }>(
    `
    WITH source AS MATERIALIZED (
      SELECT product_id, coalesce(lookup->>'departmentId', '') AS department_id,
             coalesce(low_card->>'brandId', '') AS brand_id,
             coalesce(low_card->>'gender', '') AS gender, low_card->>'currency' AS currency,
             coalesce(low_card->>'salePrice', low_card->>'price')::bigint AS price
      FROM public_catalog_records
      WHERE organization_id = $1 AND generation = $2 AND slug = $3 AND low_card IS NOT NULL
    )
    SELECT r.low_card AS card
    FROM source p JOIN public_catalog_records r
      ON r.organization_id = $1 AND r.generation = $2 AND r.product_id <> p.product_id
      AND r.low_card IS NOT NULL
      AND coalesce(r.lookup->>'departmentId', '') = p.department_id
      AND coalesce(r.low_card->>'brandId', '') = p.brand_id
      AND coalesce(r.low_card->>'gender', '') = p.gender AND r.low_card->>'currency' = p.currency
      AND coalesce(r.low_card->>'salePrice', r.low_card->>'price')::bigint
          BETWEEN p.price - 100000 AND p.price + 100000
    ORDER BY r.modified DESC, r.product_id DESC LIMIT 12`,
    [g.org, g.id, slug]
  );
  return {
    items: rows.map(({ card }) => ({
      ...card,
      catalogChangeKey: catalogChangeKey(g.org, card.productId)
    }))
  };
}

export async function projectedDetail(
  pool: Pool,
  g: CatalogGeneration,
  slug: string,
  variant?: string
) {
  const { rows } = await pool.query<{ detail: Detail | null; patch: Detail | null }>(
    `
    SELECT detail,details->$4::text AS patch FROM public_catalog_records
    WHERE organization_id=$1 AND generation=$2 AND slug=$3 AND detail IS NOT NULL`,
    [g.org, g.id, slug, variant ?? null]
  );
  const row = rows[0];
  if (!row?.detail || (variant && !row.patch)) return null;
  return {
    ...row.detail,
    ...row.patch,
    catalogChangeKey: catalogChangeKey(g.org, String(row.detail.id))
  };
}

export async function projectedProductEntry(
  pool: Pool,
  g: CatalogGeneration,
  slug: string,
  variant?: string
) {
  const [product, group] = await Promise.all([
    projectedDetail(pool, g, slug, variant),
    projectedGroup(pool, g, slug, true)
  ]);
  return product
    ? catalogEntry({ ...product, variantGroup: group ?? { items: [], groupId: null } }, Date.now())
    : null;
}

// A move or deletion can affect both the previous and current department.
function workInDepartment(param: string) {
  return `(${param}::text IS NULL OR EXISTS (SELECT 1 FROM public_catalog_records prior
        WHERE prior.organization_id=w.organization_id AND prior.generation=w.generation AND prior.product_id=w.product_id AND prior.department=${param})
    OR EXISTS(SELECT 1 FROM products p LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id AND d.deleted_at IS NULL
        WHERE p.id=w.product_id AND p.organization_id=w.organization_id AND coalesce(d.slug,'satovi')=${param}))`;
}
export async function projectionStatus(pool: Pool, org: string, department?: string) {
  const { rows } = await pool.query<{
    active: string | null;
    settings: string;
    pending: boolean;
    plan_settings: Record<string, string>;
  }>(
    `
    SELECT active,settings,plan_settings,EXISTS(SELECT 1 FROM public_catalog_work w
      WHERE w.organization_id=s.organization_id AND w.generation=s.active AND w.due_at<=now() AND ${workInDepartment('$2')}) AS pending
    FROM public_catalog_store s WHERE organization_id=$1`,
    [org, department ?? null]
  );
  return rows[0];
}

export async function projectionSchedule(pool: Pool, org: string) {
  const { rows } = await pool.query<{
    active: string | null;
    building: string | null;
    settings: string;
    plan_settings: Record<string, string>;
    pending: boolean;
    dirty_lists: boolean;
    rebuild_due: boolean;
    delay_ms: number;
  }>(
    `SELECT s.active,s.building,s.settings,s.plan_settings,
      coalesce(work_at<=now(),false) AS pending,coalesce(list_at<=now(),false) AS dirty_lists,
      completed_day IS DISTINCT FROM shop_day AS rebuild_due,
      ceil(extract(epoch FROM least(CASE WHEN work_at>now() THEN work_at END,
        CASE WHEN list_at>now() THEN list_at END,
        ((shop_day+1)+time '05:00') AT TIME ZONE 'Europe/Belgrade')-now())*1000)::float8 AS delay_ms
    FROM public_catalog_store s
    CROSS JOIN LATERAL (SELECT min(due_at) AS work_at FROM public_catalog_work
      WHERE organization_id=s.organization_id AND generation=s.active) w
    CROSS JOIN LATERAL (SELECT min(coalesce(lease_until,now())) AS list_at FROM public_catalog_list_state
      WHERE organization_id=s.organization_id AND generation=s.active
        AND (dirty OR first_page_index->>'revision' IS DISTINCT FROM revision::text)) l
    CROSS JOIN (SELECT ((now() AT TIME ZONE 'Europe/Belgrade')-interval '5 hours')::date AS shop_day) d
    WHERE s.organization_id=$1`,
    [org]
  );
  return rows[0];
}

async function prepareRecords(
  client: PoolClient,
  org: string,
  gen: string,
  ids: string[],
  live: boolean
) {
  const repo = new CatalogRepository(client);
  const [plans, high, low, products] = await Promise.all([
    productsSnapshot(client, org, undefined, false, undefined, ids),
    repo.listPublicProducts({ organizationId: org }, { productIds: ids, limit: ids.length }),
    repo.listPublicProducts(
      { organizationId: org },
      { productIds: ids, limit: ids.length, sort: 'price_asc' }
    ),
    client.query<{
      id: string;
      slug: string;
      modified: string;
      source_key: string | null;
      member_keys: string[] | null;
      lookup: Record<string, string>;
    }>(
      `
      SELECT p.id,p.slug,p.updated_at::text AS modified,m.source_key,m.member_keys,
        jsonb_build_object('departmentId',p.department_id,'brand',b.slug,'category',c.slug,'name',p.normalized_name,'brandName',b.normalized_name,
          'sku',(SELECT jsonb_object_agg(v.id,v.normalized_sku) FROM product_variants v WHERE v.product_id=p.id AND v.organization_id=p.organization_id AND v.active AND v.published AND v.deleted_at IS NULL)) AS lookup FROM products p
      LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id AND b.deleted_at IS NULL
      LEFT JOIN categories c ON c.id=p.primary_category_id AND c.organization_id=p.organization_id AND c.deleted_at IS NULL
      LEFT JOIN storefront_variant_memberships m ON m.organization_id=p.organization_id AND m.product_id=p.id
      WHERE p.organization_id=$1 AND p.id=ANY($2) AND p.deleted_at IS NULL AND p.published`,
      [org, ids]
    )
  ]);
  const prior = await client.query<{
    product_id: string;
    department: string | null;
    plan_revision: string;
    has_detail: boolean;
    card_tag: string | null;
  }>(
    `
    SELECT product_id,department,plan_revision,detail IS NOT NULL AS has_detail,card_tag FROM public_catalog_records WHERE organization_id=$1 AND generation=$2 AND product_id=ANY($3)`,
    [org, gen, ids]
  );
  const previous = new Map(prior.rows.map((row) => [row.product_id, row]));
  const byPlan = new Map(plans.map((p) => [p.id, p]));
  const byCard = new Map(high.items.map((c) => [c.productId, c]));
  const byLow = new Map(low.items.map((c) => [c.productId, c]));
  const byProduct = new Map(products.rows.map((p) => [p.id, p]));
  const dirtyDepartments = new Set<string>();
  for (const id of ids) {
    const p = byProduct.get(id);
    const card = byCard.get(id) ?? null,
      lowCard = byLow.get(id) ?? null;
    const plan = byPlan.get(id) ?? null;
    if (plan && card) plan.price = (card.salePrice ?? card.price) / 100;
    const ctx = { organizationId: org };
    const detail: Detail | null = p ? await repo.getPublicProductBySlug(ctx, p.slug) : null;
    const patches: Record<string, Detail> = {};
    const variantCards: Record<string, Detail> = {};
    // A variant URL has its own stock, gallery and selected-first variant ordering.
    for (const v of (detail?.variants ?? []) as { id: string }[]) {
      const selected = (await repo.getPublicProductBySlug(
        ctx,
        p!.slug,
        undefined,
        v.id
      )) as Detail | null;
      if (card) {
        const specific = (
          await repo.listPublicProducts(ctx, { productIds: [id], variantIds: [v.id], limit: 1 })
        ).items[0];
        if (specific)
          variantCards[v.id] = Object.fromEntries(
            Object.entries(specific).filter(
              ([key, value]) =>
                JSON.stringify(value) !== JSON.stringify(card[key as keyof PublicProductCard])
            )
          );
      }
      if (selected)
        patches[v.id] = Object.fromEntries(
          Object.entries(selected).filter(
            ([key, value]) => JSON.stringify(value) !== JSON.stringify(detail![key])
          )
        );
    }
    const tag = card ? compactCatalogCard(org, card).cardVersion : null;
    const old = previous.get(id);
    const saved = await client.query<{ plan_revision: string }>(
      `INSERT INTO public_catalog_records AS r
      (organization_id,generation,product_id,slug,department,plan,plan_revision,card,low_card,card_tag,detail,details,source_key,member_keys,modified,lookup,variant_cards)
      VALUES($1,$2,$3,$4,$5,$6,nextval('public_catalog_plan_revision'),$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT(organization_id,generation,product_id) DO UPDATE SET
      slug=excluded.slug,department=excluded.department,
      plan_revision=CASE WHEN (r.plan-'updatedMicros') IS DISTINCT FROM (excluded.plan-'updatedMicros')
        THEN excluded.plan_revision ELSE r.plan_revision END,
      plan=CASE WHEN (r.plan-'updatedMicros') IS DISTINCT FROM (excluded.plan-'updatedMicros')
        THEN excluded.plan ELSE r.plan END,
      card=excluded.card,low_card=excluded.low_card,card_tag=excluded.card_tag,detail=excluded.detail,details=excluded.details,
      source_key=excluded.source_key,member_keys=excluded.member_keys,modified=excluded.modified,lookup=excluded.lookup,variant_cards=excluded.variant_cards RETURNING plan_revision`,
      [
        org,
        gen,
        id,
        detail ? p?.slug : null,
        plan?.department ?? null,
        plan,
        card,
        lowCard,
        tag,
        detail,
        patches,
        p?.source_key,
        p?.member_keys,
        p?.modified,
        p?.lookup,
        variantCards
      ]
    );
    const changedPlan =
      (plan || old?.department) && saved.rows[0]?.plan_revision !== old?.plan_revision;
    const departments = changedPlan
      ? [
          ...new Set(
            [old?.department, plan?.department].filter((dept): dept is string => Boolean(dept))
          )
        ]
      : [];
    for (const dept of departments) dirtyDepartments.add(dept);
    if (live && (detail || old?.has_detail)) {
      await client.query("SELECT pg_notify('public_catalog_projected',$1)", [
        JSON.stringify({
          organizationId: org,
          productId: id,
          departments,
          cardChanged: old?.card_tag !== tag
        })
      ]);
    }
  }
  if (dirtyDepartments.size)
    await client.query(
      `UPDATE public_catalog_list_state SET dirty=true,revision=revision+1 WHERE organization_id=$1 AND generation=$2 AND department=ANY($3)`,
      [org, gen, [...dirtyDepartments]]
    );
  await client.query(
    'DELETE FROM public_catalog_work WHERE organization_id=$1 AND generation=$2 AND product_id=ANY($3)',
    [org, gen, ids]
  );
  await client.query(
    `INSERT INTO public_catalog_work(organization_id,generation,product_id,due_at)
    SELECT $1,$2,v.product_id,min(boundary) FROM product_variants v JOIN variant_prices vp ON vp.variant_id=v.id AND vp.organization_id=v.organization_id
      CROSS JOIN LATERAL unnest(ARRAY[vp.valid_from,vp.valid_until]) boundary
      WHERE v.organization_id=$1 AND v.product_id=ANY($3) AND v.deleted_at IS NULL AND v.active AND v.published
      AND vp.price_type='sale' AND vp.cancelled_at IS NULL AND boundary>now() GROUP BY v.product_id
    ON CONFLICT(organization_id,generation,product_id) DO UPDATE SET due_at=least(public_catalog_work.due_at,excluded.due_at)`,
    [org, gen, ids]
  );
}

// The per-generation transaction lock gives plan revisions commit order across API replicas.
// Claiming work under a row lock lets concurrent business writes requeue it after commit.
export async function applyProjectionBatch(
  pool: Pool,
  org: string,
  gen: string,
  department?: string,
  onApplied?: (count: number, oldestDueAt: Date) => void
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'catalog-projection:' + org + ':' + gen
    ]);
    const valid = await client.query<{ live: boolean }>(
      'SELECT active=$2 AS live FROM public_catalog_store WHERE organization_id=$1 AND $2 IN(active,building) FOR SHARE',
      [org, gen]
    );
    if (!valid.rowCount) {
      await client.query('COMMIT');
      return 0;
    }
    const jobs = await client.query<{ product_id: string; due_at: Date }>(
      `SELECT w.product_id,w.due_at FROM public_catalog_work w
      WHERE w.organization_id=$1 AND w.generation=$2 AND w.due_at<=now() AND ${workInDepartment('$4')}
      ORDER BY w.product_id LIMIT $3 FOR UPDATE OF w`,
      [org, gen, batchSize, department ?? null]
    );
    const ids = jobs.rows.map((job) => job.product_id);
    if (ids.length) await prepareRecords(client, org, gen, ids, valid.rows[0]!.live);
    await client.query('COMMIT');
    if (valid.rows[0]!.live && jobs.rows.length && onApplied)
      onApplied(ids.length, new Date(Math.min(...jobs.rows.map((row) => row.due_at.getTime()))));
    return ids.length;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function maintainProjection(pool: Pool, org: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{
      active: string | null;
      building: string | null;
      day: string;
      completed_day: string | null;
      build_day: string | null;
    }>(
      `
      SELECT active,building,completed_day::text,build_day::text,
        ((now() AT TIME ZONE 'Europe/Belgrade')-interval '5 hours')::date::text AS day
      FROM public_catalog_store WHERE organization_id=$1 FOR UPDATE SKIP LOCKED`,
      [org]
    );
    const state = rows[0];
    if (!state) {
      await client.query('COMMIT');
      return null;
    }
    if (!state.building && state.completed_day !== state.day) {
      const started = await client.query<{ building: string }>(
        'UPDATE public_catalog_store SET building=gen_random_uuid(),build_day=$2 WHERE organization_id=$1 RETURNING building',
        [org, state.day]
      );
      await client.query(
        `INSERT INTO public_catalog_work SELECT organization_id,$2,id,now() FROM products
        WHERE organization_id=$1 AND deleted_at IS NULL AND published`,
        [org, started.rows[0]!.building]
      );
      state.building = started.rows[0]!.building;
      await client.query(
        `INSERT INTO public_catalog_list_state(organization_id,generation,department)
         SELECT $1,$2,department FROM unnest($3::text[]) department`,
        [org, state.building, ['satovi', 'naocare', 'baterije', 'daljinski']]
      );
    } else if (state.building) {
      const swap = await client.query(
        `UPDATE public_catalog_store SET active=building,building=NULL,completed_day=build_day
        WHERE organization_id=$1 AND NOT EXISTS(SELECT 1 FROM public_catalog_list_state WHERE organization_id=$1 AND generation=$2 AND dirty) AND NOT EXISTS(SELECT 1 FROM public_catalog_work WHERE organization_id=$1 AND generation=$2 AND due_at<=now())`,
        [org, state.building]
      );
      if (swap.rowCount) {
        state.building = null;
        await client.query("SELECT pg_notify('public_catalog_changed',$1)", [org]);
      }
    }
    await client.query('COMMIT');
    // Readers that started before promotion may still reference the old generation.
    // Reclaim retired copies at the following build, after a full day of overlap.
    if (state.building && state.build_day !== state.day && state.active) {
      await client.query(
        'DELETE FROM public_catalog_list_state r USING public_catalog_store s WHERE r.organization_id=$1 AND s.organization_id=r.organization_id AND r.generation<>s.active AND r.generation<>s.building',
        [org]
      );
      await client.query(
        'DELETE FROM public_catalog_lists r USING public_catalog_store s WHERE r.organization_id=$1 AND s.organization_id=r.organization_id AND r.generation<>s.active AND r.generation<>s.building',
        [org]
      );
      await client.query(
        `DELETE FROM public_catalog_records r USING public_catalog_store s
        WHERE r.organization_id=$1 AND s.organization_id=r.organization_id AND r.generation<>s.active AND r.generation<>s.building`,
        [org]
      );
      await client.query(
        `DELETE FROM public_catalog_work w USING public_catalog_store s
        WHERE w.organization_id=$1 AND s.organization_id=w.organization_id AND w.generation<>s.active AND w.generation<>s.building`,
        [org]
      );
    }
    return state.building;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function projectionPlanChanges(
  pool: Pool,
  g: CatalogGeneration,
  since: string,
  department: string
) {
  return (
    await pool.query<{ product_id: string; plan: Product | null; revision: string }>(
      `
    SELECT product_id,CASE WHEN department=$4 THEN plan END AS plan,plan_revision AS revision FROM public_catalog_records
    WHERE organization_id=$1 AND generation=$2 AND plan_revision>$3 AND ($3::bigint>0 OR department=$4)
    ORDER BY plan_revision`,
      [g.org, g.id, since, department]
    )
  ).rows;
}

export async function projectedProducts(
  pool: Pool,
  g: CatalogGeneration,
  filters: Parameters<CatalogRepository['listPublicProducts']>[1]
) {
  const selected = filters.sort === 'price_asc' ? 'low_card' : 'card';
  const newest = filters.sort === 'newest';
  const date = newest ? "(card->>'publishedAt')::timestamptz" : 'modified';
  const key = newest ? 'publishedAt' : 'updatedAt';
  const cursor = decodeCatalogCursor(filters.cursor, key);
  const result = await pool.query<{ item: PublicProductCard; stamp: string }>(
    `
    SELECT ${selected} AS item, ${date}::text AS stamp FROM public_catalog_records
    WHERE organization_id=$1 AND generation=$2 AND ${selected} IS NOT NULL
      AND ($3::text IS NULL OR lookup->>'brand'=$3) AND ($4::text IS NULL OR lookup->>'category'=$4)
      AND ($5::text IS NULL OR ${selected}->>'gender'=$5)
      AND ($6::bigint IS NULL OR (${selected}->>'price')::bigint >= $6)
      AND ($7::bigint IS NULL OR (${selected}->>'price')::bigint <= $7)
      AND ($8::text IS NULL OR lookup->>'name' LIKE $8 OR lookup->>'brandName' LIKE $8 OR lookup->'sku'->>(${selected}->>'variantId') LIKE upper($8))
      AND ($9::timestamptz IS NULL OR (${date},product_id)<($9,$10::uuid))
    ORDER BY ${date} DESC,product_id DESC LIMIT $11`,
    [
      g.org,
      g.id,
      filters.brand || null,
      filters.category || null,
      filters.gender || null,
      filters.minPrice ?? null,
      filters.maxPrice ?? null,
      filters.query ? '%' + filters.query.trim().toLowerCase() + '%' : null,
      cursor?.date,
      cursor?.id,
      filters.limit + 1
    ]
  );
  const page = result.rows.slice(0, filters.limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => row.item),
    nextCursor:
      last && result.rows.length > page.length
        ? encodeCatalogCursor(key, last.stamp, last.item.productId)
        : null
  };
}

export async function projectedSearchCards(
  pool: Pool,
  g: CatalogGeneration,
  ids: string[],
  variants: string[],
  thumb: boolean
) {
  if (!ids.length) return [];
  const { rows } = await pool.query<{ item: PublicProductCard }>(
    `
    SELECT selected.item FROM public_catalog_records r CROSS JOIN LATERAL (
      SELECT card || patch AS item FROM jsonb_each(r.variant_cards) AS v(id,patch)
      WHERE v.id=ANY($4::text[]) ORDER BY ((card || patch)->>'price')::bigint DESC,v.id LIMIT 1
    ) selected WHERE r.organization_id=$1 AND r.generation=$2 AND r.product_id=ANY($3::uuid[]) AND r.card IS NOT NULL`,
    [g.org, g.id, ids, variants]
  );
  return rows.map(({ item }) => (thumb ? { ...item, images: [] } : item));
}
