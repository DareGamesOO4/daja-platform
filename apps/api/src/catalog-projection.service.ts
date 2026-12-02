import { warmPublicLists } from './catalog-page.js';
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
  projectionStatus
} from './catalog-projection.js';
import { apiUnderLoad } from './runtime/abuse-protection.js';

@Injectable()
export class CatalogProjectionService implements OnModuleInit, OnModuleDestroy, NestInterceptor {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private draining = new Map<string, Promise<void>>();
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Database,
    @Inject(REDIS) private readonly redis: RedisConnection,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}
  onModuleInit() {
    if (this.config.PUBLIC_ORGANIZATION_ID) this.schedule(0);
  }
  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
  private schedule(delay: number) {
    if (!this.stopped) this.timer = setTimeout(() => void this.tick(), delay).unref();
  }
  private async tick() {
    const org = this.config.PUBLIC_ORGANIZATION_ID;
    let delay = 1000;
    try {
      const status = await projectionStatus(this.db.pool, org);
      if (status?.active && status.pending) await this.drain(org, status.active);
      if (status?.active && status.dirty_lists && !apiUnderLoad())
        await warmPublicLists(this.db.pool, {
          org,
          id: status.active,
          settings: status.settings,
          planSettings: status.plan_settings,
          redis: this.redis
        });
      const build =
        status?.building || status?.rebuild_due
          ? await maintainProjection(this.db.pool, org)
          : null;
      if (build && !apiUnderLoad()) {
        const count = await applyProjectionBatch(this.db.pool, org, build);
        if (!count && status)
          await warmPublicLists(this.db.pool, {
            org,
            id: build,
            settings: status.settings,
            planSettings: status.plan_settings,
            redis: this.redis
          });
        delay = count ? 100 : 250;
      }
    } catch (err) {
      this.logger.warn({ err }, 'Catalog projection update deferred');
      delay = 5000;
    } finally {
      this.schedule(delay);
    }
  }
  private drain(org: string, id: string, department?: string) {
    const key = [org, id, department].join(':');
    const existing = this.draining.get(key);
    if (existing) return existing;
    const work = applyProjectionBatch(this.db.pool, org, id, department)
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
  intercept(context: ExecutionContext, next: CallHandler<unknown>) {
    return defer(async () => {
      const org = this.config.PUBLIC_ORGANIZATION_ID;
      if (org) {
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
        let state;
        try {
          state = await projectionStatus(this.db.pool, org, department);
        } catch (err) {
          // Allow a rolling upgrade to serve the established catalog before migration 160 lands.
          if ((err as { code?: string }).code === '42P01') return lastValueFrom(next.handle());
          throw err;
        }
        // NOTIFY wakes connected clients. The committed queue also covers missed events,
        // other API replicas and the very first request after an acknowledged write.
        while (state?.active && state.pending) {
          await this.drain(org, state.active, department);
          state = await projectionStatus(this.db.pool, org, department);
        }
        if (state?.active)
          return catalogGeneration.run(
            {
              org,
              id: state.active,
              settings: state.settings,
              planSettings: state.plan_settings,
              redis: this.redis
            },
            () => lastValueFrom(next.handle())
          );
      }
      return lastValueFrom(next.handle());
    });
  }
}
