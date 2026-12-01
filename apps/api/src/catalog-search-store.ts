import { DatabaseError, type Pool, type PoolClient } from 'pg';
import { recordSearchTiming } from './catalog-search-metrics.js';
import type { Logger } from '@daja/observability';
import type { Entry, SearchRow } from './catalog-search.js';

type Reader = Pick<PoolClient, 'query'>;
export interface IndexState {
  revision: string;
  settings_revision: string;
  ready: boolean;
  next_due: number | null;
  pending: boolean;
}
export async function searchIndexState(db: Reader, org: string) {
  const result = await db.query<IndexState>(
    `SELECT s.revision, s.settings_revision, s.ready, extract(epoch from job.due_at)::float8*1000 AS next_due,
      coalesce(job.due_at <= now(), false) AS pending FROM catalog_search_state s
      LEFT JOIN LATERAL (SELECT min(due_at) AS due_at FROM catalog_search_work
        WHERE organization_id=s.organization_id AND due_at IS NOT NULL) job ON true
      WHERE s.organization_id=$1`,
    [org]
  );
  return result.rows[0];
}

// The read-through overlay and the background writer use the same source and visibility rules.
export async function searchSourceRows(db: Reader, org: string, ids: string[]) {
  if (!ids.length) return [];
  const result = await db.query<SearchRow>(
    `
    SELECT p.id, v.id AS variant_id, p.slug, p.name, v.name AS variant_name, p.description,
      p.features, v.sku, v.mpn, v.gender, v.attributes, b.name AS brand, c.name AS category,
      d.slug AS department, p.created_by_user_id AS owner_id, (p.active AND p.published) AS visible,
      coalesce(sale.amount_minor,v.current_price_amount) AS price,
      coalesce(stock.quantity,0)>0 AS in_stock, boundary.at::text AS next_boundary
    FROM products p JOIN product_variants v ON v.organization_id=p.organization_id AND v.product_id=p.id
    JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id AND d.deleted_at IS NULL
    LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id AND b.deleted_at IS NULL
    LEFT JOIN categories c ON c.id=p.primary_category_id AND c.organization_id=p.organization_id AND c.deleted_at IS NULL
    LEFT JOIN LATERAL (SELECT sum(quantity) AS quantity FROM inventory_balances
      WHERE organization_id=p.organization_id AND variant_id=v.id) stock ON true
    LEFT JOIN LATERAL (SELECT amount_minor FROM variant_prices WHERE organization_id=p.organization_id
      AND variant_id=v.id AND price_type='sale' AND cancelled_at IS NULL AND valid_from<=now()
      AND (valid_until IS NULL OR valid_until>now()) ORDER BY valid_from DESC,created_at DESC LIMIT 1) sale ON true
    LEFT JOIN LATERAL (SELECT min(t.at) AS at FROM variant_prices vp
      CROSS JOIN LATERAL (VALUES(vp.valid_from),(vp.valid_until)) t(at)
      WHERE vp.organization_id=p.organization_id AND vp.variant_id=v.id AND vp.price_type='sale'
      AND vp.cancelled_at IS NULL AND t.at>now()) boundary ON true
    WHERE p.organization_id=$1 AND p.id=ANY($2::uuid[]) AND p.deleted_at IS NULL AND v.deleted_at IS NULL
      AND d.slug IN ('satovi','baterije','daljinski','naocare')
      AND ((p.active AND p.published AND v.active AND v.published) OR
        (NOT (p.active AND p.published) AND d.slug='satovi'))`,
    [org, ids]
  );
  return result.rows;
}

export async function readSearchChanges(
  db: Reader,
  org: string,
  previous?: string,
  staff?: { contributorId?: string | undefined }
) {
  const result = await db.query<{ product_id: string; document: Entry | null; pending: boolean }>(
    `SELECT w.product_id,d.document,coalesce(w.due_at<=now(),false) AS pending
     FROM catalog_search_work w LEFT JOIN catalog_search_documents d ON d.organization_id=w.organization_id
       AND d.product_id=w.product_id AND (w.due_at IS NULL OR w.due_at>now())
       AND ((d.document->'row'->>'visible')::boolean OR
         ($3::boolean AND ($4::text IS NULL OR d.document->'row'->>'owner_id'=$4)))
     WHERE w.organization_id=$1 AND ($2::bigint IS NULL OR w.revision>$2 OR w.due_at<=now())`,
    [org, previous ?? null, Boolean(staff), staff?.contributorId ?? null]
  );
  return result.rows;
}

async function indexBatch(pool: Pool, prepare: (row: SearchRow) => Entry) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const first = await client.query<{ organization_id: string }>(
      'SELECT organization_id FROM catalog_search_work WHERE due_at<=now() ORDER BY due_at LIMIT 1'
    );
    const org = first.rows[0]?.organization_id;
    if (!org) {
      await client.query('COMMIT');
      return null;
    }
    // Serialize batch revisions per tenant, including the initial switch to ready.
    await client.query(
      'INSERT INTO catalog_search_state(organization_id) VALUES($1) ON CONFLICT DO NOTHING',
      [org]
    );
    const state = await client.query<{ revision: string }>(
      'SELECT revision FROM catalog_search_state WHERE organization_id=$1 FOR UPDATE SKIP LOCKED',
      [org]
    );
    if (!state.rowCount) {
      await client.query('COMMIT');
      return null;
    }
    const startedJobs = performance.now();
    const jobs = await client.query<{ product_id: string; queue_ms: number }>(
      `SELECT product_id, extract(epoch FROM statement_timestamp()-due_at)::float8 * 1000 AS queue_ms FROM catalog_search_work
       WHERE organization_id=$1 AND due_at<=now() ORDER BY due_at,product_id LIMIT 100 FOR UPDATE SKIP LOCKED`,
      [org]
    );
    const ids = jobs.rows.map((row) => row.product_id);
    const docs = (await searchSourceRows(client, org, ids)).map(prepare);
    await client.query(
      'DELETE FROM catalog_search_documents WHERE organization_id=$1 AND product_id=ANY($2::uuid[])',
      [org, ids]
    );
    if (docs.length)
      await client.query(
        `INSERT INTO catalog_search_documents
      (organization_id,product_id,variant_id,document,search_text,sku,mpn,model)
      SELECT $1,(e->'row'->>'id')::uuid,(e->'row'->>'variant_id')::uuid,e,
        concat_ws(' ', e->>'name',e->>'brand',e->>'category',e->>'features',e->>'specs',e->>'description',
          (SELECT string_agg(value,' ') FROM jsonb_array_elements_text(e->'codes'))),
        regexp_replace(lower(coalesce(e->'row'->>'sku','')),'[^a-z0-9]','','g'),
        regexp_replace(lower(coalesce(e->'row'->>'mpn','')),'[^a-z0-9]','','g'),
        regexp_replace(lower(e->'row'->>'name'),'[^a-z0-9]','','g')
      FROM jsonb_array_elements($2::jsonb) AS item(e)
      ON CONFLICT (organization_id, variant_id) DO UPDATE SET product_id=excluded.product_id,document=excluded.document,
        search_text=excluded.search_text,sku=excluded.sku,mpn=excluded.mpn,model=excluded.model`,
        [org, JSON.stringify(docs)]
      );
    await client.query(
      `UPDATE catalog_search_work w SET revision=$3::bigint+1,
      due_at=(SELECT min((document->'row'->>'next_boundary')::timestamptz) FROM catalog_search_documents d
        WHERE d.organization_id=w.organization_id AND d.product_id=w.product_id)
      WHERE w.organization_id=$1 AND w.product_id=ANY($2::uuid[])`,
      [org, ids, state.rows[0]!.revision]
    );
    await client.query(
      `UPDATE catalog_search_state SET revision=revision+1,
      ready=ready OR NOT EXISTS(SELECT 1 FROM catalog_search_work WHERE organization_id=$1 AND due_at<=now())
      WHERE organization_id=$1`,
      [org]
    );
    await client.query('COMMIT');
    const writeMs = performance.now() - startedJobs;
    for (const job of jobs.rows) recordSearchTiming('indexFreshness', job.queue_ms + writeMs);
    const lagSeconds = jobs.rows.length ? (jobs.rows[0]!.queue_ms + writeMs) / 1000 : 0;
    return { org, count: ids.length, lagSeconds };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function startSearchIndexer(
  pool: Pool,
  prepare: (row: SearchRow) => Entry,
  warm: (pool: Pool, org: string) => Promise<void>,
  logger: Logger
) {
  let stopped = false;
  let warmOnStartup = true;
  let lastLagReport = 0;
  let retryDelayMs = 2000;
  let timer: ReturnType<typeof setTimeout>;
  async function run() {
    let delay = 750;
    try {
      const batch = await indexBatch(pool, prepare);
      if (batch && batch.count >= 100) delay = 10;
      if (batch && batch.lagSeconds > 5 && Date.now() - lastLagReport >= 60_000) {
        logger.info(
          { indexLagSeconds: batch.lagSeconds, batchSize: batch.count },
          'Catalog search indexing delay'
        );
        lastLagReport = Date.now();
      }
      if (batch && batch.count < 100) await warm(pool, batch.org);
      if (warmOnStartup) {
        const ready = await pool.query<{ organization_id: string }>(
          'SELECT organization_id FROM catalog_search_state WHERE ready'
        );
        for (const row of ready.rows) await warm(pool, row.organization_id);
        warmOnStartup = false;
      }
      retryDelayMs = 2000;
    } catch (error) {
      delay = retryDelayMs;
      retryDelayMs = Math.min(retryDelayMs * 2, 60_000);
      logger.warn(
        {
          err: error,
          retryDelayMs: delay,
          ...(error instanceof DatabaseError && { table: error.table, column: error.column })
        },
        'Search index batch deferred'
      );
    } finally {
      if (!stopped) {
        timer = setTimeout(() => void run(), delay);
        timer.unref();
      }
    }
  }
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
