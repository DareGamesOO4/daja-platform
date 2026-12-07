import { measureCatalogWait } from '@daja/database';
import { warmPublicLists } from './catalog-page.js';
import { catalogProcessMemory } from './catalog-search-metrics.js';
import {
  Inject,
  Injectable,
  type CallHandler,
  type NestInterceptor,
  type ExecutionContext,
  type OnModuleInit,
  type OnModuleDestroy
} from '@nestjs/common';
import type { Request } from 'express';
import { defer, lastValueFrom } from 'rxjs';
import type { AppConfig } from '@daja/config';
import type { Database, RedisConnection } from '@daja/database';
import type { Logger } from '@daja/observability';
import { CONFIG, DATABASE, LOGGER, REDIS } from './tokens.js';
import {
  applyProjectionBatch,
  catalogGeneration,
  maintainProjection,
  projectionSchedule,
  projectionStatus
} from './catalog-projection.js';
import { apiUnderLoad } from './runtime/abuse-protection.js';
import { batchCatalogReads } from './catalog-read-batch.js';
import { PublicBrandCacheService } from './public-brand-cache.service.js';

@Injectable()
export class CatalogProjectionUpdates implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private scheduledAt = Infinity;
  private running: Promise<void> | undefined;
  private maintenance: Promise<void> | undefined;
  private stopWatching?: () => void;
  private stopped = false;
  private draining = new Map<string, Promise<void>>();
  private readonly readBatch = batchCatalogReads<Awaited<ReturnType<typeof projectionStatus>>>();
  private reportAt = Date.now() + 60_000;
  private sampledBuild: string | null = null;
  private activeListCache: { id: string } | undefined;
  private nextBuildSampleAt = 0;
  private counts = {
    backgroundReads: 0,
    idleReads: 0,
    visitorReads: 0,
    projectedProducts: 0,
    maxDueToCommitMs: 0
  };
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Database,
    @Inject(REDIS) private readonly redis: RedisConnection,
    @Inject(PublicBrandCacheService) private readonly changes: PublicBrandCacheService,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}
  onModuleInit() {
    if (!this.config.PUBLIC_ORGANIZATION_ID) return;
    this.stopWatching = this.changes.watchProjection(() => this.schedule(0));
    this.schedule(0);
  }
  async onModuleDestroy() {
    this.stopped = true;
    this.stopWatching?.();
    clearTimeout(this.timer);
    await this.running;
    await this.maintenance;
  }
  private schedule(delay: number) {
    const at = Date.now() + Math.max(0, delay);
    if (this.stopped || at >= this.scheduledAt) return;
    this.scheduledAt = at;
    if (!this.running) this.arm();
  }
  private arm() {
    if (this.stopped || !Number.isFinite(this.scheduledAt)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.scheduledAt = Infinity;
        this.running = this.tick().finally(() => {
          this.running = undefined;
          this.arm();
        });
      },
      Math.max(0, this.scheduledAt - Date.now())
    ).unref();
  }
  private async tick() {
    const org = this.config.PUBLIC_ORGANIZATION_ID;
    let delay = this.changes.notificationsConnected ? 60_000 : 2000;
    try {
      this.counts.backgroundReads++;
      const status = await projectionSchedule(this.db.pool, org);
      if (!status) return;
      if (this.activeListCache?.id !== status.active)
        this.activeListCache = status.active ? { id: status.active } : undefined;
      this.changes.setProjectionActive(Boolean(status.active));
      if (status.delay_ms > 0) delay = Math.min(delay, status.delay_ms);
      if (!status.pending && !status.dirty_lists && !status.building && !status.rebuild_due)
        this.counts.idleReads++;
      if (status.active && status.pending) {
        await this.drain(org, status.active);
        delay = 0;
      }
      if (
        !this.maintenance &&
        !this.stopped &&
        (status.dirty_lists || status.building || status.rebuild_due)
      ) {
        if (apiUnderLoad()) delay = Math.min(delay, 1000);
        else {
          // List warming and the daily build must not block the next live product wake.
          this.maintenance = this.maintain(org, status)
            .then((next) => this.schedule(next))
            .catch((err: unknown) => {
              this.logger.warn({ err }, 'Catalog maintenance deferred');
              this.schedule(5000);
            })
            .finally(() => {
              this.maintenance = undefined;
            });
        }
      }
    } catch (err) {
      this.logger.warn({ err }, 'Catalog projection update deferred');
      delay = 5000;
    } finally {
      if (Date.now() >= this.reportAt) {
        this.logger.info(
          { ...this.counts, ...catalogProcessMemory() },
          'Public catalog projection activity'
        );
        this.counts = {
          backgroundReads: 0,
          idleReads: 0,
          visitorReads: 0,
          projectedProducts: 0,
          maxDueToCommitMs: 0
        };
        this.reportAt = Date.now() + 60_000;
      }
      this.schedule(delay);
    }
  }
  private async maintain(
    org: string,
    state: NonNullable<Awaited<ReturnType<typeof projectionSchedule>>>
  ) {
    const warm = (id: string) =>
      warmPublicLists(
        this.db.pool,
        {
          org,
          id,
          listCacheScope: this.activeListCache?.id === id ? this.activeListCache : undefined,
          settings: state.settings,
          planSettings: state.plan_settings,
          redis: this.redis
        },
        this.logger
      );
    if (state.active && state.dirty_lists) await warm(state.active);
    if (state.building || state.rebuild_due) {
      const build = await maintainProjection(this.db.pool, org);
      if (build && !apiUnderLoad()) {
        // Sample record batches once a minute, including the first batch of each rebuild.
        const sample = build !== this.sampledBuild || Date.now() >= this.nextBuildSampleAt;
        if (sample) {
          this.sampledBuild = build;
          this.nextBuildSampleAt = Date.now() + 60_000;
          this.logger.info(
            { generation: build, phase: 'records.start', ...catalogProcessMemory() },
            'Catalog rebuild memory'
          );
        }
        const count = await applyProjectionBatch(this.db.pool, org, build);
        if (sample)
          this.logger.info(
            { generation: build, phase: 'records.end', products: count, ...catalogProcessMemory() },
            'Catalog rebuild memory'
          );
        if (count) return 100;
        await warm(build);
      }
      return 250;
    }
    return 100;
  }
  private drain(org: string, id: string, department?: string) {
    const key = [org, id, department].join(':');
    const existing = this.draining.get(key);
    if (existing) return existing;
    const work = applyProjectionBatch(this.db.pool, org, id, department, (count, due) => {
      this.counts.projectedProducts += count;
      this.counts.maxDueToCommitMs = Math.max(
        this.counts.maxDueToCommitMs,
        Date.now() - due.getTime()
      );
    })
      .then((count) => {
        if (count)
          this.logger.debug(
            { organizationId: org, products: count },
            'Updated public catalog products'
          );
      })
      .finally(() => this.draining.delete(key));
    this.draining.set(key, work);
    return work;
  }
  async generation(department?: string) {
    const org = this.config.PUBLIC_ORGANIZATION_ID;
    if (!org) return;
    const status = () =>
      this.readBatch(JSON.stringify([org, department]), () => {
        this.counts.visitorReads++;
        return projectionStatus(this.db.pool, org, department);
      });
    let state;
    try {
      state = await status();
    } catch (err) {
      if ((err as { code?: string }).code === '42P01') return;
      throw err;
    }
    while (state?.active && state.pending) {
      const active = state.active;
      await measureCatalogWait('drain', () => this.drain(org, active, department));
      state = await status();
    }
    if (state?.active)
      return {
        org,
        id: state.active,
        listCacheScope:
          this.activeListCache?.id === state.active ? this.activeListCache : undefined,
        settings: state.settings,
        planSettings: state.plan_settings,
        redis: this.redis
      };
  }
}

@Injectable()
export class CatalogProjectionService implements NestInterceptor {
  constructor(
    @Inject(CatalogProjectionUpdates) private readonly updates: CatalogProjectionUpdates
  ) {}
  intercept(context: ExecutionContext, next: CallHandler<unknown>) {
    return defer(async () => {
      const handler = context.getHandler().name;
      const request = context.switchToHttp().getRequest<Request>();
      const rawDepartment =
        handler === 'catalogPage'
          ? (request.query.department ?? 'satovi')
          : handler === 'published'
            ? request.params.department
            : handler === 'collections'
              ? 'satovi'
              : undefined;
      const department = typeof rawDepartment === 'string' ? rawDepartment : undefined;
      const state = await measureCatalogWait('projection', () =>
        this.updates.generation(department)
      );
      if (state) return catalogGeneration.run(state, () => lastValueFrom(next.handle()));
      return lastValueFrom(next.handle());
    });
  }
}
