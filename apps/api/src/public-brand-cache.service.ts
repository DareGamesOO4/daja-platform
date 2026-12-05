import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { AppConfig } from '@daja/config';
import { databaseConnectionOptions, type Database } from '@daja/database';
import type { Logger } from '@daja/observability';
import pg from 'pg';
import { setTimeout as pause } from 'node:timers/promises';
import {
  cachedStaffListing,
  invalidateCatalogPages,
  prepareNewestBrandPages,
  publicCatalogPage
} from './catalog-page.js';
import {
  catalogOptionEntries,
  catalogUrlSlug,
  publicListingParams
} from './catalog-page-params.js';
import {
  catalogChangeKey,
  catalogEntry,
  catalogListingListeners,
  markCatalogPage,
  reusablePageCards,
  type ListingChange
} from './public-catalog-cache.js';
import { apiUnderLoad, publicCatalogReadActive } from './runtime/abuse-protection.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { CONFIG, DATABASE, LOGGER } from './tokens.js';

const REFRESH_INTERVAL = 5 * 60_000;
const CHANGE_DELAY = 500;
const CHANNEL = 'public_catalog_changed';
const VARIANT_CHANNEL = 'storefront_variant_membership_changed';
const DEFAULT_LISTINGS = {
  '/catalog': 'satovi',
  '/muski-satovi': 'satovi',
  '/zenski-satovi': 'satovi',
  '/naocare': 'naocare',
  '/baterije': 'baterije',
  '/daljinski': 'daljinski'
} as const;
type Query = Parameters<typeof publicCatalogPage>[2];
type BrandPages = Awaited<ReturnType<typeof prepareNewestBrandPages>>;
type Listing = Awaited<ReturnType<typeof publicCatalogPage>>;
type PreparedChange = {
  department: string;
  brand: string | null;
  productId?: string;
  replan?: boolean;
};

@Injectable()
export class PublicBrandCacheService implements OnModuleInit, OnModuleDestroy {
  private listener: pg.Client | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private variantTimer: NodeJS.Timeout | undefined;
  private warming: AbortController | undefined;
  private cache: BrandPages | undefined;
  private readonly defaults = new Map<string, { value: Listing; expiresAt: number }>();
  private listingTimer: NodeJS.Timeout | undefined;
  private pendingListings = new Map<string, Set<string> | null>();
  private pendingProducts: Set<string> | undefined = new Set();
  private fullListingChange = false;
  private changedDuringWarm: PreparedChange[] = [];
  private watchConfiguration?: BrandPages['configuration'];
  private listening = false;
  private stopped = false;
  private projectionActive = false;
  private wakeProjection?: () => void;
  private lastListingNotice = 0;
  private pendingCardKeys = new Set<string>();
  private staffTimer: NodeJS.Timeout | undefined;
  private staffChanges = new Map<string, Set<string> | null>();
  private staffProducts = new Set<string>();
  private staffWarmTimer: NodeJS.Timeout | undefined;
  private staffWarmAt = Infinity;
  private staffWarming: Promise<void> | undefined;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(RealtimeGateway) private readonly realtime: Pick<RealtimeGateway, 'publish'>
  ) {}

  onModuleInit() {
    if (this.config.PUBLIC_ORGANIZATION_ID) void this.listen();
  }

  get notificationsConnected() {
    return this.listening;
  }
  watchProjection(wake: () => void) {
    this.wakeProjection = wake;
    return () => {
      delete this.wakeProjection;
    };
  }
  setProjectionActive(active: boolean) {
    if (active === this.projectionActive) return;
    this.projectionActive = active;
    if (active) {
      clearTimeout(this.refreshTimer);
      this.warming?.abort();
      this.defaults.clear();
      this.cache = undefined;
    } else this.schedule(0);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.refreshTimer);
    clearTimeout(this.variantTimer);
    clearTimeout(this.listingTimer);
    clearTimeout(this.staffTimer);
    clearTimeout(this.staffWarmTimer);
    if (this.config.PUBLIC_ORGANIZATION_ID)
      catalogListingListeners.delete(this.config.PUBLIC_ORGANIZATION_ID);
    this.warming?.abort();
    await this.staffWarming;
    await this.listener?.end().catch(() => {});
  }

  get(organizationId: string, input: Query) {
    if (
      organizationId !== this.config.PUBLIC_ORGANIZATION_ID ||
      input.prepareOnly === '1' ||
      input.fixedGender ||
      input.page > 2 ||
      !input.pathname
    )
      return undefined;
    const pathname = input.pathname.replace(/\/$/, '');
    const plain = input.params === '' || input.params === 'sort=newest';
    if (
      plain &&
      input.page === 1 &&
      DEFAULT_LISTINGS[pathname as keyof typeof DEFAULT_LISTINGS] === input.department
    ) {
      const cached = this.defaults.get(pathname);
      if (cached && cached.expiresAt > Date.now()) {
        const { configuration, ...value } = cached.value;
        return {
          expiresAt: cached.expiresAt,
          reusableCards: reusablePageCards(cached.value),
          value: {
            ...value,
            pathname: input.pathname,
            ...(input.configurationVersion === value.configurationVersion ? {} : { configuration })
          }
        };
      }
    }

    const cache = this.cache;
    if (!cache || cache.expiresAt <= Date.now() || input.department !== 'satovi') return undefined;
    let pages: ReturnType<BrandPages['pages']['get']>;
    if (pathname.startsWith('/brend/') && (input.params === '' || input.params === 'sort=newest')) {
      pages = cache.pages.get(pathname);
    } else if (pathname === '/catalog') {
      // Home banners and older links can still select a brand using a query parameter.
      const raw = new URLSearchParams(input.params);
      if (
        [...raw.keys()].some((key) => key !== 'brand' && key !== 'brend' && key !== 'sort') ||
        [...raw.getAll('brand'), ...raw.getAll('brend')].length !== 1 ||
        (raw.has('sort') && raw.get('sort') !== 'newest')
      )
        return undefined;
      raw.delete('sort');
      const canonical = publicListingParams(raw, cache.configuration, pathname);
      canonical.sort();
      pages = cache.byFilter.get(canonical.toString());
    }
    const page = pages?.get(input.page);
    if (!page) return undefined;
    return {
      expiresAt: cache.expiresAt,
      reusableCards: reusablePageCards(page),
      value: {
        ...page,
        pathname: input.pathname,
        ...(input.configurationVersion === page.configurationVersion
          ? {}
          : { configuration: cache.configuration })
      }
    };
  }

  private async listen() {
    if (this.stopped) return;
    const client = new pg.Client({
      ...databaseConnectionOptions(this.config.DATABASE_URL),
      application_name: 'daja-public-catalog-listener',
      connectionTimeoutMillis: 5000,
      keepAlive: true
    });
    this.listener = client;
    const reconnect = (error?: Error) => {
      if (this.stopped || this.listener !== client) return;
      this.listener = undefined;
      this.listening = false;
      catalogListingListeners.delete(this.config.PUBLIC_ORGANIZATION_ID);
      this.invalidate();
      if (error) this.logger.warn({ err: error }, 'Public catalog cache listener disconnected');
      void client.end().catch(() => {});
      this.reconnectTimer = setTimeout(() => {
        void this.listen();
      }, 5000).unref();
    };
    client.on('error', reconnect);
    client.on('end', reconnect);
    client.on('notification', (message) => {
      const org = this.config.PUBLIC_ORGANIZATION_ID;
      if (!org || this.listener !== client) return;
      if (message.channel === 'public_catalog_projected' && message.payload) {
        const notice = JSON.parse(message.payload) as {
          organizationId: string;
          productId: string;
          departments: string[];
          cardChanged: boolean;
        };
        if (notice.organizationId === org) {
          this.setProjectionActive(true);
          this.wakeProjection?.();
          if (notice.departments.length) {
            for (const department of notice.departments)
              this.notifyListings({ department }, notice.productId);
          } else {
            if (notice.cardChanged)
              this.pendingCardKeys.add(catalogChangeKey(org, notice.productId));
            this.notifyListings(undefined, notice.productId);
          }
        }
        return;
      }
      if (message.payload === org) {
        if (message.channel === CHANNEL) this.invalidate();
        if (message.channel === VARIANT_CHANNEL) this.notifyVariantChange();
        return;
      }
      if (message.channel !== CHANNEL || !message.payload?.startsWith('{')) return;
      let notice: {
        organizationId: string;
        department: string;
        brand: string | null;
        productId?: string;
        slug?: string;
        replan?: boolean;
      };
      try {
        notice = JSON.parse(message.payload) as typeof notice;
      } catch {
        this.invalidate();
        return;
      }
      if (notice?.organizationId !== org) return;
      this.wakeProjection?.();
      if (
        typeof notice.department !== 'string' ||
        (notice.brand !== null && typeof notice.brand !== 'string')
      ) {
        this.invalidate();
        return;
      }
      const change = this.listingChange(notice.department, notice.brand);
      invalidateCatalogPages(org, change, notice.productId, notice.replan, notice.slug);
      if (change.department === 'satovi') this.scheduleStaffWarm(5000);
      this.invalidatePrepared(change, notice.productId, notice.replan);
      if (this.warming) {
        if (this.changedDuringWarm.length < 256) this.changedDuringWarm.push(notice);
        else {
          this.warming.abort();
          this.schedule(1000);
        }
      }
      if (this.projectionActive) {
        this.mergeChange(this.staffChanges, change);
        if (notice.productId) this.staffProducts.add(catalogChangeKey(org, notice.productId));
        this.staffTimer ??= setTimeout(() => {
          this.staffTimer = undefined;
          this.realtime.publish({
            organizationId: org,
            event: 'catalog.listings.updated',
            payload: {
              staffOnly: true,
              changes: Array.from(this.staffChanges, ([department, paths]) =>
                paths ? { department, brandPaths: [...paths] } : { department }
              ),
              productKeys: [...this.staffProducts]
            }
          });
          this.staffChanges.clear();
          this.staffProducts.clear();
        }, CHANGE_DELAY).unref();
      } else this.notifyListings(change, notice.productId);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      await client.query('LISTEN public_catalog_projected');
      await client.query(`LISTEN ${VARIANT_CHANNEL}`);
      if (this.stopped || this.listener !== client) return;
      this.listening = true;
      catalogListingListeners.add(this.config.PUBLIC_ORGANIZATION_ID);
      this.invalidate();
      this.notifyVariantChange();
    } catch (error) {
      reconnect(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private notifyVariantChange() {
    const organizationId = this.config.PUBLIC_ORGANIZATION_ID;
    if (!organizationId || this.variantTimer || this.stopped) return;
    this.variantTimer = setTimeout(() => {
      this.variantTimer = undefined;
      this.realtime.publish({
        organizationId,
        event: 'catalog.variant-groups.updated',
        payload: {}
      });
    }, CHANGE_DELAY).unref();
  }

  private listingChange(department: string, brand: string | null): ListingChange {
    const configuration = this.watchConfiguration;
    if (!configuration || department !== 'satovi' || brand === null) return { department };
    const paths = new Set(['/brend/' + catalogUrlSlug(brand)]);
    const visit = (nodes: typeof configuration.filters) => {
      for (const node of nodes) {
        if (node.mode === 'group') {
          visit(node.children);
          continue;
        }
        if (!node.sources.includes('brand')) continue;
        for (const { option, slug } of catalogOptionEntries(node)) {
          if (
            option.visible &&
            option.conditions.some((rule) => rule.source !== 'brand' || rule.values.includes(brand))
          ) {
            paths.add('/brend/' + slug);
            paths.add('/brend/' + catalogUrlSlug(option.label));
          }
        }
      }
    };
    visit(configuration.filters);
    return { department, brandPaths: [...paths] };
  }

  private invalidatePrepared(change: ListingChange, productId?: string, replan = true) {
    for (const [path, department] of Object.entries(DEFAULT_LISTINGS)) {
      const page = this.defaults.get(path);
      if (department !== change.department || !page) continue;
      if (productId) markCatalogPage(page.value, productId, replan);
      else this.defaults.delete(path);
    }
    if (change.department !== 'satovi' || !this.cache) return;
    if (productId) {
      const pages = change.brandPaths
        ? change.brandPaths.map((path) => this.cache!.pages.get(path))
        : this.cache.pages.values();
      for (const group of new Set(pages))
        if (group) for (const page of group.values()) markCatalogPage(page, productId, replan);
      return;
    }
    if (!change.brandPaths) {
      this.cache = undefined;
      return;
    }
    const pages = this.cache.pages;
    const removed = new Set(change.brandPaths.map((path) => pages.get(path)));
    for (const [path, value] of pages) if (removed.has(value)) pages.delete(path);
    for (const [filter, value] of this.cache.byFilter)
      if (removed.has(value)) this.cache.byFilter.delete(filter);
  }

  private mergeChange(target: Map<string, Set<string> | null>, change: ListingChange) {
    if (target.get(change.department) === null) return;
    if (!change.brandPaths) {
      target.set(change.department, null);
      return;
    }
    const paths = target.get(change.department) ?? new Set<string>();
    for (const path of change.brandPaths) paths.add(path);
    target.set(change.department, paths);
  }

  private notifyListings(change?: ListingChange, productId?: string) {
    if (change) this.mergeChange(this.pendingListings, change);
    else if (!productId) this.fullListingChange = true;
    if (productId && this.pendingProducts) {
      this.pendingProducts.add(catalogChangeKey(this.config.PUBLIC_ORGANIZATION_ID, productId));
      if (this.pendingProducts.size > 128) {
        this.pendingProducts = undefined;
        this.fullListingChange = true;
      }
    } else this.pendingProducts = undefined;
    if (this.listingTimer || this.stopped) return;
    this.listingTimer = setTimeout(
      () => {
        this.listingTimer = undefined;
        this.lastListingNotice = Date.now();
        const changes = Array.from(this.pendingListings, ([department, paths]) =>
          paths ? { department, brandPaths: [...paths] } : { department }
        );
        this.realtime.publish({
          organizationId: this.config.PUBLIC_ORGANIZATION_ID,
          event: 'catalog.listings.updated',
          payload: this.fullListingChange
            ? { live: this.listening }
            : {
                changes,
                ...(this.pendingCardKeys.size && { cardKeys: [...this.pendingCardKeys] }),
                ...(this.pendingProducts && { productKeys: [...this.pendingProducts] })
              }
        });
        this.pendingListings.clear();
        this.pendingCardKeys.clear();
        this.pendingProducts = new Set();
        this.fullListingChange = false;
      },
      Math.max(0, this.lastListingNotice + 75 - Date.now())
    ).unref();
  }

  private invalidate() {
    this.wakeProjection?.();
    this.notifyListings();
    if (this.config.PUBLIC_ORGANIZATION_ID)
      invalidateCatalogPages(this.config.PUBLIC_ORGANIZATION_ID);
    this.cache = undefined;
    delete this.watchConfiguration;
    this.defaults.clear();
    this.warming?.abort();
    this.scheduleStaffWarm(5000);
    this.schedule(CHANGE_DELAY);
  }

  private scheduleStaffWarm(delay: number) {
    const at = Date.now() + delay;
    if (this.stopped || !this.listening || this.staffWarmAt <= at) return;
    clearTimeout(this.staffWarmTimer);
    this.staffWarmAt = at;
    this.staffWarmTimer = setTimeout(() => {
      this.staffWarmAt = Infinity;
      if (!this.listening || this.stopped) return;
      if (this.staffWarming || apiUnderLoad() || publicCatalogReadActive())
        return this.scheduleStaffWarm(5000);
      this.staffWarming = this.warmStaffListings()
        .catch((err: unknown) => {
          this.logger.warn({ err }, 'Staff catalog warming deferred');
          this.scheduleStaffWarm(30_000);
        })
        .finally(() => {
          this.staffWarming = undefined;
          this.scheduleStaffWarm(15 * 60_000);
        });
    }, delay).unref();
  }

  private async warmStaffListings() {
    const org = this.config.PUBLIC_ORGANIZATION_ID;
    const listener = this.listener;
    if (!org || !listener) return;
    const first = (pathname: string) =>
      cachedStaffListing(this.database.pool, org, {
        department: 'satovi',
        page: 1,
        params: 'sort=newest',
        pathname
      });
    const { entry } = await first('/catalog');
    const configuration = entry.value.configuration;
    if (!configuration) return;
    const paths = new Set<string>();
    const visit = (nodes: typeof configuration.filters) => {
      for (const node of nodes) {
        if (!node.visible) continue;
        if (node.mode === 'group') visit(node.children);
        else if (node.sources.includes('brand'))
          for (const { option, slug } of catalogOptionEntries(node))
            if (option.visible) paths.add('/brend/' + slug);
      }
    };
    visit(configuration.filters);
    for (const path of paths) {
      await pause(50);
      if (this.stopped || !this.listening || listener !== this.listener) return;
      if (apiUnderLoad() || publicCatalogReadActive()) return this.scheduleStaffWarm(5000);
      await first(path);
    }
  }

  private schedule(delay: number) {
    clearTimeout(this.refreshTimer);
    if (this.listening && !this.stopped && !this.projectionActive) {
      this.refreshTimer = setTimeout(() => {
        void this.refresh();
      }, delay).unref();
    }
  }

  private async refresh() {
    const organizationId = this.config.PUBLIC_ORGANIZATION_ID;
    if (!organizationId || !this.listening || this.stopped || this.projectionActive) return;
    if (this.warming || apiUnderLoad()) {
      this.schedule(1000);
      return;
    }
    const controller = new AbortController();
    this.warming = controller;
    this.changedDuringWarm = [];
    try {
      const upcoming = await this.database.pool.query<{ starts_at: Date | null }>(
        `
        SELECT MIN(valid_from) AS starts_at FROM variant_prices
        WHERE organization_id = $1 AND price_type = 'sale'
          AND cancelled_at IS NULL AND valid_from > now()
      `,
        [organizationId]
      );
      const startsAt = upcoming.rows[0]?.starts_at?.getTime() ?? Infinity;
      let nextBoundary = startsAt;
      for (const [pathname, department] of Object.entries(DEFAULT_LISTINGS)) {
        controller.signal.throwIfAborted();
        if (apiUnderLoad()) {
          this.schedule(1000);
          return;
        }
        const generatedAt = Date.now();
        const value = await publicCatalogPage(this.database.pool, organizationId, {
          pathname,
          department,
          page: 1,
          params: 'sort=newest'
        });
        controller.signal.throwIfAborted();
        const expiresAt = Math.min(
          startsAt,
          catalogEntry(value, generatedAt, REFRESH_INTERVAL + 60_000).freshUntil
        );
        if (pathname === '/catalog' && value.configuration)
          this.watchConfiguration = value.configuration;
        const changes = this.changedDuringWarm.filter((change) => change.department === department);
        if (expiresAt > Date.now() && changes.every((change) => change.productId)) {
          for (const change of changes)
            markCatalogPage(value, change.productId!, change.replan !== false);
          this.defaults.set(pathname, { value, expiresAt });
        }
        nextBoundary = Math.min(nextBoundary, expiresAt);
      }
      controller.signal.throwIfAborted();
      const cache = await prepareNewestBrandPages(
        this.database.pool,
        organizationId,
        controller.signal
      );
      controller.signal.throwIfAborted();
      this.watchConfiguration = cache.configuration;
      const saleBoundary = Math.min(startsAt, cache.expiresAt);
      const now = Date.now();
      if (saleBoundary > now) {
        this.cache = {
          ...cache,
          expiresAt: Math.min(saleBoundary, now + REFRESH_INTERVAL + 60_000)
        };
      }
      for (const { department, brand, productId, replan } of this.changedDuringWarm)
        this.invalidatePrepared(this.listingChange(department, brand), productId, replan);
      this.schedule(
        Math.min(REFRESH_INTERVAL, Math.max(250, Math.min(saleBoundary, nextBoundary) - now))
      );
    } catch (error) {
      if (!controller.signal.aborted) {
        this.logger.warn({ err: error }, 'Public brand catalog cache refresh failed');
        this.schedule(5000);
      }
    } finally {
      this.warming = undefined;
    }
  }
}
