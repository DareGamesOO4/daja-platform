import { supplierMetricCondition, type SupplierMetric } from './supplier-link-metrics.js';
import { scalarText } from './scalar-text.js';
import type pg from 'pg';
import { ValidationFailedError } from '@daja/security';
import {
  supplierTransaction,
  ALL_PROVIDERS,
  rollMissedSlots,
  STATE_SELECT
} from './supplier-queue.js';

export const SUPPLIER_AVAILABILITY = ['any', 'other', 'none', 'no_confirmed_stock'] as const;
export const SUPPLIER_CHECK_AGE = ['never', 'last_day', 'older_week'] as const;
export const SUPPLIER_LINK_COUNT = ['single', 'multiple'] as const;
export const SUPPLIER_SCHEDULE = ['overdue', 'next_day', 'unscheduled'] as const;
export const SUPPLIER_PRICE = ['known', 'unknown'] as const;

export type SupplierFilters = {
  metric?: SupplierMetric | undefined;
  provider?: string | undefined;
  providers?: string[] | undefined;
  status?: string | undefined;
  search?: string | undefined;
  attention?: boolean;
  brandId?: string | undefined;
  departmentId?: string | undefined;
  stock?: string | undefined;
  visibility?: string | undefined;
  alternative?: boolean;
  availability?: (typeof SUPPLIER_AVAILABILITY)[number] | undefined;
  checkAge?: (typeof SUPPLIER_CHECK_AGE)[number] | undefined;
  linkCount?: (typeof SUPPLIER_LINK_COUNT)[number] | undefined;
  schedule?: (typeof SUPPLIER_SCHEDULE)[number] | undefined;
  price?: (typeof SUPPLIER_PRICE)[number] | undefined;
  sort?: string | undefined;
  direction?: string | undefined;
  page?: number;
};
export async function pauseSuppliers(
  pool: pg.Pool,
  input: {
    providers: string[];
    mode: 'all' | 'schedule';
    until: string | null;
    reason?: string | undefined;
  },
  actor: string
) {
  if (input.until && Date.parse(input.until) <= Date.now())
    throw new ValidationFailedError('Kraj pauze mora biti u budućnosti');
  await supplierTransaction(pool, async (client) => {
    const user = await client.query<{ display_name: string }>(
      'SELECT display_name FROM users WHERE id=$1',
      [actor]
    );
    await client.query(
      `UPDATE supplier_provider_checks SET manual_pause_mode=$2,manual_pause_until=$3,manual_pause_reason=$4,
      manual_pause_by=$5,manual_pause_at=now(),updated_at=now() WHERE provider_code=ANY($1::text[])`,
      [
        input.providers,
        input.mode,
        input.until,
        input.reason || null,
        user.rows[0]?.display_name || actor
      ]
    );
  });
}
export async function resumeSuppliers(pool: pg.Pool, providers: string[]) {
  await supplierTransaction(pool, async (client) => {
    await rollMissedSlots(client, providers);
    await client.query(
      `UPDATE supplier_product_links l SET confirmation_due_at=NULL,
      next_regular_at=p.cycle_epoch+(floor(extract(epoch FROM now()-p.cycle_epoch)/864000)::integer+1)*interval '240 hours'
      +make_interval(secs=>p.phase_seconds+(l.queue_position-1)*p.interval_seconds)
      FROM supplier_provider_checks p WHERE l.provider_code=p.provider_code AND p.provider_code=ANY($1::text[])
      AND l.provider_code<>'linkel'
      AND p.manual_pause_mode IS NOT NULL AND l.confirmation_due_at<=LEAST(now(),COALESCE(p.manual_pause_until,now()))`,
      [providers]
    );
    await client.query(
      `UPDATE supplier_provider_checks SET manual_pause_mode=NULL,manual_pause_until=NULL,manual_pause_reason=NULL,
      manual_pause_by=NULL,manual_pause_at=NULL,updated_at=now() WHERE provider_code=ANY($1::text[])`,
      [providers]
    );
  });
}
export async function supplierLinkActions(
  pool: pg.Pool,
  organizationId: string,
  input: {
    ids: string[];
    action: 'check' | 'disable' | 'reactivate';
    reason?: string | undefined;
    bulk?: boolean | undefined;
  }
) {
  return supplierTransaction(pool, async (client) => {
    const items = [];
    for (const id of [...new Set(input.ids)]) {
      const found = await client.query<{
        checks_enabled: boolean;
        running: boolean;
        manual_requested_at: Date | null;
        bulk_requested_at: Date | null;
        initial_requested_at: Date | null;
        provider_code: string;
        recently_checked: boolean;
        last_error: string | null;
      }>(
        `SELECT l.*, (l.last_checked_at>now()-interval '1 hour') AS recently_checked, EXISTS(SELECT 1 FROM supplier_check_leases WHERE link_id=l.id AND expires_at>now()) AS running
        FROM supplier_product_links l JOIN products p ON p.id=l.product_id WHERE l.id=$1 AND l.organization_id=$2
        AND p.organization_id=l.organization_id AND p.deleted_at IS NULL AND NOT l.removed AND l.url IS NOT NULL AND l.provider_code=ANY($3::text[]) FOR UPDATE OF l`,
        [id, organizationId, ALL_PROVIDERS]
      );
      const link = found.rows[0];
      let status = 'accepted',
        reason: string | undefined;
      if (!link) {
        status = 'skipped';
        reason = 'Link nije dostupan u ovoj firmi';
      } else if (input.action === 'check') {
        if (!link.checks_enabled) {
          status = 'skipped';
          reason = 'Prvo vrati link u proveru';
        } else if (
          link.running ||
          link.manual_requested_at ||
          link.bulk_requested_at ||
          link.initial_requested_at
        ) {
          status = 'already_queued';
          reason = 'Provera već radi ili čeka';
        } else if (link.provider_code === 'linkel' && link.recently_checked && !link.last_error) {
          status = 'skipped';
          reason = 'Linkel je već proveren u poslednjih sat vremena';
        } else
          await client.query(
            `UPDATE supplier_product_links SET manual_requested_at=CASE WHEN NOT $2 THEN now() END,
              bulk_requested_at=CASE WHEN $2 THEN now() END WHERE id=$1`,
            [id, link.provider_code === 'linkel' && input.bulk === true]
          );
      } else if (input.action === 'disable') {
        if (!link.checks_enabled) {
          status = 'skipped';
          reason = 'Link je već isključen';
        } else
          await client.query(
            `UPDATE supplier_product_links SET checks_enabled=false,disabled_at=now(),disabled_reason=$2 WHERE id=$1`,
            [id, input.reason || 'Ručno isključen']
          );
      } else {
        if (link.checks_enabled) {
          status = 'skipped';
          reason = 'Link je već uključen';
        } else {
          const updated = await client.query<{ checks_enabled: boolean }>(
            `UPDATE supplier_product_links l SET checks_enabled=true,disabled_at=NULL,disabled_reason=NULL,
            check_status='unverified',stock_status=NULL,last_error=NULL,negative_count=0,missing_count=0,
            first_problem_at=NULL,first_problem_reason=NULL,confirmation_due_at=NULL,manual_requested_at=now(),
            next_regular_at=CASE WHEN p.interval_seconds IS NOT NULL
              THEN supplier_regular_slot(p.cycle_epoch,p.phase_seconds,p.interval_seconds,
                l.queue_position,now()+interval '1 second',p.cycle_seconds)
              ELSE l.next_regular_at END
            FROM supplier_provider_checks p WHERE l.id=$1 AND p.provider_code=l.provider_code
            RETURNING l.checks_enabled`,
            [id]
          );
          if (!updated.rows[0]?.checks_enabled) {
            status = 'skipped';
            reason = 'Red dobavljača je popunjen';
          }
        }
      }
      items.push({ id, status, reason });
    }
    return { items };
  });
}

const LINK_SOURCE = `${STATE_SELECT.replace(
  'SELECT l.id,',
  `SELECT product.name AS "productName", product.slug AS "productSlug",
 product.active AS "productActive", product.published AS "productPublished",
 product.brand_id AS "brandId", product.department_id AS "departmentId", l.id,`
)}
 JOIN products product ON product.id=l.product_id AND product.organization_id=l.organization_id AND product.deleted_at IS NULL
 WHERE l.organization_id=$1 AND NOT l.removed AND l.url IS NOT NULL`;
const STOCK = `CASE WHEN "stockConfirmationPending" OR "lastError" IS NOT NULL
  THEN 'unknown' ELSE COALESCE("stockStatus",'unknown') END`;
const VISIBILITY = `CASE WHEN "productActive" AND "productPublished" THEN 'visible' ELSE 'hidden' END`;
const FACETS = [
  { key: 'provider', value: '"providerCode"', parameter: '$2::text[]' },
  { key: 'status', value: 'status', parameter: '$3::text' },
  { key: 'brandId', value: '"brandId"', parameter: '$6::uuid' },
  { key: 'departmentId', value: '"departmentId"', parameter: '$7::uuid' },
  { key: 'stock', value: STOCK, parameter: '$8::text' },
  { key: 'visibility', value: VISIBILITY, parameter: '$9::text' }
] as const;
const FACET_MATCHES = FACETS.map(
  ({ key, value, parameter }) =>
    `(${parameter} IS NULL OR (${value})=${key === 'provider' ? `ANY(${parameter})` : parameter})`
);
const PRODUCT_SUPPLIERS = `FROM supplier_product_links s
  WHERE s.organization_id=$1 AND s.product_id=links."productId" AND NOT s.removed AND s.url IS NOT NULL`;
const CLEAN_STOCK = `s.negative_count=0 AND s.last_error IS NULL`;
const ACTIVE_IN_STOCK = `s.checks_enabled AND s.stock_status='in_stock' AND ${CLEAN_STOCK}`;
const SHARED_FILTERS = `($4::text IS NULL OR "productName" ILIKE '%'||$4||'%' OR url ILIKE '%'||$4||'%')
 AND (NOT $5::boolean OR status IN ('disabled','waiting_confirmation','unverified','missing') OR "lastError" IS NOT NULL OR "stockStatus"='out_of_stock')
 AND CASE $10::text
   WHEN 'any' THEN EXISTS (SELECT 1 ${PRODUCT_SUPPLIERS} AND ${ACTIVE_IN_STOCK})
   WHEN 'other' THEN EXISTS (SELECT 1 ${PRODUCT_SUPPLIERS} AND s.id<>links.id AND ${ACTIVE_IN_STOCK})
   WHEN 'legacy_other' THEN EXISTS (SELECT 1 ${PRODUCT_SUPPLIERS} AND s.id<>links.id
     AND s.stock_status='in_stock' AND ${CLEAN_STOCK})
   WHEN 'none' THEN NOT EXISTS (SELECT 1 ${PRODUCT_SUPPLIERS}
     AND (s.checks_enabled AND s.check_status='available' AND s.stock_status='out_of_stock' AND ${CLEAN_STOCK}) IS NOT TRUE)
   WHEN 'no_confirmed_stock' THEN NOT EXISTS (SELECT 1 ${PRODUCT_SUPPLIERS} AND ${ACTIVE_IN_STOCK})
   ELSE true END
 AND CASE $11::text
   WHEN 'never' THEN "lastCheckedAt" IS NULL
   WHEN 'last_day' THEN "lastCheckedAt" >= now() - interval '24 hours'
   WHEN 'older_week' THEN "lastCheckedAt" < now() - interval '7 days'
   ELSE true END
 AND ($12::text IS NULL OR (EXISTS (SELECT 1 ${PRODUCT_SUPPLIERS} AND s.id<>links.id)) = ($12='multiple'))
 AND CASE $13::text
   WHEN 'overdue' THEN "checksEnabled" AND status NOT IN ('paused','checking') AND "nextCheckAt" <= now()
   WHEN 'next_day' THEN "checksEnabled" AND status NOT IN ('paused','checking') AND "nextCheckAt" > now() AND "nextCheckAt" <= now()+interval '24 hours'
   WHEN 'unscheduled' THEN "nextCheckAt" IS NULL
   ELSE true END
 AND CASE $14::text
   WHEN 'known' THEN "priceAmount" IS NOT NULL
   WHEN 'unknown' THEN "priceAmount" IS NULL
   ELSE true END`;

// Each menu excludes its own selection and uses the other filters across all pages.
const FACET_COLUMNS = FACETS.map(({ key, value }, index) => {
  const otherMatches = FACET_MATCHES.filter((_, position) => position !== index).join(' AND ');
  return `COALESCE(array_agg(DISTINCT (${value})) FILTER (WHERE (${value}) IS NOT NULL AND ${otherMatches}), '{}') AS "${key}"`;
});
export async function supplierLinksList(
  pool: pg.Pool,
  organizationId: string,
  filters: SupplierFilters,
  exporting = false
) {
  const source = filters.metric
    ? LINK_SOURCE + ' AND (' + supplierMetricCondition[filters.metric] + ')'
    : LINK_SOURCE;
  const linkView = `WITH links AS (${source}) SELECT * FROM links WHERE ${FACET_MATCHES.join(' AND ')} AND ${SHARED_FILTERS}`;
  const values: unknown[] = [
    organizationId,
    filters.providers?.length ? filters.providers : filters.provider ? [filters.provider] : null,
    filters.status || null,
    filters.search || null,
    !!filters.attention,
    filters.brandId || null,
    filters.departmentId || null,
    filters.stock || null,
    filters.visibility || null,
    filters.availability ?? (filters.alternative ? 'legacy_other' : null),
    filters.checkAge ?? null,
    filters.linkCount ?? null,
    filters.schedule ?? null,
    filters.price ?? null
  ];
  const order =
    (
      {
        name: '"productName"',
        number: '"queuePosition"',
        last: '"lastCheckedAt"',
        next: '"nextCheckAt"'
      } as Record<string, string>
    )[filters.sort || 'next'] || '"nextCheckAt"';
  const direction = filters.direction === 'desc' ? 'DESC' : 'ASC';
  if (exporting)
    return {
      items: (await pool.query(linkView + ` ORDER BY ${order} ${direction} NULLS LAST,id`, values))
        .rows
    };
  const summary = await pool.query<
    { total: number } & Record<(typeof FACETS)[number]['key'], string[]>
  >(
    `WITH links AS (${source})
     SELECT count(*) FILTER (WHERE ${FACET_MATCHES.join(' AND ')})::integer AS total,
       ${FACET_COLUMNS.join(',\n')}
     FROM links WHERE ${SHARED_FILTERS}`,
    values
  );
  const items = await pool.query(
    `SELECT page.*, COALESCE(siblings.items,'[]'::jsonb) AS "supplierLinks"
     FROM (${linkView} ORDER BY ${order} ${direction} NULLS LAST,id LIMIT 50 OFFSET $15) page
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object('id', l.id, 'providerCode', l.provider_code, 'url', l.url,
         'stockStatus', l.stock_status, 'checksEnabled', l.checks_enabled, 'checkStatus', l.check_status,
         'lastCheckedAt', l.last_checked_at, 'outOfStockCycles',l.out_of_stock_cycles,
         'disabledReason',l.disabled_reason,'lastError', l.last_error, 'stockConfirmationPending', l.negative_count>0)
         ORDER BY l.provider_code) AS items
       FROM supplier_product_links l
       WHERE l.organization_id=$1 AND l.product_id=page."productId" AND NOT l.removed AND l.url IS NOT NULL
     ) siblings ON true
     ORDER BY page.${order} ${direction} NULLS LAST,page.id`,
    [...values, ((filters.page || 1) - 1) * 50]
  );
  const { total, ...facets } = summary.rows[0]!;
  return { items: items.rows, total, facets, page: filters.page || 1 };
}
export async function supplierStatistics(
  pool: pg.Pool,
  organizationId: string,
  code: string,
  period: string
) {
  const hours = period === '30d' ? 720 : period === '7d' ? 168 : 24;
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT hour_at AS "hourAt",SUM(completed)::float AS completed,SUM(available)::float AS available,
    SUM(missing)::float AS missing,SUM(out_of_stock)::float AS "outOfStock",SUM(errors)::float AS errors,
    SUM(duration_ms)::float AS "durationMs",MAX(max_duration_ms)::float AS "maxDurationMs",SUM(skipped)::float AS skipped,SUM(disabled)::float AS disabled
    FROM supplier_hourly_statistics WHERE scope_id=$1 AND ($2='all' OR provider_code=$2)
    AND hour_at>=date_trunc('hour',now())-make_interval(hours=>$3-1) GROUP BY hour_at ORDER BY hour_at`,
    [organizationId, code, hours]
  );
  const health = await pool.query<Record<string, unknown>>(
    `SELECT SUM(completed)::float AS completed,SUM(available)::float AS available,SUM(errors)::float AS errors
    FROM supplier_hourly_statistics WHERE scope_id='site' AND ($1='all' OR provider_code=$1) AND hour_at>=now()-make_interval(hours=>$2)`,
    [code, hours]
  );
  const started = await pool.query<{ startedAt: Date | null }>(
    `SELECT min(statistics_started_at) AS "startedAt" FROM supplier_provider_checks WHERE $1='all' OR provider_code=$1`,
    [code]
  );
  return {
    items: rows.rows,
    health: health.rows[0],
    startedAt: started.rows[0]?.startedAt ?? null,
    hours
  };
}
export async function supplierTimeline(pool: pg.Pool, organizationId: string, minutes: number) {
  const result = await pool.query<{
    id: string;
    productId: string;
    providerCode: string;
    queuePosition: number | null;
    nextCheckAt: Date | null;
    status: string;
    productName: string;
  }>(
    `SELECT links.*,product.name AS "productName" FROM (${STATE_SELECT} WHERE l.organization_id=$1) links JOIN products product ON product.id=links."productId" WHERE product.organization_id=$1 AND product.deleted_at IS NULL
    AND "checksEnabled" AND NOT removed AND status NOT IN ('paused','disabled') AND NOT EXISTS(SELECT 1 FROM supplier_check_leases lease WHERE lease.link_id=links.id AND lease.expires_at>now()) AND "nextCheckAt"<date_trunc('minute',now())+make_interval(mins=>$2)
    ORDER BY "nextCheckAt",id`,
    [organizationId, minutes]
  );
  const now = new Date();
  const overdue = result.rows.filter((row) => row.nextCheckAt && row.nextCheckAt < now);
  return {
    now: now.toISOString(),
    minutes,
    overdue: overdue.length,
    oldestOverdueAt: overdue[0]?.nextCheckAt ?? null,
    items: result.rows.map(
      ({ id, productId, providerCode, queuePosition, nextCheckAt, status, productName }) => ({
        id,
        productId,
        providerCode,
        queuePosition,
        nextCheckAt,
        status,
        productName
      })
    )
  };
}
export function supplierCsv(items: Record<string, unknown>[]) {
  const fields = [
    'productName',
    'providerCode',
    'url',
    'queuePosition',
    'status',
    'stockStatus',
    'lastCheckedAt',
    'nextCheckAt',
    'firstProblemAt',
    'confirmationDueAt',
    'disabledReason',
    'manualRequestedAt'
  ];
  const escape = (value: unknown) => {
    let s = value instanceof Date ? value.toISOString() : scalarText(value);
    if (/^[=+@-]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  return (
    '\uFEFF' +
    fields.map(escape).join(';') +
    '\r\n' +
    items.map((row) => fields.map((key) => escape(row[key])).join(';')).join('\r\n')
  );
}
