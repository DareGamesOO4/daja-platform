import { randomUUID } from 'node:crypto';
import {
  catalogListingListeners,
  invalidatePublicCatalogCache,
  productCacheEpoch,
  productCacheKey
} from './public-catalog-cache.js';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Redis } from 'ioredis';
import type pg from 'pg';
import { OutboxRepository, TransactionManager, type Database } from '@daja/database';
import type { AppConfig } from '@daja/config';
import type { Logger } from '@daja/observability';
import type { RequestContext, SystemRequestContext } from '@daja/shared';
import { CONFIG, DATABASE, LOGGER } from './tokens.js';
import { OperationalSyncProjector } from './operational-sync-projector.js';
import { invalidateCatalogSearch } from './catalog-search.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { apiUnderLoad } from './runtime/abuse-protection.js';

// The audit context accepts labels, while sync trace columns require UUIDs.
// A delivery's own ID stays stable across retries and across its variants.
const syncUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Redis also reports common failures as plain Errors without a code. Only
// expose known categories; provider messages can contain command arguments.
function redisFailureReason(error: unknown) {
  if (!(error instanceof Error)) return undefined;
  if (error.message === 'Command timed out') return 'command_timeout';
  if (error.message === 'Connection is closed.') return 'connection_closed';
  if (error.message === "Stream isn't writeable and enableOfflineQueue options is false")
    return 'connection_not_ready';
  return /^(OOM|READONLY|NOAUTH|NOPERM|WRONGTYPE|EXECABORT|LOADING)\b/.exec(error.message)?.[1];
}

export async function enqueueCatalogDelivery(
  client: pg.PoolClient,
  ctx: RequestContext | SystemRequestContext,
  productId: string,
  slugs: string[],
  cacheKeys: string[] = []
) {
  await client.query(
    `INSERT INTO catalog_deliveries (organization_id, product_id, context, slugs, cache_keys) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb)`,
    [
      ctx.organizationId,
      productId,
      JSON.stringify(ctx),
      JSON.stringify([...new Set(slugs)]),
      JSON.stringify(cacheKeys)
    ]
  );
}

@Injectable()
export class CatalogDeliveryService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private readonly cache: Redis;
  private connecting: Promise<void> | undefined;
  private nextCatalogCompactionAt = Date.now() + 60 * 60_000;

  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(CONFIG) config: AppConfig,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway
  ) {
    this.cache = new Redis(config.REDIS_URL, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 1500,
      connectTimeout: 1500,
      retryStrategy: () => null
    });
    this.cache.on('error', () => {});
  }

  onModuleInit() {
    this.schedule();
  }
  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.cache.disconnect();
  }
  private schedule() {
    if (!this.stopped) {
      this.timer = setTimeout(() => {
        void this.tick();
      }, 500);
      this.timer.unref();
    }
  }
  private connectCache() {
    if (this.cache.status === 'wait' || this.cache.status === 'end') {
      this.connecting ??= this.cache.connect().finally(() => {
        this.connecting = undefined;
      });
    }
    return this.connecting;
  }

  async readPublicProductCache(
    key: string,
    epoch: string
  ): Promise<[string | null, string | null] | null> {
    if (this.cache.status !== 'ready') {
      void this.connectCache()?.catch(() => {});
      return null;
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 150);
      void this.cache.mget(key, epoch).then(
        (values) => {
          clearTimeout(timer);
          resolve([values[0] ?? null, values[1] ?? null]);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        }
      );
    });
  }

  rememberPublicProductCache(
    key: string,
    epoch: string,
    revision: string | null,
    ttl: number,
    value: string
  ) {
    if (this.cache.status !== 'ready') return;
    void this.cache
      .eval(
        "if (redis.call('GET', KEYS[2]) or '') == ARGV[1] and redis.call('EXISTS', KEYS[1]) == 0 then return redis.call('PSETEX', KEYS[1], ARGV[2], ARGV[3]) end",
        2,
        key,
        epoch,
        revision ?? '',
        ttl,
        value
      )
      .catch(() => {});
  }

  async invalidateKeys(keys: string[], onStep?: (step: string) => void) {
    onStep?.('local_cache_invalidate');
    const products = keys.flatMap((key) => {
      const match = /^catalog:slug:public-v4:([^:]+):(.+)$/.exec(key);
      return match?.[1] && match[2] ? [{ org: match[1], slug: match[2] }] : [];
    });
    const organizations = new Set(products.map((product) => product.org));
    for (const { org, slug } of products)
      invalidatePublicCatalogCache(
        org,
        catalogListingListeners.has(org) ? 'preserve' : undefined,
        slug
      );
    onStep?.('redis_connect');
    const connecting = this.connectCache();
    if (connecting) await connecting;
    if (!products.length) {
      onStep?.('redis_delete_keys');
      await this.cache.del(...keys);
      return;
    }
    onStep?.('redis_transaction');
    const transaction = this.cache.multi();
    for (const org of organizations)
      transaction.set(productCacheEpoch(org), randomUUID(), 'EX', 600);
    transaction.del(
      ...keys,
      ...products.map((product) => productCacheKey(product.org, product.slug))
    );
    const results = await transaction.exec();
    if (!results) throw new Error('Public cache invalidation failed');
    for (const [index, [error]] of results.entries()) {
      if (error) {
        onStep?.(index < organizations.size ? 'redis_set_epoch' : 'redis_delete_keys');
        throw error;
      }
    }
  }
  async refreshProductReviews(organizationId: string, productId: string) {
    // Review writes have already succeeded. Cache failure must not make the
    // customer retry and submit a duplicate; public entries also expire.
    try {
      const result = await this.database.pool.query<{ slug: string }>(
        `UPDATE products SET updated_at=now()
         WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING slug`,
        [organizationId, productId]
      );
      const slug = result.rows[0]?.slug;
      if (!slug) return;
      try {
        await this.invalidateKeys([
          ...['slug', 'slug:public-v2', 'slug:public-v3', 'slug:public-v4'].map(
            (key) => `catalog:${key}:${organizationId}:${slug}`
          ),
          `catalog:sitemap:v8:${organizationId}`,
          `catalog:sitemap:v9:${organizationId}`,
          `catalog:sitemap:v10:${organizationId}`,
          `catalog:sitemap:v11:${organizationId}`
        ]);
      } catch (error) {
        this.logger.warn(
          { err: error, productId },
          'Review cache refresh deferred to cache expiry'
        );
      }
      this.realtime.publish({
        organizationId,
        event: 'product.updated',
        payload: { productId, slug }
      });
    } catch (error) {
      this.logger.warn(
        { err: error, productId },
        'Review saved; product refresh deferred to cache expiry'
      );
    }
  }
  private async tick() {
    try {
      if (apiUnderLoad()) return;
      if (Date.now() >= this.nextCatalogCompactionAt) {
        this.nextCatalogCompactionAt = Date.now() + 60 * 60_000;
        try {
          // Keep the newest committed notification for each product/owner
          // scope. Older entries are replaceable because readers fetch the
          // current product, never the historical contents of an entry.
          await this.database.pool.query(
            `WITH fence AS MATERIALIZED (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xid),
             obsolete AS (
               SELECT earlier.organization_id, earlier.change_xid, earlier.product_id
               FROM admin_catalog_changes earlier CROSS JOIN fence
               WHERE EXISTS (
                 SELECT 1 FROM admin_catalog_changes newer
                 WHERE newer.organization_id=earlier.organization_id AND newer.product_id=earlier.product_id
                   AND newer.change_xid>earlier.change_xid AND newer.change_xid<fence.xid
                   AND newer.owner_id IS NOT DISTINCT FROM earlier.owner_id
                   AND newer.previous_owner_id IS NOT DISTINCT FROM earlier.previous_owner_id
               )
               LIMIT 2000
             )
             DELETE FROM admin_catalog_changes c USING obsolete o
             WHERE (c.organization_id, c.change_xid, c.product_id)=(o.organization_id, o.change_xid, o.product_id)`
          );
        } catch (error) {
          this.logger.warn({ err: error }, 'Admin catalog change compaction deferred');
        }
      }
      const delivered = await new TransactionManager(this.database.pool, this.logger).run(
        async (client) => {
          await client.query(`SET LOCAL statement_timeout = '10s'`);
          const row = (
            await client.query<{
              id: string;
              organization_id: string;
              product_id: string;
              context: RequestContext | SystemRequestContext;
              slugs: string[];
              cache_keys: string[];
              attempts: number;
              projected_at: Date | null;
            }>(
              `SELECT * FROM catalog_deliveries WHERE completed_at IS NULL AND available_at <= now()
           ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`
            )
          ).rows[0];
          if (!row) return;
          if (row.projected_at) return row;
          await client.query('SAVEPOINT projection');
          try {
            const variants = await client.query<{ id: string }>(
              `SELECT id FROM product_variants
            WHERE organization_id=$1 AND product_id=$2 AND deleted_at IS NULL
              AND EXISTS (SELECT 1 FROM products p WHERE p.organization_id=$1 AND p.id=$2 AND p.deleted_at IS NULL)
            ORDER BY id`,
              [row.organization_id, row.product_id]
            );
            const context = {
              ...row.context,
              requestId: syncUuid.test(row.context.requestId) ? row.context.requestId : row.id,
              correlationId: syncUuid.test(row.context.correlationId)
                ? row.context.correlationId
                : row.id
            };
            const projector = new OperationalSyncProjector(client);
            for (const variant of variants.rows)
              await projector.publishProductChange(context, row.product_id, variant.id);
            await new OutboxRepository(client).append({
              ctx: row.context,
              eventType: 'ProductUpdated',
              aggregateType: 'product',
              aggregateId: row.product_id,
              payload: { productId: row.product_id }
            });
            await client.query('UPDATE catalog_deliveries SET projected_at=now() WHERE id=$1', [
              row.id
            ]);
            return row;
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT projection');
            await client.query(
              `UPDATE catalog_deliveries SET attempts=attempts+1, last_error_code='DELIVERY_RETRY',
             available_at=now()+($2 * interval '1 second') WHERE id=$1`,
              [row.id, Math.min(300, 2 ** Math.min(row.attempts + 1, 8))]
            );
            this.logger.warn(
              {
                err: error,
                deliveryId: row.id,
                attempt: row.attempts + 1,
                step: 'project_product'
              },
              'Catalog projection will retry'
            );
            return undefined;
          }
        }
      );
      if (!delivered) return;
      const attempt = delivered.attempts + 1;
      const fields = { deliveryId: delivered.id, attempt };
      let step = 'prepare_cache_keys';
      try {
        const prefix = delivered.organization_id;
        const keys = [
          ...delivered.cache_keys,
          ...[
            'sitemap',
            'sitemap:v2',
            'sitemap:v3',
            'sitemap:v4',
            'sitemap:v5',
            'sitemap:v6',
            'sitemap:v7',
            'sitemap:v8',
            'sitemap:v9',
            'sitemap:v10',
            'sitemap:v11',
            'merchant-feed',
            'merchant-feed:v2',
            'merchant-feed:v3'
          ].map((k) => `catalog:${k}:${prefix}`),
          ...delivered.slugs.flatMap((slug) =>
            ['slug', 'slug:public-v2', 'slug:public-v3', 'slug:public-v4'].map(
              (k) => `catalog:${k}:${prefix}:${slug}`
            )
          )
        ];
        await this.invalidateKeys(keys, (current) => {
          step = current;
        });
        step = 'search_invalidate';
        invalidateCatalogSearch(prefix);
        // Cache/network calls run after COMMIT; no DB connection waits on Redis.
        // A crash can repeat invalidation/notifications, but not the persisted projection.
        step = 'realtime_publish';
        for (const slug of delivered.slugs)
          this.realtime.publish({
            organizationId: prefix,
            event: 'product.updated',
            payload: { productId: delivered.product_id, slug }
          });
        step = 'delivery_complete';
        const completed = await this.database.pool.query(
          'UPDATE catalog_deliveries SET completed_at=now(), last_error_code=NULL WHERE id=$1 AND attempts=$2 AND completed_at IS NULL',
          [delivered.id, delivered.attempts]
        );
        if (completed.rowCount && delivered.attempts > 0)
          this.logger.info(fields, 'Catalog delivery succeeded after retry');
      } catch (error) {
        const retryDelaySeconds = Math.min(300, 2 ** Math.min(attempt, 8));
        const failure = {
          ...fields,
          step,
          err: error,
          ...(step.startsWith('redis_') && {
            redisStatus: this.cache.status,
            redisReason: redisFailureReason(error)
          })
        };
        try {
          const scheduled = await this.database.pool.query(
            `UPDATE catalog_deliveries SET attempts=attempts+1, last_error_code='DELIVERY_RETRY',
               available_at=now()+($2 * interval '1 second') WHERE id=$1 AND attempts=$3 AND completed_at IS NULL`,
            [delivered.id, retryDelaySeconds, delivered.attempts]
          );
          if (scheduled.rowCount)
            this.logger.warn(
              { ...failure, retryDelaySeconds },
              'Catalog cache delivery will retry'
            );
        } catch (scheduleError) {
          this.logger.warn(failure, 'Catalog cache delivery failed');
          this.logger.error(
            { ...fields, step: 'schedule_retry', err: scheduleError },
            'Catalog delivery retry could not be recorded'
          );
        }
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'Catalog delivery will retry');
    } finally {
      this.schedule();
    }
  }
}
