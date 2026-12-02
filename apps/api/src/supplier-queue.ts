import type pg from 'pg';
import { SyncRepository, mediaProcessingActive, type Database } from '@daja/database';
import { randomUUID } from 'node:crypto';
import { recordSupplierStatistics } from './supplier-metrics.js';
import {
  onSupplierWake,
  capacityVersion,
  hasSupplierListener,
  wakeStiliusOnCapacity
} from './supplier-wake.js';
import { stiliusProductUrl } from './stilius-url.js';
import type { Logger } from '@daja/observability';
import { ValidationFailedError } from '@daja/security';

export const NUMBERED_PROVIDERS = ['ekka', 'bultime', 'timezone', 'qandq'] as const;
export const ALL_PROVIDERS = [...NUMBERED_PROVIDERS, 'linkel', 'milano'] as const;
const SERVER_NUMBERED_PROVIDERS = ['ekka', 'bultime', 'timezone'] as const;
const SERVER_PROVIDERS = [...SERVER_NUMBERED_PROVIDERS, 'milano'] as const;
export type NumberedProvider = (typeof NUMBERED_PROVIDERS)[number];
export type SupplierOutcome =
  | {
      status: 'available';
      stockStatus: 'in_stock' | 'out_of_stock' | null;
      priceAmount?: number | null;
      priceCurrency?: string | null;
      productName?: string;
      productReference?: string;
      priceRequiresLogin?: boolean;
    }
  | { status: 'missing' | 'error'; message?: string; accessFailed?: boolean };

function pageAccessFailed(outcome: SupplierOutcome): boolean {
  return (
    outcome.status === 'missing' || (outcome.status === 'error' && outcome.accessFailed === true)
  );
}
type QueryClient = Pick<pg.PoolClient, 'query'>;
type QueueLink = {
  id: string;
  organization_id: string;
  product_id: string;
  provider_code: string;
  url: string;
  generation: number;
  negative_count: number;
  first_problem_at: Date | null;
  initial_requested_at: Date | null;
  next_regular_at: Date | null;
  confirmation_due_at: Date | null;
  checks_enabled: boolean;
  manual_requested_at: Date | null;
  bulk_requested_at: Date | null;
  next_check_at: Date;
  last_checked_at: Date | null;
  missing_count: number;
  legacy_due?: boolean;
  stock_cycle_due?: boolean;
  order_requested_at?: Date | null;
};
type Lease = {
  token: string;
  provider_code: string;
  link_id: string | null;
  generation: number | null;
  kind: string;
};
type Adapters = {
  page(provider: string, url: string, signal: AbortSignal): Promise<SupplierOutcome>;
  home(provider: string, signal: AbortSignal): Promise<boolean>;
};

const ORDER_CHECK_REQUEST = `LEFT JOIN LATERAL (
  SELECT min(c.requested_at) AS order_requested_at FROM order_supplier_checks c
  WHERE c.link_id=l.id AND c.generation=l.generation AND c.url=l.url AND c.checked_at IS NULL
) order_check ON true`;

async function recordOrderSupplierCheck(
  client: QueryClient,
  token: string,
  outcome: SupplierOutcome
) {
  const result =
    outcome.status === 'available' ? (outcome.stockStatus ?? 'unknown') : outcome.status;
  await client.query(
    `UPDATE order_supplier_checks c SET result=$2, checked_at=clock_timestamp()
    FROM supplier_check_leases lease JOIN supplier_product_links l ON l.id=lease.link_id
    WHERE lease.token=$1 AND c.link_id=l.id AND c.generation=lease.generation AND c.url=l.url
      AND c.checked_at IS NULL AND c.requested_at<=lease.started_at`,
    [token, result]
  );
}

export async function supplierTransaction<T>(
  pool: pg.Pool,
  action: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  const onError = (error: Error) => {
    connectionError = error;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('supplier-state'))`);
    const result = await action(client);
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (!connectionError)
      await client.query('ROLLBACK').catch((rollbackError) => {
        connectionError =
          rollbackError instanceof Error ? rollbackError : new Error('Rollback failed');
      });
    throw error;
  } finally {
    client.release(connectionError);
    client.removeListener('error', onError);
  }
}

export async function saveNumberedLink(
  client: QueryClient,
  organizationId: string,
  productId: string,
  provider: NumberedProvider,
  url: string | null
): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('supplier-state'))`);
  if (!url) {
    await client.query(
      `UPDATE supplier_product_links SET url = NULL, removed = true, checks_enabled = false
      WHERE organization_id = $1 AND product_id = $2 AND provider_code = $3 AND NOT removed`,
      [organizationId, productId, provider]
    );
    return;
  }
  const existing = await client.query<{ id: string; url: string | null; removed: boolean }>(
    `SELECT id,url,removed FROM supplier_product_links
    WHERE organization_id=$1 AND product_id=$2 AND provider_code=$3 FOR UPDATE`,
    [organizationId, productId, provider]
  );
  const row = existing.rows[0];
  // Changing just the supplier's domain must not start a new product/check history.
  if (
    provider === 'qandq' &&
    row?.url &&
    !row.removed &&
    stiliusProductUrl(URL.parse(row.url)) === url
  )
    return;
  if (!row)
    await client.query(
      `INSERT INTO supplier_product_links(organization_id,product_id,provider_code,url) VALUES ($1,$2,$3,$4)`,
      [organizationId, productId, provider, url]
    );
  else if (row.url !== url || row.removed)
    await client.query(`UPDATE supplier_product_links SET url=$2,removed=false WHERE id=$1`, [
      row.id,
      url
    ]);
}

async function expireSupplierLeases(client: QueryClient): Promise<void> {
  const expired = await client.query<Lease>(
    `DELETE FROM supplier_check_leases WHERE expires_at<=now() RETURNING *`
  );
  for (const lease of expired.rows)
    if (lease.link_id && lease.provider_code !== 'qandq') {
      await client.query(
        `UPDATE supplier_product_links SET initial_requested_at=CASE WHEN $3='initial' THEN now() ELSE initial_requested_at END, manual_requested_at=CASE WHEN $3='manual' THEN now() ELSE manual_requested_at END,
      bulk_requested_at=CASE WHEN $3='bulk' THEN now() ELSE bulk_requested_at END,
      updated_at=now() WHERE id=$1 AND generation=$2 AND NOT removed AND checks_enabled`,
        [lease.link_id, lease.generation, lease.kind]
      );
    }
}

export async function acquireSupplierLease(
  pool: pg.Pool,
  provider: string,
  kind: 'legacy' | 'preview'
): Promise<string | null> {
  return supplierTransaction(pool, async (client) => {
    await expireSupplierLeases(client);
    const blocked = await client.query(
      `SELECT 1 FROM supplier_provider_checks WHERE provider_code=$1 AND manual_pause_mode='all' AND (manual_pause_until IS NULL OR manual_pause_until>now())`,
      [provider]
    );
    if (blocked.rowCount) return null;
    const count = await client.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM supplier_check_leases`
    );
    if ((count.rows[0]?.count ?? 0) >= 20) return null;
    const lease = await client.query<{ token: string }>(
      `INSERT INTO supplier_check_leases(provider_code,kind) VALUES ($1,$2) RETURNING token`,
      [provider, kind]
    );
    return lease.rows[0]!.token;
  });
}

export function supplierStateFields(state: Record<string, unknown>): Record<string, unknown> {
  const prefix = state.providerCode === 'ekka' ? 'supplier' : String(state.providerCode);
  const fields: Record<string, unknown> = {};
  for (const name of [
    'url',
    'status',
    'stockStatus',
    'priceAmount',
    'priceCurrency',
    'lastCheckedAt',
    'nextCheckAt',
    'queuePosition',
    'checksEnabled',
    'disabledReason',
    'disabledAt',
    'lastGoodResult',
    'confirmationDueAt',
    'nextRegularAt',
    'pausedUntil',
    'pauseReason',
    'firstProblemAt',
    'firstProblemReason',
    'manualRequestedAt',
    'manualPaused',
    'manualPauseMode',
    'manualPauseUntil'
  ]) {
    fields[prefix + name[0]!.toUpperCase() + name.slice(1)] = state.removed
      ? null
      : (state[name] ?? null);
  }
  fields[prefix + 'LinkId'] = state.id;
  return fields;
}

export async function reactivateSupplierLink(
  pool: pg.Pool,
  organizationId: string,
  id: string
): Promise<void> {
  await supplierTransaction(pool, async (client) => {
    const result = await client.query(
      `UPDATE supplier_product_links l SET checks_enabled = true
      FROM products p WHERE l.id = $1 AND l.organization_id = $2 AND l.product_id = p.id AND p.deleted_at IS NULL
        AND l.provider_code = ANY($3::text[]) AND l.url IS NOT NULL AND NOT l.removed AND NOT l.checks_enabled
      RETURNING l.id`,
      [id, organizationId, ALL_PROVIDERS]
    );
    if (!result.rowCount) {
      const exists = await client.query(
        `SELECT l.id FROM supplier_product_links l JOIN products p ON p.id=l.product_id
        WHERE l.id=$1 AND l.organization_id=$2 AND l.provider_code=ANY($3::text[]) AND NOT l.removed AND l.url IS NOT NULL AND p.deleted_at IS NULL`,
        [id, organizationId, ALL_PROVIDERS]
      );
      if (!exists.rowCount)
        throw new ValidationFailedError('Link nije dostupan za vraćanje u proveru');
    }
  });
}

export interface SupplierState extends Record<string, unknown> {
  productId: string;
  providerCode: string;
  revision: string;
  url: string | null;
  status: string;
  stockStatus: string | null;
  priceAmount: string | null;
  priceCurrency: string | null;
  lastCheckedAt: Date | null;
}
export const STATE_SELECT = `SELECT l.id, l.product_id AS "productId", l.provider_code AS "providerCode", l.url,
  l.removed, l.checks_enabled AS "checksEnabled", l.queue_position AS "queuePosition", l.state_revision::text AS revision,
  CASE WHEN l.removed THEN 'removed' WHEN NOT l.checks_enabled THEN 'disabled'
    WHEN EXISTS (SELECT 1 FROM supplier_check_leases lease WHERE lease.link_id=l.id AND lease.expires_at>now()) THEN 'checking'
    WHEN p.manual_pause_mode IS NOT NULL AND (p.manual_pause_until IS NULL OR p.manual_pause_until>now())
      AND (p.manual_pause_mode='all' OR l.initial_requested_at IS NULL) THEN 'paused'
    WHEN p.paused_until IS NOT NULL AND (p.interval_seconds IS NOT NULL OR p.paused_until>now()) AND l.initial_requested_at IS NULL THEN 'paused'
    WHEN l.initial_requested_at IS NOT NULL OR l.manual_requested_at IS NOT NULL OR l.bulk_requested_at IS NOT NULL THEN 'checking'
    WHEN (l.negative_count>0 AND l.confirmation_due_at IS NOT NULL)
      OR (l.missing_count>0 AND l.check_status<>'missing') THEN 'waiting_confirmation' ELSE l.check_status END AS status,
  l.stock_status AS "stockStatus", l.out_of_stock_cycles AS "outOfStockCycles",
  (l.negative_count>0) AS "stockConfirmationPending",
  CASE WHEN l.last_good_result->'regularPrice' = 'true'::jsonb THEN l.price_amount END AS "priceAmount",
  CASE WHEN l.last_good_result->'regularPrice' = 'true'::jsonb THEN l.price_currency END AS "priceCurrency",
  l.last_checked_at AS "lastCheckedAt", l.last_good_result AS "lastGoodResult", l.last_error AS "lastError",
  l.disabled_reason AS "disabledReason", l.disabled_at AS "disabledAt", l.first_problem_at AS "firstProblemAt",
  l.first_problem_reason AS "firstProblemReason", l.confirmation_due_at AS "confirmationDueAt",
  COALESCE(l.next_regular_at, CASE WHEN l.provider_code='linkel' THEN l.next_check_at END) AS "nextRegularAt", COALESCE(p.manual_pause_until,p.paused_until) AS "pausedUntil",
  COALESCE(p.manual_pause_reason,p.pause_reason) AS "pauseReason", LEAST(l.manual_requested_at,l.bulk_requested_at) AS "manualRequestedAt",
  p.manual_pause_mode AS "manualPauseMode",p.manual_pause_until AS "manualPauseUntil",
  CASE WHEN p.manual_pause_mode IS NOT NULL AND (p.manual_pause_until IS NULL OR p.manual_pause_until>now()) THEN true ELSE false END AS "manualPaused",
  CASE WHEN NOT l.checks_enabled OR l.removed THEN NULL WHEN l.initial_requested_at IS NOT NULL THEN l.initial_requested_at
    WHEN l.manual_requested_at IS NOT NULL OR l.bulk_requested_at IS NOT NULL THEN LEAST(l.manual_requested_at,l.bulk_requested_at) ELSE LEAST(CASE WHEN l.next_regular_at<l.first_problem_at+interval '24 hours' THEN NULL ELSE COALESCE(l.next_regular_at,l.next_check_at) END,l.confirmation_due_at) END AS "nextCheckAt"
  FROM supplier_product_links l JOIN supplier_provider_checks p ON p.provider_code=l.provider_code`;

async function loadSupplierStates(
  pool: pg.Pool,
  organizationId: string,
  afterRevision: number,
  limit: number,
  includeLegacy = false,
  contributorId?: string
) {
  // Read counter first: a concurrent newer update will be delivered on this or the next page.
  const counter = await pool.query<{ revision: string }>(
    `SELECT revision::text FROM supplier_state_revisions WHERE organization_id=$1`,
    [organizationId]
  );
  const highWater = Number(counter.rows[0]?.revision ?? 0);
  const result = await pool.query<SupplierState>(
    STATE_SELECT +
      ` WHERE l.organization_id=$1 AND l.provider_code=ANY($2::text[]) AND l.state_revision>$3
       AND ($5::uuid IS NULL OR EXISTS (
         SELECT 1 FROM products WHERE id=l.product_id AND organization_id=l.organization_id
           AND created_by_user_id=$5 AND deleted_at IS NULL
       ))
    ORDER BY l.state_revision LIMIT $4`,
    [
      organizationId,
      includeLegacy ? ALL_PROVIDERS : NUMBERED_PROVIDERS,
      afterRevision,
      limit + 1,
      contributorId ?? null
    ]
  );
  const items = result.rows.slice(0, limit);
  const hasMore = result.rows.length > limit;
  return {
    items,
    hasMore,
    nextRevision: hasMore
      ? Number(items.at(-1)?.revision ?? afterRevision)
      : Math.max(highWater, Number(items.at(-1)?.revision ?? afterRevision), afterRevision)
  };
}

type SupplierStatesResult = Awaited<ReturnType<typeof loadSupplierStates>>;
type SupplierStatesCacheEntry = {
  expiresAt: number;
  data?: SupplierStatesResult;
  pending?: Promise<SupplierStatesResult>;
};

// Multiple open staff screens and connected devices often ask for the same
// revision at once. The data is a short-lived status feed, so sharing it for a
// few seconds avoids repeating the wide supplier state join without hiding a
// changed state for long.
const supplierStatesCache = new Map<string, SupplierStatesCacheEntry>();
const supplierStatesCacheTtlMs = 5_000;
const supplierStatesCacheMaxEntries = 32;

export async function supplierStates(
  pool: pg.Pool,
  organizationId: string,
  afterRevision: number,
  limit: number,
  includeLegacy = false,
  contributorId?: string
): Promise<SupplierStatesResult> {
  const key = `${organizationId}:${contributorId ?? '*'}:${afterRevision}:${limit}:${includeLegacy ? 'all' : 'numbered'}`;
  const cached = supplierStatesCache.get(key);
  if (cached?.data && cached.expiresAt > Date.now()) return structuredClone(cached.data);
  if (cached?.pending) return structuredClone(await cached.pending);

  supplierStatesCache.delete(key);
  if (supplierStatesCache.size >= supplierStatesCacheMaxEntries) {
    const oldest = supplierStatesCache.keys().next();
    if (!oldest.done) supplierStatesCache.delete(oldest.value);
  }
  const pending = loadSupplierStates(
    pool,
    organizationId,
    afterRevision,
    limit,
    includeLegacy,
    contributorId
  );
  const entry = { expiresAt: 0, pending };
  supplierStatesCache.set(key, entry);
  try {
    const result = await pending;
    if (supplierStatesCache.get(key) === entry) {
      supplierStatesCache.set(key, {
        expiresAt: Date.now() + supplierStatesCacheTtlMs,
        data: result
      });
    }
    return structuredClone(result);
  } catch (error) {
    const current = supplierStatesCache.get(key);
    if (current?.pending === pending) supplierStatesCache.delete(key);
    throw error;
  }
}

export async function supplierStatesForProducts(
  pool: pg.Pool,
  organizationId: string,
  productIds: string[]
) {
  if (!productIds.length) return [];
  return (
    await pool.query<SupplierState>(
      STATE_SELECT +
        ` WHERE l.organization_id=$1 AND l.provider_code=ANY($2::text[]) AND l.product_id=ANY($3::uuid[])`,
      [organizationId, ALL_PROVIDERS, productIds]
    )
  ).rows;
}

export async function supplierProviderSummary(pool: pg.Pool, organizationId: string) {
  return (
    await pool.query<Record<string, unknown>>(
      `SELECT p.provider_code AS "providerCode", p.interval_seconds AS "intervalSeconds", p.capacity,
    p.regular_interval_seconds AS "regularIntervalSeconds",
    p.cycle_seconds / 86400 AS "cycleDays",
    p.cycle_epoch AS "cycleEpoch", p.paused_until AS "pausedUntil", p.pause_reason AS "pauseReason",
    p.manual_pause_mode AS "manualPauseMode",p.manual_pause_until AS "manualPauseUntil",p.manual_pause_at AS "manualPauseAt",
    p.manual_pause_reason AS "manualPauseReason",p.manual_pause_by AS "manualPauseBy",
    (p.manual_pause_mode IS NOT NULL AND (p.manual_pause_until IS NULL OR p.manual_pause_until>now())) AS "manualPaused",
    p.statistics_started_at AS "statisticsStartedAt",
    (SELECT count(*)::integer FROM supplier_check_leases WHERE expires_at>now()) AS "systemActive",
    (SELECT count(*)::integer FROM supplier_check_leases WHERE provider_code=p.provider_code AND expires_at>now()) AS "running",
    (SELECT max(l.last_checked_at) FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND NOT l.removed) AS "lastCheckedAt",
    (SELECT min(LEAST(l.initial_requested_at,l.manual_requested_at,l.bulk_requested_at,CASE WHEN l.next_regular_at<l.first_problem_at+interval '24 hours' THEN NULL ELSE COALESCE(l.next_regular_at,l.next_check_at) END,l.confirmation_due_at)) FROM supplier_product_links l JOIN products product ON product.id=l.product_id
      WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND l.checks_enabled AND NOT l.removed AND product.deleted_at IS NULL) AS "nextCheckAt",
    (SELECT count(*)::integer FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND NOT l.removed AND l.check_status='unverified') AS "unverified",
    (SELECT count(*)::integer FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND NOT l.removed AND (l.last_error IS NOT NULL OR l.negative_count>0 OR l.missing_count>0)) AS "problems",
    (SELECT count(*)::integer FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND NOT l.removed
      AND l.checks_enabled AND l.confirmation_due_at IS NOT NULL) AS "confirmations",
    (SELECT count(*)::integer FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND NOT l.removed AND l.initial_requested_at IS NOT NULL) AS "initialPending",
    p.health_checked_at AS "healthCheckedAt", p.health_ok AS "healthOk", p.probe_requested_at AS "probeRequestedAt",
    CASE WHEN p.cycle_epoch>now() THEN p.cycle_epoch ELSE p.cycle_epoch + (floor(extract(epoch FROM now()-p.cycle_epoch)/p.cycle_seconds)::integer+1)*make_interval(secs => p.cycle_seconds) END AS "nextCycleAt",
    (SELECT count(*)::integer FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.queue_position IS NOT NULL) AS occupied,
    (SELECT count(*)::integer FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND l.checks_enabled AND NOT l.removed AND EXISTS(SELECT 1 FROM products product WHERE product.id=l.product_id AND product.deleted_at IS NULL)) AS "ownActive",
    (SELECT count(*)::integer FROM supplier_product_links l WHERE l.provider_code=p.provider_code AND l.organization_id=$1 AND NOT l.checks_enabled AND NOT l.removed) AS "ownDisabled",
    samples.total AS "sampleCount", samples.bad AS "badCount"
    FROM supplier_provider_checks p LEFT JOIN LATERAL (
      SELECT count(*)::integer AS total, count(*) FILTER (WHERE recent.window_bad)::integer AS bad FROM (
        SELECT DISTINCT ON (url) window_bad FROM supplier_product_links
        WHERE provider_code=p.provider_code AND NOT removed AND window_observed_at>now()-interval '2 hours'
        ORDER BY url,window_observed_at DESC
      ) recent
    ) samples ON true WHERE p.provider_code=ANY($2::text[]) ORDER BY p.phase_seconds NULLS LAST,p.provider_code`,
      [organizationId, ALL_PROVIDERS]
    )
  ).rows;
}

export async function requestSupplierProbe(pool: pg.Pool, provider: string) {
  if (!ALL_PROVIDERS.includes(provider as (typeof ALL_PROVIDERS)[number]))
    throw new ValidationFailedError('Nepoznat dobavljač');
  await supplierTransaction(pool, async (client) => {
    await client.query(
      `UPDATE supplier_provider_checks SET probe_requested_at=COALESCE(probe_requested_at,now()) WHERE provider_code=$1`,
      [provider]
    );
  });
}

async function deferExpiredConfirmations(
  client: QueryClient,
  provider: string | null = null
): Promise<void> {
  await client.query(
    `UPDATE supplier_product_links l SET confirmation_due_at=NULL,
    next_regular_at=GREATEST(l.next_regular_at,p.cycle_epoch
      +(floor(extract(epoch FROM l.confirmation_due_at-p.cycle_epoch)/864000)::integer+1)*interval '240 hours'
      +make_interval(secs => p.phase_seconds+(l.queue_position-1)*p.interval_seconds))
    FROM supplier_provider_checks p WHERE l.provider_code=p.provider_code
      AND l.provider_code=ANY($1::text[]) AND ($2::text IS NULL OR l.provider_code=$2)
      AND l.confirmation_due_at<=now() AND (p.paused_until IS NOT NULL OR p.manual_pause_mode IS NOT NULL OR
        (p.provider_code<>'qandq' AND (p.dispatcher_seen_at IS NULL
          OR (COALESCE(p.dispatcher_expected_at,p.dispatcher_seen_at)<now()-interval '2 seconds' AND l.confirmation_due_at>=p.dispatcher_seen_at))))`,
    [NUMBERED_PROVIDERS, provider]
  );
}

async function pauseProvider(client: QueryClient, provider: string, reason: string) {
  await client.query(
    `UPDATE supplier_provider_checks SET paused_until=now()+CASE WHEN interval_seconds IS NULL THEN interval '12 hours' ELSE interval '24 hours' END, pause_reason=$2,
    health_ok=false, health_checked_at=now(), probe_requested_at=NULL, updated_at=now() WHERE provider_code=$1`,
    [provider, reason]
  );
  await deferExpiredConfirmations(client, provider);
}

async function pauseForAccessFailures(client: QueryClient, provider: string): Promise<boolean> {
  const threshold = provider === 'timezone' ? 20 : 15;
  const samples = await client.query<{ bad: number }>(
    `SELECT count(*) FILTER (WHERE window_bad)::integer AS bad FROM (
      SELECT DISTINCT ON (url) window_bad FROM supplier_product_links
      WHERE provider_code=$1 AND NOT removed AND window_observed_at>now()-interval '2 hours'
      ORDER BY url,window_observed_at DESC) recent`,
    [provider]
  );
  if ((samples.rows[0]?.bad ?? 0) < threshold) return false;
  await pauseProvider(
    client,
    provider,
    `Pristup stranicama najmanje ${threshold} različitih artikala nije uspeo u poslednja 2 sata`
  );
  return true;
}

async function healthProbe(
  database: Database,
  adapters: Adapters,
  logger: Logger,
  provider: string,
  signal: AbortSignal,
  excludeId?: string
): Promise<boolean> {
  if (!(await adapters.home(provider, signal))) {
    logger.warn({ provider, stage: 'home' }, 'Supplier health probe failed');
    return false;
  }
  const controls = await database.pool.query<{ url: string }>(
    `SELECT url FROM supplier_product_links
    WHERE provider_code=$1 AND NOT removed AND checks_enabled AND check_status='available'
      AND disabled_reason IS NULL AND url IS NOT NULL AND last_good_result IS NOT NULL
      AND last_checked_at>=now()-interval '30 days'
      AND ($2::uuid IS NULL OR id<>$2)
    GROUP BY url ORDER BY max(last_checked_at) DESC NULLS LAST LIMIT 2`,
    [provider, excludeId ?? null]
  );
  for (const control of controls.rows) {
    try {
      const result = await adapters.page(provider, control.url, signal);
      if (
        result.status !== 'available' &&
        !(provider === 'timezone' && result.status === 'missing')
      ) {
        logger.warn(
          { provider, stage: 'control_page', url: control.url, outcome: result.status },
          'Supplier health probe failed'
        );
        return false;
      }
    } catch (error) {
      logger.warn(
        { err: error, provider, stage: 'control_page', url: control.url },
        'Supplier health probe failed'
      );
      return false;
    }
  }
  return true;
}

const OUT_OF_STOCK_CYCLE_LIMIT = 10;

async function updateOutOfStockCycles(
  client: QueryClient,
  link: QueueLink,
  outcome: SupplierOutcome,
  countCycle: boolean
) {
  if (outcome.status !== 'available') return;
  if (outcome.stockStatus === 'in_stock') {
    await client.query(
      'UPDATE supplier_product_links SET out_of_stock_cycles=0 WHERE id=$1 AND out_of_stock_cycles>0',
      [link.id]
    );
  } else if (outcome.stockStatus === 'out_of_stock' && countCycle) {
    const updated = await client.query<{ disabled: boolean }>(
      `UPDATE supplier_product_links SET
        out_of_stock_cycles=LEAST(out_of_stock_cycles+1,$2),
        checks_enabled=out_of_stock_cycles+1<$2,
        disabled_at=CASE WHEN out_of_stock_cycles+1>=$2 THEN now() END,
        disabled_reason=CASE WHEN out_of_stock_cycles+1>=$2 THEN $3 END
       WHERE id=$1 AND checks_enabled RETURNING NOT checks_enabled AS disabled`,
      [link.id, OUT_OF_STOCK_CYCLE_LIMIT, 'Nema na stanju tokom 10 redovnih ciklusa']
    );
    if (updated.rows[0]?.disabled) {
      await recordSupplierStatistics(client, link.organization_id, link.provider_code, {
        disabled: 1
      });
    }
  }
}

async function finishLink(
  database: Database,
  lease: Lease,
  link: QueueLink,
  outcome: SupplierOutcome,
  duration: number
) {
  const started = Date.now() - duration;
  await supplierTransaction(database.pool, async (client) => {
    const current = await client.query<
      QueueLink & {
        lease_started_at: Date;
        timezone_missing_since: Date | null;
        timezone_missing_due: boolean;
      }
    >(
      `SELECT l.*,lease.started_at AS lease_started_at,
        CASE WHEN l.provider_code='timezone' AND l.check_status='missing'
          AND l.first_problem_reason='Stranica proizvoda ne postoji' THEN l.first_problem_at END AS timezone_missing_since,
        (l.first_problem_at<=lease.started_at-interval '24 hours') IS TRUE AS timezone_missing_due
       FROM supplier_product_links l JOIN supplier_check_leases lease
         ON lease.link_id=l.id AND lease.token=$3 AND lease.expires_at>now()
       WHERE l.id=$1 AND l.generation=$2 AND NOT l.removed
         AND (l.provider_code<>'qandq' OR l.checks_enabled) FOR UPDATE OF l`,
      [link.id, lease.generation, lease.token]
    );
    const row = current.rows[0];
    if (!row) return;
    if (row.provider_code === 'qandq') {
      // A Windows worker can close between claim and completion. Leave its work
      // queued until the result is committed and preserve newer requests.
      await client.query(
        `UPDATE supplier_product_links SET
           initial_requested_at=CASE WHEN initial_requested_at<=$2 THEN NULL ELSE initial_requested_at END,
           manual_requested_at=CASE WHEN manual_requested_at<=$2 THEN NULL ELSE manual_requested_at END,
           confirmation_due_at=CASE WHEN confirmation_due_at<=$2 THEN NULL ELSE confirmation_due_at END,
           next_regular_at=CASE WHEN next_regular_at<=$2 THEN next_regular_at+
             (floor(extract(epoch FROM $2::timestamptz-next_regular_at)/864000)::integer+1)*interval '240 hours'
             ELSE next_regular_at END
         WHERE id=$1`,
        [row.id, row.lease_started_at]
      );
    }
    await recordOrderSupplierCheck(client, lease.token, outcome);
    await client.query(`DELETE FROM supplier_check_leases WHERE token=$1`, [lease.token]);
    await recordSupplierStatistics(client, row.organization_id, row.provider_code, {
      outcome:
        outcome.status === 'available'
          ? outcome.stockStatus === 'out_of_stock'
            ? 'out_of_stock'
            : 'available'
          : outcome.status,
      duration: Date.now() - started
    });
    await client.query(
      `UPDATE supplier_product_links SET window_observed_at=now(), window_bad=$2 WHERE id=$1`,
      [
        row.id,
        !(['timezone', 'qandq'].includes(row.provider_code) && outcome.status === 'missing') &&
          pageAccessFailed(outcome)
      ]
    );
    const provider = await client.query<{
      paused_until: Date | null;
      manual_pause_mode: string | null;
    }>(
      `SELECT paused_until,manual_pause_mode FROM supplier_provider_checks WHERE provider_code=$1`,
      [row.provider_code]
    );
    if (!provider) throw new Error('Supplier provider configuration is missing');
    let paused = provider.rows[0]?.paused_until != null;
    const manuallyPaused = provider.rows[0]?.manual_pause_mode != null;
    if (!paused && !manuallyPaused)
      paused = await pauseForAccessFailures(client, row.provider_code);
    if (outcome.status === 'available') {
      await client.query(
        `UPDATE supplier_product_links SET check_status='available',stock_status=$2,price_amount=$3,price_currency=$4,
        negative_count=0,missing_count=0,first_problem_at=NULL,first_problem_reason=NULL,confirmation_due_at=NULL,
        last_error=NULL,last_checked_at=now(),last_seen_at=now(),
        last_good_result=$5::jsonb||jsonb_build_object('stockCheckedAt',
          CASE WHEN $2::text IS NOT NULL THEN to_jsonb(now()) ELSE last_good_result->'stockCheckedAt' END)
        WHERE id=$1`,
        [
          row.id,
          outcome.stockStatus,
          outcome.priceAmount ?? null,
          outcome.priceCurrency ?? null,
          JSON.stringify({
            stockStatus: outcome.stockStatus,
            priceAmount: outcome.priceAmount ?? null,
            priceCurrency: outcome.priceCurrency ?? null,
            regularPrice: outcome.priceAmount != null,
            checkedAt: new Date().toISOString()
          })
        ]
      );
      await updateOutOfStockCycles(
        client,
        row,
        outcome,
        Boolean(link.stock_cycle_due) && !paused && !manuallyPaused
      );
      return;
    }
    const reason =
      outcome.status === 'missing'
        ? 'Stranica proizvoda ne postoji'
        : outcome.message || 'Pristup sajtu ili čitanje proizvoda nije uspelo';
    if (row.provider_code === 'timezone' && outcome.status === 'missing') {
      const disable = Boolean(
        row.timezone_missing_since && row.timezone_missing_due && !paused && !manuallyPaused
      );
      await client.query(
        `UPDATE supplier_product_links SET check_status='missing',stock_status=NULL,
         negative_count=1,first_problem_at=COALESCE($2,now()),first_problem_reason=$3,
         last_error=NULL,last_checked_at=now(),
         confirmation_due_at=CASE WHEN $4 THEN NULL
           WHEN $2::timestamptz IS NULL THEN now()+interval '24 hours'
           WHEN $2+interval '24 hours'>now() THEN $2+interval '24 hours'
           ELSE now()+interval '24 hours' END,
         checks_enabled=NOT $4,disabled_at=CASE WHEN $4 THEN now() END,
         disabled_reason=CASE WHEN $4 THEN 'Timezone stranica ne postoji na dve provere u razmaku od najmanje 24 sata' END
         WHERE id=$1 AND checks_enabled`,
        [row.id, row.timezone_missing_since, reason, disable]
      );
      if (disable)
        await recordSupplierStatistics(client, row.organization_id, row.provider_code, {
          disabled: 1
        });
      return;
    }
    await client.query(
      `UPDATE supplier_product_links SET negative_count=1,first_problem_at=COALESCE(first_problem_at,now()),
       first_problem_reason=COALESCE(first_problem_reason,$2),last_error=$2,last_checked_at=now(),
       check_status=$3,stock_status=NULL,
       confirmation_due_at=CASE WHEN negative_count=0 AND checks_enabled THEN now()+interval '24 hours' ELSE confirmation_due_at END
       WHERE id=$1`,
      [row.id, reason, outcome.status === 'missing' ? 'missing' : 'unverified']
    );
  });
}

async function legacyNextSlot(client: QueryClient, link: QueueLink): Promise<Date> {
  const result = await client.query<{ next_check_at: Date | null }>(
    `SELECT supplier_regular_slot(p.cycle_epoch,p.phase_seconds,p.regular_interval_seconds,
      l.queue_position,now()+interval '1 second',p.cycle_seconds) AS next_check_at
    FROM supplier_product_links l JOIN supplier_provider_checks p ON p.provider_code=l.provider_code
    WHERE l.id=$1`,
    [link.id]
  );
  const next = result.rows[0]?.next_check_at;
  if (!next) throw new Error('Dobavljač nema slobodan redovni termin');
  return next;
}
async function finishLegacy(
  database: Database,
  adapters: Adapters,
  lease: Lease,
  link: QueueLink,
  outcome: SupplierOutcome,
  signal: AbortSignal,
  duration: number
) {
  const healthStarted = Date.now();
  let healthy = true;
  const prior = (
    await database.pool.query<{ consecutive_errors: number; manual_pause_mode: string | null }>(
      'SELECT consecutive_errors,manual_pause_mode FROM supplier_provider_checks WHERE provider_code=$1',
      [link.provider_code]
    )
  ).rows[0];
  if (!prior) throw new Error('Supplier provider configuration is missing');
  const probeNeeded =
    outcome.status === 'missing' || (outcome.status === 'error' && prior.consecutive_errors >= 2);
  if (probeNeeded && prior.manual_pause_mode !== 'all') {
    try {
      healthy = await adapters.home(link.provider_code, signal);
    } catch {
      healthy = false;
    }
  }
  const snapshot = await supplierTransaction(database.pool, async (client) => {
    const found = await client.query<
      QueueLink & {
        stock_status: 'in_stock' | 'out_of_stock' | null;
        stock_confirmation_due: boolean;
      }
    >(
      `SELECT l.*,l.negative_count>0 AND l.first_problem_at<=active.started_at-interval '24 hours' AS stock_confirmation_due
      FROM supplier_product_links l JOIN supplier_check_leases active ON active.link_id=l.id AND active.token=$3
      WHERE l.id=$1 AND l.generation=$2 AND l.checks_enabled AND NOT l.removed AND active.expires_at>now()
      FOR UPDATE OF l`,
      [link.id, link.generation, lease.token]
    );
    const row = found.rows[0];
    if (!row) return null;
    await recordOrderSupplierCheck(client, lease.token, outcome);
    await client.query('DELETE FROM supplier_check_leases WHERE token=$1', [lease.token]);
    const provider = (
      await client.query<{ manual_pause_mode: string | null; paused_until: Date | null }>(
        `SELECT * FROM supplier_provider_checks WHERE provider_code=$1`,
        [row.provider_code]
      )
    ).rows[0];
    if (!provider) throw new Error('Supplier provider configuration is missing');
    let paused =
      provider.manual_pause_mode != null ||
      (provider.paused_until && new Date(provider.paused_until).getTime() > Date.now());
    await client.query(
      'UPDATE supplier_product_links SET window_observed_at=now(),window_bad=$2 WHERE id=$1',
      [row.id, pageAccessFailed(outcome)]
    );
    if (!paused) paused = await pauseForAccessFailures(client, row.provider_code);
    if (probeNeeded && prior.manual_pause_mode !== 'all')
      await recordSupplierStatistics(client, 'site', row.provider_code, {
        outcome: healthy ? 'available' : 'error',
        duration: Date.now() - healthStarted
      });
    let next = row.next_check_at;
    // A manual-only check preserves the regular schedule; a coincident regular check is merged into it.
    const isLinkel = row.provider_code === 'linkel';
    const reportedStock = outcome.status === 'available' ? outcome.stockStatus : null;
    // A negative observation needs a second explicit result at least 24 hours later.
    const confirmedStock =
      isLinkel &&
      reportedStock === 'out_of_stock' &&
      (paused || (row.stock_status !== 'out_of_stock' && !row.stock_confirmation_due))
        ? null
        : reportedStock;
    await recordSupplierStatistics(client, row.organization_id, row.provider_code, {
      outcome:
        outcome.status === 'available'
          ? confirmedStock === 'out_of_stock'
            ? 'out_of_stock'
            : 'available'
          : outcome.status,
      duration
    });
    const regular = link.legacy_due || (!isLinkel && lease.kind === 'initial');
    if (isLinkel && regular) next = await legacyNextSlot(client, row);
    if (isLinkel && outcome.status === 'available') {
      const { stockStatus, priceAmount, priceCurrency } = outcome;
      await client.query(
        `UPDATE supplier_product_links l SET
          check_status='available',stock_status=COALESCE($6::text,l.stock_status),
          price_amount=COALESCE($3::numeric,l.price_amount),
          price_currency=CASE WHEN $3 IS NULL THEN l.price_currency ELSE $4::text END,
          last_error=NULL,missing_count=0,
          last_checked_at=now(),last_seen_at=now(),next_check_at=$5,
          negative_count=CASE WHEN $6 IS NOT NULL THEN 0
            WHEN $2::text='out_of_stock' THEN 1 ELSE l.negative_count END,
          first_problem_at=CASE WHEN $6 IS NOT NULL THEN NULL
            WHEN l.negative_count>0 THEN l.first_problem_at WHEN $2='out_of_stock' THEN now() END,
          first_problem_reason=CASE WHEN $6 IS NOT NULL THEN NULL
            WHEN l.negative_count>0 OR $2='out_of_stock' THEN 'Artikal možda nije na stanju kod dobavljača' END,
          confirmation_due_at=CASE WHEN $6 IS NOT NULL THEN NULL
            WHEN l.negative_count>0 OR $2='out_of_stock'
            THEN CASE WHEN l.negative_count>0 AND l.confirmation_due_at>now()
              THEN l.confirmation_due_at ELSE now()+interval '24 hours' END END,
          last_good_result=jsonb_build_object('checkedAt',now(),'stockStatus',COALESCE($6,l.stock_status),
            'stockCheckedAt',CASE WHEN $6 IS NOT NULL THEN to_jsonb(now()) ELSE l.last_good_result->'stockCheckedAt' END,
            'priceAmount',COALESCE($3,l.price_amount),
            'priceCurrency',CASE WHEN $3 IS NULL THEN l.price_currency ELSE $4 END,
            'regularPrice',$3 IS NOT NULL OR COALESCE(l.last_good_result->'regularPrice' = 'true'::jsonb,false))
        WHERE l.id=$1`,
        [row.id, stockStatus, priceAmount ?? null, priceCurrency ?? null, next, confirmedStock]
      );
      await client.query(
        "UPDATE supplier_provider_checks SET consecutive_errors=0 WHERE provider_code='linkel'"
      );
    } else if (outcome.status === 'available') {
      if (regular) next = await legacyNextSlot(client, row);
      await client.query(
        `UPDATE supplier_product_links SET check_status='available',stock_status=$2,price_amount=$3,price_currency=$4,
        missing_count=0,last_checked_at=now(),last_seen_at=now(),last_error=NULL,next_check_at=$5,confirmation_due_at=NULL,
        first_problem_at=NULL,first_problem_reason=NULL,
        last_good_result=$6::jsonb||jsonb_build_object('stockCheckedAt',
          CASE WHEN $2::text IS NOT NULL THEN to_jsonb(now()) ELSE last_good_result->'stockCheckedAt' END)
        WHERE id=$1`,
        [
          row.id,
          outcome.stockStatus,
          outcome.priceAmount ?? null,
          outcome.priceCurrency ?? null,
          next,
          JSON.stringify({
            checkedAt: new Date().toISOString(),
            stockStatus: outcome.stockStatus,
            regularPrice: outcome.priceAmount != null
          })
        ]
      );
      await client.query(
        `UPDATE supplier_provider_checks SET consecutive_errors=0 WHERE provider_code=$1`,
        [row.provider_code]
      );
    } else {
      const reason =
        outcome.status === 'missing'
          ? 'Stranica proizvoda ne postoji'
          : isLinkel && outcome.accessFailed === false
            ? 'Linkel stranica ne prikazuje cenu ni potvrđeno stanje'
            : 'Pristup sajtu ili čitanje proizvoda nije uspelo';
      const eligible =
        !row.last_checked_at || Date.now() - new Date(row.last_checked_at).getTime() >= 86400000;
      const count =
        outcome.status === 'missing' && healthy && eligible
          ? Math.min(row.missing_count + 1, paused ? 2 : 3)
          : row.missing_count;
      const final = count >= 3 && !paused && healthy;
      if (regular && !isLinkel)
        next = final ? await legacyNextSlot(client, row) : new Date(Date.now() + 86400000);
      await client.query(
        `UPDATE supplier_product_links SET missing_count=$2,check_status=CASE WHEN $3 THEN 'missing' ELSE check_status END,
        stock_status=CASE WHEN $3 THEN NULL ELSE stock_status END,last_checked_at=now(),last_error=$4,next_check_at=$5,
        confirmation_due_at=CASE WHEN $3 THEN NULL
          WHEN provider_code='linkel' AND confirmation_due_at>now() THEN confirmation_due_at
          ELSE now()+interval '24 hours' END,
        negative_count=CASE WHEN $3 AND provider_code='linkel' THEN 0 ELSE negative_count END,
        first_problem_at=COALESCE(first_problem_at,now()),first_problem_reason=COALESCE(first_problem_reason,$4) WHERE id=$1`,
        [row.id, count, final, reason, next]
      );
      if (outcome.status === 'error')
        await client.query(
          'UPDATE supplier_provider_checks SET consecutive_errors=consecutive_errors+1 WHERE provider_code=$1',
          [row.provider_code]
        );
    }
    await updateOutOfStockCycles(
      client,
      row,
      outcome,
      !paused && (isLinkel ? Boolean(link.legacy_due) : Boolean(link.stock_cycle_due))
    );
    return (await client.query<SupplierState>(STATE_SELECT + ' WHERE l.id=$1', [row.id])).rows[0];
  });
  // Legacy clients retain their existing event protocol; numbered providers use current revisions only.
  if (snapshot) {
    const requestId = randomUUID();
    await new SyncRepository(database.pool).appendServerEvent(
      {
        organizationId: link.organization_id,
        requestId,
        correlationId: requestId,
        userId: undefined as unknown as string
      },
      {
        aggregateType: 'supplier_product_link',
        aggregateId: link.id,
        operation: 'update',
        payload: {
          operationalSnapshot: {
            kind: 'supplier.link',
            productId: link.product_id,
            providerCode: link.provider_code,
            url: snapshot.url,
            status: snapshot.status,
            stockStatus: snapshot.stockStatus,
            priceAmount: snapshot.priceAmount,
            priceCurrency: snapshot.priceCurrency,
            checkedAt: snapshot.lastCheckedAt
          }
        },
        payloadVersion: 1
      }
    );
  }
}

export async function claimLocalLinkel(pool: pg.Pool, organizationId: string, workerId?: string) {
  return supplierTransaction(pool, async (client) => {
    await expireSupplierLeases(client);
    if (workerId) {
      await client.query(
        `INSERT INTO supplier_linkel_workers(worker_id) VALUES ($1)
        ON CONFLICT (worker_id) DO UPDATE SET last_seen_at=now()`,
        [workerId]
      );
    }
    const active = (
      await client.query<{ worker_id: string | null }>(
        "SELECT worker_id FROM supplier_check_leases WHERE provider_code='linkel'"
      )
    ).rows;
    if (
      active.some((lease) => !lease.worker_id || lease.worker_id === workerId) ||
      active.length >= 2
    )
      return null;
    const provider = (
      await client.query<{
        probe: boolean;
        automatic: boolean;
        initial: boolean;
        manual_turn: boolean;
        bulk: boolean;
      }>(
        `SELECT (next_request_at<=now() AND (probe_requested_at IS NOT NULL OR
          (COALESCE(paused_until<=now(), false) AND COALESCE(manual_pause_mode,'')<>'all'))) AS probe,
        (last_manual_claim_at IS NULL OR last_manual_claim_at<=now()-interval '780 seconds') AS manual_turn,
        (next_request_at<=now() AND manual_pause_mode IS NULL AND paused_until IS NULL) AS automatic,
        (next_request_at<=now() AND COALESCE(manual_pause_mode,'')<>'all' AND paused_until IS NULL) AS initial,
        (manual_pause_mode IS NULL AND paused_until IS NULL AND probe_requested_at IS NULL) AS bulk
       FROM supplier_provider_checks WHERE provider_code='linkel' AND next_bulk_request_at<=now()`
      )
    ).rows[0];
    if (!provider || (!provider.probe && !provider.initial && !provider.bulk)) return null;
    if (provider.probe) {
      if (active.length) return null;
      const lease = (
        await client.query<Lease>(
          "INSERT INTO supplier_check_leases(provider_code,kind) VALUES ('linkel','health') RETURNING *"
        )
      ).rows[0]!;
      await reserveLinkelSlot(client);
      return { token: lease.token, kind: 'health' as const, url: 'https://www.linkel.rs/sr/' };
    }
    const regular = (
      await client.query<QueueLink & { confirmation_due: boolean }>(
        `SELECT l.*,order_check.order_requested_at,COALESCE(l.confirmation_due_at<=now(),false) AS confirmation_due
       FROM supplier_product_links l JOIN products p ON p.id=l.product_id AND p.organization_id=l.organization_id
       ${ORDER_CHECK_REQUEST}
       WHERE l.organization_id=$1 AND l.provider_code='linkel' AND l.checks_enabled AND NOT l.removed
        AND l.url IS NOT NULL AND p.deleted_at IS NULL
        AND ($2 AND (order_check.order_requested_at IS NOT NULL OR l.manual_requested_at IS NOT NULL OR l.confirmation_due_at<=now() OR l.next_check_at<=now())
          OR $3 AND l.initial_requested_at IS NOT NULL)
       ORDER BY CASE WHEN $2 AND l.confirmation_due_at<=now() THEN 0
         WHEN $2 AND order_check.order_requested_at IS NOT NULL THEN 1
         WHEN $2 AND $4 AND l.manual_requested_at IS NOT NULL THEN 2
         WHEN $2 AND l.next_check_at<=now() THEN 3
         WHEN $2 AND l.manual_requested_at IS NOT NULL THEN 4 ELSE 5 END,
        order_check.order_requested_at,
        LEAST(l.initial_requested_at,l.manual_requested_at,l.confirmation_due_at,l.next_check_at),l.id LIMIT 1`,
        [organizationId, provider.automatic, provider.initial, provider.manual_turn]
      )
    ).rows[0];
    if (regular && active.length) return null;
    let bulkTurn = false;
    if (!regular && provider.bulk) {
      // Alternate between the two online computers, even when one finishes faster.
      const turn = (
        await client.query<{ worker_id: string; ready: boolean }>(`
        SELECT worker_id, last_bulk_claim_at IS NULL OR last_bulk_claim_at<=now()-interval '3 seconds' AS ready
        FROM (
          SELECT w.* FROM supplier_linkel_workers w
          WHERE w.last_seen_at>now()-interval '45 seconds' OR EXISTS (
            SELECT 1 FROM supplier_check_leases l WHERE l.provider_code='linkel' AND l.worker_id=w.worker_id
          )
          ORDER BY w.worker_id LIMIT 2
        ) online
        ORDER BY last_bulk_claim_at NULLS FIRST, worker_id LIMIT 1`)
      ).rows[0];
      bulkTurn = turn ? turn.worker_id === workerId && turn.ready : !workerId && !active.length;
    }
    // Due regular work drains the active bulk leases before another bulk job starts.
    const bulk = bulkTurn
      ? (
          await client.query<QueueLink>(
            `SELECT l.* FROM supplier_product_links l JOIN products p ON p.id=l.product_id AND p.organization_id=l.organization_id
       WHERE l.organization_id=$1 AND l.provider_code='linkel' AND l.checks_enabled AND NOT l.removed
         AND l.url IS NOT NULL AND p.deleted_at IS NULL AND l.bulk_requested_at IS NOT NULL
         AND l.next_check_at>now() AND (l.confirmation_due_at IS NULL OR l.confirmation_due_at>now())
         AND NOT EXISTS (SELECT 1 FROM supplier_check_leases active WHERE active.link_id=l.id)
       ORDER BY l.bulk_requested_at,l.id LIMIT 1`,
            [organizationId]
          )
        ).rows[0]
      : undefined;
    const link = regular ?? bulk;
    if (!link) return null;
    const kind = bulk
      ? 'bulk'
      : link.initial_requested_at
        ? 'initial'
        : link.manual_requested_at || link.order_requested_at
          ? 'manual'
          : regular?.confirmation_due
            ? 'confirmation'
            : 'regular';
    const lease = (
      await client.query<Lease>(
        `INSERT INTO supplier_check_leases(provider_code,link_id,generation,kind,worker_id)
       VALUES ('linkel',$1,$2,$3,$4) RETURNING *`,
        [link.id, link.generation, kind, bulk ? (workerId ?? null) : null]
      )
    ).rows[0]!;
    await client.query(
      `UPDATE supplier_product_links SET initial_requested_at=NULL,manual_requested_at=NULL,bulk_requested_at=NULL WHERE id=$1`,
      [link.id]
    );
    if (bulk && workerId) {
      await client.query(
        'UPDATE supplier_linkel_workers SET last_bulk_claim_at=clock_timestamp() WHERE worker_id=$1',
        [workerId]
      );
    } else {
      await reserveLinkelSlot(client, link.manual_requested_at !== null, Boolean(bulk));
    }
    return { token: lease.token, kind: 'product' as const, url: link.url };
  });
}

async function reserveLinkelSlot(client: QueryClient, manual = false, bulk = false) {
  await client.query(
    `UPDATE supplier_provider_checks
    SET next_bulk_request_at=now()+interval '3 seconds',
      next_request_at=CASE WHEN $2 THEN next_request_at ELSE now()+interval '390 seconds' END,
      last_manual_claim_at=CASE WHEN $1 THEN now() ELSE last_manual_claim_at END
    WHERE provider_code='linkel'`,
    [manual, bulk]
  );
}

export async function localLinkelQueueStatus(pool: pg.Pool, organizationId: string) {
  const row = (
    await pool.query<{
      state: 'paused' | 'protection' | 'running' | 'bulk' | 'waiting' | 'empty';
      next_at: Date | null;
      wait_ms: number;
    }>(
      `SELECT CASE
      WHEN lease.expires_at IS NOT NULL THEN 'running'
      WHEN p.probe_requested_at IS NOT NULL THEN 'protection'
      WHEN p.manual_pause_mode='all' THEN 'paused'
      WHEN p.paused_until IS NOT NULL THEN 'protection'
      WHEN pending.bulk_due_at IS NOT NULL AND p.manual_pause_mode IS NULL THEN 'bulk'
      WHEN pending.due_at IS NOT NULL THEN 'waiting'
      WHEN p.manual_pause_mode IS NOT NULL THEN 'paused'
      ELSE 'empty' END AS state,
    CASE WHEN lease.expires_at IS NOT NULL THEN NULL
      WHEN p.probe_requested_at IS NOT NULL THEN p.next_request_at
      WHEN p.manual_pause_mode='all' THEN p.manual_pause_until
      WHEN p.paused_until IS NOT NULL
        THEN GREATEST(p.next_request_at,CASE WHEN p.probe_requested_at IS NULL THEN p.paused_until END)
      WHEN pending.bulk_due_at IS NOT NULL AND p.manual_pause_mode IS NULL
        THEN LEAST(GREATEST(p.next_bulk_request_at,pending.bulk_due_at),GREATEST(p.next_request_at,pending.due_at))
      WHEN pending.due_at IS NOT NULL THEN GREATEST(p.next_request_at,pending.due_at)
      WHEN p.manual_pause_mode IS NOT NULL THEN p.manual_pause_until END AS next_at,
    CASE WHEN p.manual_pause_mode IS NULL AND p.paused_until IS NULL
        AND p.probe_requested_at IS NULL AND pending.bulk_due_at IS NOT NULL THEN 3000
      ELSE GREATEST(10000, LEAST(30000, ceil(extract(epoch FROM p.next_request_at-now())*1000)))::integer END AS wait_ms
    FROM supplier_provider_checks p
    LEFT JOIN LATERAL (
      SELECT max(expires_at) AS expires_at FROM supplier_check_leases
      WHERE provider_code=p.provider_code AND expires_at>now()
    ) lease ON true
    LEFT JOIN LATERAL (
      SELECT min(LEAST(l.initial_requested_at, CASE WHEN p.manual_pause_mode IS NULL
        THEN LEAST(order_check.order_requested_at,l.manual_requested_at,l.confirmation_due_at,l.next_check_at) END)) AS due_at,
        min(l.bulk_requested_at) FILTER (WHERE l.next_check_at>now()
          AND (l.confirmation_due_at IS NULL OR l.confirmation_due_at>now())) AS bulk_due_at
      FROM supplier_product_links l JOIN products product ON product.id=l.product_id
        AND product.organization_id=l.organization_id AND product.deleted_at IS NULL
      ${ORDER_CHECK_REQUEST}
      WHERE l.organization_id=$1 AND l.provider_code=p.provider_code AND l.checks_enabled AND NOT l.removed AND l.url IS NOT NULL
    ) pending ON p.paused_until IS NULL AND p.probe_requested_at IS NULL
    WHERE p.provider_code='linkel'`,
      [organizationId]
    )
  ).rows[0];
  return row ?? { state: 'empty' as const, next_at: null, wait_ms: 30000 };
}

export async function completeLocalLinkel(
  database: Database,
  organizationId: string,
  token: string,
  outcome: SupplierOutcome,
  homeHealthy: boolean,
  blocked: boolean,
  duration: number
) {
  const result = (
    await database.pool.query<Lease & { legacy_due: boolean }>(
      `SELECT lease.*,COALESCE(l.next_check_at<=lease.started_at, false) AS legacy_due
     FROM supplier_check_leases lease LEFT JOIN supplier_product_links l ON l.id=lease.link_id
     WHERE lease.token=$1 AND lease.provider_code='linkel' AND lease.expires_at>now()
       AND ((lease.kind='health' AND lease.link_id IS NULL) OR (l.organization_id=$2 AND l.generation=lease.generation))`,
      [token, organizationId]
    )
  ).rows[0];
  if (!result) return;
  if (result.kind === 'health') {
    await supplierTransaction(database.pool, async (client) => {
      const released = await client.query(
        'DELETE FROM supplier_check_leases WHERE token=$1 AND expires_at>now()',
        [token]
      );
      if (!released.rowCount) return;
      await recordSupplierStatistics(client, 'site', 'linkel', {
        outcome: homeHealthy ? 'available' : 'error',
        duration
      });
      if (!homeHealthy)
        await pauseProvider(client, 'linkel', 'Studio ne može da pristupi Linkelu.');
      else
        await client.query(`UPDATE supplier_provider_checks SET paused_until=NULL,pause_reason=NULL,
        health_ok=true,health_checked_at=now(),probe_requested_at=NULL,updated_at=now() WHERE provider_code='linkel'`);
    });
    return;
  }
  if (blocked) {
    await supplierTransaction(database.pool, async (client) => {
      const active = await client.query(
        'SELECT 1 FROM supplier_check_leases WHERE token=$1 AND expires_at>now()',
        [token]
      );
      if (active.rowCount)
        await pauseProvider(
          client,
          'linkel',
          'Linkel je odbio automatizovanu proveru sa računara.'
        );
    });
  }
  const link = (
    await database.pool.query<QueueLink>(
      'SELECT * FROM supplier_product_links WHERE id=$1 AND organization_id=$2',
      [result.link_id, organizationId]
    )
  ).rows[0];
  if (link)
    await finishLegacy(
      database,
      {
        page: () => Promise.resolve(outcome),
        home: () => Promise.resolve(homeHealthy)
      },
      result,
      { ...link, generation: result.generation!, legacy_due: result.legacy_due },
      blocked ? { status: 'error', accessFailed: true } : outcome,
      AbortSignal.timeout(60_000),
      duration
    );
}

export async function claimLocalStilius(pool: pg.Pool, organizationId: string) {
  return supplierTransaction(pool, async (client) => {
    await expireSupplierLeases(client);
    const provider = (
      await client.query<{
        automatic: boolean;
        initial: boolean;
        probe: boolean;
        ready: boolean;
      }>(`UPDATE supplier_provider_checks SET dispatcher_seen_at=now() WHERE provider_code='qandq'
      RETURNING (manual_pause_mode IS NULL AND paused_until IS NULL) AS automatic,
        (manual_pause_mode IS DISTINCT FROM 'all' AND paused_until IS NULL) AS initial,
        (probe_requested_at IS NOT NULL OR (paused_until<=now() AND manual_pause_mode IS DISTINCT FROM 'all')) IS TRUE AS probe,
        (next_request_at<=now()) AS ready`)
    ).rows[0];
    if (!provider?.ready) return null;
    const active = (
      await client.query<{ busy: boolean }>(`
      SELECT count(*)>=20 OR COALESCE(bool_or(provider_code='qandq'),false) AS busy
      FROM supplier_check_leases`)
    ).rows[0]?.busy;
    if (active) return null;

    if (provider.probe) {
      const lease = (
        await client.query<Lease>(`
        INSERT INTO supplier_check_leases(provider_code,kind) VALUES ('qandq','health') RETURNING token`)
      ).rows[0]!;
      return { token: lease.token, kind: 'health' as const };
    }
    if (!provider.initial) return null;

    const link = (
      await client.query<QueueLink>(
        `
      SELECT l.*,order_check.order_requested_at
      FROM supplier_product_links l JOIN products p ON p.id=l.product_id AND p.organization_id=l.organization_id
      ${ORDER_CHECK_REQUEST}
      WHERE l.organization_id=$1 AND l.provider_code='qandq' AND l.checks_enabled AND NOT l.removed
        AND l.url IS NOT NULL AND p.deleted_at IS NULL
        AND (l.initial_requested_at IS NOT NULL OR $2 AND (
          order_check.order_requested_at IS NOT NULL OR l.manual_requested_at IS NOT NULL
          OR l.confirmation_due_at<=now()
          OR (l.next_regular_at<=now() AND (l.first_problem_at IS NULL OR l.first_problem_at<=now()-interval '24 hours'))))
      ORDER BY CASE WHEN order_check.order_requested_at IS NOT NULL THEN 0 WHEN l.initial_requested_at IS NOT NULL THEN 1
        WHEN l.manual_requested_at IS NOT NULL THEN 2 WHEN l.confirmation_due_at<=now() THEN 3 ELSE 4 END,
        LEAST(order_check.order_requested_at,l.initial_requested_at,l.manual_requested_at,l.confirmation_due_at,l.next_regular_at),l.id
      LIMIT 1`,
        [organizationId, provider.automatic]
      )
    ).rows[0];
    if (!link) return null;

    const kind = link.initial_requested_at
      ? 'initial'
      : link.manual_requested_at || link.order_requested_at
        ? 'manual'
        : link.confirmation_due_at && link.confirmation_due_at <= new Date()
          ? 'confirmation'
          : 'regular';
    const lease = (
      await client.query<Lease>(
        `
      INSERT INTO supplier_check_leases(provider_code,link_id,generation,kind)
      VALUES ('qandq',$1,$2,$3) RETURNING token`,
        [link.id, link.generation, kind]
      )
    ).rows[0]!;
    await client.query(
      "UPDATE supplier_provider_checks SET next_request_at=now()+interval '6 seconds' WHERE provider_code='qandq'"
    );
    return { token: lease.token, kind: 'product' as const, url: link.url };
  });
}

export async function completeLocalStilius(
  database: Database,
  organizationId: string,
  token: string,
  outcome: SupplierOutcome,
  duration: number
) {
  const lease = (
    await database.pool.query<Lease & { stock_cycle_due: boolean }>(
      `
    SELECT lease.*,COALESCE(l.next_regular_at<=lease.started_at
      AND (l.first_problem_at IS NULL OR l.first_problem_at<=lease.started_at-interval '24 hours'),false) AS stock_cycle_due
    FROM supplier_check_leases lease LEFT JOIN supplier_product_links l ON l.id=lease.link_id
    WHERE lease.token=$1 AND lease.provider_code='qandq' AND lease.expires_at>now()
      AND (lease.kind='health' OR (l.organization_id=$2 AND l.generation=lease.generation))`,
      [token, organizationId]
    )
  ).rows[0];
  if (!lease) return;
  if (lease.kind !== 'health') {
    const link = (
      await database.pool.query<QueueLink>(
        'SELECT * FROM supplier_product_links WHERE id=$1 AND organization_id=$2',
        [lease.link_id, organizationId]
      )
    ).rows[0];
    if (link)
      await finishLink(
        database,
        lease,
        { ...link, generation: lease.generation!, stock_cycle_due: lease.stock_cycle_due },
        outcome,
        duration
      );
    return;
  }

  const healthy =
    outcome.status === 'available' && outcome.stockStatus !== null && outcome.priceAmount != null;
  await supplierTransaction(database.pool, async (client) => {
    const released = await client.query(
      'DELETE FROM supplier_check_leases WHERE token=$1 AND expires_at>now()',
      [token]
    );
    if (!released.rowCount) return;
    await recordSupplierStatistics(client, 'site', 'qandq', {
      outcome: healthy ? 'available' : 'error',
      duration
    });
    await client.query(
      `UPDATE supplier_provider_checks
      SET paused_until=CASE WHEN $1 THEN NULL ELSE now()+interval '15 minutes' END,
        pause_reason=CASE WHEN $1 THEN NULL ELSE 'DAJA Studio nije potvrdio pristup i podatke Stilius artikla.' END,
        health_ok=$1,health_checked_at=now(),probe_requested_at=NULL,updated_at=now()
      WHERE provider_code='qandq'`,
      [healthy]
    );
    if (healthy) {
      await client.query(`UPDATE supplier_product_links SET window_observed_at=NULL,window_bad=NULL
        WHERE provider_code='qandq' AND window_bad`);
    }
  });
}

export async function rollMissedSlots(
  client: QueryClient,
  providers: readonly string[] = ALL_PROVIDERS
) {
  const missed = await client.query<{
    organization_id: string;
    provider_code: string;
    skipped: number;
  }>(
    `WITH due AS MATERIALIZED (
    SELECT l.id,l.organization_id,l.provider_code,(floor(extract(epoch FROM now()-l.next_regular_at)/864000)::integer+1) AS skipped
    FROM supplier_product_links l JOIN supplier_provider_checks p ON p.provider_code=l.provider_code
    WHERE l.provider_code=ANY($1::text[]) AND l.next_regular_at IS NOT NULL
    AND ((p.provider_code<>'qandq' AND l.next_regular_at<=now()-interval '60 seconds')
      OR (p.manual_pause_mode IS NOT NULL AND l.next_regular_at<=LEAST(now(),COALESCE(p.manual_pause_until,now())))
      OR (p.paused_until IS NOT NULL AND l.next_regular_at<=now())))
    ,updated AS (UPDATE supplier_product_links l SET next_regular_at=l.next_regular_at+due.skipped*interval '240 hours'
    FROM due WHERE l.id=due.id RETURNING due.organization_id,due.provider_code,due.skipped)
    SELECT organization_id,provider_code,sum(skipped)::integer AS skipped FROM updated GROUP BY organization_id,provider_code`,
    [providers]
  );
  for (const row of missed.rows)
    await recordSupplierStatistics(client, row.organization_id, row.provider_code, {
      skipped: row.skipped
    });
  const legacy = await client.query<{
    organization_id: string;
    provider_code: string;
    skipped: number;
  }>(
    `WITH due AS MATERIALIZED (
    SELECT l.id,l.organization_id,l.provider_code,p.cycle_seconds,(floor(extract(epoch FROM now()-l.next_check_at)/p.cycle_seconds)::integer+1) AS skipped
    FROM supplier_product_links l JOIN supplier_provider_checks p ON p.provider_code=l.provider_code
    WHERE l.provider_code=ANY($1::text[]) AND l.provider_code IN ('linkel','milano') AND l.checks_enabled AND NOT l.removed AND l.initial_requested_at IS NULL
      AND (l.provider_code='linkel' OR (l.last_error IS NULL AND l.missing_count=0)) AND p.manual_pause_mode IS NOT NULL
      AND l.next_check_at<=LEAST(now(),COALESCE(p.manual_pause_until,now())))
    ,updated AS (UPDATE supplier_product_links l SET next_check_at=l.next_check_at+due.skipped*make_interval(secs => due.cycle_seconds)
    FROM due WHERE l.id=due.id RETURNING due.organization_id,due.provider_code,due.skipped)
    SELECT organization_id,provider_code,sum(skipped)::integer AS skipped FROM updated GROUP BY organization_id,provider_code`,
    [providers]
  );
  for (const row of legacy.rows)
    await recordSupplierStatistics(client, row.organization_id, row.provider_code, {
      skipped: row.skipped
    });
}
// Keep the timer aligned with the same pause, capacity and pacing rules as claim.
async function nextSupplierDeadline(
  client: QueryClient,
  providers: readonly string[],
  capacity: boolean,
  organizationId: string | null = null
) {
  const { rows } = await client.query<{ due: Date | null }>(
    `
    WITH providers AS (SELECT * FROM supplier_provider_checks WHERE provider_code=ANY($1::text[])),
    links AS (
      SELECT p.provider_code, min(LEAST(
        CASE WHEN l.initial_requested_at IS NOT NULL AND p.manual_pause_mode IS DISTINCT FROM 'all'
          AND (p.provider_code<>'qandq' OR p.paused_until IS NULL) THEN now() END,
        CASE WHEN p.manual_pause_mode IS NULL AND (p.paused_until IS NULL OR p.interval_seconds IS NULL AND p.paused_until<=now()) THEN LEAST(
          CASE WHEN c.link_id IS NOT NULL OR l.manual_requested_at IS NOT NULL THEN now() END,
          l.confirmation_due_at, CASE WHEN p.provider_code='milano' THEN l.next_check_at
            WHEN l.next_regular_at IS NOT NULL THEN greatest(l.next_regular_at,l.first_problem_at+interval '24 hours') END) END
      )) AS due
      FROM providers p JOIN supplier_product_links l USING(provider_code)
      JOIN products product ON product.id=l.product_id AND product.deleted_at IS NULL
      LEFT JOIN order_supplier_checks c ON c.link_id=l.id AND c.generation=l.generation AND c.url=l.url AND c.checked_at IS NULL
      WHERE $2 AND ($3::uuid IS NULL OR l.organization_id=$3) AND l.checks_enabled AND NOT l.removed AND l.url IS NOT NULL
        AND NOT EXISTS (SELECT FROM supplier_check_leases lease WHERE lease.link_id=l.id)
      GROUP BY p.provider_code
    ), deadlines AS (
      SELECT CASE WHEN p.interval_seconds IS NULL OR p.provider_code='qandq' THEN greatest(p.next_request_at,links.due) ELSE links.due END AS due
        FROM links JOIN providers p USING(provider_code) WHERE links.due IS NOT NULL
      UNION ALL SELECT CASE WHEN p.provider_code='qandq' THEN greatest(h.due,p.next_request_at) ELSE h.due END
        FROM providers p CROSS JOIN LATERAL (SELECT CASE WHEN p.probe_requested_at IS NOT NULL THEN now()
          WHEN p.manual_pause_mode IS DISTINCT FROM 'all' THEN p.paused_until END AS due) h
        WHERE $2 AND h.due IS NOT NULL AND NOT EXISTS (SELECT FROM supplier_check_leases s WHERE s.provider_code=p.provider_code AND s.kind='health')
      UNION ALL SELECT min(manual_pause_until) FROM supplier_provider_checks WHERE $3::uuid IS NULL OR provider_code=ANY($1::text[])
      UNION ALL SELECT min(expires_at) FROM supplier_check_leases
    ) SELECT min(due) AS due FROM deadlines`,
    [providers, capacity, organizationId]
  );
  const due = rows[0]?.due;
  return due instanceof Date ? due.getTime() : Infinity;
}

export async function nextStiliusDeadline(pool: pg.Pool, org: string) {
  const version = capacityVersion();
  const { rows } = await pool.query<{ full: boolean; busy: boolean }>(
    "SELECT count(*)>=20 AS full, COALESCE(bool_or(provider_code='qandq'),false) AS busy FROM supplier_check_leases"
  );
  const state = rows[0]!;
  if (state.full) wakeStiliusOnCapacity(version);
  return nextSupplierDeadline(pool, ['qandq'], !state.full && !state.busy, org);
}

export function startNumberedSupplierChecks(
  database: Database,
  logger: Logger,
  adapters: Adapters
): () => void {
  let dispatching = false;
  let closed = false;
  let initialized = false;
  let lastMaintenance = 0;
  let timer: NodeJS.Timeout | undefined;
  let pending = false;
  let capacityLimited = false;
  let retryMs = 1000;
  let scheduledAt = Infinity;
  const schedule = (at: number) => {
    if (closed || (timer && at >= scheduledAt)) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(
      () => {
        timer = undefined;
        scheduledAt = Infinity;
        void dispatch();
      },
      Math.max(0, at - Date.now())
    );
  };
  const perform = async (lease: Lease, link?: QueueLink) => {
    const started = Date.now();
    const signal = AbortSignal.timeout(60_000);
    try {
      if (link) {
        let outcome: SupplierOutcome;
        try {
          outcome = await adapters.page(link.provider_code, link.url, signal);
        } catch {
          outcome = {
            status: 'error',
            accessFailed: true,
            message: 'Provera je prekinuta ili je istekao rok od 60 sekundi'
          };
        }
        if (NUMBERED_PROVIDERS.includes(link.provider_code as NumberedProvider))
          await finishLink(database, lease, link, outcome, Date.now() - started);
        else
          await finishLegacy(
            database,
            adapters,
            lease,
            link,
            outcome,
            signal,
            Date.now() - started
          );
      } else {
        let healthy = false;
        try {
          healthy = await healthProbe(database, adapters, logger, lease.provider_code, signal);
        } catch {
          /* treat as unhealthy */
        }
        await supplierTransaction(database.pool, async (client) => {
          const current = await client.query(
            'SELECT token FROM supplier_check_leases WHERE token=$1 AND expires_at>now()',
            [lease.token]
          );
          if (!current.rowCount) return;
          await client.query('DELETE FROM supplier_check_leases WHERE token=$1', [lease.token]);
          await recordSupplierStatistics(client, 'site', lease.provider_code, {
            outcome: healthy ? 'available' : 'error',
            duration: Date.now() - started
          });
          if (healthy)
            await client.query(
              `UPDATE supplier_provider_checks SET paused_until=NULL,pause_reason=NULL,
            health_ok=true,health_checked_at=now(),probe_requested_at=NULL,updated_at=now() WHERE provider_code=$1`,
              [lease.provider_code]
            );
          else {
            await client.query(
              `UPDATE supplier_provider_checks SET health_ok=false,health_checked_at=now(),
                probe_requested_at=NULL,updated_at=now() WHERE provider_code=$1`,
              [lease.provider_code]
            );
            await pauseForAccessFailures(client, lease.provider_code);
          }
        });
      }
    } catch (error) {
      logger.error({ err: error, provider: lease.provider_code }, 'Numbered supplier check failed');
    } finally {
      await supplierTransaction(database.pool, async (client) => {
        const released = await client.query<Lease>(
          `DELETE FROM supplier_check_leases WHERE token=$1 RETURNING *`,
          [lease.token]
        );
        if (released.rowCount && lease.link_id)
          await client.query(
            `UPDATE supplier_product_links SET updated_at=now()
          WHERE id=$1 AND generation=$2 AND NOT removed AND checks_enabled`,
            [lease.link_id, lease.generation]
          );
      }).catch((error) => logger.error({ err: error }, 'Supplier lease release failed'));
    }
  };
  const dispatch = async () => {
    if (closed) return;
    if (dispatching) {
      pending = true;
      return;
    }
    if (mediaProcessingActive()) {
      schedule(Date.now() + 1000);
      return;
    }
    pending = false;
    let next: number;
    dispatching = true;
    try {
      const claimed = await supplierTransaction(database.pool, async (client) => {
        if (!initialized) {
          await client.query(
            `UPDATE supplier_provider_checks SET cycle_epoch=to_timestamp((floor(extract(epoch FROM now())/360)+1)*360)
            WHERE provider_code=ANY($1::text[]) AND cycle_epoch IS NULL`,
            [NUMBERED_PROVIDERS]
          );
          await client.query(
            `UPDATE supplier_product_links l SET next_regular_at=supplier_regular_slot(p.cycle_epoch,p.phase_seconds,p.interval_seconds,l.queue_position,p.cycle_epoch)
            FROM supplier_provider_checks p WHERE l.provider_code=p.provider_code AND l.provider_code=ANY($1::text[])
              AND l.checks_enabled AND NOT l.removed AND l.next_regular_at IS NULL`,
            [NUMBERED_PROVIDERS]
          );
        }
        await expireSupplierLeases(client);
        await rollMissedSlots(client);
        await deferExpiredConfirmations(client);
        await client.query(`UPDATE supplier_provider_checks SET manual_pause_mode=NULL,manual_pause_until=NULL,manual_pause_reason=NULL,manual_pause_by=NULL,manual_pause_at=NULL
          WHERE manual_pause_until<=now()`);
        if (Date.now() - lastMaintenance > 3_600_000) {
          await client.query(
            `UPDATE supplier_product_links SET window_observed_at=NULL,window_bad=NULL WHERE window_observed_at<now()-interval '2 hours'`
          );
          await client.query(
            `DELETE FROM supplier_hourly_statistics WHERE hour_at<now()-interval '30 days'`
          );
          lastMaintenance = Date.now();
        }
        const used = await client.query<{ count: number }>(
          `SELECT count(*)::integer AS count FROM supplier_check_leases`
        );
        let remaining = 20 - (used.rows[0]?.count ?? 0);
        const tasks: { lease: Lease; link?: QueueLink }[] = [];
        const health = await client.query<{ provider_code: string }>(
          `SELECT provider_code FROM supplier_provider_checks p
          WHERE p.provider_code=ANY($1::text[]) AND (probe_requested_at IS NOT NULL OR (paused_until<=now() AND COALESCE(manual_pause_mode,'')<>'all'))
            AND NOT EXISTS (SELECT 1 FROM supplier_check_leases lease WHERE lease.provider_code=p.provider_code AND lease.kind='health') LIMIT $2`,
          [SERVER_PROVIDERS, Math.max(remaining, 0)]
        );
        for (const p of health.rows) {
          const lease = await client.query<Lease>(
            `INSERT INTO supplier_check_leases(provider_code,kind) VALUES ($1,'health') RETURNING *`,
            [p.provider_code]
          );
          tasks.push({ lease: lease.rows[0]! });
          remaining--;
        }
        if (remaining > 0) {
          const links = await client.query<QueueLink>(
            `WITH eligible AS (SELECT l.*,order_check.order_requested_at,row_number() OVER (PARTITION BY l.provider_code ORDER BY
              CASE WHEN order_check.order_requested_at IS NOT NULL THEN 0 WHEN l.initial_requested_at IS NOT NULL THEN 1 WHEN l.manual_requested_at IS NOT NULL THEN 2 WHEN l.confirmation_due_at<=now() THEN 3 ELSE 4 END,
              order_check.order_requested_at,
              LEAST(l.initial_requested_at,l.manual_requested_at,l.confirmation_due_at,COALESCE(l.next_regular_at,l.next_check_at)),l.id) AS provider_position,
              (l.provider_code='milano' AND l.next_check_at<=now()) AS legacy_due,
              CASE WHEN l.provider_code='milano' THEN l.next_check_at<=now() AND
                l.next_check_at=supplier_regular_slot(p.cycle_epoch,p.phase_seconds,p.regular_interval_seconds,
                  l.queue_position,l.next_check_at,p.cycle_seconds)
              ELSE l.next_regular_at<=now() AND (l.first_problem_at IS NULL OR l.first_problem_at<=now()-interval '24 hours')
              END AS stock_cycle_due
            FROM supplier_product_links l JOIN products product ON product.id=l.product_id
            JOIN supplier_provider_checks p ON p.provider_code=l.provider_code
            ${ORDER_CHECK_REQUEST}
            WHERE l.provider_code=ANY($1::text[]) AND l.checks_enabled AND NOT l.removed AND l.url IS NOT NULL AND product.deleted_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM supplier_check_leases lease WHERE lease.link_id=l.id)
              AND (l.initial_requested_at IS NOT NULL AND COALESCE(p.manual_pause_mode,'')<>'all'
                OR p.manual_pause_mode IS NULL AND (p.paused_until IS NULL OR (p.interval_seconds IS NULL AND p.paused_until<=now()))
                  AND (order_check.order_requested_at IS NOT NULL OR l.manual_requested_at IS NOT NULL OR l.confirmation_due_at<=now()
                    OR (l.provider_code=ANY($2::text[]) AND l.next_regular_at<=now() AND (l.first_problem_at IS NULL OR l.first_problem_at<=now()-interval '24 hours'))
                    OR (l.provider_code IN ('linkel','milano') AND l.next_check_at<=now())))
              AND (p.interval_seconds IS NOT NULL OR p.next_request_at<=now())
            ) SELECT l.* FROM eligible l WHERE l.provider_code=ANY($2::text[]) OR l.provider_position=1
            ORDER BY CASE WHEN l.order_requested_at IS NOT NULL THEN 0 WHEN l.initial_requested_at IS NOT NULL THEN 1 WHEN l.manual_requested_at IS NOT NULL THEN 2 WHEN l.confirmation_due_at<=now() THEN 3 ELSE 4 END,
              l.order_requested_at,
              LEAST(l.initial_requested_at,l.manual_requested_at,l.confirmation_due_at,COALESCE(l.next_regular_at,l.next_check_at)),l.id LIMIT $3`,
            [SERVER_PROVIDERS, NUMBERED_PROVIDERS, remaining]
          );
          const legacyClaimed = new Set<string>();
          for (const link of links.rows) {
            if (!NUMBERED_PROVIDERS.includes(link.provider_code as NumberedProvider)) {
              if (legacyClaimed.has(link.provider_code)) continue;
              legacyClaimed.add(link.provider_code);
              await client.query(
                `UPDATE supplier_provider_checks SET next_request_at=now()+interval '60 seconds' WHERE provider_code=$1`,
                [link.provider_code]
              );
            }
            const kind = link.initial_requested_at
              ? 'initial'
              : link.manual_requested_at || link.order_requested_at
                ? 'manual'
                : link.confirmation_due_at && link.confirmation_due_at <= new Date()
                  ? 'confirmation'
                  : 'regular';
            const lease = await client.query<Lease>(
              `INSERT INTO supplier_check_leases(provider_code,link_id,generation,kind) VALUES ($1,$2,$3,$4) RETURNING *`,
              [link.provider_code, link.id, link.generation, kind]
            );
            await client.query(
              `UPDATE supplier_product_links SET initial_requested_at=NULL,manual_requested_at=NULL,
              next_regular_at=CASE WHEN next_regular_at<=now() THEN next_regular_at+interval '240 hours' ELSE next_regular_at END,
              confirmation_due_at=CASE WHEN confirmation_due_at<=now() THEN NULL ELSE confirmation_due_at END WHERE id=$1`,
              [link.id]
            );
            tasks.push({ lease: lease.rows[0]!, link });
          }
        }
        const limited = (used.rows[0]?.count ?? 0) + tasks.length >= 20;
        const deadline = Math.min(
          lastMaintenance + 3_600_000,
          await nextSupplierDeadline(client, SERVER_PROVIDERS, !limited)
        );
        await client.query(
          `UPDATE supplier_provider_checks SET dispatcher_seen_at=now(),dispatcher_expected_at=$2 WHERE provider_code=ANY($1::text[])`,
          [SERVER_NUMBERED_PROVIDERS, new Date(deadline)]
        );
        return { tasks, deadline, limited };
      });
      initialized = true;
      retryMs = 1000;
      capacityLimited = claimed.limited;
      for (const task of claimed.tasks) void perform(task.lease, task.link);
      next = pending ? Date.now() + 75 : Math.max(Date.now() + 75, claimed.deadline);
      if (!hasSupplierListener()) next = Math.min(next, Date.now() + 30_000);
    } catch (error) {
      logger.error({ err: error }, 'Supplier dispatcher failed');
      next = Date.now() + retryMs;
      retryMs = Math.min(30_000, retryMs * 2);
    } finally {
      dispatching = false;
    }
    schedule(next);
  };
  const stopWake = onSupplierWake((provider, released) => {
    if (provider.startsWith('leased:')) {
      schedule(Number(provider.split(':')[2]));
      return;
    }
    if (
      provider !== '*' &&
      !provider.startsWith('control:') &&
      !(released && capacityLimited) &&
      !SERVER_PROVIDERS.some((code) => code === provider)
    )
      return;
    if (dispatching) pending = true;
    else schedule(Date.now() + 75);
  });
  void dispatch();
  return () => {
    closed = true;
    stopWake();
    clearTimeout(timer);
  };
}
