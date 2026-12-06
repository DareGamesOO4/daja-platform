import {
  CHANGE_KINDS,
  markSupplierChangesRead,
  supplierStockChanges
} from './supplier-stock-changes.js';
import { SUPPLIER_METRICS } from './supplier-link-metrics.js';
import { catalogRequestTiming } from '@daja/database';
import { recommendWatches, watchAnswers } from './watch-recommendations.js';
import { projectedListingEntry, versionedCatalogRead } from './catalog-snapshot-revision.js';
import { supplierPanelVersions } from './supplier-wake.js';
import { ApiQuery } from '@nestjs/swagger';
import { CatalogProjectionService } from './catalog-projection.service.js';
import { batchCatalogReads } from './catalog-read-batch.js';
import {
  catalogGeneration,
  projectedGroup,
  projectedRelated,
  projectedProductEntry,
  projectedProducts
} from './catalog-projection.js';
import { contractBody } from './runtime/api-contract.js';
import { recordSearchTiming } from './catalog-search-metrics.js';
import { scalarText } from './scalar-text.js';
import { publicCollectionPreviews, publicLandingPages } from './catalog-page.js';
import { performance } from 'node:perf_hooks';
import { CatalogDeliveryService, enqueueCatalogDelivery } from './catalog-delivery.service.js';
/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
import {
  UseInterceptors,
  applyDecorators,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  ForbiddenException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type { AppConfig } from '@daja/config';
import type { RequestContext } from '@daja/shared';
import {
  AuditRepository,
  CatalogRepository,
  publicCatalogText,
  ImportRepository,
  InventoryRepository,
  MediaRepository,
  runMediaProcessing,
  recordMediaFailure,
  OutboxRepository,
  R2MediaStorageAdapter,
  type RedisConnection,
  RfidRepository,
  StorefrontRepository,
  TransactionManager,
  type Database
} from '@daja/database';
import type { Logger } from '@daja/observability';
import {
  requirePermission,
  ResourceConflictError,
  ResourceNotFoundError,
  TenantAccessDeniedError,
  ValidationFailedError
} from '@daja/security';
import {
  attributesSchema,
  amountMinorSchema,
  currencySchema,
  normalizeEpc,
  paginationLimitSchema,
  parseWithSchema,
  slugSchema,
  uuidSchema
} from '@daja/validation';
import { CONFIG, DATABASE, LOGGER, REDIS } from './tokens.js';
import { catalogLanding } from './catalog-landings.js';
import {
  catalogPageDelta,
  catalogPageReadSchema,
  cachedStaffListing,
  catalogPreparationSchema,
  prepareCatalogPages,
  publicCatalogPage,
  publicHomeProducts
} from './catalog-page.js';
import {
  bypassCatalogCache,
  cachedCatalogEntry,
  reusablePageCards,
  catalogListingListeners,
  catalogEntry,
  productCacheEpoch,
  productCacheKey,
  publicCatalogResponse,
  readPublicCatalog,
  replyCatalog
} from './public-catalog-cache.js';
import { PublicBrandCacheService } from './public-brand-cache.service.js';
import { resolvePublicRequestContext, resolveRequestContext } from './runtime/request-context.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { OperationalSyncProjector } from './operational-sync-projector.js';
import {
  ensurePrimaryMediaThumbnail,
  importRemoteImage,
  lockRemoteMediaRequest
} from './remote-media.service.js';
import { inspectLocalMediaSource, localMediaEnabled } from './local-media-source.js';
import { productMediaStorageKey } from '@daja/database';
import { ProductAlertService } from './product-alert.service.js';
import {
  saveBultimeLink,
  saveEkkaLink,
  saveLinkelLink,
  saveAdditionalLink
} from './supplier-links.js';
import {
  normalizeBultimeUrl,
  normalizeEkkaUrl,
  normalizeLinkelUrl,
  normalizeAdditionalUrl
} from './supplier-links.js';
import { previewSupplierLink } from './supplier-checks.js';
import {
  ALL_PROVIDERS,
  acquireSupplierLease,
  requestSupplierProbe,
  supplierProviderSummary,
  supplierStates,
  supplierStatesForProducts,
  supplierStateFields
} from './supplier-queue.js';
import {
  pauseSuppliers,
  resumeSuppliers,
  supplierLinkActions,
  supplierLinksList,
  SUPPLIER_AVAILABILITY,
  SUPPLIER_CHECK_AGE,
  SUPPLIER_LINK_COUNT,
  SUPPLIER_SCHEDULE,
  SUPPLIER_PRICE,
  supplierStatistics,
  supplierTimeline,
  supplierCsv
} from './supplier-admin.js';
import { canManageSupplierChecks } from './supplier-access.js';
import { currentEurRsdMiddleRate, currentNbsExchangeRates } from './exchange-rates.js';
import {
  readSearchSettings,
  saveSearchSettings,
  searchSettingsSchema,
  type SearchSettingsResult
} from './catalog-search-settings.js';
import {
  invalidateCatalogSearch,
  searchPublicCatalog,
  publicSearchPhrases,
  publicSearchQuerySchema,
  searchResponseBody
} from './catalog-search.js';
import { workforceProductPageSchema, workforceWindowSchema } from './workforce-product-query.js';
import {
  workforceSummary,
  workforceProducts,
  syncWorkforceWindow,
  workforceTimelineEntries,
  effectiveRateSql
} from './workforce-data.js';
import { specificationEditor, specificationEditorRequestSchema } from './specification-editor.js';
import {
  recordWorkSession,
  workSessionSchema,
  workforceDashboard,
  dashboardQuerySchema,
  workforceTimings
} from './workforce-sessions.js';
import {
  loadGroupState,
  groupOverview,
  mutateGroups,
  groupSaveSchema,
  groupRevisionSchema
} from './variant-groups.js';
import { publicBrandPaths } from './catalog-brand-pages.js';
import {
  homeHeroSlidesSchema,
  publicHomeHeroSettings,
  readHomeHeroSettings,
  writeHomeHeroSettings
} from './home-hero-settings.js';

const stockChangeId = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((id) => id.length < 19 || id <= '9223372036854775807');
const stockReadsSchema = z.object({ ids: z.array(stockChangeId).min(1).max(20) });

function SupplierLinkQueryParameters() {
  return applyDecorators(
    ApiQuery({
      name: 'providers',
      required: false,
      enum: [...ALL_PROVIDERS],
      isArray: true,
      style: 'form',
      explode: false
    }),
    ApiQuery({ name: 'metric', required: false, enum: [...SUPPLIER_METRICS] }),
    ApiQuery({ name: 'availability', required: false, enum: [...SUPPLIER_AVAILABILITY] }),
    ApiQuery({ name: 'checkAge', required: false, enum: [...SUPPLIER_CHECK_AGE] }),
    ApiQuery({ name: 'linkCount', required: false, enum: [...SUPPLIER_LINK_COUNT] }),
    ApiQuery({ name: 'schedule', required: false, enum: [...SUPPLIER_SCHEDULE] }),
    ApiQuery({ name: 'price', required: false, enum: [...SUPPLIER_PRICE] })
  );
}

const catalogTimestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
  .refine((value) => {
    const milliseconds = Date.parse(value);
    return (
      Number.isFinite(milliseconds) &&
      new Date(milliseconds).toISOString().slice(0, 23) === value.slice(0, 23)
    );
  });
const searchTimingsSchema = z
  .object({
    samples: z
      .array(
        z
          .object({
            metric: z.enum(['firstSuggestion', 'firstProduct']),
            ms: z.number().int().min(0).max(120_000)
          })
          .strict()
      )
      .min(1)
      .max(24)
  })
  .strict();

const catalogPositionSchema = z.tuple([
  uuidSchema,
  catalogTimestamp,
  z.enum(['0', '1']),
  catalogTimestamp
]);
const catalogXidSchema = z
  .string()
  .regex(/^\d{1,20}$/)
  .refine((value) => value.length < 20 || value <= '18446744073709551615');

const seoDuplicateSchema = z.object({
  productId: uuidSchema.optional(),
  title: z.string().trim().max(20_000),
  description: z.string().trim().max(160)
});

const productCreateSchema = z.object({
  linkelUrl: z.string().trim().max(2048).url().nullable().optional(),
  milanoUrl: z.string().trim().max(2048).url().nullable().optional(),
  timezoneUrl: z.string().trim().max(2048).url().nullable().optional(),
  qandqUrl: z.string().trim().max(2048).url().nullable().optional(),
  bultimeUrl: z.string().trim().max(2048).url().nullable().optional(),
  supplierUrl: z.string().trim().max(2048).url().nullable().optional(),
  name: z.string().trim().min(1).max(240),
  slug: slugSchema,
  description: z.string().max(20_000).nullable().optional(),
  itemCondition: z.enum(['new', 'used', 'refurbished']).optional(),
  brandId: uuidSchema.nullable().optional(),
  primaryCategoryId: uuidSchema.nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  seo: z.record(z.string(), z.string()).optional(),
  features: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(160),
        subtitle: z.string().trim().max(320).optional()
      })
    )
    .optional(),
  // Product assets may be stored as an absolute CDN URL or as a Storage path
  // such as `/models/watch.glb`, which is what the admin modal advertises.
  model3DUrl: z
    .string()
    .trim()
    .refine((value) => /^https?:\/\//i.test(value) || value.startsWith('/'), {
      message: '3D model URL must be an http(s) URL or a Storage path'
    })
    .nullable()
    .optional(),
  marketingFlags: z
    .array(z.enum(['new', 'popular', 'recommended']))
    .max(3)
    .optional(),
  active: z.boolean().optional(),
  published: z.boolean().optional(),
  legacyFirestoreId: z.string().trim().min(1).max(240).nullable().optional(),
  externalId: z.string().trim().min(1).max(240).nullable().optional()
});

const productPatchSchema = productCreateSchema.partial().extend({
  expectedVersion: z.coerce.number().int().positive().optional()
});

const catalogAuditQuerySchema = z.object({
  productId: uuidSchema.optional(),
  actorUserId: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
});

const workforceQuerySchema = z.object({
  start: z.string().datetime().optional(),
  end: z.string().datetime().optional()
});

const workforceRateSchema = z.object({ rateMinor: z.coerce.number().int().min(0).max(10_000_000) });
const workforceReviewSchema = z.object({
  status: z.enum(['approved', 'changes_requested']),
  note: z.string().trim().max(2_000).optional()
});

const optionalSkuSchema = z
  .string()
  .trim()
  .max(120)
  .nullable()
  .optional()
  .transform((value) => value || null);

const variantCreateSchema = z.object({
  posName: z.string().trim().min(1).max(240).nullable().optional(),
  sku: optionalSkuSchema,
  barcode: z.string().trim().min(1).max(120).nullable().optional(),
  mpn: z.string().trim().min(1).max(120).nullable().optional(),
  name: z.string().trim().min(1).max(240).nullable().optional(),
  gender: z.string().trim().min(1).max(80).nullable().optional(),
  currentPriceAmount: amountMinorSchema,
  currency: currencySchema,
  attributes: attributesSchema.optional(),
  active: z.boolean().optional(),
  published: z.boolean().optional()
});

const variantPatchSchema = variantCreateSchema.partial().extend({
  // null is intentional: it means the user explicitly cleared the EPC field.
  epc: z.string().trim().min(1).nullable().optional(),
  expectedVersion: z.coerce.number().int().positive().optional()
});
const scheduledPriceSchema = z.object({
  amountMinor: amountMinorSchema,
  currency: currencySchema,
  priceType: z.enum(['sell', 'sale', 'cost']),
  validFrom: z.string().datetime().optional(),
  validUntil: z.string().datetime().nullable().optional()
});

const adminProductSaveSchema = z.object({
  requestId: uuidSchema,
  id: uuidSchema.optional(),
  product: productCreateSchema,
  variant: variantPatchSchema.extend({ id: uuidSchema.optional() }),
  previousEpc: z.string().optional(),
  stock: z.object({
    quantity: z.number().int().nonnegative(),
    reconcileQuantity: z.boolean(),
    persistPlacement: z.boolean(),
    pieces: z.array(
      z.object({
        epc: z.string(),
        locationId: uuidSchema.nullable(),
        zoneId: uuidSchema.nullable(),
        binId: uuidSchema.nullable()
      })
    )
  }),
  sale: z.object({ replace: z.boolean(), price: scheduledPriceSchema.optional() }).optional(),
  cost: scheduledPriceSchema.optional(),
  media: z.array(
    z.object({
      mediaId: uuidSchema,
      linkId: uuidSchema.optional(),
      position: z.number().int().nonnegative(),
      isPrimary: z.boolean(),
      altText: z.string().max(240)
    })
  ),
  removedMediaLinkIds: z.array(uuidSchema),
  deletedVariantIds: z.array(uuidSchema),
  reviewNote: z.string().trim().min(1).max(2000).optional()
});

const brandSchema = z.object({
  name: z.string().trim().min(1).max(240),
  slug: slugSchema.optional(),
  departmentId: uuidSchema,
  active: z.boolean().optional()
});

const categorySchema = z.object({
  name: z.string().trim().min(1).max(240),
  slug: slugSchema.optional(),
  departmentId: uuidSchema,
  brandId: uuidSchema.nullable().optional(),
  parentId: uuidSchema.nullable().optional(),
  sortOrder: z.coerce.number().int().optional(),
  active: z.boolean().optional()
});

const specKeySchema = z.object({
  name: z.string().trim().min(1).max(240),
  slug: slugSchema.optional(),
  departmentId: uuidSchema,
  unit: z.string().trim().max(80).nullable().optional(),
  dataType: z.string().trim().min(1).max(80).optional(),
  optionValues: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
  active: z.boolean().optional()
});

const departmentSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: slugSchema.optional(),
  sortOrder: z.coerce.number().int().min(0).optional(),
  active: z.boolean().optional()
});

function escapeXml(value: unknown): string {
  return scalarText(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sitemapLastmod(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function storefrontSiteUrl(): string {
  // Match DajaShopWeb publicSite.js; login/CORS/preview hosts are not SEO origins.
  return 'https://dajashop.rs';
}

function merchantDescription(value: unknown, fallback: string): string {
  const text = scalarText(value || fallback)
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 5000);
}

function merchantCondition(value: unknown): string {
  return value === 'used' ? 'used' : value === 'refurbished' ? 'refurbished' : 'new';
}

@Controller('public/catalog')
export class PublicCatalogController {
  private readonly productReads =
    batchCatalogReads<Awaited<ReturnType<typeof projectedProductEntry>>>();
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CatalogDeliveryService) private readonly catalogDelivery: CatalogDeliveryService,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(REDIS) private readonly redis: RedisConnection,
    private readonly brandCache: PublicBrandCacheService
  ) {}

  @UseInterceptors(CatalogProjectionService)
  @Get('search')
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  async search(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response
  ) {
    const started = performance.now();
    const timings: string[] = [];
    const result = await searchPublicCatalog(
      this.database.pool,
      this.publicContext(request).organizationId,
      parseWithSchema(publicSearchQuerySchema, query),
      undefined,
      timings,
      () => response.destroyed
    );
    response.setHeader(
      'Server-Timing',
      [`search;dur=${(performance.now() - started).toFixed(1)}`, ...timings].join(', ')
    );
    response.setHeader('Cache-Control', 'private, no-store');
    return searchResponseBody(result, query.compact === 'yes');
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('recommendations')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async recommendations(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response
  ) {
    response.setHeader('Cache-Control', 'private, no-store');
    return recommendWatches(
      this.database.pool,
      this.publicContext(request).organizationId,
      parseWithSchema(watchAnswers, query)
    );
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('search-phrases')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  searchPhrases(@Req() request: Request) {
    return publicSearchPhrases(this.database.pool, this.publicContext(request).organizationId);
  }

  @Post('search-timings')
  @contractBody(searchTimingsSchema)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  searchTimings(@Body() body: unknown) {
    const { samples } = parseWithSchema(searchTimingsSchema, body);
    for (const sample of samples) recordSearchTiming(sample.metric, sample.ms);
    return { ok: true };
  }

  @Get('exchange-rates')
  async exchangeRates(@Res({ passthrough: true }) response: Response) {
    const rate = await currentNbsExchangeRates();
    response.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
    return rate;
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('collections')
  async collections(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { organizationId } = this.publicContext(request);
    return publicCatalogResponse(
      this.config.PUBLIC_CATALOG_CACHE_V2,
      request,
      response,
      `${organizationId}:collections`,
      () => publicCollectionPreviews(this.database.pool, organizationId)
    );
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('page')
  async catalogPage(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response
  ) {
    const started = performance.now();
    catalogRequestTiming.getStore()?.mark('handler');
    const organizationId = this.publicContext(request).organizationId;
    const { knownCards, ...input } = parseWithSchema(catalogPageReadSchema, query);
    if (knownCards) response.setHeader('Cache-Control', 'no-store');
    const pathname = input.pathname ?? '';
    const watchLanding =
      input.department === 'satovi' &&
      (Boolean(catalogLanding(pathname)) || /^\/brend\/[a-z0-9][a-z0-9-]{0,180}$/.test(pathname));
    const admitted =
      input.page === 1 &&
      input.prepareOnly !== '1' &&
      !input.fixedGender &&
      (!input.params || input.params === 'sort=newest') &&
      (!pathname ||
        [
          '/catalog',
          '/muski-satovi',
          '/zenski-satovi',
          '/naocare',
          '/baterije',
          '/daljinski'
        ].includes(pathname) ||
        watchLanding);
    if (catalogGeneration.getStore()) {
      const { entry, source } = await projectedListingEntry(
        this.database.pool,
        organizationId,
        input,
        this.config.PUBLIC_CATALOG_CACHE_V2 && admitted,
        bypassCatalogCache(request)
      );
      if (knownCards) {
        const { value, ...metadata } = entry;
        response.setHeader(
          'Server-Timing',
          `catalog;dur=${(performance.now() - started).toFixed(1)}, catalog_cache;desc="${source}"`
        );
        return { ...catalogPageDelta(value, knownCards), _catalogCache: metadata };
      }
      return replyCatalog(request, response, entry, source, started);
    }
    const prepared = this.brandCache.get(organizationId, input);
    const cached = !bypassCatalogCache(request) && !prepared?.reusableCards ? prepared : undefined;
    const loadPage = (previous?: Awaited<ReturnType<typeof publicCatalogPage>>) =>
      publicCatalogPage(
        this.database.pool,
        organizationId,
        input,
        false,
        (metrics) =>
          this.logger.info(
            {
              event: 'catalog.page',
              requestId: request.headers['x-request-id'],
              ...metrics,
              rssBytes: process.memoryUsage.rss()
            },
            'Catalog page prepared'
          ),
        reusablePageCards(previous) ?? prepared?.reusableCards
      );
    if (this.config.PUBLIC_CATALOG_CACHE_V2 && admitted) {
      const { entry, source } = cached
        ? { entry: catalogEntry(cached.value, Date.now()), source: 'prewarmed' }
        : await cachedCatalogEntry(
            `${organizationId}:page:${JSON.stringify(input)}`,
            loadPage,
            undefined,
            bypassCatalogCache(request)
          );
      if (cached) {
        entry.freshUntil = Math.min(entry.freshUntil, cached.expiresAt);
        entry.staleUntil = Math.min(entry.staleUntil, cached.expiresAt);
      }
      if (knownCards) {
        const { value, ...metadata } = entry;
        return { ...catalogPageDelta(value, knownCards), _catalogCache: metadata };
      }
      return replyCatalog(request, response, entry, source, started);
    }
    const result = cached?.value ?? (await loadPage());
    response.setHeader(
      'Server-Timing',
      `catalog;dur=${(performance.now() - started).toFixed(1)}, catalog_cache;desc="${cached ? 'hit' : 'miss'}"`
    );
    return catalogPageDelta(result, knownCards);
  }

  @UseInterceptors(CatalogProjectionService)
  @Post('prepare')
  async prepareCatalog(@Req() request: Request, @Body() body: unknown) {
    return prepareCatalogPages(
      this.database.pool,
      this.publicContext(request).organizationId,
      parseWithSchema(catalogPreparationSchema, body)
    );
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('home')
  async homeProducts(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { organizationId } = this.publicContext(request);
    return publicCatalogResponse(
      this.config.PUBLIC_CATALOG_CACHE_V2,
      request,
      response,
      `${organizationId}:home`,
      () =>
        versionedCatalogRead(this.database.pool, organizationId, () =>
          publicHomeProducts(this.database.pool, organizationId)
        )
    );
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('hero-slides')
  async homeHeroSlides(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    const { organizationId } = this.publicContext(request);
    return publicCatalogResponse(
      this.config.PUBLIC_CATALOG_CACHE_V2,
      request,
      response,
      organizationId + ':hero-slides',
      async () =>
        publicHomeHeroSettings(await readHomeHeroSettings(this.database.pool, organizationId))
    );
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('products')
  async products(@Req() request: Request, @Query() query: Record<string, string | undefined>) {
    const ctx = this.publicContext(request);
    const filters = {
      brand: query.brand,
      category: query.category,
      gender: query.gender,
      minPrice: query.minPrice ? amountMinorSchema.parse(query.minPrice) : undefined,
      maxPrice: query.maxPrice ? amountMinorSchema.parse(query.maxPrice) : undefined,
      query: query.query,
      cursor: query.cursor,
      limit: parseWithSchema(paginationLimitSchema, query.limit),
      sort: query.sort
    };
    const g = catalogGeneration.getStore();
    return g
      ? projectedProducts(this.database.pool, g, filters)
      : new CatalogRepository(this.database.pool).listPublicProducts(ctx, filters);
  }

  @Get('sitemap.xml')
  async sitemap(@Req() request: Request, @Res() response: Response): Promise<void> {
    const ctx = this.publicContext(request);
    const cacheKey = `catalog:sitemap:v11:${ctx.organizationId}`;
    const cached = await this.redis.client.get(cacheKey);
    if (cached) {
      response
        .type('application/xml')
        .setHeader('Cache-Control', 'public, max-age=3600')
        .send(cached);
      return;
    }

    const rows = (
      await this.database.pool.query<{
        slug: string;
        updated_at: string | Date;
        images: string[];
      }>(
        `SELECT p.slug, p.updated_at,
                COALESCE(media.items, '[]'::jsonb) AS images
         FROM products p
         LEFT JOIN departments sitemap_department ON sitemap_department.id=p.department_id
           AND sitemap_department.organization_id=p.organization_id AND sitemap_department.deleted_at IS NULL
         LEFT JOIN LATERAL (
           SELECT jsonb_agg(ma.public_url ORDER BY pm.is_primary DESC, pm.position ASC, pm.id) AS items
           FROM product_media pm
           JOIN media_assets ma ON ma.id = pm.media_asset_id AND ma.status = 'ready'
           WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id
         ) media ON true
         WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND p.published
           AND (p.active OR sitemap_department.slug='satovi')
         ORDER BY p.updated_at DESC, p.id DESC`,
        [ctx.organizationId]
      )
    ).rows;
    const siteUrl = storefrontSiteUrl();
    const brandPaths = await publicBrandPaths(this.database, ctx.organizationId, this.logger);
    const localizedEntries = (path: string, details = '') => {
      const serbianUrl = `${siteUrl}${path}`;
      const englishUrl = `${siteUrl}/en${path === '/' ? '' : path}`;
      const serbianRegions = [
        'sr',
        ...['RS', 'ME', 'MK', 'BA', 'HR', 'BG', 'SI', 'AL', 'RO', 'HU', 'GR'].map(
          (country) => `sr-${country}`
        )
      ];
      const alternates =
        serbianRegions
          .map(
            (code) =>
              `<xhtml:link rel="alternate" hreflang="${code}" href="${escapeXml(serbianUrl)}"/>`
          )
          .join('') +
        `<xhtml:link rel="alternate" hreflang="en" href="${escapeXml(englishUrl)}"/><xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(serbianUrl)}"/>`;
      return [serbianUrl, englishUrl]
        .map((url) => `<url><loc>${escapeXml(url)}</loc>${alternates}${details}</url>`)
        .join('');
    };
    const staticEntries = [
      '/',
      '/catalog',
      '/kolekcije-satova',
      '/magazin/brendovi/orient',
      '/magazin/brendovi/orient-star',
      '/magazin/brendovi/daniel-klein',
      '/magazin/brendovi/casio',
      '/magazin/brendovi/q-q',
      '/magazin/clanci/g-shock-analogni-2500',
      '/magazin/clanci/orient-jesen-zima-2026',
      '/magazin/clanci/orient-mako-40-boje-2026',

      '/muski-satovi',
      '/zenski-satovi',
      '/naocare',
      '/baterije',
      '/daljinski',
      '/about',
      '/contact',
      '/faq',
      '/usluge',
      '/usluge/lasersko-graviranje',
      '/usluge/zamena-baterije-sata',
      '/usluge/zamena-narukvice-sata',
      '/usluge/skracivanje-narukvice-sata',
      '/usluge/programiranje-daljinskih-upravljaca',
      '/graviranje',
      ...(await publicLandingPages(this.database.pool, ctx.organizationId)).map(
        (page) => page.path
      ),
      ...brandPaths
    ]
      .map((path) => localizedEntries(path))
      .join('');
    const entries = rows
      .map((row) => {
        const productPath = `/product/${encodeURIComponent(row.slug)}`;
        const images = (Array.isArray(row.images) ? row.images : [])
          .filter(Boolean)
          .slice(0, 1)
          .map((image) => `<image:image><image:loc>${escapeXml(image)}</image:loc></image:image>`)
          .join('');
        return localizedEntries(
          productPath,
          `<lastmod>${sitemapLastmod(row.updated_at)}</lastmod>${images}`
        );
      })
      .join('');
    const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" xmlns:xhtml="http://www.w3.org/1999/xhtml">${staticEntries}${entries}</urlset>`;
    await this.redis.client.set(cacheKey, xml, 'EX', 3600);
    response.type('application/xml').setHeader('Cache-Control', 'public, max-age=3600').send(xml);
  }

  @Get('merchant-feed.xml')
  async merchantFeed(@Req() request: Request, @Res() response: Response): Promise<void> {
    const ctx = this.publicContext(request);
    const cacheKey = `catalog:merchant-feed:v3:${ctx.organizationId}`;
    const cached = await this.redis.client.get(cacheKey);
    if (cached) {
      response
        .type('application/xml')
        .setHeader('Cache-Control', 'public, max-age=3600')
        .send(cached);
      return;
    }

    const rows = (
      await this.database.pool.query<{
        product_id: string;
        variant_id: string;
        name: string;
        slug: string;
        description: string | null;
        item_condition: string;
        brand: string | null;
        category: string | null;
        department: string | null;
        sku: string | null;
        barcode: string | null;
        mpn: string | null;
        price: number;
        currency: string;
        available_quantity: number;
        images: Array<{ url: string }>;
      }>(
        `SELECT p.id AS product_id, v.id AS variant_id, p.name, p.slug, p.description, p.item_condition,
                b.name AS brand, c.name AS category, d.name AS department, v.sku, v.barcode, v.mpn,
                COALESCE(active_sale.amount_minor, v.current_price_amount) AS price, v.currency,
                COALESCE(inventory.quantity, 0)::int AS available_quantity,
                COALESCE(media.items, '[]'::jsonb) AS images
         FROM products p
         JOIN product_variants v ON v.product_id = p.id AND v.organization_id = p.organization_id
           AND v.deleted_at IS NULL AND v.active AND v.published
         LEFT JOIN LATERAL (
           SELECT amount_minor FROM variant_prices
           WHERE organization_id = p.organization_id AND variant_id = v.id AND price_type = 'sale'
             AND valid_from <= now() AND cancelled_at IS NULL AND (valid_until IS NULL OR valid_until > now())
           ORDER BY valid_from DESC, created_at DESC LIMIT 1
         ) active_sale ON true
         LEFT JOIN brands b ON b.id = p.brand_id AND b.organization_id = p.organization_id
         LEFT JOIN categories c ON c.id = p.primary_category_id AND c.organization_id = p.organization_id
         LEFT JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id
         LEFT JOIN LATERAL (
           SELECT SUM(quantity)::integer AS quantity FROM inventory_balances
           WHERE organization_id = p.organization_id AND variant_id = v.id
         ) inventory ON true
         LEFT JOIN LATERAL (
           SELECT jsonb_agg(jsonb_build_object('url', ma.public_url) ORDER BY pm.is_primary DESC, pm.position ASC, pm.id) AS items
           FROM product_media pm JOIN media_assets ma ON ma.id = pm.media_asset_id AND ma.status = 'ready'
           WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id
         ) media ON true
         WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND p.active AND p.published
         ORDER BY p.updated_at DESC, p.id, v.id`,
        [ctx.organizationId]
      )
    ).rows;
    const siteUrl = storefrontSiteUrl();
    const items = rows
      .map((row) => {
        const title = [row.brand, row.name].filter(Boolean).join(' ').trim();
        const images = Array.isArray(row.images)
          ? row.images.map((image) => image?.url).filter(Boolean)
          : [];
        const primaryImage = images[0];
        const additionalImages = images
          .slice(1)
          .map((image) => `<g:additional_image_link>${escapeXml(image)}</g:additional_image_link>`)
          .join('');
        const productType = [row.department, row.category].filter(Boolean).join(' > ');
        const identifier = row.barcode
          ? `<g:gtin>${escapeXml(row.barcode)}</g:gtin>`
          : '<g:identifier_exists>false</g:identifier_exists>';
        return `<item><g:id>${escapeXml(row.variant_id)}</g:id><g:item_group_id>${escapeXml(row.product_id)}</g:item_group_id><title>${escapeXml(title)}</title><description>${escapeXml(merchantDescription(row.description ? publicCatalogText(row.description) : null, title))}</description><link>${escapeXml(`${siteUrl}/product/${encodeURIComponent(row.slug)}`)}</link>${primaryImage ? `<g:image_link>${escapeXml(primaryImage)}</g:image_link>` : ''}${additionalImages}<g:availability>${row.available_quantity > 0 ? 'in_stock' : 'out_of_stock'}</g:availability><g:price>${escapeXml(`${(row.price / 100).toFixed(2)} ${row.currency}`)}</g:price><g:condition>${merchantCondition(row.item_condition)}</g:condition>${row.brand ? `<g:brand>${escapeXml(row.brand)}</g:brand>` : ''}${identifier}${row.mpn ? `<g:mpn>${escapeXml(row.mpn)}</g:mpn>` : ''}${row.sku ? `<g:sku>${escapeXml(row.sku)}</g:sku>` : ''}${productType ? `<g:product_type>${escapeXml(productType)}</g:product_type>` : ''}<g:shipping><g:country>RS</g:country><g:service>Standardna dostava</g:service><g:price>${this.config.STOREFRONT_SHIPPING_COST_RSD.toFixed(2)} RSD</g:price></g:shipping></item>`;
      })
      .join('');
    const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>DajaShop Merchant Feed</title><link>${escapeXml(siteUrl)}</link><description>DajaShop proizvodi</description>${items}</channel></rss>`;
    await this.redis.client.set(cacheKey, xml, 'EX', 3600);
    response.type('application/xml').setHeader('Cache-Control', 'public, max-age=3600').send(xml);
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('products/:slug/related')
  async relatedProducts(
    @Req() request: Request,
    @Param('slug') slug: string,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = this.publicContext(request);
    response.setHeader('Cache-Control', 'no-store');
    const g = catalogGeneration.getStore();
    if (g) return projectedRelated(this.database.pool, g, parseWithSchema(slugSchema, slug));
    const result = await new CatalogRepository(this.database.pool).listPublicProducts(ctx, {
      relatedTo: parseWithSchema(slugSchema, slug),
      limit: 12,
      sort: 'price_asc'
    });
    return { items: result.items };
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('products/:slug/variants')
  async productVariantGroup(
    @Req() request: Request,
    @Param('slug') slug: string,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = this.publicContext(request);
    const normalizedSlug = parseWithSchema(slugSchema, slug);
    response.setHeader('Cache-Control', 'no-store');
    return publicCatalogResponse(
      this.config.PUBLIC_CATALOG_CACHE_V2,
      request,
      response,
      `${ctx.organizationId}:variants:${normalizedSlug}`,
      async () => {
        const g = catalogGeneration.getStore();
        const group = g
          ? await projectedGroup(this.database.pool, g, normalizedSlug, false)
          : await new CatalogRepository(this.database.pool).publicVariantGroup(
              ctx,
              normalizedSlug,
              false
            );
        if (!group) throw new NotFoundException('Product not found');
        return group;
      }
    );
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('products/:slug')
  async productBySlug(
    @Req() request: Request,
    @Param('slug') slug: string,
    @Res({ passthrough: true }) response: Response,
    @Query('realtime') realtime?: string,
    @Query('variant') variant?: string
  ) {
    const ctx = this.publicContext(request);
    const normalizedSlug = parseWithSchema(slugSchema, slug);
    const repository = new CatalogRepository(this.database.pool);
    response.setHeader('Cache-Control', 'no-store');
    const generation = catalogGeneration.getStore();
    if (generation) {
      const projectedAt = performance.now();
      const selected = variant ? parseWithSchema(uuidSchema, variant) : undefined;
      const entry = await this.productReads(
        JSON.stringify([generation.org, generation.id, normalizedSlug, selected]),
        () => projectedProductEntry(this.database.pool, generation, normalizedSlug, selected)
      );
      if (!entry) {
        if (!selected) {
          const redirect = await repository.getPublicProductRedirect(ctx, normalizedSlug);
          if (redirect) return { redirectTo: '/product/' + encodeURIComponent(redirect) };
          if (realtime === '1') return null;
        }
        throw new NotFoundException('Product not found');
      }
      return replyCatalog(request, response, entry, 'projection', projectedAt);
    }
    const loadGroup = async () => {
      try {
        return (
          (await repository.publicVariantGroup(ctx, normalizedSlug, true)) || {
            items: [],
            groupId: null
          }
        );
      } catch (error) {
        // Let the product open and the selector retry independently.
        this.logger.warn({ err: error, slug: normalizedSlug }, 'Public variant group unavailable');
        return undefined;
      }
    };
    if (variant) {
      const id = parseWithSchema(uuidSchema, variant);
      const [product, variantGroup] = await Promise.all([
        repository.getPublicProductBySlug(ctx, normalizedSlug, undefined, id),
        loadGroup()
      ]);
      if (!product) throw new NotFoundException('Product variant not found');
      return { ...product, variantGroup };
    }
    const load = async () => {
      const product = await repository.getPublicProductBySlug(ctx, normalizedSlug);
      if (product) return product;
      const redirectTo = await repository.getPublicProductRedirect(ctx, normalizedSlug);
      return redirectTo ? { redirectTo: `/product/${redirectTo}` } : null;
    };
    const started = performance.now();
    const force = realtime === '1' || bypassCatalogCache(request);
    if (!this.config.PUBLIC_CATALOG_CACHE_V2) {
      const [product, variantGroup] = await Promise.all([load(), loadGroup()]);
      if (!product && realtime !== '1') throw new NotFoundException('Product not found');
      return product && !('redirectTo' in product) ? { ...product, variantGroup } : product;
    }
    const cacheKey = productCacheKey(ctx.organizationId, normalizedSlug);
    const epochKey = productCacheEpoch(ctx.organizationId);
    const readDetail = async (current: () => boolean) => {
      const redisRead = force
        ? null
        : await this.catalogDelivery.readPublicProductCache(cacheKey, epochKey);
      if (redisRead?.[0] && current()) {
        try {
          const entry = JSON.parse(redisRead[0]) as ReturnType<typeof catalogEntry>;
          if (entry.freshUntil > Date.now()) return { entry, source: 'redis' };
        } catch {
          /* An invalid cache entry is a miss. */
        }
      }
      const generatedAt = Date.now();
      const value = await load();
      if (!value || ('redirectTo' in value && typeof value.redirectTo === 'string'))
        return { value };
      const entry = catalogEntry(value, generatedAt);
      const ttl = entry.freshUntil - Date.now();
      if (redisRead && current() && ttl > 0) {
        const encoded = JSON.stringify(entry);
        if (Buffer.byteLength(encoded) <= 256 * 1024) {
          this.catalogDelivery.rememberPublicProductCache(
            cacheKey,
            epochKey,
            redisRead[1],
            ttl,
            encoded
          );
        }
      }
      return { entry, source: 'database' };
    };
    // Redis caches just this product. A cached sibling must never decide which
    // members are public now. Coalesce both reads for simultaneous visitors.
    const [result, variantGroup] = await readPublicCatalog(
      `${ctx.organizationId}:product:${normalizedSlug}${force ? ':refresh' : ''}`,
      (current) => Promise.all([readDetail(current), loadGroup()])
    );
    if (result.entry) {
      if (!variantGroup) return result.entry.value;
      const { value, generatedAt, freshUntil } = result.entry;
      const combined = catalogEntry(
        { ...value, variantGroup },
        generatedAt,
        freshUntil - generatedAt
      );
      return replyCatalog(request, response, combined, result.source, started);
    }
    if (!result.value && realtime !== '1') throw new NotFoundException('Product not found');
    return result.value;
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('brands')
  async brands(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const ctx = this.publicContext(request);
    return publicCatalogResponse(
      this.config.PUBLIC_CATALOG_CACHE_V2,
      request,
      response,
      ctx.organizationId + ':brands',
      () => new CatalogRepository(this.database.pool).listBrands(ctx),
      300_000
    );
  }

  @UseInterceptors(CatalogProjectionService)
  @Get('categories')
  async categories(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const ctx = this.publicContext(request);
    return publicCatalogResponse(
      this.config.PUBLIC_CATALOG_CACHE_V2,
      request,
      response,
      ctx.organizationId + ':categories',
      () => new CatalogRepository(this.database.pool).listCategories(ctx),
      300_000
    );
  }

  private publicContext(request: Request) {
    if (!this.config.PUBLIC_ORGANIZATION_ID) {
      return resolveRequestContext(request);
    }
    return resolvePublicRequestContext(request, this.config.PUBLIC_ORGANIZATION_ID);
  }
}

@Controller()
export class StaffCatalogController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(REDIS) private readonly redis: RedisConnection,
    private readonly realtime: RealtimeGateway,
    private readonly productAlerts: ProductAlertService,
    @Inject(CatalogDeliveryService) private readonly catalogDelivery: CatalogDeliveryService
  ) {}

  private variantGroupContext(request: Request) {
    const ctx = resolveRequestContext(request);
    if (!ctx.isOwner) requirePermission(ctx, 'catalog.variant_groups.manage');
    return ctx;
  }

  private homeHeroContext(request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    return ctx;
  }

  @Get('admin/home/hero-slides')
  async adminHomeHeroSlides(@Req() request: Request) {
    return readHomeHeroSettings(this.database.pool, this.homeHeroContext(request).organizationId);
  }

  @Put('admin/home/hero-slides')
  async saveHomeHeroSlides(@Req() request: Request, @Body() body: unknown) {
    const ctx = this.homeHeroContext(request);
    const input = parseWithSchema(homeHeroSlidesSchema, body);
    const transactions = new TransactionManager(this.database.pool, this.logger);
    const { saved, removedIds } = await transactions.run((client) =>
      writeHomeHeroSettings(client, ctx.organizationId, input)
    );
    for (const mediaId of removedIds) {
      await transactions
        .run((client) =>
          new MediaRepository(client).discardUnreferenced(
            ctx,
            mediaId,
            new R2MediaStorageAdapter(this.config)
          )
        )
        .catch((error) =>
          this.logger.warn({ err: error, mediaId }, 'Saved banner media cleanup failed')
        );
    }

    return saved;
  }

  @Get('admin/variant-groups')
  async variantGroups(@Req() request: Request) {
    const ctx = this.variantGroupContext(request);
    return groupOverview(await loadGroupState(this.database.pool, ctx.organizationId));
  }

  @Get('admin/variant-groups/:key')
  async variantGroup(@Req() request: Request, @Param('key') key: string) {
    const result = await this.variantGroups(request);
    const group = result.groups.find((item) => item.key === key);
    if (!group) throw new ResourceNotFoundError('Variant group');
    return { group, products: result.products, assignments: result.assignments };
  }

  @Post('admin/variant-groups')
  async saveVariantGroup(@Req() request: Request, @Body() body: unknown) {
    const ctx = this.variantGroupContext(request);
    const result = await mutateGroups(this.database.pool, ctx, 'save', groupSaveSchema.parse(body));
    this.realtime.publish({
      organizationId: ctx.organizationId,
      event: 'catalog.variant-groups.updated',
      payload: { revision: result.revision }
    });
    return result;
  }

  @Post('admin/variant-groups/:key/reset')
  async resetVariantGroup(
    @Req() request: Request,
    @Param('key') key: string,
    @Body() body: unknown
  ) {
    const ctx = this.variantGroupContext(request);
    const result = await mutateGroups(this.database.pool, ctx, 'reset', {
      key,
      ...groupRevisionSchema.parse(body)
    });
    this.realtime.publish({
      organizationId: ctx.organizationId,
      event: 'catalog.variant-groups.updated',
      payload: { revision: result.revision }
    });
    return result;
  }

  @Delete('admin/variant-groups/:key')
  async deleteVariantGroup(
    @Req() request: Request,
    @Param('key') key: string,
    @Body() body: unknown
  ) {
    const ctx = this.variantGroupContext(request);
    const result = await mutateGroups(this.database.pool, ctx, 'delete', {
      key,
      ...groupRevisionSchema.parse(body)
    });
    this.realtime.publish({
      organizationId: ctx.organizationId,
      event: 'catalog.variant-groups.updated',
      payload: { revision: result.revision }
    });
    return result;
  }

  @Post('admin/variant-groups/products/:id/automatic')
  async resetProductVariantGroup(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown
  ) {
    const ctx = this.variantGroupContext(request);
    const result = await mutateGroups(this.database.pool, ctx, 'product-reset', {
      key: uuidSchema.parse(id),
      ...groupRevisionSchema.parse(body)
    });
    this.realtime.publish({
      organizationId: ctx.organizationId,
      event: 'catalog.variant-groups.updated',
      payload: { revision: result.revision }
    });
    return result;
  }

  @Post('supplier-links/preview')
  async previewSupplier(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const input = z
      .object({
        provider: z.enum(['ekka', 'bultime', 'linkel', 'milano', 'timezone', 'qandq']),
        url: z.string().trim().url()
      })
      .parse(body);
    const url =
      input.provider === 'ekka'
        ? normalizeEkkaUrl(input.url)
        : input.provider === 'bultime'
          ? normalizeBultimeUrl(input.url)
          : input.provider === 'linkel'
            ? normalizeLinkelUrl(input.url)
            : normalizeAdditionalUrl(input.provider, input.url);
    if (!url) throw new ValidationFailedError('Link dobavljača je obavezan');
    if (input.provider === 'linkel' || input.provider === 'qandq')
      return { status: 'unverified', url, message: 'Sačuvaj link da bi ga DAJA Studio proverio.' };
    const lease = await acquireSupplierLease(this.database.pool, input.provider, 'preview');
    if (!lease)
      return {
        status: 'unverified',
        url,
        message: 'Provera je odložena zbog ručne pauze ili zauzetosti sistema.'
      };
    try {
      const result = await previewSupplierLink(input.provider, url);
      return { ...result, url };
    } finally {
      await this.database.pool.query('DELETE FROM supplier_check_leases WHERE token=$1', [lease]);
    }
  }

  @Get('supplier-links/versions')
  supplierVersions(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    response.setHeader('Cache-Control', 'private, no-store');
    return { versions: supplierPanelVersions(ctx.organizationId) };
  }

  @Get('supplier-links/providers')
  async supplierProviders(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return { items: await supplierProviderSummary(this.database.pool, ctx.organizationId) };
  }

  @Get('supplier-links/stock-changes')
  @ApiQuery({ name: 'kind', required: false, enum: [...CHANGE_KINDS] })
  @ApiQuery({ name: 'before', required: false, type: String })
  @ApiQuery({ name: 'reviewed', required: false, enum: ['true', 'false'] })
  async supplierChanges(
    @Req() request: Request,
    @Query() query: Record<string, string>,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const input = z
      .object({
        kind: z.enum(CHANGE_KINDS).optional(),
        before: stockChangeId.optional(),
        reviewed: z.enum(['true', 'false']).optional()
      })
      .parse(query);
    response.setHeader('Cache-Control', 'private, no-store');
    return supplierStockChanges(
      this.database.pool,
      ctx.organizationId,
      ctx.userId,
      input.kind,
      input.before,
      input.reviewed === 'true'
    );
  }

  @Post('supplier-links/stock-changes/read')
  @contractBody(stockReadsSchema)
  async readSupplierChanges(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const { ids } = stockReadsSchema.parse(body);
    await markSupplierChangesRead(this.database.pool, ctx.organizationId, ctx.userId, ids);
    return { ok: true };
  }

  @Get('supplier-links/states')
  async supplierCurrentStates(@Req() request: Request, @Query() query: Record<string, string>) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const input = z
      .object({
        afterRevision: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        includeLegacy: z.enum(['true', 'false']).default('false')
      })
      .parse(query);
    return supplierStates(
      this.database.pool,
      ctx.organizationId,
      input.afterRevision,
      input.limit,
      input.includeLegacy === 'true',
      this.isCatalogContributor(ctx) ? ctx.userId : undefined
    );
  }

  private async supplierManager(request: Request) {
    const ctx = resolveRequestContext(request);
    if (!(await canManageSupplierChecks(this.database, ctx, this.config.STOREFRONT_ADMIN_EMAILS)))
      throw new ForbiddenException('Nemate dozvolu za upravljanje proverama dobavljača');
    return ctx;
  }

  @Post('supplier-links/:id/reactivate')
  async supplierReactivate(@Req() request: Request, @Param('id') id: string) {
    const ctx = await this.supplierManager(request);
    return supplierLinkActions(this.database.pool, ctx.organizationId, {
      action: 'reactivate',
      ids: [z.string().uuid().parse(id)]
    });
  }

  @Post('supplier-links/providers/:code/probe')
  async supplierProbe(@Req() request: Request, @Param('code') code: string) {
    await this.supplierManager(request);
    await requestSupplierProbe(this.database.pool, code);
    return { accepted: true };
  }

  @Post('supplier-links/providers/pause')
  async supplierPause(@Req() request: Request, @Body() body: unknown) {
    const ctx = await this.supplierManager(request);
    const input = z
      .object({
        providers: z.array(z.enum(ALL_PROVIDERS)).min(1).max(6),
        mode: z.enum(['all', 'schedule']),
        until: z.string().datetime({ offset: true }).nullable(),
        reason: z.string().trim().max(500).optional()
      })
      .parse(body);
    await pauseSuppliers(this.database.pool, input, ctx.userId);
    return { accepted: true };
  }

  @Post('supplier-links/providers/resume')
  async supplierResume(@Req() request: Request, @Body() body: unknown) {
    await this.supplierManager(request);
    const input = z.object({ providers: z.array(z.enum(ALL_PROVIDERS)).min(1).max(6) }).parse(body);
    await resumeSuppliers(this.database.pool, input.providers);
    return { accepted: true };
  }

  @Post('supplier-links/actions')
  async supplierActions(@Req() request: Request, @Body() body: unknown) {
    const ctx = await this.supplierManager(request);
    const input = z
      .object({
        ids: z.array(z.string().uuid()).min(1).max(50),
        action: z.enum(['check', 'disable', 'reactivate']),
        bulk: z.boolean().optional(),
        reason: z.string().trim().max(500).optional()
      })
      .parse(body);
    return supplierLinkActions(this.database.pool, ctx.organizationId, input);
  }

  private supplierFilters(query: Record<string, string>) {
    return z
      .object({
        provider: z.enum(ALL_PROVIDERS).optional(),
        providers: z
          .string()
          .max(120)
          .transform((value) => value.split(','))
          .pipe(z.array(z.enum(ALL_PROVIDERS)).min(1).max(ALL_PROVIDERS.length))
          .optional(),
        status: z
          .enum([
            'available',
            'missing',
            'unverified',
            'disabled',
            'checking',
            'paused',
            'waiting_confirmation'
          ])
          .optional(),
        search: z.string().max(240).optional(),
        brandId: z.string().uuid().optional(),
        departmentId: z.string().uuid().optional(),
        stock: z.enum(['in_stock', 'out_of_stock', 'unknown']).optional(),
        visibility: z.enum(['visible', 'hidden']).optional(),
        metric: z.enum(SUPPLIER_METRICS).optional(),
        availability: z.enum(SUPPLIER_AVAILABILITY).optional(),
        checkAge: z.enum(SUPPLIER_CHECK_AGE).optional(),
        linkCount: z.enum(SUPPLIER_LINK_COUNT).optional(),
        schedule: z.enum(SUPPLIER_SCHEDULE).optional(),
        price: z.enum(SUPPLIER_PRICE).optional(),
        alternative: z
          .enum(['true', 'false'])
          .optional()
          .transform((value) => value === 'true'),
        attention: z
          .enum(['true', 'false'])
          .optional()
          .transform((value) => value === 'true'),
        sort: z.enum(['name', 'number', 'last', 'next']).default('next'),
        direction: z.enum(['asc', 'desc']).default('asc'),
        page: z.coerce.number().int().min(1).max(100000).default(1)
      })
      .parse(query);
  }

  @Get('supplier-links/links')
  @SupplierLinkQueryParameters()
  async supplierLinks(@Req() request: Request, @Query() query: Record<string, string>) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return supplierLinksList(this.database.pool, ctx.organizationId, this.supplierFilters(query));
  }

  @Get('supplier-links/links/export')
  @SupplierLinkQueryParameters()
  async supplierLinksExport(
    @Req() request: Request,
    @Query() query: Record<string, string>,
    @Res() response: Response
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const result = await supplierLinksList(
      this.database.pool,
      ctx.organizationId,
      this.supplierFilters(query),
      true
    );
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader('Content-Disposition', 'attachment; filename="dobavljaci.csv"');
    response.send(supplierCsv(result.items));
  }

  @Get('supplier-links/providers/:code/statistics')
  async supplierStatistics(
    @Req() request: Request,
    @Param('code') code: string,
    @Query() query: Record<string, string>
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const provider = z.enum(['all', ...ALL_PROVIDERS]).parse(code);
    const period = z.enum(['24h', '7d', '30d']).default('24h').parse(query.period);
    return supplierStatistics(this.database.pool, ctx.organizationId, provider, period);
  }

  @Get('supplier-links/timeline')
  async supplierTimeline(@Req() request: Request, @Query() query: Record<string, string>) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return supplierTimeline(
      this.database.pool,
      ctx.organizationId,
      z.coerce.number().int().min(1).max(60).default(60).parse(query.minutes)
    );
  }

  @Get('supplier-links/exchange-rate')
  async supplierExchangeRate(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return {
      base: 'EUR',
      quote: 'RSD',
      middleRate: await currentEurRsdMiddleRate(),
      source: 'NBS'
    };
  }

  private publishCatalogTaxonomy(
    organizationId: string,
    collection: 'departments' | 'brands' | 'categories' | 'spec_keys'
  ): void {
    this.realtime.publish({
      organizationId,
      event: 'catalog.taxonomy.updated',
      payload: { collections: [collection] }
    });
  }

  @Get('departments')
  async listDepartments(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return (
      await this.database.pool.query(
        `SELECT id, name, slug, sort_order AS "sortOrder", active
       FROM departments WHERE organization_id = $1 AND deleted_at IS NULL ORDER BY sort_order, name`,
        [ctx.organizationId]
      )
    ).rows;
  }

  @Post('departments')
  async createDepartment(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(departmentSchema, body);
    const result = await this.database.pool.query(
      `INSERT INTO departments (organization_id, name, slug, sort_order, active)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, slug, sort_order AS "sortOrder", active`,
      [
        ctx.organizationId,
        input.name,
        input.slug ?? slugifyLocal(input.name),
        input.sortOrder ?? 0,
        input.active ?? true
      ]
    );
    this.publishCatalogTaxonomy(ctx.organizationId, 'departments');
    return result.rows[0];
  }

  @Patch('departments/:id')
  async updateDepartment(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const departmentId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(departmentSchema.partial(), body);
    const result = await this.database.pool.query(
      `UPDATE departments SET name = COALESCE($3, name), slug = COALESCE($4, slug),
       sort_order = COALESCE($5, sort_order), active = COALESCE($6, active), updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
       RETURNING id, name, slug, sort_order AS "sortOrder", active`,
      [
        ctx.organizationId,
        departmentId,
        input.name ?? null,
        input.slug ?? null,
        input.sortOrder ?? null,
        input.active ?? null
      ]
    );
    if (result.rowCount !== 1) throw new TenantAccessDeniedError();
    this.publishCatalogTaxonomy(ctx.organizationId, 'departments');
    return result.rows[0];
  }

  @Post('admin/catalog/save')
  async saveAdminProduct(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(adminProductSaveSchema, body);
    if (input.id) await this.assertContributorOwnsProduct(ctx, input.id);
    if (input.reviewNote !== undefined) this.requireWorkforceManager(ctx);
    const pieces = input.stock.pieces.map((piece) => ({
      ...piece,
      epc: piece.epc ? normalizeEpc(piece.epc) : ''
    }));
    const previousEpc = input.previousEpc ? normalizeEpc(input.previousEpc) : '';
    const nextEpc = pieces[0]?.epc || '';
    if (pieces.length !== input.stock.quantity)
      throw new ValidationFailedError('Broj komada ne odgovara količini.');
    if (
      new Set(pieces.filter((piece) => piece.epc).map((piece) => piece.epc)).size !==
      pieces.filter((piece) => piece.epc).length
    ) {
      throw new ValidationFailedError('Svaki fizički komad mora imati različit EPC.');
    }
    const registeringPieces = pieces.filter(
      (piece, index) => piece.epc && (index > 0 || !input.id || previousEpc !== piece.epc)
    );
    if (registeringPieces.length || previousEpc !== nextEpc) requirePermission(ctx, 'rfid.assign');
    if (
      registeringPieces.some((piece) => piece.locationId) ||
      (pieces[0]?.locationId &&
        (!input.id || input.stock.reconcileQuantity || input.stock.persistPlacement))
    )
      requirePermission(ctx, 'inventory.adjust');
    if (input.sale?.price) {
      if (input.sale.price.priceType !== 'sale')
        throw new ValidationFailedError('Nevažeći tip akcijske cene.');
      const from = input.sale.price.validFrom ? new Date(input.sale.price.validFrom) : new Date();
      const until = input.sale.price.validUntil ? new Date(input.sale.price.validUntil) : null;
      if (!until || until <= from || until <= new Date())
        throw new ValidationFailedError('Sale end must be after its start and in the future');
    }
    if (input.cost && input.cost.priceType !== 'cost')
      throw new ValidationFailedError('Nevažeći tip nabavne cene.');
    const primaryMedia = input.media.find((image) => image.isPrimary);
    if (input.media.filter((image) => image.isPrimary).length > 1)
      throw new ValidationFailedError('Samo jedna slika može biti glavna.');
    if (primaryMedia)
      await ensurePrimaryMediaThumbnail({
        config: this.config,
        database: this.database,
        organizationId: ctx.organizationId,
        mediaId: primaryMedia.mediaId
      });
    const requestKey = `admin-product-save:${ctx.userId}:${input.requestId}`;
    const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const saved = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        // Serialize retries before creating anything. A lost HTTP response must
        // never create another product, stock adjustment, price or RFID piece.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `${ctx.organizationId}:${requestKey}`
        ]);
        type SaveResult = {
          productId: string;
          variantId: string;
          slug: string;
          previousSlug: string;
          epcs: string[];
          staleMediaKeys: string[];
          removedMediaIds: string[];
          stockAdded: boolean;
          saleChanged: boolean;
          previousPriceAmount: number | null;
          currentPriceAmount: number;
        };
        const replay = await client.query<{ request_hash: string; response_payload: SaveResult }>(
          `SELECT request_hash, response_payload FROM idempotency_records WHERE organization_id=$1 AND idempotency_key=$2 AND status='completed'`,
          [ctx.organizationId, requestKey]
        );
        if (replay.rows[0]) {
          if (replay.rows[0].request_hash !== requestHash)
            throw new ResourceConflictError(
              'Isti zahtev za čuvanje ne može imati različite podatke.'
            );
          return replay.rows[0].response_payload;
        }
        const catalog = new CatalogRepository(client);
        const audit = new AuditRepository(client);
        const outbox = new OutboxRepository(client);
        const inventory = new InventoryRepository(client);
        const rfid = new RfidRepository(client);
        const sync = new OperationalSyncProjector(client);
        if (input.id) {
          const locked = await client.query(
            `SELECT id FROM products WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
            [ctx.organizationId, input.id]
          );
          if (!locked.rows[0]) throw new TenantAccessDeniedError();
          if (this.isCatalogContributor(ctx)) {
            const own = await client.query(
              `SELECT 1 FROM products WHERE organization_id=$1 AND id=$2 AND created_by_user_id=$3`,
              [ctx.organizationId, input.id, ctx.userId]
            );
            if (!own.rows[0]) throw new TenantAccessDeniedError();
          }
        }
        const before = input.id ? await catalog.getProduct(ctx, input.id) : null;
        const product = input.id
          ? await catalog.patchProduct(ctx, input.id, input.product)
          : await catalog.createProduct(ctx, input.product);
        const productId = product.id;
        if (!input.id)
          await client.query(
            `UPDATE products SET created_by_user_id=$3 WHERE organization_id=$1 AND id=$2`,
            [ctx.organizationId, productId, ctx.userId]
          );
        else
          await client.query(
            `UPDATE products SET quality_review_status='pending', quality_review_note=NULL, quality_reviewed_by_user_id=NULL, quality_reviewed_at=NULL WHERE organization_id=$1 AND id=$2 AND quality_review_status<>'pending'`,
            [ctx.organizationId, productId]
          );
        for (const provider of [
          'supplier',
          'bultime',
          'linkel',
          'milano',
          'timezone',
          'qandq'
        ] as const) {
          const value = input.product[`${provider}Url`];
          // A new product cannot have a supplier link to clear.
          if (value === undefined || (!input.id && !value)) continue;
          if (provider === 'supplier')
            await saveEkkaLink(client, ctx.organizationId, productId, value);
          else if (provider === 'bultime')
            await saveBultimeLink(client, ctx.organizationId, productId, value);
          else if (provider === 'linkel')
            await saveLinkelLink(client, ctx.organizationId, productId, value);
          else await saveAdditionalLink(client, ctx.organizationId, productId, provider, value);
        }
        if (before && before.slug !== product.slug)
          await client.query(
            `INSERT INTO product_slug_redirects (organization_id,product_id,old_slug) VALUES ($1,$2,$3) ON CONFLICT (organization_id,old_slug) DO UPDATE SET product_id=EXCLUDED.product_id,created_at=now()`,
            [ctx.organizationId, productId, before.slug]
          );
        await audit.append({
          ctx,
          aggregateType: 'product',
          aggregateId: productId,
          operation: before ? 'update' : 'create',
          ...(before ? { beforePayload: before } : {}),
          afterPayload: product
        });
        const requestedVariantId = input.variant.id;
        const variantInput = parseWithSchema(variantPatchSchema.omit({ epc: true }), input.variant);
        // A recovered legacy draft may know the product ID but not its variant.
        const existingVariant = requestedVariantId
          ? await catalog.getVariant(ctx, requestedVariantId)
          : input.id
            ? (
                await client.query<{ id: string }>(
                  `SELECT id FROM product_variants WHERE organization_id=$1 AND product_id=$2 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`,
                  [ctx.organizationId, productId]
                )
              ).rows[0]
            : null;
        if (
          existingVariant &&
          'productId' in existingVariant &&
          existingVariant.productId !== productId
        )
          throw new TenantAccessDeniedError();
        const changed = existingVariant
          ? await catalog.patchVariant(ctx, existingVariant.id, variantInput)
          : null;
        const variant =
          changed?.after ??
          (await catalog.createVariant(
            ctx,
            productId,
            parseWithSchema(variantCreateSchema, variantInput)
          ));
        await audit.append({
          ctx,
          aggregateType: 'variant',
          aggregateId: variant.id,
          operation: !changed ? 'create' : changed.priceChanged ? 'price_change' : 'update',
          ...(changed ? { beforePayload: changed.before } : {}),
          afterPayload: variant
        });
        if (changed?.priceChanged)
          await outbox.append({
            ctx,
            eventType: 'PriceChanged',
            aggregateType: 'variant',
            aggregateId: variant.id,
            payload: { variantId: variant.id, productId, price: variant.currentPriceAmount }
          });
        if (input.sale?.replace)
          await client.query(
            `UPDATE variant_prices SET cancelled_at=now() WHERE organization_id=$1 AND variant_id=$2 AND price_type='sale' AND cancelled_at IS NULL AND (valid_until IS NULL OR valid_until>now())`,
            [ctx.organizationId, variant.id]
          );
        for (const price of [input.sale?.replace ? input.sale.price : null, input.cost]) {
          if (price)
            await client.query(
              `INSERT INTO variant_prices (organization_id,variant_id,amount_minor,currency,price_type,valid_from,valid_until,created_by) VALUES ($1,$2,$3,$4,$5,COALESCE($6::timestamptz,now()),$7::timestamptz,$8)`,
              [
                ctx.organizationId,
                variant.id,
                price.amountMinor,
                price.currency,
                price.priceType,
                price.validFrom ?? null,
                price.validUntil ?? null,
                ctx.userId
              ]
            );
        }
        const epcs = new Set<string>(
          [previousEpc, ...pieces.map((piece) => piece.epc)].filter(Boolean)
        );
        if (previousEpc && previousEpc !== nextEpc) {
          let tag;
          try {
            tag = await rfid.getTagByEpc(ctx, previousEpc);
          } catch (error) {
            if (!(error instanceof ResourceNotFoundError)) throw error;
          }
          if (tag && (tag.variantId || tag.inventoryItemId)) {
            const owner = await client.query(
              `SELECT 1 FROM rfid_tags t LEFT JOIN inventory_items item ON item.organization_id=t.organization_id AND item.id=t.inventory_item_id WHERE t.organization_id=$1 AND t.id=$2 AND COALESCE(t.variant_id,item.variant_id)=$3`,
              [ctx.organizationId, tag.id, variant.id]
            );
            if (!owner.rows[0])
              throw new ResourceConflictError('Prethodni EPC pripada drugom artiklu.');
            const unassigned = await rfid.unassignTag(ctx, {
              tagId: tag.id,
              reason: 'EPC uklonjen ili zamenjen iz admin artikla'
            });
            await audit.append({
              ctx,
              aggregateType: 'rfid_tag',
              aggregateId: tag.id,
              operation: 'unassign',
              afterPayload: unassigned,
              reason: 'EPC uklonjen ili zamenjen iz admin artikla'
            });
            await outbox.append({
              ctx,
              eventType: 'RfidTagUnassigned',
              aggregateType: 'rfid_tag',
              aggregateId: tag.id,
              payload: { tagId: tag.id }
            });
          }
        }
        let stockAdded = false;
        for (const [index, piece] of pieces.entries()) {
          if (!piece.epc || (index === 0 && input.id && previousEpc === piece.epc)) continue;
          let tag;
          // A competing registration can hit the unique constraint; use a
          // savepoint so the enclosing complete save remains a valid transaction.
          let tagCreated = false;
          await client.query('SAVEPOINT admin_tag_create');
          try {
            tag = await rfid.createTag(ctx, { epc: piece.epc, variantId: variant.id });
            tagCreated = true;
          } catch (error) {
            if (!(error instanceof ResourceConflictError)) throw error;
            await client.query('ROLLBACK TO SAVEPOINT admin_tag_create');
            tag = await rfid.getTagByEpc(ctx, piece.epc);
          }
          await client.query('RELEASE SAVEPOINT admin_tag_create');
          if (tagCreated) {
            await audit.append({
              ctx,
              aggregateType: 'rfid_tag',
              aggregateId: tag.id,
              operation: 'create',
              afterPayload: tag
            });
            await outbox.append({
              ctx,
              eventType: 'RfidTagStatusChanged',
              aggregateType: 'rfid_tag',
              aggregateId: tag.id,
              payload: { tagId: tag.id, status: tag.status }
            });
          }
          if (tag.variantId && tag.variantId !== variant.id)
            throw new ResourceConflictError('EPC već pripada drugom artiklu.');
          if (tag.inventoryItemId) {
            const owner = await client.query(
              `SELECT 1 FROM inventory_items WHERE organization_id=$1 AND id=$2 AND variant_id=$3 AND deleted_at IS NULL`,
              [ctx.organizationId, tag.inventoryItemId, variant.id]
            );
            if (!owner.rows[0])
              throw new ResourceConflictError('EPC već pripada drugom fizičkom komadu.');
          } else if (piece.locationId) {
            const item = await inventory.createItem(ctx, {
              variantId: variant.id,
              locationId: piece.locationId,
              zoneId: piece.zoneId,
              binId: piece.binId,
              status: 'in_stock'
            });
            stockAdded = true;
            await audit.append({
              ctx,
              aggregateType: 'inventory_item',
              aggregateId: item.id,
              operation: 'create',
              afterPayload: item
            });
            await outbox.append({
              ctx,
              eventType: 'InventoryAdjusted',
              aggregateType: 'inventory_item',
              aggregateId: item.id,
              payload: {
                inventoryItemId: item.id,
                variantId: variant.id,
                locationId: item.currentLocationId,
                ...(item.currentZoneId ? { zoneId: item.currentZoneId } : {}),
                ...(item.currentBinId ? { binId: item.currentBinId } : {})
              }
            });
            const assigned = await rfid.assignTag(ctx, {
              tagId: tag.id,
              inventoryItemId: item.id,
              reason:
                index === 0
                  ? 'Unos proizvoda iz admin modala'
                  : 'Unos fizičkog komada iz admin modala'
            });
            await audit.append({
              ctx,
              aggregateType: 'rfid_tag',
              aggregateId: tag.id,
              operation: 'assign',
              afterPayload: assigned,
              reason: 'Unos fizičkog komada iz admin modala'
            });
            await outbox.append({
              ctx,
              eventType: 'RfidTagAssigned',
              aggregateType: 'rfid_tag',
              aggregateId: tag.id,
              payload: { tagId: tag.id, inventoryItemId: item.id }
            });
          }
        }
        const placement = pieces[0];
        const reconcile = !input.id || input.stock.reconcileQuantity;
        if (placement?.locationId && (reconcile || input.stock.persistPlacement)) {
          const balances = await client.query<{ quantity: number }>(
            `SELECT quantity FROM inventory_balances WHERE organization_id=$1 AND variant_id=$2 AND location_id=$3 FOR UPDATE`,
            [ctx.organizationId, variant.id, placement.locationId]
          );
          const current = balances.rows.reduce((sum, row) => sum + Number(row.quantity), 0);
          const target = reconcile ? input.stock.quantity : current;
          const delta = target - current;
          if (delta !== 0) {
            const balance = await inventory.adjust(ctx, {
              variantId: variant.id,
              locationId: placement.locationId,
              zoneId: placement.zoneId,
              binId: placement.binId,
              quantityDelta: delta,
              sourceType: 'admin_product_quantity_change',
              metadata: { previousQuantity: current, requestedQuantity: target }
            });
            stockAdded ||= delta > 0;
            await audit.append({
              ctx,
              aggregateType: 'inventory_balance',
              aggregateId: variant.id,
              operation: 'adjust',
              beforePayload: { ...balance, quantity: balance.previousQuantity },
              afterPayload: {
                ...balance,
                quantityDelta: delta,
                sourceType: 'admin_product_quantity_change',
                metadata: { previousQuantity: current, requestedQuantity: target }
              },
              reason: 'admin_product_quantity_change'
            });
            await outbox.append({
              ctx,
              eventType: 'InventoryAdjusted',
              aggregateType: 'variant',
              aggregateId: variant.id,
              payload: {
                variantId: variant.id,
                locationId: placement.locationId,
                quantityDelta: delta,
                quantity: balance.quantity,
                ...(placement.zoneId ? { zoneId: placement.zoneId } : {}),
                ...(placement.binId ? { binId: placement.binId } : {})
              }
            });
          }
        }
        for (const variantId of input.deletedVariantIds) {
          if (variantId === variant.id)
            throw new ValidationFailedError('Aktivna varijanta ne može biti obrisana.');
          const deleted = await catalog.getVariant(ctx, variantId);
          if (deleted.productId !== productId) throw new TenantAccessDeniedError();
          const tags = await client.query<{ epc: string }>(
            `UPDATE rfid_tags t SET deleted_at=now(),status='retired',inventory_item_id=NULL,variant_id=NULL,epc=CASE WHEN length(t.epc)%2=1 THEN '0'||t.epc ELSE t.epc END,version=version+1,updated_at=now() WHERE t.organization_id=$1 AND t.deleted_at IS NULL AND (t.variant_id=$2 OR EXISTS (SELECT 1 FROM inventory_items item WHERE item.id=t.inventory_item_id AND item.organization_id=t.organization_id AND item.variant_id=$2)) RETURNING epc`,
            [ctx.organizationId, variantId]
          );
          tags.rows.forEach((tag) => epcs.add(tag.epc));
          await client.query(
            `UPDATE product_variants SET deleted_at=now(),active=false,published=false,version=version+1,updated_at=now() WHERE organization_id=$1 AND id=$2`,
            [ctx.organizationId, variantId]
          );
          await sync.publishProductChange(ctx, productId, variantId, 'delete');
        }
        // Compare canonical links on the server, so unchanged images cause no
        // UPDATE, R2 work, repeated snapshot or extra client request.
        const existingMedia = (
          await client.query<{
            id: string;
            mediaId: string;
            position: number;
            isPrimary: boolean;
            altText: string | null;
          }>(
            `SELECT id,media_asset_id AS "mediaId",position,is_primary AS "isPrimary",alt_text AS "altText" FROM product_media WHERE organization_id=$1 AND product_id=$2`,
            [ctx.organizationId, productId]
          )
        ).rows;
        const removedMediaIds: string[] = [];
        for (const linkId of input.removedMediaLinkIds) {
          if (input.media.some((image) => image.linkId === linkId)) continue;
          const removed = await client.query<{ mediaId: string }>(
            `DELETE FROM product_media WHERE organization_id=$1 AND product_id=$2 AND id=$3 RETURNING media_asset_id AS "mediaId"`,
            [ctx.organizationId, productId, linkId]
          );
          removed.rows.forEach((image) => removedMediaIds.push(image.mediaId));
        }
        if (
          primaryMedia &&
          !existingMedia.some((image) => image.mediaId === primaryMedia.mediaId && image.isPrimary)
        )
          await client.query(
            `UPDATE product_media SET is_primary=false WHERE organization_id=$1 AND product_id=$2 AND is_primary`,
            [ctx.organizationId, productId]
          );
        for (const image of input.media) {
          const existing = image.linkId
            ? existingMedia.find(
                (link) => link.id === image.linkId && link.mediaId === image.mediaId
              )
            : existingMedia.find((link) => link.mediaId === image.mediaId);
          if (image.linkId && !existing) throw new TenantAccessDeniedError();
          if (
            existing &&
            existing.position === image.position &&
            existing.isPrimary === image.isPrimary &&
            (existing.altText || '') === image.altText
          )
            continue;
          const asset = await client.query(
            `SELECT id FROM media_assets WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
            [ctx.organizationId, image.mediaId]
          );
          if (!asset.rows[0]) throw new TenantAccessDeniedError();
          if (existing)
            await client.query(
              `UPDATE product_media SET position=$4,is_primary=$5,alt_text=$6 WHERE organization_id=$1 AND product_id=$2 AND id=$3`,
              [
                ctx.organizationId,
                productId,
                existing.id,
                image.position,
                image.isPrimary,
                image.altText
              ]
            );
          else
            await client.query(
              `INSERT INTO product_media (organization_id,product_id,media_asset_id,role,position,is_primary,alt_text) VALUES ($1,$2,$3,'gallery',$4,$5,$6)`,
              [
                ctx.organizationId,
                productId,
                image.mediaId,
                image.position,
                image.isPrimary,
                image.altText
              ]
            );
        }
        await client.query(
          `UPDATE product_media SET is_primary=true WHERE id=(SELECT id FROM product_media WHERE organization_id=$1 AND product_id=$2 ORDER BY position,id LIMIT 1) AND NOT EXISTS (SELECT 1 FROM product_media WHERE organization_id=$1 AND product_id=$2 AND is_primary)`,
          [ctx.organizationId, productId]
        );
        const relocated =
          before && before.slug !== product.slug
            ? await new MediaRepository(client).relocateProductMedia(
                ctx,
                { productId, previousSlug: before.slug, nextSlug: product.slug },
                () => new R2MediaStorageAdapter(this.config)
              )
            : { sourceKeys: [] };
        if (input.reviewNote !== undefined) {
          const review = await client.query(
            `UPDATE products SET quality_review_status='changes_requested',quality_review_note=$3,quality_reviewed_by_user_id=$4,quality_reviewed_at=now() WHERE organization_id=$1 AND id=$2 RETURNING quality_review_status AS "qualityReviewStatus",quality_review_note AS "qualityReviewNote",compensation_amount_minor AS "compensationAmountMinor"`,
            [ctx.organizationId, productId, input.reviewNote, ctx.userId]
          );
          await audit.append({
            ctx,
            aggregateType: 'product',
            aggregateId: productId,
            operation: 'quality_changes_requested',
            beforePayload: product,
            afterPayload: review.rows[0],
            reason: input.reviewNote
          });
        }
        await new StorefrontRepository(client).refreshProductSnapshots({
          organizationId: ctx.organizationId,
          productId
        });
        const variants = await client.query<{ id: string }>(
          `SELECT id FROM product_variants WHERE organization_id=$1 AND product_id=$2 AND deleted_at IS NULL`,
          [ctx.organizationId, productId]
        );
        for (const item of variants.rows)
          await sync.publishProductChange(
            ctx,
            productId,
            item.id,
            !input.id && item.id === variant.id ? 'create' : 'update'
          );
        await outbox.append({
          ctx,
          eventType: before ? 'ProductUpdated' : 'ProductCreated',
          aggregateType: 'product',
          aggregateId: productId,
          payload: {
            productId,
            variantId: variant.id,
            slug: product.slug,
            published: product.published
          }
        });
        const result: SaveResult = {
          productId,
          variantId: variant.id,
          slug: product.slug,
          previousSlug: before?.slug || product.slug,
          epcs: [...epcs],
          staleMediaKeys: relocated.sourceKeys,
          removedMediaIds,
          stockAdded,
          saleChanged: Boolean(input.sale?.replace && input.sale.price),
          previousPriceAmount: changed?.priceChanged ? changed.before.currentPriceAmount : null,
          currentPriceAmount: variant.currentPriceAmount
        };
        await enqueueCatalogDelivery(
          client,
          ctx,
          productId,
          [result.previousSlug, result.slug],
          result.epcs.map((epc) => `rfid:resolve:${ctx.organizationId}:${epc}`)
        );
        await client.query(
          `INSERT INTO idempotency_records (organization_id,idempotency_key,request_hash,status,response_status,response_payload) VALUES ($1,$2,$3,'completed',200,$4::jsonb)`,
          [ctx.organizationId, requestKey, requestHash, JSON.stringify(result)]
        );
        return result;
      }
    );
    // These are the same public/staff signals and durable sync records used by
    // the existing RFID routes. Publish only after the complete save commits.
    try {
      if (saved.epcs.length)
        await this.catalogDelivery.invalidateKeys(
          saved.epcs.map((epc) => `rfid:resolve:${ctx.organizationId}:${epc}`)
        );
      await this.invalidateCatalog(
        ctx.organizationId,
        ...new Set([saved.previousSlug, saved.slug])
      );
    } catch {
      this.logger.warn(
        { productId: saved.productId },
        'Saved product cache invalidation queued for retry'
      );
    }
    if (saved.previousPriceAmount !== null)
      await this.productAlerts.notifyPriceChanged({
        organizationId: ctx.organizationId,
        variantId: saved.variantId,
        previousPriceAmount: saved.previousPriceAmount,
        currentPriceAmount: saved.currentPriceAmount
      });
    if (saved.stockAdded)
      await this.productAlerts.notifyBackInStock({
        organizationId: ctx.organizationId,
        variantId: saved.variantId
      });
    // Persisted sale events are dispatched by the independent worker.
    // Removing obsolete storage objects is safe after committing references.
    try {
      if (saved.staleMediaKeys.length)
        await new MediaRepository(this.database.pool).deleteStorageObjects(
          new R2MediaStorageAdapter(this.config),
          saved.staleMediaKeys
        );
      for (const mediaId of new Set(saved.removedMediaIds))
        await new TransactionManager(this.database.pool, this.logger).run((client) =>
          new MediaRepository(client).discardUnreferenced(
            ctx,
            mediaId,
            new R2MediaStorageAdapter(this.config)
          )
        );
    } catch (error) {
      this.logger.warn(
        { err: error, productId: saved.productId },
        'Saved product media cleanup failed'
      );
    }
    const product = (await this.adminProductRows(ctx.organizationId, saved.productId))[0];
    const images = await this.listProductMedia(request, saved.productId);
    return { product, productId: saved.productId, variantId: saved.variantId, images };
  }

  @Post('products')
  async createProduct(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(productCreateSchema, body);
    const product = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const product = await new CatalogRepository(client).createProduct(ctx, input);
        if (input.supplierUrl !== undefined)
          await saveEkkaLink(client, ctx.organizationId, product.id, input.supplierUrl);
        if (input.bultimeUrl !== undefined)
          await saveBultimeLink(client, ctx.organizationId, product.id, input.bultimeUrl);
        if (input.linkelUrl !== undefined)
          await saveLinkelLink(client, ctx.organizationId, product.id, input.linkelUrl);
        if (input.milanoUrl !== undefined)
          await saveAdditionalLink(
            client,
            ctx.organizationId,
            product.id,
            'milano',
            input.milanoUrl
          );
        if (input.timezoneUrl !== undefined)
          await saveAdditionalLink(
            client,
            ctx.organizationId,
            product.id,
            'timezone',
            input.timezoneUrl
          );
        if (input.qandqUrl !== undefined)
          await saveAdditionalLink(client, ctx.organizationId, product.id, 'qandq', input.qandqUrl);
        await client.query(
          `UPDATE products SET created_by_user_id = $3
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, product.id, ctx.userId]
        );
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'product',
          aggregateId: product.id,
          operation: 'create',
          afterPayload: product
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'ProductCreated',
          aggregateType: 'product',
          aggregateId: product.id,
          payload: { productId: product.id, slug: product.slug }
        });
        return product;
      }
    );
    await this.invalidateCatalog(ctx.organizationId, product.slug);
    return product;
  }

  @Get('staff/catalog/search')
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  async staffCatalogSearch(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response
  ) {
    const started = performance.now();
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    response.setHeader('Cache-Control', 'private, no-store');
    const timings: string[] = [];
    const result = await searchPublicCatalog(
      this.database.pool,
      ctx.organizationId,
      parseWithSchema(publicSearchQuerySchema, query),
      { contributorId: this.isCatalogContributor(ctx) ? ctx.userId : undefined },
      timings,
      () => response.destroyed
    );
    response.setHeader(
      'Server-Timing',
      [`search;dur=${(performance.now() - started).toFixed(1)}`, ...timings].join(', ')
    );
    return searchResponseBody(result, query.compact === 'yes');
  }

  @Get('staff/catalog/products/:slug')
  async staffCatalogWatch(
    @Req() request: Request,
    @Param('slug') slug: string,
    @Res({ passthrough: true }) response: Response,
    @Query('variant') variant?: string
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    response.setHeader('Cache-Control', 'private, no-store');
    const product = await new CatalogRepository(this.database.pool).getPublicProductBySlug(
      ctx,
      parseWithSchema(slugSchema, slug),
      { contributorId: this.isCatalogContributor(ctx) ? ctx.userId : undefined },
      variant ? parseWithSchema(uuidSchema, variant) : undefined
    );
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  @Get('products')
  async listProducts(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return this.adminProductRows(
      ctx.organizationId,
      undefined,
      this.isCatalogContributor(ctx) ? ctx.userId : undefined
    );
  }

  @Post('admin/catalog/seo-duplicate')
  @HttpCode(200)
  @contractBody(seoDuplicateSchema)
  async checkSeoDuplicate(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const { productId, title, description } = parseWithSchema(seoDuplicateSchema, body);
    const { rows } = await this.database.pool.query<{ duplicate: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM products p
         LEFT JOIN brands b ON b.organization_id = p.organization_id AND b.id = p.brand_id
         WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND p.id IS DISTINCT FROM $2::uuid
           AND ($3::uuid IS NULL OR p.created_by_user_id = $3)
           AND (($4 <> '' AND lower(COALESCE(NULLIF(trim(p.seo->>'metaTitle'), ''), trim(concat_ws(' ', b.name, p.name)))) = lower($4))
             OR ($5 <> '' AND lower(trim(COALESCE(NULLIF(p.seo->>'metaDescription', ''), p.description))) = lower($5)))
       ) AS duplicate`,
      [
        ctx.organizationId,
        productId ?? null,
        this.isCatalogContributor(ctx) ? ctx.userId : null,
        title,
        description
      ]
    );
    return rows[0];
  }

  @Get('admin/catalog/batches')
  async adminCatalogBatch(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const input = parseWithSchema(
      z.object({
        after: uuidSchema.optional(),
        position: z.string().max(100).optional(),
        incremental: z.enum(['true']).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(100),
        search: z.string().max(500).optional(),
        fields: z.string().max(100).optional()
      }),
      query
    );
    const position = input.position
      ? parseWithSchema(catalogPositionSchema, input.position.split(','))
      : undefined;
    // Capture a safe baseline before reading the first page. A write between
    // these two statements can be seen twice, but cannot be missed.
    const baseline =
      input.incremental && !position && !input.after
        ? (
            await this.database.pool.query<{ xid: string; supplier_revision: string }>(
              `SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xid,
          COALESCE((SELECT revision FROM supplier_state_revisions WHERE organization_id=$1),0)::text AS supplier_revision`,
              [ctx.organizationId]
            )
          ).rows[0]
        : undefined;
    const rows = await this.adminProductRows(
      ctx.organizationId,
      undefined,
      this.isCatalogContributor(ctx) ? ctx.userId : undefined,
      false,
      {
        after: input.after ?? null,
        limit: input.limit + 1,
        ...(position ? { position } : {}),
        ...(input.search ? { search: input.search } : {}),
        ...(input.fields ? { fields: input.fields.split(',') } : {})
      }
    );
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        rows.length > input.limit && last
          ? String(input.incremental ? last.catalogPosition : last.id)
          : null,
      ...(baseline
        ? {
            changeCursor: { xid: baseline.xid, id: null },
            supplierRevision: Number(baseline.supplier_revision)
          }
        : {})
    };
  }

  @Get('admin/catalog/lookup-versions')
  async lookupVersions(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    response.setHeader('Cache-Control', 'private, no-store');
    const { rows } = await this.database.pool.query<{ collection: string; version: string }>(
      'SELECT collection, revision::text AS version FROM staff_catalog_lookup_versions WHERE organization_id=$1',
      [ctx.organizationId]
    );
    return Object.fromEntries(rows.map((row) => [row.collection, row.version]));
  }

  @Get('admin/catalog/changes')
  async adminCatalogChanges(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    response.setHeader('Cache-Control', 'private, no-store');
    const input = parseWithSchema(
      z.object({
        xid: catalogXidSchema,
        id: uuidSchema.optional(),
        search: z.string().max(500).optional(),
        fields: z.string().max(100).optional()
      }),
      query
    );
    const contributorId = this.isCatalogContributor(ctx) ? ctx.userId : undefined;
    const limit = 60;
    const { rows } = await this.database.pool.query<{
      fence: string;
      pending: boolean;
      xid: string | null;
      id: string | null;
    }>(
      `WITH fence AS MATERIALIZED (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xid)
       SELECT fence.xid::text AS fence, changed.change_xid::text AS xid, changed.product_id AS id,
         EXISTS (SELECT FROM admin_catalog_changes a WHERE a.organization_id=$1 AND a.change_xid>=fence.xid
           AND ($4::uuid IS NULL OR a.owner_id=$4 OR a.previous_owner_id=$4)) AS pending
       FROM fence LEFT JOIN LATERAL (
         SELECT change_xid, product_id FROM admin_catalog_changes
         WHERE organization_id=$1 AND change_xid >= $2::xid8 AND change_xid < fence.xid
           AND ($3::uuid IS NULL OR (change_xid, product_id) > ($2::xid8, $3::uuid))
           AND ($4::uuid IS NULL OR owner_id=$4 OR previous_owner_id=$4)
         ORDER BY change_xid, product_id LIMIT $5
       ) changed ON true
       ORDER BY changed.change_xid, changed.product_id`,
      [ctx.organizationId, input.xid, input.id ?? null, contributorId ?? null, limit + 1]
    );
    const page = rows.slice(0, limit);
    const productIds = [...new Set(page.flatMap((row) => (row.id ? [row.id] : [])))];
    const last = page.at(-1);
    const hasMore = rows.length > limit;
    const nextCursor =
      hasMore && last?.xid && last.id
        ? { xid: last.xid, id: last.id }
        : { xid: rows[0]?.fence ?? input.xid, id: null };
    const items = productIds.length
      ? await this.adminProductRows(ctx.organizationId, undefined, contributorId, false, {
          after: null,
          limit: productIds.length,
          ids: productIds,
          ...(input.search ? { search: input.search } : {}),
          ...(input.fields ? { fields: input.fields.split(',') } : {})
        })
      : [];
    const matching = new Set(items.map((item) => String(item.id)));
    return {
      items,
      removedIds: productIds.filter((id) => !matching.has(id)),
      nextCursor,
      hasMore,
      pendingChanges: rows[0]?.pending === true
    };
  }

  @Get('admin/catalog/page')
  async adminCatalogPage(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response
  ) {
    const started = performance.now();
    catalogRequestTiming.getStore()?.mark('handler');
    const timing = response.locals?.staffCatalogTiming;
    if (timing?.admittedAt !== undefined && timing.authenticatedAt !== undefined) {
      timing.stages = {
        admission: Math.round(timing.admittedAt - timing.startedAt),
        authentication: Math.round(timing.authenticatedAt - timing.admittedAt),
        guards: Math.round(started - timing.authenticatedAt)
      };
    }
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    if (this.isCatalogContributor(ctx)) throw new TenantAccessDeniedError();
    response.setHeader('Cache-Control', 'private, no-store');
    const { knownCards, ...input } = parseWithSchema(catalogPageReadSchema, query);
    const { configurationVersion } = input;
    if (
      catalogListingListeners.has(ctx.organizationId) &&
      input.department === 'satovi' &&
      !input.fixedGender &&
      input.prepareOnly !== '1' &&
      (input.pathname === '/catalog' || /^\/brend\/[a-z0-9-]+\/?$/.test(input.pathname ?? '')) &&
      (!input.params || input.params === 'sort=newest')
    ) {
      const { entry, source } = await cachedStaffListing(
        this.database.pool,
        ctx.organizationId,
        input
      );
      response.setHeader(
        'Server-Timing',
        `catalog;dur=${(performance.now() - started).toFixed(1)}, catalog_cache;desc="staff-${source}"`
      );
      const { configuration: _configuration, ...listing } = entry.value;
      return catalogPageDelta(
        configurationVersion === listing.configurationVersion ? listing : entry.value,
        knownCards
      );
    }
    const page = await publicCatalogPage(this.database.pool, ctx.organizationId, input, true);
    response.setHeader(
      'Server-Timing',
      `catalog;dur=${(performance.now() - started).toFixed(1)}, catalog_cache;desc="staff-query"`
    );
    return catalogPageDelta(page, knownCards);
  }

  @Post('admin/catalog/prepare')
  async prepareAdminCatalog(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    if (this.isCatalogContributor(ctx)) throw new TenantAccessDeniedError();
    response.setHeader('Cache-Control', 'private, no-store');
    return prepareCatalogPages(
      this.database.pool,
      ctx.organizationId,
      parseWithSchema(catalogPreparationSchema, body),
      true
    );
  }

  @Get('admin/catalog/products/by-slug/:slug')
  async adminCatalogProductBySlug(
    @Req() request: Request,
    @Param('slug') rawSlug: string,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    if (this.isCatalogContributor(ctx)) throw new TenantAccessDeniedError();
    response.setHeader('Cache-Control', 'private, no-store');
    const slug = parseWithSchema(slugSchema, rawSlug);
    const result = await this.database.pool.query<{ id: string }>(
      'SELECT id FROM products WHERE organization_id = $1 AND slug = $2 AND deleted_at IS NULL',
      [ctx.organizationId, slug]
    );
    const productId = result.rows[0]?.id;
    if (!productId) throw new NotFoundException('Product not found');
    const product = (await this.adminProductRows(ctx.organizationId, productId))[0];
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  @Get('products/:id')
  async getProduct(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const productId = parseWithSchema(uuidSchema, id);
    const product = (
      await this.adminProductRows(
        ctx.organizationId,
        productId,
        this.isCatalogContributor(ctx) ? ctx.userId : undefined
      )
    )[0];
    if (!product) throw new TenantAccessDeniedError();
    return product;
  }

  @Get('admin/catalog-audit')
  async listCatalogAudit(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const input = parseWithSchema(catalogAuditQuerySchema, query);
    const values: unknown[] = [ctx.organizationId];
    const productFilter = input.productId
      ? `AND (
           (audit.aggregate_type = 'product' AND audit.aggregate_id = $${values.push(input.productId)})
           OR (
             audit.aggregate_type IN ('variant', 'inventory_balance')
             AND variant.product_id = $${values.length}
           )
         )`
      : '';
    const actorFilter = input.actorUserId
      ? `AND audit.actor_user_id = $${values.push(input.actorUserId)}`
      : '';
    values.push(input.limit ?? 50);

    return (
      await this.database.pool.query(
        `SELECT audit.id,
                 audit.aggregate_type AS "aggregateType",
                 audit.aggregate_id AS "aggregateId",
                 CASE
                   WHEN audit.aggregate_type = 'product' THEN audit.aggregate_id
                   ELSE variant.product_id
                 END AS "productId",
                 audit.operation,
                audit.before_payload AS "beforePayload",
                audit.after_payload AS "afterPayload",
                audit.reason,
                audit.occurred_at AS "occurredAt",
                audit.actor_user_id AS "actorUserId",
                COALESCE(actor.display_name, actor.email, 'Sistem') AS "actorName",
                actor.email AS "actorEmail",
                COALESCE(
                  audit.after_payload ->> 'name',
                  audit.before_payload ->> 'name',
                  variant.name,
                  product.name,
                  'Artikal'
                ) AS "productName"
           FROM audit_events audit
           LEFT JOIN users actor
             ON actor.id = audit.actor_user_id
           LEFT JOIN product_variants variant
             ON audit.aggregate_type IN ('variant', 'inventory_balance')
            AND variant.organization_id = audit.organization_id
            AND variant.id = audit.aggregate_id
           LEFT JOIN products product
             ON product.organization_id = audit.organization_id
            AND product.id = CASE
              WHEN audit.aggregate_type = 'product' THEN audit.aggregate_id
              ELSE variant.product_id
            END
          WHERE audit.organization_id = $1
            AND audit.aggregate_type IN ('product', 'variant', 'inventory_balance')
            ${productFilter}
            ${actorFilter}
          ORDER BY audit.occurred_at DESC, audit.id DESC
          LIMIT $${values.length}`,
        values
      )
    ).rows;
  }

  @Get('admin/workforce')
  async workforce(@Req() request: Request, @Query() query: Record<string, string | undefined>) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const input = parseWithSchema(workforceQuerySchema, query);
    return workforceSummary(
      this.database.pool,
      ctx.organizationId,
      input.start ?? new Date(Date.now() - 30 * 86_400_000).toISOString(),
      input.end ?? new Date().toISOString()
    );
  }

  @Get('admin/workforce/settings')
  async workforceSettings(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    return (
      (
        await this.database.pool.query(
          `SELECT default_rate_minor AS "defaultRateMinor", currency FROM catalog_contributor_settings WHERE organization_id = $1`,
          [ctx.organizationId]
        )
      ).rows[0] ?? { defaultRateMinor: 0, currency: 'RSD' }
    );
  }

  @Patch('admin/workforce/settings')
  async updateWorkforceSettings(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const input = parseWithSchema(workforceRateSchema, body);
    return (
      await this.database.pool.query(
        `INSERT INTO catalog_contributor_settings (organization_id, default_rate_minor, updated_by_user_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (organization_id) DO UPDATE SET default_rate_minor = EXCLUDED.default_rate_minor, updated_at = now(), updated_by_user_id = EXCLUDED.updated_by_user_id
       RETURNING default_rate_minor AS "defaultRateMinor", currency`,
        [ctx.organizationId, input.rateMinor, ctx.userId]
      )
    ).rows[0];
  }

  @Patch('admin/workforce/:userId/rate')
  async updateWorkforceRate(
    @Req() request: Request,
    @Param('userId') userId: string,
    @Body() body: unknown
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const input = parseWithSchema(workforceRateSchema, body);
    const id = parseWithSchema(uuidSchema, userId);
    return (
      await this.database.pool.query(
        `INSERT INTO catalog_contributor_rates (organization_id, user_id, rate_minor, updated_by_user_id)
       SELECT $1, id, $3, $4 FROM users WHERE organization_id = $1 AND id = $2
       ON CONFLICT (organization_id, user_id) DO UPDATE SET rate_minor = EXCLUDED.rate_minor, updated_at = now(), updated_by_user_id = EXCLUDED.updated_by_user_id
       RETURNING rate_minor AS "rateMinor"`,
        [ctx.organizationId, id, input.rateMinor, ctx.userId]
      )
    ).rows[0];
  }

  // Keep this outside /admin/workforce/:userId so it can never be interpreted
  // as a request for a different employee's protected profile.
  @Get('admin/my-workforce')
  async myWorkforce(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    const canViewOwnStats =
      this.isCatalogContributor(ctx) || ctx.permissions.includes('catalog.contributor');
    if (!canViewOwnStats) throw new TenantAccessDeniedError();
    const [summaryResult, returnsResult, dailyResult, hourlyResult] = await Promise.all([
      this.database.pool.query(
        `WITH bounds AS (
           SELECT date_trunc('day', now() AT TIME ZONE 'Europe/Belgrade') AT TIME ZONE 'Europe/Belgrade' AS today_start
         )
         SELECT
           count(*) FILTER (WHERE p.deleted_at IS NULL)::int AS "createdTotal",
           count(*) FILTER (WHERE p.deleted_at IS NULL AND p.created_at >= b.today_start)::int AS "createdToday",
           count(*) FILTER (WHERE p.deleted_at IS NULL AND p.created_at >= b.today_start - interval '1 day' AND p.created_at < b.today_start)::int AS "createdYesterday",
           count(*) FILTER (WHERE p.deleted_at IS NULL AND p.created_at >= b.today_start - interval '6 days')::int AS "createdThisWeek",
           count(*) FILTER (WHERE p.deleted_at IS NULL AND p.created_at >= date_trunc('month', now() AT TIME ZONE 'Europe/Belgrade') AT TIME ZONE 'Europe/Belgrade')::int AS "createdThisMonth",
           count(*) FILTER (WHERE p.deleted_at IS NULL AND p.quality_review_status = 'approved')::int AS "approvedCount",
           count(*) FILTER (WHERE p.deleted_at IS NULL AND p.quality_review_status = 'pending')::int AS "pendingCount",
           count(*) FILTER (WHERE p.deleted_at IS NULL AND p.quality_review_status = 'changes_requested')::int AS "changesRequestedCount",
           count(*) FILTER (WHERE p.deleted_at IS NOT NULL)::int AS "deletedCount",
           COALESCE(sum(p.compensation_amount_minor) FILTER (WHERE p.compensation_approved_at IS NOT NULL), 0)::int AS "approvedAmountMinor",
           COALESCE(rate.rate_minor, settings.default_rate_minor, 0)::int AS "rateMinor",
           COALESCE(settings.currency, 'RSD') AS currency
         FROM products p
         CROSS JOIN bounds b
         LEFT JOIN catalog_contributor_rates rate ON rate.organization_id = p.organization_id AND rate.user_id = p.created_by_user_id
         LEFT JOIN catalog_contributor_settings settings ON settings.organization_id = p.organization_id
         WHERE p.organization_id = $1 AND p.created_by_user_id = $2
         GROUP BY rate.rate_minor, settings.default_rate_minor, settings.currency`,
        [ctx.organizationId, ctx.userId]
      ),
      this.database.pool.query(
        `WITH bounds AS (
           SELECT date_trunc('day', now() AT TIME ZONE 'Europe/Belgrade') AT TIME ZONE 'Europe/Belgrade' AS today_start
         )
         SELECT
           count(*)::int AS "returnedTotal",
           count(*) FILTER (WHERE audit.occurred_at >= b.today_start)::int AS "returnedToday",
           count(*) FILTER (WHERE audit.occurred_at >= b.today_start - interval '1 day' AND audit.occurred_at < b.today_start)::int AS "returnedYesterday"
         FROM audit_events audit
         JOIN products p ON p.id = audit.aggregate_id AND p.organization_id = audit.organization_id
         CROSS JOIN bounds b
         WHERE audit.organization_id = $1 AND p.created_by_user_id = $2
           AND audit.operation = 'quality_changes_requested'`,
        [ctx.organizationId, ctx.userId]
      ),
      this.database.pool.query(
        `SELECT to_char(day, 'DD.MM') AS label, count(p.id)::int AS count
         FROM generate_series(
           (date_trunc('day', now() AT TIME ZONE 'Europe/Belgrade') - interval '6 days')::date,
           date_trunc('day', now() AT TIME ZONE 'Europe/Belgrade')::date,
           interval '1 day'
         ) AS day
         LEFT JOIN products p
           ON p.organization_id = $1 AND p.created_by_user_id = $2 AND p.deleted_at IS NULL
          AND p.created_at >= day AT TIME ZONE 'Europe/Belgrade'
          AND p.created_at < (day + interval '1 day') AT TIME ZONE 'Europe/Belgrade'
         GROUP BY day ORDER BY day`,
        [ctx.organizationId, ctx.userId]
      ),
      this.database.pool.query(
        `WITH bounds AS (
           SELECT date_trunc('day', now() AT TIME ZONE 'Europe/Belgrade') AT TIME ZONE 'Europe/Belgrade' AS today_start
         )
         SELECT to_char(created_at AT TIME ZONE 'Europe/Belgrade', 'HH24') AS hour, count(*)::int AS count
         FROM products p CROSS JOIN bounds b
         WHERE p.organization_id = $1 AND p.created_by_user_id = $2 AND p.deleted_at IS NULL AND p.created_at >= b.today_start
         GROUP BY 1 ORDER BY 1`,
        [ctx.organizationId, ctx.userId]
      )
    ]);
    return {
      ...(summaryResult.rows[0] ?? {
        createdTotal: 0,
        createdToday: 0,
        createdYesterday: 0,
        createdThisWeek: 0,
        createdThisMonth: 0,
        approvedCount: 0,
        pendingCount: 0,
        changesRequestedCount: 0,
        deletedCount: 0,
        approvedAmountMinor: 0,
        rateMinor: 0,
        currency: 'RSD'
      }),
      ...(returnsResult.rows[0] ?? { returnedTotal: 0, returnedToday: 0, returnedYesterday: 0 }),
      daily: dailyResult.rows,
      hourly: hourlyResult.rows
    };
  }

  @Get('admin/workforce-pricing')
  async workforcePricing(
    @Req() request: Request,
    @Query() query: Record<string, string | undefined>
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const { userId } = parseWithSchema(z.object({ userId: uuidSchema.optional() }), query);
    const [rules, personal, settings] = await Promise.all([
      this.database.pool.query(
        `SELECT id, user_id AS "userId", department_id AS "departmentId", brand_id AS "brandId", rate_minor AS "rateMinor"
        FROM catalog_contributor_rate_rules WHERE organization_id=$1 AND category_id IS NULL AND (user_id IS NULL OR user_id=$2) ORDER BY updated_at DESC`,
        [ctx.organizationId, userId ?? null]
      ),
      this.database.pool.query(
        `SELECT rate_minor AS "rateMinor" FROM catalog_contributor_rates WHERE organization_id=$1 AND user_id=$2`,
        [ctx.organizationId, userId ?? null]
      ),
      this.database.pool.query(
        `SELECT default_rate_minor AS "rateMinor" FROM catalog_contributor_settings WHERE organization_id=$1`,
        [ctx.organizationId]
      )
    ]);
    return {
      rules: rules.rows,
      personalRateMinor: personal.rows[0]?.rateMinor ?? null,
      defaultRateMinor: settings.rows[0]?.rateMinor ?? 0
    };
  }

  @Put('admin/workforce-pricing')
  async saveWorkforcePricing(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const input = parseWithSchema(
      z.object({
        userId: uuidSchema.optional(),
        departmentId: uuidSchema.optional(),
        brandId: uuidSchema.optional(),
        rateMinor: z.number().int().min(0).max(10_000_000).nullable()
      }),
      body
    );
    if (input.brandId && !input.departmentId)
      throw new ValidationFailedError('Izaberite odeljenje.');
    if (!input.userId && !input.departmentId && input.rateMinor === null)
      throw new ValidationFailedError('Opšta cena ne može biti prazna.');
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      if (input.userId) {
        const user = await client.query('SELECT 1 FROM users WHERE organization_id=$1 AND id=$2', [
          ctx.organizationId,
          input.userId
        ]);
        if (!user.rowCount) throw new TenantAccessDeniedError();
      }
      if (input.departmentId) {
        const department = await client.query(
          'SELECT 1 FROM departments WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL',
          [ctx.organizationId, input.departmentId]
        );
        if (!department.rowCount) throw new ValidationFailedError('Odeljenje nije dostupno.');
      }
      if (input.brandId) {
        const brand = await client.query(
          'SELECT 1 FROM brands WHERE organization_id=$1 AND id=$2 AND department_id=$3 AND deleted_at IS NULL',
          [ctx.organizationId, input.brandId, input.departmentId]
        );
        if (!brand.rowCount) throw new ValidationFailedError('Brend ne pripada odeljenju.');
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `workforce-rates:${ctx.organizationId}`
      ]);
      if (input.departmentId) {
        await client.query(
          `DELETE FROM catalog_contributor_rate_rules WHERE organization_id=$1 AND user_id IS NOT DISTINCT FROM $2::uuid
          AND department_id=$3 AND category_id IS NULL AND brand_id IS NOT DISTINCT FROM $4::uuid`,
          [ctx.organizationId, input.userId ?? null, input.departmentId, input.brandId ?? null]
        );
        if (input.rateMinor !== null)
          await client.query(
            `INSERT INTO catalog_contributor_rate_rules (organization_id,user_id,department_id,category_id,brand_id,rate_minor,updated_by_user_id)
          VALUES ($1,$2,$3,NULL,$4,$5,$6)`,
            [
              ctx.organizationId,
              input.userId ?? null,
              input.departmentId,
              input.brandId ?? null,
              input.rateMinor,
              ctx.userId
            ]
          );
      } else if (input.userId) {
        if (input.rateMinor === null)
          await client.query(
            'DELETE FROM catalog_contributor_rates WHERE organization_id=$1 AND user_id=$2',
            [ctx.organizationId, input.userId]
          );
        else
          await client.query(
            `INSERT INTO catalog_contributor_rates (organization_id,user_id,rate_minor,updated_by_user_id) VALUES ($1,$2,$3,$4)
          ON CONFLICT (organization_id,user_id) DO UPDATE SET rate_minor=EXCLUDED.rate_minor, updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()`,
            [ctx.organizationId, input.userId, input.rateMinor, ctx.userId]
          );
      } else {
        await client.query(
          `INSERT INTO catalog_contributor_settings (organization_id,default_rate_minor,updated_by_user_id) VALUES ($1,$2,$3)
          ON CONFLICT (organization_id) DO UPDATE SET default_rate_minor=EXCLUDED.default_rate_minor, updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()`,
          [ctx.organizationId, input.rateMinor, ctx.userId]
        );
      }
      await new AuditRepository(client).append({
        ctx,
        aggregateType: 'catalog_compensation',
        aggregateId: input.userId ?? ctx.organizationId,
        operation: input.rateMinor === null ? 'rate_removed' : 'rate_updated',
        afterPayload: input
      });
      return { saved: true };
    });
  }

  @Get('admin/workforce/:userId')
  @ApiQuery({ name: 'section', required: false, enum: ['summary', 'activity', 'both'] })
  async workforceMember(
    @Req() request: Request,
    @Param('userId') userId: string,
    @Query('paged') paged?: string,
    @Query('section') section?: string
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const id = parseWithSchema(uuidSchema, userId);
    const part = paged === '1' ? section : undefined;
    const [products, activityResult, summaries] = await Promise.all([
      paged === '1'
        ? Promise.resolve([])
        : workforceProducts(this.database.pool, ctx.organizationId, id),
      part === 'summary'
        ? Promise.resolve({ rows: [] })
        : this.database.pool.query(
            `SELECT audit.id, audit.operation, audit.occurred_at AS "occurredAt", audit.aggregate_type AS "aggregateType", audit.aggregate_id AS "aggregateId",
              audit.before_payload AS "beforePayload", audit.after_payload AS "afterPayload", audit.reason,
              COALESCE(audit.after_payload ->> 'name', audit.before_payload ->> 'name', 'Artikal') AS "productName"
       FROM audit_events audit
       WHERE audit.organization_id = $1 AND audit.aggregate_type IN ('product', 'variant', 'inventory_balance')
         AND (audit.actor_user_id = $2 OR (audit.aggregate_type='product' AND EXISTS (
           SELECT 1 FROM products p WHERE p.organization_id=$1 AND p.id=audit.aggregate_id AND p.created_by_user_id=$2)))
       ORDER BY audit.occurred_at DESC LIMIT 250`,
            [ctx.organizationId, id]
          ),
      part === 'activity'
        ? Promise.resolve([])
        : workforceSummary(
            this.database.pool,
            ctx.organizationId,
            new Date(Date.now() - 30 * 86_400_000).toISOString(),
            new Date().toISOString(),
            id
          )
    ]);
    return {
      products,
      activity: activityResult.rows,
      summary: summaries.find((member) => member.id === id) ?? null
    };
  }

  @Get('admin/workforce/:userId/products')
  async workforceProductPage(
    @Req() request: Request,
    @Param('userId') userId: string,
    @Query() query: Record<string, string | undefined>,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const id = parseWithSchema(uuidSchema, userId);
    const input = parseWithSchema(workforceProductPageSchema, query);
    response.setHeader('Cache-Control', 'private, no-store');
    const rows = await workforceProducts(this.database.pool, ctx.organizationId, id, {
      ...input,
      limit: input.limit + 1
    });
    const items = rows.slice(0, input.limit).map(({ matchedTotal: _total, ...product }) => product);
    return {
      items,
      total: Number(rows[0]?.matchedTotal || 0),
      nextOffset: rows.length > input.limit ? input.offset + input.limit : null
    };
  }

  @Post('admin/workforce/:userId/products/sync')
  @HttpCode(200)
  @contractBody(workforceWindowSchema)
  async syncWorkforceProducts(
    @Req() request: Request,
    @Param('userId') userId: string,
    @Query() query: Record<string, string | undefined>,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const id = parseWithSchema(uuidSchema, userId);
    const filters = parseWithSchema(workforceProductPageSchema, query);
    const { known, limit, offset } = parseWithSchema(workforceWindowSchema, body);
    response.setHeader('Cache-Control', 'private, no-store');
    return syncWorkforceWindow(
      this.database.pool,
      ctx.organizationId,
      id,
      { ...filters, limit, offset },
      known
    );
  }

  @Get('admin/workforce/:userId/timeline')
  async workforceTimeline(
    @Req() request: Request,
    @Param('userId') userId: string,
    @Query() query: Record<string, string | undefined>
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const id = parseWithSchema(uuidSchema, userId);
    const input = parseWithSchema(
      z.object({
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .refine((value) => {
            const parsed = new Date(`${value}T00:00:00Z`);
            return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
          })
      }),
      query
    );
    const entries = await workforceTimelineEntries(
      this.database.pool,
      ctx.organizationId,
      id,
      input.date
    );
    return { date: input.date, timeZone: 'Europe/Belgrade', entries };
  }

  @Put('admin/work-sessions/:id')
  async saveWorkSession(
    @Req() request: Request,
    @Param('id') sessionId: string,
    @Body() body: unknown
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(workSessionSchema, body);
    if (input.productId) await this.assertContributorOwnsProduct(ctx, input.productId);
    return recordWorkSession(
      this.database.pool,
      ctx,
      parseWithSchema(uuidSchema, sessionId),
      input
    );
  }

  @Post('admin/work-sessions/:id/abandon')
  async abandonWorkSession(
    @Req() request: Request,
    @Param('id') sessionId: string,
    @Body() body: unknown
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const id = parseWithSchema(uuidSchema, sessionId);
    const input = parseWithSchema(z.object({ startedAt: z.string().datetime() }), body);
    if (new Date(input.startedAt).getTime() > Date.now() + 60_000)
      throw new ValidationFailedError('Invalid session timestamp');
    await this.database.pool.query(
      `INSERT INTO catalog_work_sessions(id,organization_id,user_id,kind,started_at,status,finished_at)
      VALUES($1,$2,$3,'create',$4,'abandoned',GREATEST(now(),$4::timestamptz)) ON CONFLICT(id) DO NOTHING`,
      [id, ctx.organizationId, ctx.userId, input.startedAt]
    );
    await this.database.pool.query(
      `UPDATE catalog_work_sessions SET status='abandoned',finished_at=GREATEST(now(),started_at),updated_at=now()
      WHERE id=$1 AND organization_id=$2 AND user_id=$3 AND status='open'`,
      [id, ctx.organizationId, ctx.userId]
    );
    return { ok: true };
  }

  @Get('admin/workforce/:userId/dashboard')
  @ApiQuery({ name: 'section', required: false, enum: ['timings'] })
  async workforceDashboard(
    @Req() request: Request,
    @Param('userId') userId: string,
    @Query() query: Record<string, string | undefined>
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const id = parseWithSchema(uuidSchema, userId);
    const input = parseWithSchema(dashboardQuerySchema, query);
    if (query.section === 'timings')
      return {
        timings: await workforceTimings(this.database.pool, ctx.organizationId, id, input.date)
      };
    return workforceDashboard(this.database.pool, ctx.organizationId, id, input);
  }

  @Patch('admin/workforce/products/:id/review')
  async reviewContributorProduct(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown
  ) {
    const ctx = resolveRequestContext(request);
    this.requireWorkforceManager(ctx);
    const productId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(workforceReviewSchema, body);
    if (input.status === 'changes_requested' && !input.note)
      throw new ValidationFailedError('Napomena je obavezna kada vraćate proizvod na doradu.');
    const review = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const before = await new CatalogRepository(client).getProduct(ctx, productId);
        // The checklist is an approval aid, not a hard gate. A workforce manager
        // can approve compensation for incomplete products when appropriate.
        const result = await client.query(
          `UPDATE products SET quality_review_status = $3, quality_review_note = $4, quality_reviewed_by_user_id = $5, quality_reviewed_at = now(),
           compensation_approved_at = CASE WHEN $3 = 'approved' AND compensation_approved_at IS NULL THEN now() ELSE compensation_approved_at END,
           compensation_amount_minor = CASE WHEN $3 = 'approved' AND compensation_approved_at IS NULL THEN ${effectiveRateSql('products')} ELSE compensation_amount_minor END
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
         RETURNING quality_review_status AS "qualityReviewStatus", quality_review_note AS "qualityReviewNote", compensation_amount_minor AS "compensationAmountMinor"`,
          [ctx.organizationId, productId, input.status, input.note ?? null, ctx.userId]
        );
        if (!result.rows[0]) throw new TenantAccessDeniedError();
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'product',
          aggregateId: productId,
          operation: input.status === 'approved' ? 'quality_approved' : 'quality_changes_requested',
          beforePayload: before,
          afterPayload: result.rows[0],
          ...(input.note ? { reason: input.note } : {})
        });
        return { ...result.rows[0], slug: before.slug };
      }
    );
    // A returned product must appear immediately in the contributor's
    // dashboard, without waiting for a manual browser refresh.
    await this.invalidateCatalog(ctx.organizationId, review.slug);
    return review;
  }

  @Patch('products/:id')
  async patchProduct(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const productId = parseWithSchema(uuidSchema, id);
    await this.assertContributorOwnsProduct(ctx, productId);
    const input = parseWithSchema(productPatchSchema, body);
    const patched = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const repository = new CatalogRepository(client);
        const before = await repository.getProduct(ctx, productId);
        const after = await repository.patchProduct(ctx, productId, input);
        if (input.supplierUrl !== undefined)
          await saveEkkaLink(client, ctx.organizationId, productId, input.supplierUrl);
        if (input.bultimeUrl !== undefined)
          await saveBultimeLink(client, ctx.organizationId, productId, input.bultimeUrl);
        if (input.linkelUrl !== undefined)
          await saveLinkelLink(client, ctx.organizationId, productId, input.linkelUrl);
        if (input.milanoUrl !== undefined)
          await saveAdditionalLink(
            client,
            ctx.organizationId,
            productId,
            'milano',
            input.milanoUrl
          );
        if (input.timezoneUrl !== undefined)
          await saveAdditionalLink(
            client,
            ctx.organizationId,
            productId,
            'timezone',
            input.timezoneUrl
          );
        if (input.qandqUrl !== undefined)
          await saveAdditionalLink(client, ctx.organizationId, productId, 'qandq', input.qandqUrl);
        await client.query(
          `UPDATE products
           SET quality_review_status = 'pending', quality_review_note = NULL,
               quality_reviewed_by_user_id = NULL, quality_reviewed_at = NULL
           WHERE organization_id = $1 AND id = $2 AND quality_review_status <> 'pending'`,
          [ctx.organizationId, productId]
        );
        await new StorefrontRepository(client).refreshProductSnapshots({
          organizationId: ctx.organizationId,
          productId
        });
        if (before.slug !== after.slug) {
          await client.query(
            `INSERT INTO product_slug_redirects (organization_id, product_id, old_slug)
             VALUES ($1, $2, $3)
             ON CONFLICT (organization_id, old_slug)
             DO UPDATE SET product_id = EXCLUDED.product_id, created_at = now()`,
            [ctx.organizationId, productId, before.slug]
          );
        }
        const relocated = await new MediaRepository(client).relocateProductMedia(
          ctx,
          { productId, previousSlug: before.slug, nextSlug: after.slug },
          () => new R2MediaStorageAdapter(this.config)
        );
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'product',
          aggregateId: productId,
          operation: 'update',
          beforePayload: before,
          afterPayload: after
        });
        await enqueueCatalogDelivery(client, ctx, productId, [before.slug, after.slug]);
        return { beforeSlug: before.slug, after, staleMediaKeys: relocated.sourceKeys };
      }
    );
    if (patched.staleMediaKeys.length) {
      try {
        await new MediaRepository(this.database.pool).deleteStorageObjects(
          new R2MediaStorageAdapter(this.config),
          patched.staleMediaKeys
        );
      } catch (error) {
        // The new keys and DB references are already committed. Leaving an
        // old R2 copy is safe and preferable to breaking a saved product.
        this.logger.warn({ err: error, productId }, 'Could not delete old product media keys');
      }
    }
    try {
      await this.invalidateCatalog(ctx.organizationId, patched.beforeSlug, patched.after.slug);
    } catch {
      this.logger.warn({ productId }, 'Catalog cache invalidation queued for retry');
    }
    return patched.after;
  }

  @Patch('products/:id/visibility')
  async patchVisibility(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const productId = parseWithSchema(uuidSchema, id);
    await this.assertContributorOwnsProduct(ctx, productId);
    const input = parseWithSchema(z.object({ active: z.boolean() }), body);
    const changed = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const repository = new CatalogRepository(client);
        const before = await repository.getProduct(ctx, productId);
        const result = await client.query<{
          id: string;
          slug: string;
          active: boolean;
          published: boolean;
        }>(
          `UPDATE products SET active = $3, version = version + 1, updated_at = now()
           WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
           RETURNING id, slug, active, published`,
          [ctx.organizationId, productId, input.active]
        );
        const after = result.rows[0];
        if (!after) throw new TenantAccessDeniedError();
        await new StorefrontRepository(client).refreshProductSnapshots({
          organizationId: ctx.organizationId,
          productId
        });
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'product',
          aggregateId: productId,
          operation: after.active ? 'publish' : 'unpublish',
          beforePayload: before,
          afterPayload: { ...before, ...after }
        });
        return after;
      }
    );
    await this.invalidateCatalog(ctx.organizationId, changed.slug);
    return changed;
  }

  @Delete('products/:id')
  async deleteProduct(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    if (this.isCatalogContributor(ctx)) throw new TenantAccessDeniedError();
    const productId = parseWithSchema(uuidSchema, id);
    const deleted = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        await client.query(
          'SELECT id FROM products WHERE organization_id=$1 AND id=$2 FOR UPDATE',
          [ctx.organizationId, productId]
        );
        const repository = new CatalogRepository(client);
        const before = await repository.getProduct(ctx, productId);
        const variants = await client.query<{ id: string }>(
          `SELECT id FROM product_variants
           WHERE organization_id = $1 AND product_id = $2 AND deleted_at IS NULL`,
          [ctx.organizationId, productId]
        );
        const media = await client.query<{ media_asset_id: string }>(
          `DELETE FROM product_media
           WHERE organization_id = $1 AND product_id = $2
           RETURNING media_asset_id`,
          [ctx.organizationId, productId]
        );
        const mediaRepository = new MediaRepository(client);
        const storage = new R2MediaStorageAdapter(this.config);
        for (const mediaId of new Set(media.rows.map((item) => item.media_asset_id))) {
          await mediaRepository.discardUnreferenced(ctx, mediaId, storage);
        }
        await repository.softDeleteProduct(ctx, productId);
        await new StorefrontRepository(client).removeProductFromCustomerLists({
          organizationId: ctx.organizationId,
          productId
        });
        await new StorefrontRepository(client).removeProductAlerts({
          organizationId: ctx.organizationId,
          productId
        });
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'product',
          aggregateId: productId,
          operation: 'soft_delete',
          beforePayload: before
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'ProductUpdated',
          aggregateType: 'product',
          aggregateId: productId,
          payload: { productId, deleted: true }
        });
        const projector = new OperationalSyncProjector(client);
        for (const variant of variants.rows) {
          await projector.publishProductChange(ctx, productId, variant.id, 'delete');
        }
        return { deleted: true, slug: before.slug };
      }
    );
    await this.invalidateCatalog(ctx.organizationId, deleted.slug);
    return { deleted: true };
  }

  @Post('products/:id/variants')
  async createVariant(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const productId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(variantCreateSchema, body);
    const created = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const repository = new CatalogRepository(client);
        const product = await repository.getProduct(ctx, productId);
        const variant = await repository.createVariant(ctx, productId, input);
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'variant',
          aggregateId: variant.id,
          operation: 'create',
          afterPayload: variant
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'ProductUpdated',
          aggregateType: 'product',
          aggregateId: productId,
          payload: { productId, variantId: variant.id }
        });
        await new OperationalSyncProjector(client).publishProductChange(
          ctx,
          productId,
          variant.id,
          'create'
        );
        return { productSlug: product.slug, variant };
      }
    );
    await this.invalidateCatalog(ctx.organizationId, created.productSlug);
    return created.variant;
  }

  @Patch('variants/:id')
  async patchVariant(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const variantId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(variantPatchSchema, body);
    const patched = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const repository = new CatalogRepository(client);
        const { epc, ...variantInput } = input;
        const { before, after, priceChanged } = await repository.patchVariant(
          ctx,
          variantId,
          variantInput
        );
        await new StorefrontRepository(client).refreshProductSnapshots({
          organizationId: ctx.organizationId,
          productId: after.productId
        });
        // The EPC field lives in rfid_tags, not product_variants. A deliberate
        // null sent from the admin form must therefore clear every tag relation
        // for this variant in the same Save operation.
        if (epc === null) {
          await client.query(
            `UPDATE rfid_tags t
             SET inventory_item_id = NULL, variant_id = NULL, status = 'unassigned',
                 version = version + 1, updated_at = now()
             WHERE t.organization_id = $1 AND t.deleted_at IS NULL
               AND (
                 t.variant_id = $2
                 OR EXISTS (
                   SELECT 1 FROM inventory_items item
                   WHERE item.id = t.inventory_item_id
                     AND item.organization_id = t.organization_id
                     AND item.deleted_at IS NULL
                     AND item.variant_id = $2
                 )
               )`,
            [ctx.organizationId, variantId]
          );
        }
        const product = await repository.getProduct(ctx, after.productId);
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'variant',
          aggregateId: variantId,
          operation: priceChanged ? 'price_change' : 'update',
          beforePayload: before,
          afterPayload: after
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: priceChanged ? 'PriceChanged' : 'ProductUpdated',
          aggregateType: 'variant',
          aggregateId: variantId,
          payload: { variantId, productId: after.productId, price: after.currentPriceAmount }
        });
        await enqueueCatalogDelivery(client, ctx, after.productId, [product.slug]);
        return {
          productSlug: product.slug,
          after,
          priceChanged,
          previousPriceAmount: before.currentPriceAmount
        };
      }
    );
    try {
      await this.invalidateCatalog(ctx.organizationId, patched.productSlug);
    } catch {
      this.logger.warn({ variantId }, 'Catalog cache invalidation queued for retry');
    }
    if (patched.priceChanged) {
      await this.productAlerts.notifyPriceChanged({
        organizationId: ctx.organizationId,
        variantId,
        previousPriceAmount: patched.previousPriceAmount,
        currentPriceAmount: patched.after.currentPriceAmount
      });
    }
    return patched.after;
  }

  @Get('products/:id/variants')
  async listVariants(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return (
      await this.database.pool.query(
        `SELECT id, product_id AS "productId", sku, barcode, name, gender,
              current_price_amount AS "currentPriceAmount", currency, attributes,
              active, published, version
       FROM product_variants
       WHERE organization_id = $1 AND product_id = $2 AND deleted_at IS NULL
       ORDER BY created_at`,
        [ctx.organizationId, parseWithSchema(uuidSchema, id)]
      )
    ).rows;
  }

  @Delete('variants/:id')
  async deleteVariant(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const variantId = parseWithSchema(uuidSchema, id);
    const deleted = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const variant = await client.query<{ product_id: string }>(
          `SELECT product_id FROM product_variants
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [ctx.organizationId, variantId]
        );
        const productId = variant.rows[0]?.product_id;
        if (!productId) throw new TenantAccessDeniedError();
        // Retire the associated EPC row as well. `deleted_at` makes the EPC
        // available for reassignment while retaining the historical record.
        await client.query(
          `UPDATE rfid_tags t
           SET deleted_at = now(), status = 'retired', inventory_item_id = NULL,
               variant_id = NULL, epc = CASE WHEN length(t.epc) % 2 = 1 THEN '0' || t.epc ELSE t.epc END,
               version = version + 1, updated_at = now()
           WHERE t.organization_id = $1 AND t.deleted_at IS NULL
             AND (t.variant_id = $2
               OR EXISTS (SELECT 1 FROM inventory_items item WHERE item.id = t.inventory_item_id
                          AND item.organization_id = t.organization_id AND item.variant_id = $2))`,
          [ctx.organizationId, variantId]
        );
        await client.query(
          `UPDATE product_variants SET deleted_at = now(), active = false, published = false,
         version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, variantId]
        );
        await new OperationalSyncProjector(client).publishProductChange(
          ctx,
          productId,
          variantId,
          'delete'
        );
        const product = await new CatalogRepository(client).getProduct(ctx, productId);
        return { slug: product.slug };
      }
    );
    await this.invalidateCatalog(ctx.organizationId, deleted.slug);
    return { deleted: true };
  }

  @Get('variants/:id/specifications')
  async listVariantSpecifications(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return (
      await this.database.pool.query(
        `SELECT vsv.spec_key_id AS "specKeyId", sk.name AS "specName", sk.slug AS "specSlug", sk.unit,
              sk.data_type AS "dataType", vsv.value
       FROM variant_specification_values vsv
       JOIN spec_keys sk ON sk.id = vsv.spec_key_id
       WHERE vsv.organization_id = $1 AND vsv.variant_id = $2
       ORDER BY sk.name`,
        [ctx.organizationId, parseWithSchema(uuidSchema, id)]
      )
    ).rows;
  }

  @Put('variants/:id/specifications')
  async replaceVariantSpecifications(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const variantId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(
      z.object({
        expectedVersion: z.number().int().positive().optional(),
        values: z
          .array(z.object({ specKeyId: uuidSchema, value: z.string().trim().min(1).max(1000) }))
          .max(100)
          .refine(
            (values) => new Set(values.map((value) => value.specKeyId)).size === values.length,
            'Duplicate specification'
          )
      }),
      body
    );
    await new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const product = (
        await client.query<{
          id: string;
          slug: string;
          department_id: string | null;
          created_by_user_id: string | null;
        }>(
          `SELECT p.id,p.slug,p.department_id,p.created_by_user_id FROM products p
         JOIN product_variants v ON v.product_id=p.id AND v.organization_id=p.organization_id
         WHERE p.organization_id=$1 AND v.id=$2 AND v.deleted_at IS NULL AND p.deleted_at IS NULL FOR UPDATE OF p`,
          [ctx.organizationId, variantId]
        )
      ).rows[0];
      if (!product || (this.isCatalogContributor(ctx) && product.created_by_user_id !== ctx.userId))
        throw new TenantAccessDeniedError();
      await client.query(
        'SELECT id FROM product_variants WHERE organization_id=$1 AND id=$2 FOR UPDATE',
        [ctx.organizationId, variantId]
      );
      const keys = input.values.map((value) => value.specKeyId);
      const valid = await client.query(
        `SELECT id FROM spec_keys WHERE organization_id=$1 AND id=ANY($2::uuid[])
        AND active AND deleted_at IS NULL AND ($3::uuid IS NULL OR department_id=$3)`,
        [ctx.organizationId, keys, product.department_id]
      );
      if (valid.rowCount !== keys.length)
        throw new ValidationFailedError('Specification does not belong to this product department');
      const before = (
        await client.query(
          'SELECT spec_key_id,value FROM variant_specification_values WHERE organization_id=$1 AND variant_id=$2',
          [ctx.organizationId, variantId]
        )
      ).rows;
      await new CatalogRepository(client).patchVariant(ctx, variantId, {
        expectedVersion: input.expectedVersion
      });
      await new CatalogRepository(client).patchProduct(ctx, product.id, {});
      await client.query(
        'DELETE FROM variant_specification_values WHERE organization_id=$1 AND variant_id=$2',
        [ctx.organizationId, variantId]
      );
      for (const value of input.values)
        await client.query(
          `INSERT INTO variant_specification_values
        (organization_id,variant_id,spec_key_id,value) VALUES ($1,$2,$3,$4)`,
          [ctx.organizationId, variantId, value.specKeyId, value.value]
        );
      await new StorefrontRepository(client).refreshProductSnapshots({
        organizationId: ctx.organizationId,
        productId: product.id
      });
      await new AuditRepository(client).append({
        ctx,
        aggregateType: 'variant',
        aggregateId: variantId,
        operation: 'update',
        beforePayload: { specifications: before },
        afterPayload: { specifications: input.values }
      });
      await enqueueCatalogDelivery(client, ctx, product.id, [product.slug]);
    });
    return this.listVariantSpecifications(request, id);
  }

  @Get('products/:id/media')
  async listProductMedia(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return (
      await this.database.pool.query(
        `SELECT pm.id, pm.media_asset_id AS "mediaId", pm.variant_id AS "variantId", pm.role, pm.position, pm.is_primary AS "isPrimary", pm.alt_text AS "altText",
              ma.public_url AS url, ma.status
       FROM product_media pm JOIN media_assets ma ON ma.id = pm.media_asset_id
       WHERE pm.organization_id = $1 AND pm.product_id = $2
       ORDER BY pm.is_primary DESC, pm.position, pm.id`,
        [ctx.organizationId, parseWithSchema(uuidSchema, id)]
      )
    ).rows;
  }

  @Post('products/:id/media')
  async attachProductMedia(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const productId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(
      z.object({
        mediaId: uuidSchema,
        role: z.string().trim().min(1).max(40).optional(),
        position: z.coerce.number().int().min(0).optional(),
        isPrimary: z.boolean().optional(),
        variantId: uuidSchema.nullable().optional(),
        altText: z.string().trim().max(240).nullable().optional()
      }),
      body
    );
    const product = await new CatalogRepository(this.database.pool).getProduct(ctx, productId);
    const asset = await this.database.pool.query(
      `SELECT 1 FROM media_assets WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, input.mediaId]
    );
    if (asset.rowCount !== 1) throw new TenantAccessDeniedError();
    if (input.isPrimary) {
      await ensurePrimaryMediaThumbnail({
        config: this.config,
        database: this.database,
        organizationId: ctx.organizationId,
        mediaId: input.mediaId
      });
    }
    const result = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        // Serialize gallery mutations across tabs, retries and RFID sync.
        const activeProduct = await client.query(
          'SELECT id FROM products WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',
          [ctx.organizationId, productId]
        );
        if (!activeProduct.rowCount) throw new ResourceNotFoundError('product');
        const activeAsset = await client.query(
          `SELECT id FROM media_assets WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [ctx.organizationId, input.mediaId]
        );
        if (activeAsset.rowCount !== 1) throw new TenantAccessDeniedError();
        if (input.isPrimary)
          await client.query(
            `UPDATE product_media SET is_primary = false WHERE organization_id = $1 AND product_id = $2`,
            [ctx.organizationId, productId]
          );
        return client.query(
          `INSERT INTO product_media (organization_id, product_id, variant_id, media_asset_id, role, position, is_primary, alt_text)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (organization_id, product_id, media_asset_id, role, (COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid)))
         DO UPDATE SET position = EXCLUDED.position, is_primary = EXCLUDED.is_primary, alt_text = COALESCE(EXCLUDED.alt_text, product_media.alt_text)
         RETURNING id, media_asset_id AS "mediaId", role, position, is_primary AS "isPrimary", alt_text AS "altText"`,
          [
            ctx.organizationId,
            productId,
            input.variantId ?? null,
            input.mediaId,
            input.role ?? 'gallery',
            input.position ?? 0,
            input.isPrimary ?? false,
            input.altText ?? null
          ]
        );
      }
    );
    await new StorefrontRepository(this.database.pool).refreshProductSnapshots({
      organizationId: ctx.organizationId,
      productId
    });
    await this.publishProductSnapshots(ctx, productId);
    await this.invalidateCatalog(ctx.organizationId, product.slug);
    return result.rows[0];
  }

  @Patch('products/:productId/media/:mediaLinkId')
  async patchProductMedia(
    @Req() request: Request,
    @Param('productId') productIdParam: string,
    @Param('mediaLinkId') mediaLinkIdParam: string,
    @Body() body: unknown
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const productId = parseWithSchema(uuidSchema, productIdParam);
    const linkId = parseWithSchema(uuidSchema, mediaLinkIdParam);
    const input = parseWithSchema(
      z.object({
        position: z.coerce.number().int().min(0).optional(),
        isPrimary: z.boolean().optional(),
        role: z.string().trim().min(1).max(40).optional(),
        variantId: uuidSchema.nullable().optional(),
        altText: z.string().trim().max(240).nullable().optional()
      }),
      body
    );
    const product = await new CatalogRepository(this.database.pool).getProduct(ctx, productId);
    if (input.isPrimary) {
      const media = await this.database.pool.query<{ media_id: string }>(
        `SELECT media_asset_id AS media_id FROM product_media WHERE organization_id = $1 AND product_id = $2 AND id = $3`,
        [ctx.organizationId, productId, linkId]
      );
      const mediaId = media.rows[0]?.media_id;
      if (!mediaId) throw new TenantAccessDeniedError();
      await ensurePrimaryMediaThumbnail({
        config: this.config,
        database: this.database,
        organizationId: ctx.organizationId,
        mediaId
      });
    }
    const result = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        await client.query(
          'SELECT id FROM products WHERE organization_id = $1 AND id = $2 FOR UPDATE',
          [ctx.organizationId, productId]
        );
        if (input.isPrimary) {
          const media = await client.query<{ media_id: string }>(
            `SELECT media_asset_id AS media_id FROM product_media
           WHERE organization_id = $1 AND product_id = $2 AND id = $3`,
            [ctx.organizationId, productId, linkId]
          );
          const mediaId = media.rows[0]?.media_id;
          if (!mediaId) throw new TenantAccessDeniedError();
          await client.query(
            `UPDATE product_media SET is_primary = false WHERE organization_id = $1 AND product_id = $2`,
            [ctx.organizationId, productId]
          );
        }
        return client.query(
          `UPDATE product_media SET position = COALESCE($4, position), role = COALESCE($5, role), is_primary = COALESCE($6, is_primary), variant_id = COALESCE($7, variant_id), alt_text = COALESCE($8, alt_text)
         WHERE organization_id = $1 AND product_id = $2 AND id = $3
         RETURNING id, media_asset_id AS "mediaId", role, position, is_primary AS "isPrimary", alt_text AS "altText"`,
          [
            ctx.organizationId,
            productId,
            linkId,
            input.position ?? null,
            input.role ?? null,
            input.isPrimary ?? null,
            input.variantId ?? null,
            input.altText ?? null
          ]
        );
      }
    );
    if (result.rowCount !== 1) throw new TenantAccessDeniedError();
    await new StorefrontRepository(this.database.pool).refreshProductSnapshots({
      organizationId: ctx.organizationId,
      productId
    });
    await this.publishProductSnapshots(ctx, productId);
    await this.invalidateCatalog(ctx.organizationId, product.slug);
    return result.rows[0];
  }

  @Delete('products/:productId/media/:mediaLinkId')
  async detachProductMedia(
    @Req() request: Request,
    @Param('productId') productIdParam: string,
    @Param('mediaLinkId') mediaLinkIdParam: string
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const productId = parseWithSchema(uuidSchema, productIdParam);
    const linkId = parseWithSchema(uuidSchema, mediaLinkIdParam);
    const product = await new CatalogRepository(this.database.pool).getProduct(ctx, productId);
    const result = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        await client.query(
          'SELECT id FROM products WHERE organization_id = $1 AND id = $2 FOR UPDATE',
          [ctx.organizationId, productId]
        );
        const deleted = await client.query<{ media_asset_id: string }>(
          `DELETE FROM product_media
         WHERE organization_id = $1 AND product_id = $2 AND id = $3
         RETURNING media_asset_id`,
          [ctx.organizationId, productId, linkId]
        );
        if (deleted.rowCount !== 1) return deleted;
        await client.query(
          `UPDATE product_media SET is_primary = true
           WHERE id = (SELECT id FROM product_media WHERE organization_id = $1 AND product_id = $2 ORDER BY position, id LIMIT 1)
             AND NOT EXISTS (SELECT 1 FROM product_media WHERE organization_id = $1 AND product_id = $2 AND is_primary)`,
          [ctx.organizationId, productId]
        );
        await new MediaRepository(client).discardUnreferenced(
          ctx,
          deleted.rows[0]!.media_asset_id,
          new R2MediaStorageAdapter(this.config)
        );
        return deleted;
      }
    );
    if (result.rowCount !== 1) return { deleted: true };
    await new StorefrontRepository(this.database.pool).refreshProductSnapshots({
      organizationId: ctx.organizationId,
      productId
    });
    await this.publishProductSnapshots(ctx, productId);
    await this.invalidateCatalog(ctx.organizationId, product.slug);
    return { deleted: true };
  }

  @Get('variants/:id/prices')
  async listVariantPrices(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return (
      await this.database.pool.query(
        `SELECT id, amount_minor AS "amountMinor", currency, price_type AS "priceType", valid_from AS "validFrom", valid_until AS "validUntil", cancelled_at AS "cancelledAt", created_at AS "createdAt" FROM variant_prices WHERE organization_id=$1 AND variant_id=$2 ORDER BY valid_from DESC`,
        [ctx.organizationId, parseWithSchema(uuidSchema, id)]
      )
    ).rows;
  }

  @Post('variants/:id/prices')
  async addVariantPrice(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const variantId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(scheduledPriceSchema, body);
    if (input.priceType === 'sale') {
      const validFrom = input.validFrom ? new Date(input.validFrom) : new Date();
      const validUntil = input.validUntil ? new Date(input.validUntil) : null;
      if (!validUntil || validUntil <= validFrom || validUntil <= new Date()) {
        throw new ValidationFailedError('Sale end must be after its start and in the future');
      }
    }
    const variant = await new CatalogRepository(this.database.pool).getVariant(ctx, variantId);
    const result = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        await client.query(
          'SELECT id FROM product_variants WHERE organization_id=$1 AND id=$2 FOR UPDATE',
          [ctx.organizationId, variantId]
        );
        return client.query(
          `INSERT INTO variant_prices (organization_id,variant_id,amount_minor,currency,price_type,valid_from,valid_until,created_by) VALUES ($1,$2,$3,$4,$5,COALESCE($6::timestamptz,now()),$7::timestamptz,$8) RETURNING id,amount_minor AS "amountMinor",currency,price_type AS "priceType",valid_from AS "validFrom",valid_until AS "validUntil"`,
          [
            ctx.organizationId,
            variantId,
            input.amountMinor,
            input.currency,
            input.priceType,
            input.validFrom ?? null,
            input.validUntil ?? null,
            ctx.userId
          ]
        );
      }
    );
    const product = await new CatalogRepository(this.database.pool).getProduct(
      ctx,
      variant.productId
    );
    await new StorefrontRepository(this.database.pool).refreshProductSnapshots({
      organizationId: ctx.organizationId,
      productId: product.id
    });
    await new OperationalSyncProjector(this.database.pool).publishProductChange(
      ctx,
      product.id,
      variantId
    );
    await this.invalidateCatalog(ctx.organizationId, product.slug);
    // The worker dispatches persisted sale events, including future start dates.
    return result.rows[0];
  }

  @Delete('variants/:id/prices/sale')
  async clearVariantSale(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const variantId = parseWithSchema(uuidSchema, id);
    const catalog = new CatalogRepository(this.database.pool);
    const variant = await catalog.getVariant(ctx, variantId);
    const product = await catalog.getProduct(ctx, variant.productId);

    // Price records are append-only. Marking a sale cancelled preserves its
    // schedule and alert audit record while removing it from every active
    // storefront query, including a sale that is scheduled for the future.
    const cancelled = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        await client.query(
          'SELECT id FROM product_variants WHERE organization_id=$1 AND id=$2 FOR UPDATE',
          [ctx.organizationId, variantId]
        );
        await client.query("SELECT set_config('daja.price_user_id',$1,true)", [ctx.userId]);
        return client.query<{ id: string }>(
          `UPDATE variant_prices
       SET cancelled_at = now()
       WHERE organization_id = $1
         AND variant_id = $2
         AND price_type = 'sale'
         AND cancelled_at IS NULL
         AND (valid_until IS NULL OR valid_until > now())
       RETURNING id`,
          [ctx.organizationId, variantId]
        );
      }
    );

    await new StorefrontRepository(this.database.pool).refreshProductSnapshots({
      organizationId: ctx.organizationId,
      productId: product.id
    });
    await new OperationalSyncProjector(this.database.pool).publishProductChange(
      ctx,
      product.id,
      variantId
    );
    await this.invalidateCatalog(ctx.organizationId, product.slug);
    return { deleted: cancelled.rowCount ?? 0 };
  }

  @Get('admin/products/:id/reviews')
  async listAdminReviews(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return (
      await this.database.pool.query(
        `SELECT id,customer_id AS "customerId",user_name AS "userName",rating,comment,status,created_at AS "createdAt" FROM product_reviews WHERE organization_id=$1 AND product_id=$2 AND deleted_at IS NULL ORDER BY created_at DESC`,
        [ctx.organizationId, parseWithSchema(uuidSchema, id)]
      )
    ).rows;
  }

  @Patch('admin/reviews/:id')
  async moderateReview(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(
      z.object({ status: z.enum(['pending', 'published', 'rejected']) }),
      body
    );
    const result = await this.database.pool.query(
      `UPDATE product_reviews SET status=$3 WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING id,status,product_id`,
      [ctx.organizationId, parseWithSchema(uuidSchema, id), input.status]
    );
    if (!result.rowCount) throw new TenantAccessDeniedError();
    await this.catalogDelivery.refreshProductReviews(ctx.organizationId, result.rows[0].product_id);
    return { id: result.rows[0].id, status: result.rows[0].status };
  }

  @Delete('admin/reviews/:id')
  async deleteReview(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const result = await this.database.pool.query(
      `UPDATE product_reviews SET deleted_at=now() WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING product_id`,
      [ctx.organizationId, parseWithSchema(uuidSchema, id)]
    );
    if (!result.rowCount) throw new TenantAccessDeniedError();
    await this.catalogDelivery.refreshProductReviews(ctx.organizationId, result.rows[0].product_id);
    return { deleted: true };
  }

  @Get('brands')
  async listBrands(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const result = await this.database.pool.query(
      `SELECT id, name, slug, department_id AS "departmentId", active, version, created_at AS "createdAt", updated_at AS "updatedAt"
       FROM brands
       WHERE organization_id = $1 AND deleted_at IS NULL
       ORDER BY normalized_name`,
      [ctx.organizationId]
    );
    return result.rows;
  }

  @Post('brands')
  async createBrand(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(brandSchema, body);
    await this.assertActiveDepartment(ctx.organizationId, input.departmentId);
    const result = await this.database.pool.query(
      `INSERT INTO brands (organization_id, name, slug, department_id, active)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, slug, department_id AS "departmentId", active, version, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [
        ctx.organizationId,
        input.name,
        input.slug ?? slugifyLocal(input.name),
        input.departmentId,
        input.active ?? true
      ]
    );
    await this.invalidateCatalog(ctx.organizationId);
    this.publishCatalogTaxonomy(ctx.organizationId, 'brands');
    return result.rows[0];
  }

  @Patch('brands/:id')
  async updateBrand(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const brandId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(brandSchema.partial(), body);
    const current = await this.database.pool.query(
      `SELECT name, slug, department_id, active FROM brands WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, brandId]
    );
    if (current.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
    const row = current.rows[0];
    await this.assertActiveDepartment(ctx.organizationId, input.departmentId ?? row.department_id);
    const result = await this.database.pool.query(
      `UPDATE brands
       SET name = $3, slug = $4, department_id = $5, active = $6, version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
       RETURNING id, name, slug, department_id AS "departmentId", active, version, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [
        ctx.organizationId,
        brandId,
        input.name ?? row.name,
        input.slug ?? row.slug,
        input.departmentId ?? row.department_id,
        input.active ?? row.active
      ]
    );
    await this.invalidateCatalog(ctx.organizationId);
    this.publishCatalogTaxonomy(ctx.organizationId, 'brands');
    return result.rows[0];
  }

  @Delete('brands/:id')
  async deleteBrand(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const brandId = parseWithSchema(uuidSchema, id);
    const used = await this.database.pool.query(
      `SELECT 1 FROM products WHERE organization_id = $1 AND brand_id = $2 AND deleted_at IS NULL LIMIT 1`,
      [ctx.organizationId, brandId]
    );
    if (used.rowCount)
      throw new ValidationFailedError('Brand cannot be deleted while products still use it');
    const result = await this.database.pool.query(
      `UPDATE brands
       SET deleted_at = now(), active = false, version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, brandId]
    );
    if (result.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
    await this.invalidateCatalog(ctx.organizationId);
    this.publishCatalogTaxonomy(ctx.organizationId, 'brands');
    return { deleted: true };
  }

  @Get('categories')
  async listCategories(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const result = await this.database.pool.query(
      `SELECT id, parent_id AS "parentId", department_id AS "departmentId", brand_id AS "brandId", name, slug, sort_order AS "sortOrder",
              active, version, created_at AS "createdAt", updated_at AS "updatedAt"
       FROM categories
       WHERE organization_id = $1 AND deleted_at IS NULL
       ORDER BY parent_id NULLS FIRST, sort_order, name`,
      [ctx.organizationId]
    );
    return result.rows;
  }

  @Post('categories')
  async createCategory(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(categorySchema, body);
    await this.assertBrandInDepartment(
      ctx.organizationId,
      input.brandId ?? null,
      input.departmentId
    );
    const result = await this.database.pool.query(
      `INSERT INTO categories (organization_id, parent_id, department_id, brand_id, name, slug, sort_order, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, parent_id AS "parentId", department_id AS "departmentId", brand_id AS "brandId", name, slug, sort_order AS "sortOrder",
                 active, version, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [
        ctx.organizationId,
        input.parentId ?? null,
        input.departmentId,
        input.brandId ?? null,
        input.name,
        input.slug ?? slugifyLocal(input.name),
        input.sortOrder ?? 0,
        input.active ?? true
      ]
    );
    this.publishCatalogTaxonomy(ctx.organizationId, 'categories');
    return result.rows[0];
  }

  @Patch('categories/:id')
  async updateCategory(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const categoryId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(categorySchema.partial(), body);
    const current = await this.database.pool.query(
      `SELECT parent_id, department_id, brand_id, name, slug, sort_order, active
       FROM categories WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, categoryId]
    );
    if (current.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
    const row = current.rows[0];
    await this.assertBrandInDepartment(
      ctx.organizationId,
      input.brandId ?? row.brand_id,
      input.departmentId ?? row.department_id
    );
    const result = await this.database.pool.query(
      `UPDATE categories
       SET parent_id = $3, department_id = $4, brand_id = $5, name = $6, slug = $7, sort_order = $8, active = $9,
           version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
       RETURNING id, parent_id AS "parentId", department_id AS "departmentId", brand_id AS "brandId", name, slug, sort_order AS "sortOrder",
                 active, version, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [
        ctx.organizationId,
        categoryId,
        input.parentId === undefined ? row.parent_id : input.parentId,
        input.departmentId ?? row.department_id,
        input.brandId ?? row.brand_id,
        input.name ?? row.name,
        input.slug ?? row.slug,
        input.sortOrder ?? row.sort_order,
        input.active ?? row.active
      ]
    );
    this.publishCatalogTaxonomy(ctx.organizationId, 'categories');
    return result.rows[0];
  }

  @Delete('categories/:id')
  async deleteCategory(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const categoryId = parseWithSchema(uuidSchema, id);
    const used = await this.database.pool.query(
      `SELECT 1 FROM products WHERE organization_id = $1 AND primary_category_id = $2 AND deleted_at IS NULL LIMIT 1`,
      [ctx.organizationId, categoryId]
    );
    if (used.rowCount)
      throw new ValidationFailedError('Category cannot be deleted while products still use it');
    const result = await this.database.pool.query(
      `UPDATE categories
       SET deleted_at = now(), active = false, version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, categoryId]
    );
    if (result.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
    this.publishCatalogTaxonomy(ctx.organizationId, 'categories');
    return { deleted: true };
  }

  @Get('catalog-search-settings')
  async getSearchSettings(@Req() request: Request): Promise<SearchSettingsResult> {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return readSearchSettings(this.database.pool, ctx.organizationId);
  }

  @Put('catalog-search-settings')
  async updateSearchSettings(
    @Req() request: Request,
    @Body() body: unknown
  ): Promise<SearchSettingsResult> {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const result = await saveSearchSettings(
      this.database.pool,
      ctx.organizationId,
      parseWithSchema(searchSettingsSchema, body)
    );
    invalidateCatalogSearch(ctx.organizationId);
    return result;
  }

  @Post('specification-editor')
  async editSpecificationLayout(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    const input = parseWithSchema(specificationEditorRequestSchema, body);
    requirePermission(ctx, input.action === 'get' ? 'catalog.read' : 'catalog.write');
    const result = await specificationEditor(this.database, ctx.organizationId, input);
    if (input.action !== 'get') this.publishCatalogTaxonomy(ctx.organizationId, 'spec_keys');
    return result;
  }

  @Get('spec_keys')
  async listSpecKeys(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    const result = await this.database.pool.query(
      `SELECT id, name, slug, department_id AS "departmentId", unit, data_type AS "dataType", option_values AS "optionValues", active, version,
              created_at AS "createdAt", updated_at AS "updatedAt"
       FROM spec_keys
       WHERE organization_id = $1 AND deleted_at IS NULL
       ORDER BY name`,
      [ctx.organizationId]
    );
    return result.rows;
  }

  @Post('spec_keys')
  async createSpecKey(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(specKeySchema, body);
    await this.assertActiveDepartment(ctx.organizationId, input.departmentId);
    const slug = input.slug ?? slugifyLocal(input.name);
    const existing = await this.database.pool.query(
      `SELECT id
       FROM spec_keys
       WHERE organization_id = $1 AND deleted_at IS NULL AND (lower(name) = lower($2) OR slug = $3)
       LIMIT 1`,
      [ctx.organizationId, input.name, slug]
    );
    if (existing.rowCount) {
      throw new ResourceConflictError(
        'Specifikacija sa ovim nazivom ili internim ključem već postoji.'
      );
    }
    const result = await this.database.pool
      .query(
        `INSERT INTO spec_keys (organization_id, name, slug, department_id, unit, data_type, option_values, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         RETURNING id, name, slug, department_id AS "departmentId", unit, data_type AS "dataType", option_values AS "optionValues", active, version,
                   created_at AS "createdAt", updated_at AS "updatedAt"`,
        [
          ctx.organizationId,
          input.name,
          slug,
          input.departmentId,
          input.unit ?? null,
          input.dataType ?? 'text',
          JSON.stringify([...new Set(input.optionValues ?? [])]),
          input.active ?? true
        ]
      )
      .catch((error: { code?: string }) => {
        if (error.code === '23505') {
          throw new ResourceConflictError(
            'Specifikacija sa ovim nazivom ili internim ključem već postoji.'
          );
        }
        throw error;
      });
    this.publishCatalogTaxonomy(ctx.organizationId, 'spec_keys');
    return result.rows[0];
  }

  @Patch('spec_keys/:id')
  async updateSpecKey(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const specKeyId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(specKeySchema.partial(), body);
    const current = await this.database.pool.query(
      `SELECT name, slug, department_id, unit, data_type, option_values, active
       FROM spec_keys WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, specKeyId]
    );
    if (current.rowCount !== 1) {
      throw new ResourceNotFoundError('specification');
    }
    const row = current.rows[0];
    await this.assertActiveDepartment(ctx.organizationId, input.departmentId ?? row.department_id);
    const nextName = input.name ?? row.name;
    const nextSlug = input.name === undefined ? (input.slug ?? row.slug) : slugifyLocal(nextName);
    const conflict = await this.database.pool.query<{ id: string }>(
      `SELECT id
       FROM spec_keys
       WHERE organization_id = $1 AND slug = $2 AND id <> $3 AND deleted_at IS NULL
       LIMIT 1`,
      [ctx.organizationId, nextSlug, specKeyId]
    );
    if (conflict.rowCount) {
      throw new ResourceConflictError('Specifikacija sa ovim internim ključem već postoji.');
    }
    const oldAttributeKeys = specificationAttributeKeys(row.name, row.slug);
    const [primaryAttributeKey, secondaryAttributeKey = '', legacyAttributeKey = ''] =
      oldAttributeKeys;
    const nextAttributeKey = specificationAttributeKey(nextName);
    const updated = await new TransactionManager(this.database.pool, this.logger)
      .run(async (client) => {
        let affected: Array<{ product_id: string }> = [];
        if (!oldAttributeKeys.includes(nextAttributeKey)) {
          affected = (
            await client.query<{ product_id: string }>(
              `UPDATE product_variants
             SET attributes = (COALESCE(attributes, '{}'::jsonb) - $2::text[]) || jsonb_build_object(
                   $3::text,
                   COALESCE(attributes -> $4::text, attributes -> $5::text, attributes -> $6::text)
                 ),
                 version = version + 1, updated_at = now()
             WHERE organization_id = $1 AND deleted_at IS NULL AND attributes ?| $2::text[]
             RETURNING product_id`,
              [
                ctx.organizationId,
                oldAttributeKeys,
                nextAttributeKey,
                primaryAttributeKey,
                secondaryAttributeKey,
                legacyAttributeKey
              ]
            )
          ).rows;
        }
        const result = await client.query(
          `UPDATE spec_keys
         SET name = $3, slug = $4, department_id = $5, unit = $6, data_type = $7, option_values = $8::jsonb, active = $9,
             version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
         RETURNING id, name, slug, department_id AS "departmentId", unit, data_type AS "dataType", option_values AS "optionValues", active, version,
                   created_at AS "createdAt", updated_at AS "updatedAt"`,
          [
            ctx.organizationId,
            specKeyId,
            nextName,
            nextSlug,
            input.departmentId ?? row.department_id,
            input.unit === undefined ? row.unit : input.unit,
            input.dataType ?? row.data_type,
            JSON.stringify([...new Set(input.optionValues ?? row.option_values ?? [])]),
            input.active ?? row.active
          ]
        );
        return {
          specKey: result.rows[0],
          productIds: [...new Set(affected.map((item) => item.product_id))]
        };
      })
      .catch((error: unknown) => {
        this.logger.error(
          { err: error, organizationId: ctx.organizationId, specKeyId },
          'Specification update failed'
        );
        if ((error as { code?: string }).code === '23505') {
          throw new ResourceConflictError('Specifikacija sa ovim internim ključem već postoji.');
        }
        throw error;
      });
    // The specification and its product attributes are already committed above.
    // An operational snapshot is a follow-up notification; it must not turn a
    // successful rename in the web admin into a 500 response.
    try {
      await this.publishSpecificationAttributeChanges(ctx, updated.productIds);
    } catch (error) {
      this.logger.warn(
        {
          err: error,
          organizationId: ctx.organizationId,
          specKeyId,
          productIds: updated.productIds
        },
        'Specification saved but operational propagation failed'
      );
    }
    this.publishCatalogTaxonomy(ctx.organizationId, 'spec_keys');
    return updated.specKey;
  }

  @Delete('spec_keys/:id')
  async deleteSpecKey(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const specKeyId = parseWithSchema(uuidSchema, id);
    const deletedProductIds = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const current = await client.query<{ name: string; slug: string }>(
          `SELECT name, slug FROM spec_keys WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [ctx.organizationId, specKeyId]
        );
        const currentSpecKey = current.rows[0];
        if (!currentSpecKey) throw new TenantAccessDeniedError();
        const attributeKeys = specificationAttributeKeys(currentSpecKey.name, currentSpecKey.slug);
        const affected = await client.query<{ product_id: string }>(
          `UPDATE product_variants
         SET attributes = COALESCE(attributes, '{}'::jsonb) - $2::text[], version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND deleted_at IS NULL AND attributes ?| $2::text[]
         RETURNING product_id`,
          [ctx.organizationId, attributeKeys]
        );
        await client.query(
          `DELETE FROM variant_specification_values WHERE organization_id = $1 AND spec_key_id = $2`,
          [ctx.organizationId, specKeyId]
        );
        await client.query(
          `UPDATE spec_keys
         SET deleted_at = now(), active = false, version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [ctx.organizationId, specKeyId]
        );
        return [...new Set(affected.rows.map((item) => item.product_id))];
      }
    );
    try {
      await this.publishSpecificationAttributeChanges(ctx, deletedProductIds);
    } catch (error) {
      this.logger.warn(
        {
          err: error,
          organizationId: ctx.organizationId,
          specKeyId,
          productIds: deletedProductIds
        },
        'Specification deleted but operational propagation failed'
      );
    }
    this.publishCatalogTaxonomy(ctx.organizationId, 'spec_keys');
    return { deleted: true };
  }

  /** The admin catalog includes internal inventory placement.  Keep it in a
   * single query so a realtime update can reload one product, rather than
   * forcing the dashboard to refresh its whole product list. */
  private isCatalogContributor(ctx: RequestContext): boolean {
    return !ctx.isOwner && ctx.roles.includes('Unosilac kataloga');
  }

  private requireWorkforceManager(ctx: RequestContext): void {
    if (!ctx.isOwner && !ctx.permissions.includes('catalog.workforce.manage')) {
      throw new TenantAccessDeniedError();
    }
  }

  private async assertContributorOwnsProduct(
    ctx: RequestContext,
    productId: string
  ): Promise<void> {
    if (!this.isCatalogContributor(ctx)) return;
    const result = await this.database.pool.query(
      `SELECT 1 FROM products WHERE organization_id = $1 AND id = $2 AND created_by_user_id = $3 AND deleted_at IS NULL`,
      [ctx.organizationId, productId, ctx.userId]
    );
    if (result.rowCount !== 1) throw new TenantAccessDeniedError();
  }

  private async adminProductRows(
    organizationId: string,
    productId?: string,
    contributorId?: string,
    includeDeleted = false,
    page?: {
      after: string | null;
      limit: number;
      search?: string;
      fields?: string[];
      ids?: string[];
      position?: z.infer<typeof catalogPositionSchema>;
    }
  ) {
    // Page in the same order the product table displays. Resolve the cursor's
    // timestamps in PostgreSQL so sub-millisecond precision is preserved.
    const sortColumns = contributorId
      ? [
          "CASE WHEN p.quality_review_status = 'changes_requested' THEN 1 ELSE 0 END",
          'COALESCE(p.quality_reviewed_at, p.updated_at)',
          'p.updated_at',
          'p.id'
        ]
      : ['p.updated_at', 'p.id'];
    const searchColumns: Record<string, string> = {
      name: 'p.name',
      brand: 'b.name',
      sku: 'v.sku',
      department: "COALESCE(d.slug, 'satovi')",
      category: 'c.name',
      price: '(v.current_price_amount / 100.0)::text'
    };
    const searchFields = (page?.fields?.length ? page.fields : ['name', 'brand', 'sku']).filter(
      (field) => Object.hasOwn(searchColumns, field)
    );
    const searchPredicate =
      searchFields
        .map((field) => `strpos(lower(COALESCE(${searchColumns[field]}, '')), lower($7::text)) > 0`)
        .join(' OR ') || 'FALSE';
    const cursorColumns = sortColumns.map((column) => column.replace(/\bp\./g, 'page_cursor.'));
    const positionPredicate = page?.position
      ? `AND (${sortColumns.join(', ')}) < (${contributorId ? '$11::integer, $12::timestamptz, ' : ''}$10::timestamptz, $9::uuid)`
      : '';
    const rows = (
      await this.database.pool.query(
        `WITH selected_products AS MATERIALIZED (
         SELECT p.* FROM products p
         LEFT JOIN products page_cursor ON page_cursor.organization_id=p.organization_id AND page_cursor.id=$5::uuid
         LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id
         LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id
         LEFT JOIN categories c ON c.id=p.primary_category_id AND c.organization_id=p.organization_id
         LEFT JOIN LATERAL (
           SELECT pv.sku, pv.current_price_amount FROM product_variants pv
           WHERE pv.organization_id=p.organization_id AND pv.product_id=p.id AND pv.deleted_at IS NULL
           ORDER BY pv.created_at, pv.id LIMIT 1
         ) v ON $7::text IS NOT NULL
       WHERE p.organization_id = $1
         AND ($2::uuid IS NULL OR p.id = $2)
         AND ($3::uuid IS NULL OR p.created_by_user_id = $3)
         AND ($4::boolean OR p.deleted_at IS NULL)
         AND ($5::uuid IS NULL OR (${sortColumns.join(', ')}) < (${cursorColumns.join(', ')}))
         AND ($7::text IS NULL OR (${searchPredicate}))
         AND ($8::uuid[] IS NULL OR p.id = ANY($8))
         ${positionPredicate}
         ORDER BY ${sortColumns.map((column) => `${column} DESC`).join(', ')} LIMIT $6
       )
       SELECT p.id, p.name, p.slug, p.description, p.active, p.published, p.version::float8 AS version, p.department_id AS "departmentId",
              concat_ws(',', p.id, to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                CASE WHEN p.quality_review_status = 'changes_requested' THEN 1 ELSE 0 END,
                to_char(COALESCE(p.quality_reviewed_at, p.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) AS "catalogPosition",
              p.brand_id AS "brandId", p.primary_category_id AS "primaryCategoryId", p.item_condition AS "itemCondition", p.seo, p.features,
              p.model_3d_url AS "model3DUrl", p.marketing_flags AS "marketingFlags", p.created_by_user_id AS "createdByUserId",
              supplier.url AS "supplierUrl", supplier.external_reference AS "supplierReference",
              CASE WHEN provider.paused_until > now() OR supplier.last_error IS NOT NULL THEN 'deferred'
                   WHEN supplier.missing_count > 0 AND supplier.check_status <> 'missing' THEN 'checking'
                   ELSE supplier.check_status END AS "supplierStatus",
              supplier.last_checked_at AS "supplierLastCheckedAt", GREATEST(supplier.next_check_at, provider.next_request_at, provider.paused_until) AS "supplierNextCheckAt", supplier.missing_count AS "supplierMissingCount", supplier.price_amount AS "supplierPriceAmount", supplier.price_currency AS "supplierPriceCurrency",
              bultime.url AS "bultimeUrl", bultime.stock_status AS "bultimeStockStatus", bultime.price_amount AS "bultimePriceAmount", bultime.price_currency AS "bultimePriceCurrency",
              CASE WHEN bultime_provider.paused_until > now() OR bultime.last_error IS NOT NULL THEN 'deferred'
                   WHEN bultime.missing_count > 0 AND bultime.check_status <> 'missing' THEN 'checking'
                   ELSE bultime.check_status END AS "bultimeStatus",
              bultime.last_checked_at AS "bultimeLastCheckedAt", GREATEST(bultime.next_check_at, bultime_provider.next_request_at, bultime_provider.paused_until) AS "bultimeNextCheckAt", bultime.missing_count AS "bultimeMissingCount",
              linkel.url AS "linkelUrl", linkel.stock_status AS "linkelStockStatus", linkel.price_amount AS "linkelPriceAmount", linkel.price_currency AS "linkelPriceCurrency",
              CASE WHEN linkel_provider.paused_until > now() OR linkel.last_error IS NOT NULL THEN 'deferred'
                   WHEN linkel.negative_count > 0 THEN 'waiting_confirmation'
                   WHEN linkel.initial_requested_at IS NOT NULL OR linkel.manual_requested_at IS NOT NULL OR linkel.bulk_requested_at IS NOT NULL
                     OR EXISTS (SELECT 1 FROM supplier_check_leases lease WHERE lease.link_id=linkel.id AND lease.expires_at>now())
                     OR (linkel.missing_count > 0 AND linkel.check_status <> 'missing') THEN 'checking'
                   ELSE linkel.check_status END AS "linkelStatus",
              linkel.last_checked_at AS "linkelLastCheckedAt", GREATEST(LEAST(linkel.next_check_at, linkel.confirmation_due_at, linkel.manual_requested_at, linkel.bulk_requested_at, linkel.initial_requested_at), linkel_provider.next_request_at, linkel_provider.paused_until) AS "linkelNextCheckAt", linkel.missing_count AS "linkelMissingCount",
              milano.url AS "milanoUrl", milano.stock_status AS "milanoStockStatus", milano.price_amount AS "milanoPriceAmount", milano.price_currency AS "milanoPriceCurrency",
              CASE WHEN milano_provider.paused_until > now() OR milano.last_error IS NOT NULL THEN 'deferred' WHEN milano.missing_count > 0 AND milano.check_status <> 'missing' THEN 'checking' ELSE milano.check_status END AS "milanoStatus", milano.last_checked_at AS "milanoLastCheckedAt", GREATEST(milano.next_check_at, milano_provider.next_request_at, milano_provider.paused_until) AS "milanoNextCheckAt",
              timezone.url AS "timezoneUrl", timezone.stock_status AS "timezoneStockStatus", timezone.price_amount AS "timezonePriceAmount", timezone.price_currency AS "timezonePriceCurrency",
              CASE WHEN timezone_provider.paused_until > now() OR timezone.last_error IS NOT NULL THEN 'deferred' WHEN timezone.missing_count > 0 AND timezone.check_status <> 'missing' THEN 'checking' ELSE timezone.check_status END AS "timezoneStatus", timezone.last_checked_at AS "timezoneLastCheckedAt", GREATEST(timezone.next_check_at, timezone_provider.next_request_at, timezone_provider.paused_until) AS "timezoneNextCheckAt",
              qandq.url AS "qandqUrl", qandq.stock_status AS "qandqStockStatus", qandq.price_amount AS "qandqPriceAmount", qandq.price_currency AS "qandqPriceCurrency",
              CASE WHEN qandq_provider.paused_until > now() OR qandq.last_error IS NOT NULL THEN 'deferred' WHEN qandq.missing_count > 0 AND qandq.check_status <> 'missing' THEN 'checking' ELSE qandq.check_status END AS "qandqStatus", qandq.last_checked_at AS "qandqLastCheckedAt", GREATEST(qandq.next_check_at, qandq_provider.next_request_at, qandq_provider.paused_until) AS "qandqNextCheckAt",
              p.quality_review_status AS "qualityReviewStatus", p.quality_review_note AS "qualityReviewNote", p.quality_reviewed_at AS "qualityReviewedAt",
              (SELECT max(a.occurred_at) FROM audit_events a WHERE a.organization_id=p.organization_id
                AND a.aggregate_type='product' AND a.aggregate_id=p.id AND a.operation='quality_changes_requested') AS "lastReturnedAt",
              p.compensation_amount_minor AS "compensationAmountMinor", p.compensation_approved_at AS "compensationApprovedAt", p.created_at AS "createdAt", p.updated_at AS "updatedAt", p.deleted_at AS "deletedAt",
              d.slug AS department, b.name AS brand, c.name AS category,
              v.id AS "variantId", v.version::float8 AS "variantVersion", v.sku, v.barcode, v.mpn, v.name AS "variantName", v.pos_name AS "posName", v.current_price_amount AS "currentPriceAmount", v.currency,
              v.gender, v.attributes AS specs, v.active AS "variantActive", v.published AS "variantPublished",
              COALESCE(inventory.quantity, 0) AS quantity, inventory.location_id AS "locationId",
              inventory.zone_id AS "zoneId", inventory.bin_id AS "binId",
              tag.id AS "rfidTagId", tag.epc, tag.tid, tag.status AS "rfidTagStatus",
              media.public_url AS "primaryImageUrl", media.thumbnail_url AS "thumbnailUrl"
       FROM selected_products p
       LEFT JOIN supplier_product_links supplier ON supplier.organization_id = p.organization_id AND supplier.product_id = p.id AND supplier.provider_code = 'ekka'
       LEFT JOIN supplier_provider_checks provider ON provider.provider_code = 'ekka'
       LEFT JOIN supplier_product_links bultime ON bultime.organization_id = p.organization_id AND bultime.product_id = p.id AND bultime.provider_code = 'bultime'
       LEFT JOIN supplier_provider_checks bultime_provider ON bultime_provider.provider_code = 'bultime'
       LEFT JOIN supplier_product_links linkel ON linkel.organization_id = p.organization_id AND linkel.product_id = p.id AND linkel.provider_code = 'linkel'
       LEFT JOIN supplier_provider_checks linkel_provider ON linkel_provider.provider_code = 'linkel'
       LEFT JOIN supplier_product_links milano ON milano.organization_id = p.organization_id AND milano.product_id = p.id AND milano.provider_code = 'milano'
       LEFT JOIN supplier_provider_checks milano_provider ON milano_provider.provider_code = 'milano'
       LEFT JOIN supplier_product_links timezone ON timezone.organization_id = p.organization_id AND timezone.product_id = p.id AND timezone.provider_code = 'timezone'
       LEFT JOIN supplier_provider_checks timezone_provider ON timezone_provider.provider_code = 'timezone'
       LEFT JOIN supplier_product_links qandq ON qandq.organization_id = p.organization_id AND qandq.product_id = p.id AND qandq.provider_code = 'qandq'
       LEFT JOIN supplier_provider_checks qandq_provider ON qandq_provider.provider_code = 'qandq'
       LEFT JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id
       LEFT JOIN brands b ON b.id = p.brand_id AND b.organization_id = p.organization_id
       LEFT JOIN categories c ON c.id = p.primary_category_id AND c.organization_id = p.organization_id
       LEFT JOIN LATERAL (
         SELECT * FROM product_variants WHERE product_id = p.id AND organization_id = p.organization_id AND deleted_at IS NULL
         ORDER BY created_at, id LIMIT 1
       ) v ON true
       LEFT JOIN LATERAL (
         SELECT quantity, location_id, zone_id, bin_id
         FROM inventory_balances
         WHERE organization_id = p.organization_id AND variant_id = v.id
         ORDER BY updated_at DESC
         LIMIT 1
       ) inventory ON true
       LEFT JOIN LATERAL (
         SELECT t.id, t.epc, t.tid, t.status
         FROM rfid_tags t
         LEFT JOIN inventory_items item
           ON item.id = t.inventory_item_id
          AND item.organization_id = t.organization_id
          AND item.deleted_at IS NULL
         WHERE t.organization_id = p.organization_id
           AND t.deleted_at IS NULL
           AND (t.variant_id = v.id OR item.variant_id = v.id)
         ORDER BY t.updated_at DESC
         LIMIT 1
       ) tag ON true
       LEFT JOIN LATERAL (
         SELECT ma.public_url, md.public_url AS thumbnail_url
         FROM product_media pm
         JOIN media_assets ma ON ma.id = pm.media_asset_id AND ma.status = 'ready'
         LEFT JOIN LATERAL (
           SELECT public_url FROM media_derivatives WHERE media_asset_id = ma.id ORDER BY (mime_type = 'image/webp') DESC, width ASC LIMIT 1
         ) md ON true
         WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id
         ORDER BY pm.is_primary DESC, pm.position ASC LIMIT 1
       ) media ON true

       ORDER BY ${sortColumns.map((column) => `${column} DESC`).join(', ')} LIMIT $6`,
        [
          organizationId,
          productId ?? null,
          contributorId ?? null,
          includeDeleted,
          page?.after ?? null,
          page?.limit ?? null,
          page?.search || null,
          page?.ids ?? null,
          ...(page?.position
            ? [
                page.position[0],
                page.position[1],
                ...(contributorId ? [page.position[2], page.position[3]] : [])
              ]
            : [])
        ]
      )
    ).rows;
    const states = await supplierStatesForProducts(
      this.database.pool,
      organizationId,
      rows.map((row) => String(row.id))
    );
    const fields = new Map<string, Record<string, unknown>>();
    for (const state of states)
      fields.set(String(state.productId), {
        ...fields.get(String(state.productId)),
        ...supplierStateFields(state)
      });
    return rows.map((row) => ({ ...row, ...fields.get(String(row.id)) }));
  }

  private async invalidateCatalog(organizationId: string, ...slugs: Array<string | undefined>) {
    const validSlugs = slugs.filter((slug): slug is string => Boolean(slug));
    const keys = [
      `catalog:sitemap:${organizationId}`,
      `catalog:sitemap:v2:${organizationId}`,
      `catalog:sitemap:v3:${organizationId}`,
      `catalog:sitemap:v4:${organizationId}`,
      `catalog:sitemap:v5:${organizationId}`,
      `catalog:sitemap:v6:${organizationId}`,
      `catalog:sitemap:v7:${organizationId}`,
      `catalog:sitemap:v8:${organizationId}`,
      `catalog:sitemap:v9:${organizationId}`,
      `catalog:sitemap:v10:${organizationId}`,
      `catalog:sitemap:v11:${organizationId}`,
      `catalog:merchant-feed:${organizationId}`,
      `catalog:merchant-feed:v2:${organizationId}`,
      `catalog:merchant-feed:v3:${organizationId}`,
      ...validSlugs.flatMap((slug) => [
        `catalog:slug:${organizationId}:${slug}`,
        `catalog:slug:public-v2:${organizationId}:${slug}`,
        `catalog:slug:public-v3:${organizationId}:${slug}`,
        `catalog:slug:public-v4:${organizationId}:${slug}`
      ])
    ];
    await this.catalogDelivery.invalidateKeys(keys);
    if (!validSlugs.length) return;
    const products = await this.database.pool.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM products
       WHERE organization_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL`,
      [organizationId, validSlugs]
    );
    const productIdBySlug = new Map(products.rows.map((product) => [product.slug, product.id]));
    // Storefront clients still use only the slug. Admin clients additionally
    // receive the ID and refresh only that product with its inventory fields.
    for (const slug of validSlugs) {
      this.realtime.publish({
        organizationId,
        event: 'product.updated',
        payload: {
          slug,
          ...(productIdBySlug.get(slug)
            ? { productId: productIdBySlug.get(slug) }
            : { deleted: true })
        }
      });
    }
  }

  /** Append canonical delta snapshots for changes that affect every variant, such as media. */
  private async publishProductSnapshots(ctx: RequestContext, productId: string): Promise<void> {
    const variants = await this.database.pool.query<{ id: string }>(
      `SELECT id FROM product_variants
       WHERE organization_id = $1 AND product_id = $2 AND deleted_at IS NULL`,
      [ctx.organizationId, productId]
    );
    const projector = new OperationalSyncProjector(this.database.pool);
    for (const variant of variants.rows) {
      await projector.publishProductChange(ctx, productId, variant.id);
    }
  }

  private async publishSpecificationAttributeChanges(
    ctx: RequestContext,
    productIds: string[]
  ): Promise<void> {
    if (!productIds.length) return;
    const products = await this.database.pool.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM products
       WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [ctx.organizationId, productIds]
    );
    for (const product of products.rows) {
      await this.publishProductSnapshots(ctx, product.id);
      await this.invalidateCatalog(ctx.organizationId, product.slug);
    }
  }

  private async assertActiveDepartment(organizationId: string, departmentId: string) {
    const result = await this.database.pool.query(
      `SELECT 1 FROM departments WHERE organization_id = $1 AND id = $2 AND active AND deleted_at IS NULL`,
      [organizationId, departmentId]
    );
    if (result.rowCount !== 1) throw new Error('Department does not exist or is inactive');
  }

  private async assertBrandInDepartment(
    organizationId: string,
    brandId: string | null,
    departmentId: string
  ) {
    if (!brandId) {
      await this.assertActiveDepartment(organizationId, departmentId);
      return;
    }
    const result = await this.database.pool.query(
      `SELECT 1 FROM brands WHERE organization_id = $1 AND id = $2 AND department_id = $3 AND active AND deleted_at IS NULL`,
      [organizationId, brandId, departmentId]
    );
    if (result.rowCount !== 1) throw new Error('Brand does not belong to the selected department');
  }
}

@Controller('media')
export class MediaController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(REDIS) private readonly redis: RedisConnection
  ) {}

  /** Downloads, optimizes and stores a direct image URL as a media asset. */
  @Post('external')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async registerExternal(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'media.upload');
    const input = parseWithSchema(
      z.object({
        url: z.string().url().max(2_000),
        productSlug: slugSchema.optional(),
        imageIndex: z.coerce.number().int().min(1).max(999).optional(),
        clientRequestId: uuidSchema.optional()
      }),
      body
    );
    return importRemoteImage({
      config: this.config,
      database: this.database,
      organizationId: ctx.organizationId,
      sourceUrl: input.url,
      ...(input.productSlug ? { productSlug: input.productSlug } : {}),
      ...(input.imageIndex ? { imageIndex: input.imageIndex } : {}),
      ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {})
    });
  }

  @Delete('external/:requestId')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async cancelExternal(@Req() request: Request, @Param('requestId') rawId: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'media.upload');
    const requestId = parseWithSchema(uuidSchema, rawId);
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      await lockRemoteMediaRequest(client, ctx.organizationId, requestId);
      await client.query(
        'INSERT INTO media_import_cancellations(organization_id,request_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [ctx.organizationId, requestId]
      );
      const asset = (
        await client.query<{ id: string }>(
          `SELECT id FROM media_assets WHERE organization_id=$1 AND metadata->>'clientRequestId'=$2 AND deleted_at IS NULL LIMIT 1`,
          [ctx.organizationId, requestId]
        )
      ).rows[0];
      if (asset)
        await new MediaRepository(client).discardUnreferenced(
          ctx,
          asset.id,
          new R2MediaStorageAdapter(this.config)
        );
      return { cancelled: true };
    });
  }

  @Post('uploads')
  async createUpload(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'media.upload');
    const input = parseWithSchema(
      z.object({
        mimeType: z.string(),
        sizeBytes: z.coerce.number().int().positive(),
        checksumSha256: z
          .string()
          .regex(/^[a-fA-F0-9]{64}$/)
          .optional(),
        originalFilename: z.string().max(240).optional(),
        productSlug: slugSchema.optional(),
        imageIndex: z.coerce.number().int().min(1).max(999).optional()
      }),
      body
    );
    return new MediaRepository(this.database.pool).createPendingUpload(
      ctx,
      input,
      new R2MediaStorageAdapter(this.config)
    );
  }

  @Post('uploads/:mediaId/complete')
  async completeUpload(@Req() request: Request, @Param('mediaId') mediaId: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'media.upload');
    const id = parseWithSchema(uuidSchema, mediaId);
    const storage = new R2MediaStorageAdapter(this.config);
    const createdKeys = new Set<string>();
    const repository = new MediaRepository(this.database.pool);
    const ready = await repository.readyUpload(ctx, id);
    if (ready) return ready;
    return runMediaProcessing(this.config, async () => {
      const alreadyReady = await repository.readyUpload(ctx, id);
      if (alreadyReady) return alreadyReady;
      const source = await repository.readUploadedSource(ctx, id, storage);
      if (
        source.asset.mime_type.startsWith('image/') &&
        localMediaEnabled(this.config, ctx.organizationId, source.asset.metadata?.productSlug)
      ) {
        const localSource = await inspectLocalMediaSource(source.bytes);
        const storageKey = source.asset.checksum_sha256
          ? source.asset.storage_key
          : productMediaStorageKey({
              organizationId: ctx.organizationId,
              mediaId: randomUUID(),
              productSlug: String(source.asset.metadata?.productSlug),
              imageIndex: Number(source.asset.metadata?.imageIndex),
              extension: extname(source.asset.storage_key)
            });
        const publicUrl = storage.publicUrl(storageKey);
        if (!publicUrl) throw new ValidationFailedError('Media public URL is required');
        try {
          if (storageKey !== source.asset.storage_key) {
            createdKeys.add(storageKey);
            await storage.putObject({
              key: storageKey,
              body: source.bytes,
              contentType: localSource.mimeType,
              cacheControl: 'private, no-store'
            });
          }
          return await new TransactionManager(this.database.pool, this.logger).run(
            async (client) => {
              const queued = await new MediaRepository(client).queueLocalProductImage({
                ...localSource,
                organizationId: ctx.organizationId,
                mediaId: id,
                expectedKey: source.asset.storage_key,
                storageKey,
                publicUrl
              });
              await new OutboxRepository(client).append({
                ctx,
                eventType: 'MediaReady',
                aggregateType: 'media_asset',
                aggregateId: id,
                payload: {
                  mediaId: id,
                  publicUrl: queued.publicUrl,
                  thumbnailUrl: queued.thumbnailUrl
                }
              });
              return queued;
            }
          );
        } finally {
          await repository.cleanupAttempt(ctx, id, storage, createdKeys).catch(() => undefined);
        }
      }
      const prepared = await (
        source.asset.mime_type.startsWith('image/')
          ? repository.stageUploadedImage(ctx, id, storage, createdKeys, source)
          : Promise.resolve(undefined)
      ).catch(async (error) => {
        await repository.cleanupAttempt(ctx, id, storage, createdKeys).catch(() => undefined);
        throw error;
      });
      const result = await new TransactionManager(this.database.pool, this.logger)
        .run(async (client) => {
          const result = await new MediaRepository(client).completeUpload(
            ctx,
            id,
            storage,
            createdKeys,
            prepared,
            source
          );
          await new OutboxRepository(client).append({
            ctx,
            eventType: result.status === 'ready' ? 'MediaReady' : 'MediaUploaded',
            aggregateType: 'media_asset',
            aggregateId: id,
            payload: {
              mediaId: id,
              ...('thumbnailUrl' in result
                ? {
                    publicUrl: result.publicUrl,
                    thumbnailUrl: result.thumbnailUrl
                  }
                : {})
            }
          });
          return result;
        })
        .catch(async (error) => {
          await repository.cleanupAttempt(ctx, id, storage, createdKeys).catch(() => undefined);
          throw error;
        });
      for (const key of result.obsoleteStorageKeys) {
        await storage
          .deleteObject(key)
          .catch((error) =>
            this.logger.warn(
              { error, mediaId: id, key },
              'Could not remove source upload after image optimization'
            )
          );
      }
      if (result.status !== 'ready') {
        const queue = new Queue('media-processing', { connection: this.redis.client });
        try {
          await queue.add(
            'process-media',
            { organizationId: ctx.organizationId, mediaId: id },
            {
              attempts: 5,
              backoff: { type: 'exponential', delay: 3000 }
            }
          );
        } finally {
          await queue.close();
        }
      }
      const { obsoleteStorageKeys: _obsoleteStorageKeys, ...response } = result;
      return response;
    }).catch(async (error) => {
      await recordMediaFailure(this.database.pool, ctx.organizationId, id, 'upload', error).catch(
        (alertError) =>
          this.logger.warn({ err: alertError }, 'Could not persist image notification')
      );
      throw error;
    });
  }

  @Post('uploads/:mediaId/resume')
  async resumeUpload(@Req() request: Request, @Param('mediaId') mediaId: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'media.upload');
    const id = parseWithSchema(uuidSchema, mediaId);
    return new TransactionManager(this.database.pool, this.logger).run((client) =>
      new MediaRepository(client).resumePendingUpload(
        ctx,
        id,
        new R2MediaStorageAdapter(this.config)
      )
    );
  }

  /** Deletes a completed or pending upload that was never attached to a product. */
  @Delete('uploads/:mediaId')
  async discardUpload(@Req() request: Request, @Param('mediaId') mediaId: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'media.upload');
    const id = parseWithSchema(uuidSchema, mediaId);
    return new TransactionManager(this.database.pool, this.logger).run((client) =>
      new MediaRepository(client).discardUnreferenced(
        ctx,
        id,
        new R2MediaStorageAdapter(this.config)
      )
    );
  }
}

@Controller()
export class RfidController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(REDIS) private readonly redis: RedisConnection
  ) {}

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('public/rfid/resolve/:epc')
  async resolve(@Req() request: Request, @Param('epc') epc: string) {
    const ctx = this.config.PUBLIC_ORGANIZATION_ID
      ? resolvePublicRequestContext(request, this.config.PUBLIC_ORGANIZATION_ID)
      : resolveRequestContext(request);
    const normalizedEpc = epc.replace(/[\s:._-]/g, '').toUpperCase();
    const cacheKey = `rfid:resolve:${ctx.organizationId}:${normalizedEpc}`;
    const cached = await this.redis.client.get(cacheKey);
    if (cached) {
      return JSON.parse(cached) as unknown;
    }
    const resolved = await new RfidRepository(this.database.pool).resolvePublic(ctx, epc);
    await this.redis.client.set(cacheKey, JSON.stringify(resolved), 'EX', 60);
    return resolved;
  }

  @Get('rfid/tags/:id')
  async tag(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'rfid.read');
    return new RfidRepository(this.database.pool).getTagById(ctx, parseWithSchema(uuidSchema, id));
  }

  @Get('rfid/tags/by-epc/:epc')
  async tagByEpc(@Req() request: Request, @Param('epc') epc: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'rfid.read');
    return new RfidRepository(this.database.pool).getTagByEpc(ctx, epc);
  }

  @Post('rfid/tags')
  async createTag(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'rfid.assign');
    const input = parseWithSchema(
      z.object({
        epc: z.string(),
        tid: z.string().nullable().optional(),
        chipType: z.string().nullable().optional(),
        protocol: z.string().nullable().optional(),
        variantId: uuidSchema.nullable().optional()
      }),
      body
    );
    let tag;
    try {
      tag = await new TransactionManager(this.database.pool, this.logger).run(async (client) => {
        const created = await new RfidRepository(client).createTag(ctx, input);
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'rfid_tag',
          aggregateId: created.id,
          operation: 'create',
          afterPayload: created
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'RfidTagStatusChanged',
          aggregateType: 'rfid_tag',
          aggregateId: created.id,
          payload: { tagId: created.id, status: created.status }
        });
        return created;
      });
    } catch (error) {
      // Re-saving an item with its existing EPC is normal in admin flows.
      // Return the canonical tag instead of exposing an expected 409 to every
      // client, while preserving a real conflict at the later assignment step.
      if (!(error instanceof ResourceConflictError)) throw error;
      return new RfidRepository(this.database.pool).getTagByEpc(ctx, input.epc);
    }
    await this.invalidateRfid(ctx.organizationId, tag.epc);
    return tag;
  }

  @Post('rfid/tags/:id/assign')
  async assign(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'rfid.assign');
    const input = parseWithSchema(
      z.object({
        inventoryItemId: uuidSchema,
        expectedVersion: z.coerce.number().int().positive().optional(),
        reason: z.string().trim().min(1)
      }),
      body
    );
    const tag = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const tag = await new RfidRepository(client).assignTag(ctx, {
          tagId: parseWithSchema(uuidSchema, id),
          ...input
        });
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'rfid_tag',
          aggregateId: tag.id,
          operation: 'assign',
          afterPayload: tag,
          reason: input.reason
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'RfidTagAssigned',
          aggregateType: 'rfid_tag',
          aggregateId: tag.id,
          payload: { tagId: tag.id, inventoryItemId: input.inventoryItemId }
        });
        return tag;
      }
    );
    await this.invalidateRfid(ctx.organizationId, tag.epc);
    return tag;
  }

  @Post('rfid/tags/:id/unassign')
  async unassign(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'rfid.assign');
    const tagId = parseWithSchema(uuidSchema, id);
    const input = parseWithSchema(
      z.object({
        expectedVersion: z.coerce.number().int().positive().optional(),
        reason: z.string().trim().min(1)
      }),
      body
    );
    const result = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        // Capture the owning variant before unassignTag clears both the direct
        // variant relation and the inventory-item relation. The resulting
        // catalog snapshot is what tells every RFID desktop client to remove
        // the EPC from its local item list.
        const owner = await client.query<{ productId: string; variantId: string }>(
          `SELECT v.product_id AS "productId", v.id AS "variantId"
           FROM rfid_tags t
           LEFT JOIN inventory_items item
             ON item.id = t.inventory_item_id
            AND item.organization_id = t.organization_id
            AND item.deleted_at IS NULL
           JOIN product_variants v
             ON v.id = COALESCE(t.variant_id, item.variant_id)
            AND v.organization_id = t.organization_id
            AND v.deleted_at IS NULL
           WHERE t.organization_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`,
          [ctx.organizationId, tagId]
        );
        const tag = await new RfidRepository(client).unassignTag(ctx, {
          tagId,
          ...input
        });
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'rfid_tag',
          aggregateId: tag.id,
          operation: 'unassign',
          afterPayload: tag,
          reason: input.reason
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'RfidTagUnassigned',
          aggregateType: 'rfid_tag',
          aggregateId: tag.id,
          payload: { tagId: tag.id }
        });
        const variant = owner.rows[0];
        if (variant) {
          await new OperationalSyncProjector(client).publishProductChange(
            ctx,
            variant.productId,
            variant.variantId
          );
        }
        return tag;
      }
    );
    await this.invalidateRfid(ctx.organizationId, result.epc);
    return result;
  }

  @Patch('rfid/tags/:id/status')
  async status(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'rfid.assign');
    const input = parseWithSchema(
      z.object({
        status: z.string(),
        expectedVersion: z.coerce.number().int().positive().optional(),
        reason: z.string().trim().min(1).optional()
      }),
      body
    );
    const tag = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const tag = await new RfidRepository(client).updateStatus(ctx, {
          tagId: parseWithSchema(uuidSchema, id),
          ...input
        });
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'rfid_tag',
          aggregateId: tag.id,
          operation: 'status_change',
          afterPayload: tag,
          ...(input.reason ? { reason: input.reason } : {})
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'RfidTagStatusChanged',
          aggregateType: 'rfid_tag',
          aggregateId: tag.id,
          payload: { tagId: tag.id, status: input.status }
        });
        return tag;
      }
    );
    await this.invalidateRfid(ctx.organizationId, tag.epc);
    return tag;
  }

  @Get('rfid/tags/:id/events')
  async events(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'rfid.read');
    return new RfidRepository(this.database.pool).listEvents(ctx, parseWithSchema(uuidSchema, id));
  }

  private async invalidateRfid(organizationId: string, epc: string) {
    await this.redis.client.del(`rfid:resolve:${organizationId}:${epc}`);
  }
}

@Controller('inventory')
export class InventoryController {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly productAlerts: ProductAlertService
  ) {}

  private isCatalogContributor(ctx: RequestContext): boolean {
    return !ctx.isOwner && ctx.roles.includes('Unosilac kataloga');
  }

  private async assertContributorOwnsVariant(
    ctx: RequestContext,
    variantId: string
  ): Promise<void> {
    if (!this.isCatalogContributor(ctx)) return;
    const result = await this.database.pool.query(
      `SELECT 1
       FROM product_variants v
       JOIN products p ON p.id = v.product_id AND p.organization_id = v.organization_id
       WHERE v.organization_id = $1 AND v.id = $2 AND p.created_by_user_id = $3
         AND v.deleted_at IS NULL AND p.deleted_at IS NULL`,
      [ctx.organizationId, variantId, ctx.userId]
    );
    if (result.rowCount !== 1) throw new TenantAccessDeniedError();
  }

  @Get('locations')
  async locations(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'inventory.read');
    return (
      await this.database.pool.query(
        `SELECT id, name, code FROM locations WHERE organization_id=$1 AND deleted_at IS NULL ORDER BY name`,
        [ctx.organizationId]
      )
    ).rows;
  }

  @Get('layout')
  async layout(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'inventory.read');
    const [warehouses, zones, bins] = await Promise.all([
      this.database.pool.query(
        `SELECT id, location_id AS "locationId", code, name, active, version
         FROM warehouses
         WHERE organization_id = $1 AND deleted_at IS NULL
         ORDER BY code, name`,
        [ctx.organizationId]
      ),
      this.database.pool.query(
        `SELECT id, warehouse_id AS "warehouseId", code, name,
                display_order AS "displayOrder", active, version
         FROM warehouse_zones
         WHERE organization_id = $1 AND deleted_at IS NULL
         ORDER BY warehouse_id, display_order, code, name`,
        [ctx.organizationId]
      ),
      this.database.pool.query(
        `SELECT id, zone_id AS "zoneId", code, name, capacity,
                low_stock_threshold AS "lowStockThreshold", display_order AS "displayOrder",
                active, status, version
         FROM warehouse_bins
         WHERE organization_id = $1 AND deleted_at IS NULL
         ORDER BY zone_id, display_order, code, name`,
        [ctx.organizationId]
      )
    ]);
    return { warehouses: warehouses.rows, zones: zones.rows, bins: bins.rows };
  }

  @Post('items')
  async createItem(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'inventory.adjust');
    const input = parseWithSchema(
      z.object({
        variantId: uuidSchema,
        serialNumber: z.string().nullable().optional(),
        locationId: uuidSchema.nullable().optional(),
        zoneId: uuidSchema.nullable().optional(),
        binId: uuidSchema.nullable().optional(),
        status: z.string().optional()
      }),
      body
    );
    await this.assertContributorOwnsVariant(ctx, input.variantId);
    const item = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const item = await new InventoryRepository(client).createItem(ctx, input);
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'inventory_item',
          aggregateId: item.id,
          operation: 'create',
          afterPayload: item
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'InventoryAdjusted',
          aggregateType: 'inventory_item',
          aggregateId: item.id,
          payload: {
            inventoryItemId: item.id,
            variantId: item.variantId,
            locationId: item.currentLocationId,
            ...(item.currentZoneId ? { zoneId: item.currentZoneId } : {}),
            ...(item.currentBinId ? { binId: item.currentBinId } : {})
          }
        });
        await new OperationalSyncProjector(client).publishVariantChange(ctx, item.variantId);
        return item;
      }
    );
    await this.productAlerts.notifyBackInStock({
      organizationId: ctx.organizationId,
      variantId: item.variantId
    });
    return item;
  }

  @Post('adjustments')
  async adjust(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'inventory.adjust');
    const input = parseWithSchema(
      z.object({
        variantId: uuidSchema,
        inventoryItemId: uuidSchema.nullable().optional(),
        locationId: uuidSchema,
        zoneId: uuidSchema.nullable().optional(),
        binId: uuidSchema.nullable().optional(),
        quantityDelta: z.coerce.number().int(),
        sourceType: z.string().trim().min(1),
        sourceId: uuidSchema.nullable().optional(),
        metadata: z.record(z.string(), z.unknown()).optional()
      }),
      body
    );
    await this.assertContributorOwnsVariant(ctx, input.variantId);
    const balance = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const balance = await new InventoryRepository(client).adjust(ctx, input);
        await new AuditRepository(client).append({
          ctx,
          aggregateType: 'inventory_balance',
          aggregateId: input.variantId,
          operation: 'adjust',
          beforePayload: {
            ...balance,
            quantity: balance.previousQuantity
          },
          afterPayload: {
            ...balance,
            quantityDelta: input.quantityDelta,
            sourceType: input.sourceType,
            metadata: input.metadata ?? {}
          },
          reason: input.sourceType
        });
        await new OutboxRepository(client).append({
          ctx,
          eventType: 'InventoryAdjusted',
          aggregateType: 'variant',
          aggregateId: input.variantId,
          payload: {
            variantId: input.variantId,
            locationId: input.locationId,
            ...(input.zoneId ? { zoneId: input.zoneId } : {}),
            ...(input.binId ? { binId: input.binId } : {}),
            quantityDelta: input.quantityDelta,
            quantity: balance.quantity
          }
        });
        await new OperationalSyncProjector(client).publishVariantChange(ctx, input.variantId);
        return balance;
      }
    );
    if (input.quantityDelta > 0) {
      await this.productAlerts.notifyBackInStock({
        organizationId: ctx.organizationId,
        variantId: input.variantId
      });
    }
    return balance;
  }

  @Post('items/:id/move')
  async move(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'inventory.adjust');
    const input = parseWithSchema(
      z.object({ toLocationId: uuidSchema, reason: z.string().trim().min(1) }),
      body
    );
    if (this.isCatalogContributor(ctx)) {
      const ownership = await this.database.pool.query(
        `SELECT 1
         FROM inventory_items i
         JOIN product_variants v ON v.id = i.variant_id AND v.organization_id = i.organization_id
         JOIN products p ON p.id = v.product_id AND p.organization_id = v.organization_id
         WHERE i.organization_id = $1 AND i.id = $2 AND p.created_by_user_id = $3
           AND i.deleted_at IS NULL AND v.deleted_at IS NULL AND p.deleted_at IS NULL`,
        [ctx.organizationId, parseWithSchema(uuidSchema, id), ctx.userId]
      );
      if (ownership.rowCount !== 1) throw new TenantAccessDeniedError();
    }
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const moved = await new InventoryRepository(client).moveItem(ctx, {
        inventoryItemId: parseWithSchema(uuidSchema, id),
        ...input
      });
      await new AuditRepository(client).append({
        ctx,
        aggregateType: 'inventory_item',
        aggregateId: moved.inventoryItemId,
        operation: 'move',
        afterPayload: moved,
        reason: input.reason
      });
      await new OutboxRepository(client).append({
        ctx,
        eventType: 'InventoryMoved',
        aggregateType: 'inventory_item',
        aggregateId: moved.inventoryItemId,
        payload: moved
      });
      return moved;
    });
  }

  @Get('variants/:variantId/balances')
  async balances(@Req() request: Request, @Param('variantId') variantId: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'inventory.read');
    const parsedVariantId = parseWithSchema(uuidSchema, variantId);
    await this.assertContributorOwnsVariant(ctx, parsedVariantId);
    return new InventoryRepository(this.database.pool).balances(ctx, parsedVariantId);
  }
}

@Controller('imports')
export class ImportsController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}

  @Post('xlsx')
  async xlsx(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(
      z.object({
        sourceName: z.string().trim().min(1),
        dryRun: z.boolean().default(true),
        base64Xlsx: z.string().min(1)
      }),
      body
    );
    return new TransactionManager(this.database.pool, this.logger).run((client) =>
      new ImportRepository(client).createXlsxJob(ctx, {
        sourceName: input.sourceName,
        dryRun: input.dryRun,
        buffer: Buffer.from(input.base64Xlsx, 'base64')
      })
    );
  }

  @Post(':jobId/execute')
  async execute(@Req() request: Request, @Param('jobId') jobId: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const importedIds: string[] = [];
    try {
      return await new TransactionManager(this.database.pool, this.logger).run((client) =>
        new ImportRepository(client, async (url, productId, index) => {
          const product = await client.query<{ slug: string }>(
            'SELECT slug FROM products WHERE organization_id=$1 AND id=$2',
            [ctx.organizationId, productId]
          );
          const image = await importRemoteImage({
            config: this.config,
            database: this.database,
            organizationId: ctx.organizationId,
            sourceUrl: url,
            productSlug: product.rows[0]!.slug,
            imageIndex: index + 1
          });
          importedIds.push(image.mediaId);
          return image.mediaId;
        }).executeJob(ctx, parseWithSchema(uuidSchema, jobId))
      );
    } catch (error) {
      const storage = new R2MediaStorageAdapter(this.config);
      for (const mediaId of importedIds) {
        await new TransactionManager(this.database.pool, this.logger)
          .run((client) => new MediaRepository(client).discardUnreferenced(ctx, mediaId, storage))
          .catch((cleanupError) =>
            this.logger.warn({ cleanupError, mediaId }, 'Import media cleanup failed')
          );
      }
      throw error;
    }
  }

  @Get(':jobId/reconciliation')
  async reconciliation(@Req() request: Request, @Param('jobId') jobId: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.read');
    return new ImportRepository(this.database.pool).reconciliation(
      ctx,
      parseWithSchema(uuidSchema, jobId)
    );
  }

  @Post('firestore')
  async firestore(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'catalog.write');
    const input = parseWithSchema(
      z.object({
        sourceName: z.string().trim().min(1),
        dryRun: z.boolean().default(true),
        checkpoint: z.record(z.string(), z.unknown()).optional(),
        collection: z.string().trim().min(1).optional(),
        documentId: z.string().trim().min(1).optional(),
        batchSize: z.coerce.number().int().positive().max(500).optional()
      }),
      body
    );
    return new ImportRepository(this.database.pool).createFirestoreJob(ctx, {
      ...input,
      serviceAccountJson: this.config.FIRESTORE_SERVICE_ACCOUNT_JSON || undefined,
      projectId: this.config.FIRESTORE_PROJECT_ID || undefined
    });
  }
}

function slugifyLocal(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return slug || `item-${Date.now()}`;
}

function specificationAttributeKey(value: string): string {
  return (
    value
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'specification'
  );
}

function specificationAttributeKeys(name: string, slug: string): string[] {
  return [...new Set([specificationAttributeKey(name), slug.replace(/-/g, '_'), name])];
}
