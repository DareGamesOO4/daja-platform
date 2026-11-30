import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '@daja/config';
import {
  AuditRepository,
  CatalogRepository,
  createDatabase,
  type Database,
  InventoryRepository,
  MediaRepository,
  OutboxRepository,
  R2MediaStorageAdapter,
  TransactionManager
} from '@daja/database';
import type { Logger } from '@daja/observability';
import { AppError } from '@daja/security';
import type { SystemRequestContext } from '@daja/shared';
import { enqueueCatalogDelivery } from './catalog-delivery.service.js';
import { ensurePrimaryMediaThumbnail, importRemoteImage } from './remote-media.service.js';
import { apiUnderLoad } from './runtime/abuse-protection.js';
import { saveAdditionalLink } from './supplier-links.js';

// One reviewed batch seeded by migration 152. Ordinary admin imports are never claimed.
const workflow = 'milano-eyewear-20261130';
const org = '00000000-0000-4000-8000-000000000101';

interface Eyewear {
  brand: string;
  model: string;
  code: string;
  description: string;
  gender: string;
  price: number;
  supplier: string;
  gallery: string[];
  specs: Record<string, string>;
}
interface WorkRow {
  id: string;
  import_job_id: string;
  normalized_payload: Eyewear;
  attempts: number;
}
type Client = pg.PoolClient;
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const productSlug = (r: Eyewear) => slug(r.brand + ' ' + r.model);
const externalId = (r: Eyewear) => 'milano:' + r.code;
function mediaRequestId(row: WorkRow, index: number) {
  const h = createHash('sha256')
    .update(workflow + ':' + row.id + ':' + index)
    .digest('hex');
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    '5' + h.slice(13, 16),
    'a' + h.slice(17, 20),
    h.slice(20, 32)
  ].join('-');
}

async function findDuplicate(client: Client, r: Eyewear) {
  const brand = r.brand.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const oldBrand =
    brand === 'christianlafayette'
      ? 'cristanlafajet'
      : brand === 'thomrichard'
        ? 'tomrichard'
        : brand;
  const result = await client.query<{ id: string }>(
    `SELECT p.id FROM products p
     LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id
     LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id
     LEFT JOIN product_variants v ON v.product_id=p.id AND v.organization_id=p.organization_id AND v.deleted_at IS NULL
     LEFT JOIN supplier_product_links l ON l.product_id=p.id AND l.organization_id=p.organization_id AND l.provider_code='milano'
     WHERE p.organization_id=$1 AND p.deleted_at IS NULL AND (
       p.external_id=$2 OR p.slug=$3 OR rtrim(l.url,'/')=rtrim($4,'/') OR
       v.attributes->>'milano_sifra'=$5 OR v.attributes->>'milano-sifra'=$5 OR v.sku=$5 OR
       (d.slug='naocare' AND regexp_replace(lower(b.name),'[^a-z0-9]','','g') IN ($6,$7)
        AND EXISTS (
          SELECT 1 FROM unnest(ARRAY[p.name,p.slug,v.name,v.mpn,v.sku]) AS names(n)
          WHERE regexp_replace(regexp_replace(
            regexp_replace(lower(translate(n,'Сс','Cc')),'[^a-z0-9]','','g'),
            '^.*(' || $6 || '|' || $7 || ')',''), $9,'')=$8
        ))) LIMIT 1`,
    [
      org,
      externalId(r),
      productSlug(r),
      r.supplier,
      r.code,
      brand,
      oldBrand,
      r.model
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .replace(brand === 'greywolf' ? /^gw(?=\d)/ : /^$/, ''),
      brand === 'greywolf' ? '^gw(?=[0-9])' : '^$'
    ]
  );
  return result.rows[0]?.id;
}

async function discardUnusedGallery(client: Client, row: WorkRow, config: AppConfig) {
  const ids = row.normalized_payload.gallery.map((_, index) => mediaRequestId(row, index));
  const orphaned = await client.query<{ id: string }>(
    `SELECT id FROM media_assets WHERE organization_id=$1 AND metadata->>'clientRequestId'=ANY($2::text[])
     AND deleted_at IS NULL ORDER BY id`,
    [org, ids]
  );
  for (const asset of orphaned.rows) {
    await new MediaRepository(client).discardUnreferenced(
      { organizationId: org },
      asset.id,
      new R2MediaStorageAdapter(config)
    );
  }
}

async function markSkipped(client: Client, row: WorkRow, existing: string, config: AppConfig) {
  await discardUnusedGallery(client, row, config);
  await client.query(
    `UPDATE import_rows SET status='skipped', warnings='["Artikal već postoji"]', errors='[]',
     target_product_id=$2 WHERE id=$1 AND organization_id=$3 AND status='pending'`,
    [row.id, existing, org]
  );
}

async function publish(client: Client, row: WorkRow, mediaIds: string[], config: AppConfig) {
  const r = row.normalized_payload;
  const ctx: SystemRequestContext = {
    organizationId: org,
    userId: null,
    roles: [],
    permissions: [],
    requestId: row.id,
    correlationId: row.import_job_id
  };
  // Match supplier writers' lock order. Recheck under the catalog write lock after copying images.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('supplier-state'))");
  await client.query('LOCK TABLE products IN SHARE ROW EXCLUSIVE MODE');
  const current = await client.query(
    "SELECT 1 FROM import_rows WHERE organization_id=$1 AND id=$2 AND status='pending' FOR UPDATE",
    [org, row.id]
  );
  if (!current.rowCount) return;
  const duplicate = await findDuplicate(client, r);
  if (duplicate) return markSkipped(client, row, duplicate, config);
  const {
    rows: [place]
  } = await client.query<{ department: string; location: string }>(
    `SELECT d.id AS department,l.id AS location FROM departments d JOIN locations l ON l.organization_id=d.organization_id
     WHERE d.organization_id=$1 AND d.slug='naocare' AND d.active AND d.deleted_at IS NULL
       AND l.code='C31' AND l.active AND l.deleted_at IS NULL FOR SHARE OF d,l`,
    [org]
  );
  if (!place) throw new Error('Nedostaje aktivno odeljenje naočara ili lokal C31');
  const brands = await client.query<{ id: string; active: boolean }>(
    `SELECT id,active FROM brands WHERE organization_id=$1 AND department_id=$2
     AND lower(name)=lower($3) AND deleted_at IS NULL FOR SHARE`,
    [org, place.department, r.brand]
  );
  if (brands.rows.length > 1 || brands.rows[0]?.active === false)
    throw new Error('Proveriti postojeći brend u odeljenju naočara');
  const brand =
    brands.rows[0] ??
    (
      await client.query<{ id: string }>(
        `INSERT INTO brands(organization_id,department_id,name,slug)
         SELECT $1,$2,$3,CASE WHEN EXISTS(SELECT 1 FROM brands WHERE organization_id=$1 AND slug=$4 AND deleted_at IS NULL)
           THEN 'naocare-' || $4 ELSE $4 END RETURNING id`,
        [org, place.department, r.brand, slug(r.brand)]
      )
    ).rows[0]!;
  const ready = await client.query(
    "SELECT id FROM media_assets WHERE organization_id=$1 AND id=ANY($2::uuid[]) AND status='ready' AND deleted_at IS NULL ORDER BY id FOR SHARE",
    [org, mediaIds]
  );
  if (ready.rowCount !== mediaIds.length || !mediaIds.length)
    throw new Error('Galerija još nije spremna');
  const catalog = new CatalogRepository(client);
  const product = await catalog.createProduct(ctx, {
    name: r.model,
    slug: productSlug(r),
    description: r.description,
    departmentId: place.department,
    brandId: brand.id,
    published: true,
    externalId: externalId(r)
  });
  const variant = await catalog.createVariant(ctx, product.id, {
    name: r.model,
    gender: r.gender,
    attributes: r.specs,
    currency: 'RSD',
    currentPriceAmount: r.price,
    published: true
  });
  await client.query(
    `INSERT INTO product_media(organization_id,product_id,media_asset_id,role,position,is_primary)
     SELECT $1,$2,id,'gallery',n-1,n=1 FROM unnest($3::uuid[]) WITH ORDINALITY AS photo(id,n)`,
    [org, product.id, mediaIds]
  );
  await saveAdditionalLink(client, org, product.id, 'milano', r.supplier);
  const balance = await new InventoryRepository(client).adjust(ctx, {
    variantId: variant.id,
    locationId: place.location,
    quantityDelta: 1,
    sourceType: 'xlsx_import',
    sourceId: row.id
  });
  const audit = new AuditRepository(client);
  await audit.append({
    ctx,
    aggregateType: 'product',
    aggregateId: product.id,
    operation: 'create',
    afterPayload: product,
    reason: workflow
  });
  await audit.append({
    ctx,
    aggregateType: 'variant',
    aggregateId: variant.id,
    operation: 'create',
    afterPayload: variant,
    reason: workflow
  });
  await audit.append({
    ctx,
    aggregateType: 'inventory_balance',
    aggregateId: variant.id,
    operation: 'adjust',
    afterPayload: balance,
    reason: workflow
  });
  await new OutboxRepository(client).append({
    ctx,
    eventType: 'InventoryAdjusted',
    aggregateType: 'variant',
    aggregateId: variant.id,
    payload: balance
  });
  await enqueueCatalogDelivery(client, ctx, product.id, [product.slug]);
  await client.query(
    `UPDATE import_rows SET status='imported',target_product_id=$2,target_variant_id=$3,errors='[]',warnings='[]'
     WHERE organization_id=$4 AND id=$1`,
    [row.id, product.id, variant.id, org]
  );
}

async function processRow(
  client: Client,
  row: WorkRow,
  config: AppConfig,
  database: Database,
  tx: TransactionManager
) {
  const r = row.normalized_payload;
  const existing = await findDuplicate(client, r);
  if (existing) {
    await tx.run((c) => markSkipped(c, row, existing, config));
    return;
  }
  const gallery: string[] = [];
  for (const [index, sourceUrl] of r.gallery.entries()) {
    if (!sourceUrl.startsWith('https://milanogroup.eu/wp-content/uploads/'))
      throw new Error('Unexpected workbook image source');
    const photo = await importRemoteImage({
      config,
      database,
      organizationId: org,
      sourceUrl,
      productSlug: productSlug(r),
      imageIndex: index + 1,
      clientRequestId: mediaRequestId(row, index)
    });
    gallery.push(photo.mediaId);
  }
  if (!gallery[0]) throw new Error('Prazna galerija');
  await ensurePrimaryMediaThumbnail({ config, database, organizationId: org, mediaId: gallery[0] });
  await tx.run((c) => publish(c, row, gallery, config));
}

export function startMilanoWorkbookImport(config: AppConfig, database: Database, logger: Logger) {
  if (config.PUBLIC_ORGANIZATION_ID !== org) return async () => {};
  const tx = new TransactionManager(database.pool, logger);
  // Session-level ownership without holding an open transaction or a web pool slot during HTTP/R2 I/O.
  const coordinator = createDatabase({ ...config, DB_POOL_MAX: 1 }, logger);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let active: Promise<void> | undefined;
  let nextStatusLog = 0;

  async function tick(): Promise<number | null> {
    if (apiUnderLoad()) return 5000;
    const client = await coordinator.pool.connect();
    let locked = false;
    let discard = false;
    try {
      locked = (
        await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
          [workflow]
        )
      ).rows[0]!.locked;
      if (!locked) return 15000;
      if (Date.now() >= nextStatusLog) {
        const state = await client.query(
          `SELECT r.status, count(*)::int AS count
           FROM import_rows r JOIN import_jobs j ON r.import_job_id=j.id AND j.organization_id=r.organization_id
           WHERE j.organization_id=$1 AND j.checkpoint->>'workflow'=$2 GROUP BY r.status`,
          [org, workflow]
        );
        logger.info({ rows: state.rows }, 'Milano workbook progress');
        nextStatusLog = Date.now() + 60000;
      }
      const row = (
        await client.query<WorkRow>(
          `SELECT r.id,r.import_job_id,r.normalized_payload,jsonb_array_length(r.warnings) AS attempts
         FROM import_rows r JOIN import_jobs j ON j.id=r.import_job_id AND j.organization_id=r.organization_id
         WHERE j.organization_id=$1 AND j.checkpoint->>'workflow'=$2 AND j.status='executing' AND r.status='pending'
         AND COALESCE((r.warnings->-1->>'retryAt')::timestamptz,'-infinity') <= now()
         ORDER BY jsonb_array_length(r.warnings),r.row_number,j.source_name LIMIT 1`,
          [org, workflow]
        )
      ).rows[0];
      if (!row) {
        await client.query(
          `UPDATE import_jobs j SET status=CASE WHEN n.failed>0 THEN 'failed' ELSE 'completed' END,
           summary=j.summary || jsonb_build_object('importedRows',n.imported,'skippedRows',n.skipped,'invalidRows',n.failed),updated_at=now()
           FROM (SELECT r.import_job_id,count(*) FILTER (WHERE r.status='imported') imported,
             count(*) FILTER (WHERE r.status='skipped') skipped,count(*) FILTER (WHERE r.status='invalid') failed
             FROM import_rows r JOIN import_jobs j2 ON j2.id=r.import_job_id AND j2.organization_id=r.organization_id
             WHERE j2.organization_id=$1 AND j2.checkpoint->>'workflow'=$2 AND j2.status='executing'
             GROUP BY r.import_job_id HAVING count(*) FILTER (WHERE r.status='pending')=0) n
           WHERE j.organization_id=$1 AND j.id=n.import_job_id`,
          [org, workflow]
        );
        const waiting = await client.query(
          "SELECT 1 FROM import_jobs WHERE organization_id=$1 AND checkpoint->>'workflow'=$2 AND status='executing' LIMIT 1",
          [org, workflow]
        );
        return waiting.rowCount ? 30000 : null;
      }
      try {
        await processRow(client, row, config, database, tx);
      } catch (error) {
        if (
          error instanceof AppError &&
          (error.code === 'IMAGE_PROCESSING_BUSY' || error.code === 'IMAGE_IMPORT_IN_PROGRESS')
        ) {
          logger.warn(
            { importJob: row.import_job_id, rowId: row.id, code: error.code },
            'Milano gallery waiting for media capacity'
          );
          return 5000;
        }
        const attempts = row.attempts + 1;
        const retryAt = new Date(
          Date.now() + Math.min(3600, 30 * 2 ** attempts) * 1000
        ).toISOString();
        const message = 'Uvoz artikla ili galerije nije završen';
        await tx.run(async (writer) => {
          if (attempts >= 10) await discardUnusedGallery(writer, row, config);
          await writer.query(
            `UPDATE import_rows SET warnings=warnings || jsonb_build_array(jsonb_build_object('attempt',$2::int,'retryAt',$3::text)),
           status=CASE WHEN $2::int>=10 THEN 'invalid' ELSE 'pending' END,
           errors=CASE WHEN $2::int>=10 THEN jsonb_build_array($4::text) ELSE errors END
           WHERE id=$1 AND organization_id=$5 AND status='pending'`,
            [row.id, attempts, retryAt, message, org]
          );
        });
        const errorCode =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
        logger.warn(
          { err: error, errorCode, importJob: row.import_job_id, rowId: row.id, attempts },
          message
        );
      }
      return 500;
    } finally {
      if (locked)
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [workflow]).catch(() => {
          discard = true;
        });
      client.release(discard);
    }
  }
  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      active = tick()
        .then((next) => {
          if (next !== null) schedule(next);
        })
        .catch((error: unknown) => {
          logger.warn({ err: error }, 'Milano Excel import will resume');
          schedule(30000);
        });
    }, delay);
    timer.unref();
  }
  schedule(8000);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
    await coordinator.close();
  };
}
