import type { Database } from '@daja/database';
import {
  incompleteWorkforceProductSql,
  meaningfulSpecsSql,
  mediaCountSql,
  lastReturnedSql,
  workforceInventoryJoin,
  workforceVariantJoin,
  workforcePageSelection,
  workforceChecklist,
  workforceChecks,
  basicMissingSql,
  type WorkforceProductOptions
} from './workforce-product-query.js';

// Personal brand > personal department > personal flat > global brand
// > global department > global flat. Zero is an explicit, valid override.
export const effectiveRateSql = (alias: string) => `COALESCE(
 (SELECT r.rate_minor FROM catalog_contributor_rate_rules r WHERE r.organization_id = ${alias}.organization_id
   AND r.user_id = ${alias}.created_by_user_id AND r.department_id = ${alias}.department_id
   AND r.category_id IS NULL AND (r.brand_id IS NULL OR r.brand_id = ${alias}.brand_id)
   ORDER BY (r.brand_id IS NOT NULL) DESC LIMIT 1),
 (SELECT r.rate_minor FROM catalog_contributor_rates r WHERE r.organization_id = ${alias}.organization_id AND r.user_id = ${alias}.created_by_user_id),
 (SELECT r.rate_minor FROM catalog_contributor_rate_rules r WHERE r.organization_id = ${alias}.organization_id
   AND r.user_id IS NULL AND r.department_id = ${alias}.department_id
   AND r.category_id IS NULL AND (r.brand_id IS NULL OR r.brand_id = ${alias}.brand_id)
   ORDER BY (r.brand_id IS NOT NULL) DESC LIMIT 1),
 (SELECT s.default_rate_minor FROM catalog_contributor_settings s WHERE s.organization_id = ${alias}.organization_id), 0)`;

export async function workforceSummary(
  db: Pick<Database['pool'], 'query'>,
  organizationId: string,
  start: string,
  end: string,
  userId: string | null = null
) {
  return (
    await db.query<
      {
        id: string;
        createdTotal: number;
        createdToday: number;
        incompleteCount: number;
        returnedTotal: number;
        returnedProductsCount: number;
        hourly: Record<string, number>;
      } & Record<string, unknown>
    >(
      `
 WITH bounds AS (SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date AS today),
 authored AS (
  SELECT p.*, (p.created_at AT TIME ZONE 'Europe/Belgrade')::date AS day,
   ${incompleteWorkforceProductSql} AS incomplete
  FROM products p ${workforceVariantJoin} ${workforceInventoryJoin}
  WHERE p.organization_id = $1 AND ($4::uuid IS NULL OR p.created_by_user_id = $4)
 )
 SELECT u.id, COALESCE(u.display_name,u.email) AS name, u.email, to_char(b.today,'YYYY-MM-DD') AS today,
  COALESCE(s.total,0)::int AS "createdTotal", COALESCE(s.period,0)::int AS "createdInPeriod", $2::timestamptz AS "periodStart", $3::timestamptz AS "periodEnd",
  COALESCE(s.today,0)::int AS "createdToday", COALESCE(s.yesterday,0)::int AS "createdYesterday",
  COALESCE(s.last_seven_days,0)::int AS "createdLast7Days",
  COALESCE(s.approved,0)::int AS "approvedCount", COALESCE(s.pending,0)::int AS "pendingCount",
  COALESCE(s.returned,0)::int AS "changesRequestedCount", COALESCE(s.incomplete,0)::int AS "incompleteCount",
  COALESCE(s.deleted,0)::int AS "deletedCount", COALESCE(s.amount,0) AS "approvedAmountMinor",
  COALESCE(s.credited,0)::int AS "creditedCount", s.last_added AS "lastProductAt",
  (SELECT p.id FROM products p WHERE p.organization_id=u.organization_id AND p.created_by_user_id=u.id ORDER BY p.created_at DESC,p.id LIMIT 1) AS "lastProductId",
  COALESCE(rate.rate_minor,settings.default_rate_minor,0)::int AS "rateMinor", rate.rate_minor AS "personalRateMinor",
  COALESCE(returns.total,0)::int AS "returnedTotal", COALESCE(returns.distinct_products,0)::int AS "returnedProductsCount",
  COALESCE(hours.data,'{}'::jsonb) AS hourly, COALESCE(days.data,'[]'::jsonb) AS daily
 FROM users u CROSS JOIN bounds b
 LEFT JOIN LATERAL (
  SELECT count(*) AS total, count(*) FILTER (WHERE created_at BETWEEN $2::timestamptz AND $3::timestamptz) AS period,
   count(*) FILTER (WHERE day = b.today) AS today, count(*) FILTER (WHERE day = b.today - 1) AS yesterday,
   count(*) FILTER (WHERE day BETWEEN b.today - 6 AND b.today) AS last_seven_days,
   count(*) FILTER (WHERE deleted_at IS NULL AND quality_review_status='approved') AS approved,
   count(*) FILTER (WHERE deleted_at IS NULL AND quality_review_status='pending') AS pending,
   count(*) FILTER (WHERE deleted_at IS NULL AND quality_review_status='changes_requested') AS returned,
   count(*) FILTER (WHERE deleted_at IS NULL AND incomplete) AS incomplete,
   count(*) FILTER (WHERE deleted_at IS NOT NULL) AS deleted,
   count(*) FILTER (WHERE compensation_approved_at IS NOT NULL) AS credited,
   sum(compensation_amount_minor) FILTER (WHERE compensation_approved_at IS NOT NULL) AS amount, max(created_at) AS last_added
  FROM authored WHERE created_by_user_id = u.id
 ) s ON true
 LEFT JOIN LATERAL (SELECT count(*) AS total, count(DISTINCT a.aggregate_id) AS distinct_products
   FROM audit_events a JOIN authored p ON p.id = a.aggregate_id
   WHERE a.organization_id = $1 AND p.created_by_user_id = u.id AND a.aggregate_type='product'
   AND a.operation='quality_changes_requested') returns ON true
 LEFT JOIN LATERAL (SELECT jsonb_object_agg(hour, total) AS data FROM (
   SELECT to_char(created_at AT TIME ZONE 'Europe/Belgrade','HH24') AS hour, count(*)::int AS total
   FROM authored WHERE created_by_user_id=u.id AND day=b.today GROUP BY 1) h) hours ON true
 LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('date',d.day,'count',d.total) ORDER BY d.day) AS data FROM (
   SELECT g.day::date AS day, count(p.id)::int AS total FROM generate_series((b.today-29)::timestamp,b.today::timestamp,interval '1 day') g(day)
   LEFT JOIN authored p ON p.created_by_user_id=u.id AND p.day=g.day::date GROUP BY g.day) d) days ON true
 LEFT JOIN catalog_contributor_rates rate ON rate.organization_id=u.organization_id AND rate.user_id=u.id
 LEFT JOIN catalog_contributor_settings settings ON settings.organization_id=u.organization_id
 WHERE u.organization_id=$1 AND ($4::uuid IS NULL OR u.id=$4) AND (s.total > 0 OR EXISTS (
   SELECT 1 FROM user_role_assignments ura JOIN roles r ON r.id=ura.role_id AND r.organization_id=u.organization_id
   WHERE ura.user_id=u.id AND ura.organization_id=u.organization_id AND ura.deleted_at IS NULL AND r.deleted_at IS NULL AND r.code='catalog_contributor'))
 ORDER BY "createdToday" DESC, name`,
      [organizationId, start, end, userId]
    )
  ).rows;
}

// The catalog change journal also covers variants, stock and media updates.
const workforceRowVersionSql = `concat(p.updated_at::text, '/', (SELECT ac.change_xid::text
  FROM admin_catalog_changes ac WHERE ac.organization_id=p.organization_id AND ac.product_id=p.id
  ORDER BY ac.change_xid DESC LIMIT 1))`;

// The workforce view needs one row per product, without supplier/RFID data.
// Calculate the checklist in the same query, rather than one round trip per item.
export async function workforceProducts(
  db: Pick<Database['pool'], 'query'>,
  organizationId: string,
  userId: string,
  options: WorkforceProductOptions = {}
) {
  const values: unknown[] = [organizationId, userId];
  const page = options.limit
    ? workforcePageSelection(options, values, effectiveRateSql('p'))
    : null;
  const { rows } = await db.query<
    {
      id: string;
      name: string;
      slug: string;
      effectiveRateMinor: number;
      matchedTotal?: string;
      createdAt: Date;
      deletedAt: Date | null;
      lastReturnedAt: Date | null;
      qualityReviewStatus: string;
      department: string | null;
      brand: string | null;
      missing: string[];
      specs_count: number;
      features_count: number;
      media_count: number;
    } & Record<string, unknown>
  >(
    `${page?.cte || ''} SELECT ${options.limit ? 'p.matched_total AS "matchedTotal",' : ''} p.id, p.name, p.slug, p.created_at AS "createdAt", p.updated_at AS "updatedAt", ${page ? workforceRowVersionSql + ' AS "rowVersion",' : ''}
    p.deleted_at AS "deletedAt", p.quality_review_status AS "qualityReviewStatus", p.quality_review_note AS "qualityReviewNote",
    p.compensation_amount_minor AS "compensationAmountMinor", p.compensation_approved_at AS "compensationApprovedAt",
    d.name AS department, b.name AS brand, c.name AS category, v.sku,
    ${basicMissingSql} AS missing,
    ${meaningfulSpecsSql}::int AS specs_count, jsonb_array_length(p.features)::int AS features_count,
    ${mediaCountSql} AS media_count,
    ${options.overview ? 'NULL::text AS "primaryImageUrl", NULL::text AS "thumbnailUrl",' : 'media.public_url AS "primaryImageUrl", media.thumbnail_url AS "thumbnailUrl",'}
    ${options.returned ? `(SELECT count(*)::int FROM audit_events a WHERE a.organization_id=p.organization_id AND a.aggregate_type='product' AND a.aggregate_id=p.id AND a.operation='quality_changes_requested') AS "returnCount",` : ''}
    ${lastReturnedSql} AS "lastReturnedAt",
    ${options.overview ? '0' : effectiveRateSql('p')} AS "effectiveRateMinor"
    FROM ${options.limit ? 'selected_products' : 'products'} p
    LEFT JOIN departments d ON d.organization_id=p.organization_id AND d.id=p.department_id
    LEFT JOIN brands b ON b.organization_id=p.organization_id AND b.id=p.brand_id
    LEFT JOIN categories c ON c.organization_id=p.organization_id AND c.id=p.primary_category_id
    ${workforceVariantJoin} ${workforceInventoryJoin}
    ${
      options.overview
        ? ''
        : `LEFT JOIN LATERAL (SELECT ma.public_url, md.public_url AS thumbnail_url FROM product_media pm
      JOIN media_assets ma ON ma.id=pm.media_asset_id AND ma.status='ready'
      LEFT JOIN LATERAL (SELECT public_url FROM media_derivatives WHERE media_asset_id=ma.id ORDER BY (mime_type = 'image/webp') DESC, width LIMIT 1) md ON true
      WHERE pm.organization_id=p.organization_id AND pm.product_id=p.id ORDER BY pm.is_primary DESC,pm.position,pm.id LIMIT 1) media ON true`
    }
    WHERE p.organization_id=$1 AND p.created_by_user_id=$2 ORDER BY ${page?.order || "(p.quality_review_status='changes_requested') DESC,p.created_at DESC,p.id"}`,
    values
  );
  return rows.map(({ missing, features_count, specs_count, media_count, ...product }) => {
    const checks = product.deletedAt
      ? []
      : workforceChecklist(missing, {
          features: Number(features_count),
          specs: Number(specs_count),
          images: Number(media_count)
        });
    return {
      ...product,
      qualityChecks: checks,
      qualityMissing: checks.filter((check) => !check.complete).map((check) => check.label)
    };
  });
}

export async function syncWorkforceWindow(
  db: Database['pool'],
  organizationId: string,
  userId: string,
  options: WorkforceProductOptions,
  known: { id: string; version: string }[]
) {
  const client = await db.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const values: unknown[] = [organizationId, userId];
    const page = workforcePageSelection(options, values, effectiveRateSql('p'));
    const { rows } = await client.query<{ id: string; matched_total: string; version: string }>(
      `${page.cte} SELECT p.id,p.matched_total,${workforceRowVersionSql} AS version FROM selected_products p ORDER BY ${page.order}`,
      values
    );
    const order = rows.map((row) => row.id);
    const versions = new Map(known.map((row) => [row.id, row.version]));
    const onlyIds = rows.filter((row) => versions.get(row.id) !== row.version).map((row) => row.id);
    const items = onlyIds.length
      ? await workforceProducts(client, organizationId, userId, {
          onlyIds,
          limit: onlyIds.length,
          returned: options.returned
        })
      : [];
    await client.query('COMMIT');
    return {
      order,
      items: items.map(({ matchedTotal: _total, ...product }) => product),
      total: rows.length ? Number(rows[0]!.matched_total) : options.offset ? null : 0
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function workforceTimelineEntries(
  db: Pick<Database['pool'], 'query'>,
  organizationId: string,
  userId: string,
  date: string
) {
  return (
    await db.query<{
      id: string;
      operation: string;
      aggregateType: string;
      productId: string | null;
      productName: string;
      occurredAt: Date;
      deletedAt: Date | null;
    }>(
      `WITH bounds AS (
      SELECT $3::date::timestamp AT TIME ZONE 'Europe/Belgrade' AS start,
        ($3::date + 1)::timestamp AT TIME ZONE 'Europe/Belgrade' AS finish
    ), actions AS (
      SELECT a.id, a.operation, a.aggregate_type, p.id AS product_id,
        COALESCE(p.name,a.after_payload->>'name',a.before_payload->>'name','Artikal') AS product_name,
        a.occurred_at,p.deleted_at,p.created_by_user_id,
        row_number() OVER (PARTITION BY COALESCE(NULLIF(a.request_id,''),a.id::text),COALESCE(p.id,a.aggregate_id)
          ORDER BY CASE WHEN a.operation IN ('quality_approved','quality_changes_requested') THEN 0
            WHEN a.aggregate_type='product' THEN 1 WHEN a.aggregate_type='variant' THEN 2 ELSE 3 END,a.occurred_at,a.id) AS event_rank
      FROM audit_events a CROSS JOIN bounds b
      LEFT JOIN product_variants v ON a.aggregate_type IN ('variant','inventory_balance') AND v.id=a.aggregate_id AND v.organization_id=$1
      LEFT JOIN products p ON p.organization_id=$1 AND p.id=CASE WHEN a.aggregate_type='product' THEN a.aggregate_id ELSE v.product_id END
      WHERE a.organization_id=$1 AND a.actor_user_id=$2 AND a.aggregate_type IN ('product','variant','inventory_balance')
        AND a.occurred_at>=b.start AND a.occurred_at<b.finish
    )
    SELECT 'product:' || p.id::text AS id,'created' AS operation,'product' AS "aggregateType",
      p.id AS "productId",p.name AS "productName",p.created_at AS "occurredAt",p.deleted_at AS "deletedAt"
    FROM products p CROSS JOIN bounds b
    WHERE p.organization_id=$1 AND p.created_by_user_id=$2 AND p.created_at>=b.start AND p.created_at<b.finish
    UNION ALL
    SELECT 'audit:' || id::text,operation,aggregate_type,product_id,product_name,occurred_at,deleted_at
    FROM actions WHERE event_rank=1 AND NOT (aggregate_type='product' AND operation IN ('create','created') AND COALESCE(created_by_user_id=$2,false))
    ORDER BY "occurredAt",id`,
      [organizationId, userId, date]
    )
  ).rows;
}

/** Aggregate full-catalog statistics without shipping every product or fetching every photo. */
export async function workforceProductStats(
  db: Pick<Database['pool'], 'query'>,
  organizationId: string,
  userId: string,
  date: string,
  startHour: number,
  hours: number
) {
  const asOf = new Date();
  const checks = Object.entries(workforceChecks);
  const missingCounts = checks.map(
    ([key, [, predicate]]) =>
      `count(*) FILTER(WHERE p.deleted_at IS NULL AND NOT (${predicate}))::int AS "missing_${key}"`
  );
  const { rows } = await db.query<Record<string, number>>(
    `WITH scoped AS (
      SELECT p.*, CASE WHEN p.deleted_at IS NULL THEN CASE p.quality_review_status
        WHEN 'pending' THEN p.created_at WHEN 'changes_requested' THEN ${lastReturnedSql} END END AS since
      FROM products p WHERE p.organization_id=$1 AND p.created_by_user_id=$2)
     SELECT count(*) FILTER(WHERE p.deleted_at IS NOT NULL)::int AS deleted,
       count(*) FILTER(WHERE p.deleted_at IS NULL AND p.quality_review_status='approved')::int AS approved,
       count(*) FILTER(WHERE p.deleted_at IS NULL AND p.quality_review_status='changes_requested')::int AS changes_requested,
       count(*) FILTER(WHERE p.deleted_at IS NULL AND p.quality_review_status NOT IN ('approved','changes_requested'))::int AS pending,
       count(*) FILTER(WHERE since > $3::timestamptz - interval '24 hours')::int AS under1,
       count(*) FILTER(WHERE since <= $3::timestamptz - interval '24 hours' AND since > $3::timestamptz - interval '72 hours')::int AS "1to3",
       count(*) FILTER(WHERE since <= $3::timestamptz - interval '72 hours' AND since > $3::timestamptz - interval '168 hours')::int AS "3to7",
       count(*) FILTER(WHERE since <= $3::timestamptz - interval '168 hours')::int AS "over7",
       count(*) FILTER(WHERE p.deleted_at IS NULL AND p.quality_review_status='changes_requested' AND since IS NULL)::int AS unknown,
       ${missingCounts.join(',')}
       FROM scoped p ${workforceVariantJoin} ${workforceInventoryJoin}`,
    [organizationId, userId, asOf]
  );
  const groups = await db.query<{
    brand: string | null;
    department: string | null;
    grouped: number;
    count: number;
  }>(
    `SELECT coalesce(b.name,'Neraspoređeno') AS brand,coalesce(d.name,'Neraspoređeno') AS department,
       grouping(coalesce(b.name,'Neraspoređeno')) AS grouped,count(*)::int AS count
     FROM products p LEFT JOIN brands b ON b.organization_id=p.organization_id AND b.id=p.brand_id
     LEFT JOIN departments d ON d.organization_id=p.organization_id AND d.id=p.department_id
     WHERE p.organization_id=$1 AND p.created_by_user_id=$2
       AND p.created_at >= ($3::date::timestamp AT TIME ZONE 'Europe/Belgrade')
       AND p.created_at < (($3::date+1)::timestamp AT TIME ZONE 'Europe/Belgrade')
       AND extract(hour FROM p.created_at AT TIME ZONE 'Europe/Belgrade') >= $4::int
       AND extract(hour FROM p.created_at AT TIME ZONE 'Europe/Belgrade') < $4::int+$5::int
     GROUP BY GROUPING SETS ((coalesce(b.name,'Neraspoređeno')),(coalesce(d.name,'Neraspoređeno')))
     ORDER BY count DESC,brand,department`,
    [organizationId, userId, date, startHour, hours]
  );
  const counts = rows[0]!;
  const buckets = (labels: [string, string][]) =>
    labels.map(([key, label]) => ({ key, label, count: counts[key] ?? 0 }));
  return {
    quality: buckets([
      ['approved', 'Odobreni'],
      ['pending', 'Na proveri'],
      ['changes_requested', 'Na doradi'],
      ['deleted', 'Obrisani']
    ]),
    waiting: buckets([
      ['under1', 'Do 1 dana'],
      ['1to3', '1–3 dana'],
      ['3to7', '3–7 dana'],
      ['over7', '7 dana i više']
    ]),
    unknownWaiting: counts.unknown ?? 0,
    asOf: asOf.toISOString(),
    missing: checks
      .map(([key, [label]]) => ({ key, label, count: counts['missing_' + key] ?? 0 }))
      .filter((row) => row.count > 0)
      .sort((a, b) => b.count - a.count),
    brands: groups.rows
      .filter((row) => !row.grouped)
      .map((row) => ({ label: row.brand!, count: row.count })),
    departments: groups.rows
      .filter((row) => row.grouped)
      .map((row) => ({ label: row.department!, count: row.count }))
  };
}
