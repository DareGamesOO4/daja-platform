import type * as Pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '@daja/config';
import type { Database } from '@daja/database';
import type { Logger } from '@daja/observability';
import { PublicBrandCacheService } from './public-brand-cache.service.js';

const fixture = vi.hoisted(() => ({
  publish: undefined as ((message: { channel: string; payload: string }) => void) | undefined,
  prepare: vi.fn<(pool: unknown, org: string, query: { pathname?: string }) => Promise<unknown>>(),
  invalidate: vi.fn(),
  brands: vi.fn()
}));

vi.mock('pg', async (importOriginal) => {
  const original = await importOriginal<typeof Pg>();
  return {
    ...original,
    default: {
      ...original.default,
      Client: class {
        async connect() {}
        async query() {}
        async end() {}
        on(event: string, listener: typeof fixture.publish) {
          if (event === 'notification') fixture.publish = listener;
        }
      }
    }
  };
});
vi.mock('./catalog-page.js', () => ({
  invalidateCatalogPages: fixture.invalidate,
  prepareNewestBrandPages: fixture.brands,
  publicCatalogPage: fixture.prepare
}));
vi.mock(import('./runtime/abuse-protection.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  apiUnderLoad: () => false
}));

describe('public first-page cache', () => {
  it('warms every default listing, honors the sale boundary and invalidates after catalog changes', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    const organization = '00000000-0000-4000-8000-000000000101';
    const startsAt = new Date(Date.now() + 2_000);
    const configuration = { filters: [], schemaVersion: 1 };
    fixture.prepare.mockImplementation((_pool, _org, query) =>
      Promise.resolve({
        pathname: query.pathname,
        total: 1,
        page: 1,
        perPage: 32,
        configurationVersion: 'first',
        configuration,
        items: [{ name: 'Watch' }],
        landingPages: [],
        facets: {}
      })
    );
    fixture.brands.mockResolvedValue({
      pages: new Map(),
      byFilter: new Map(),
      configuration,
      expiresAt: Infinity
    });
    const pool = { query: vi.fn().mockResolvedValue({ rows: [{ starts_at: startsAt }] }) };
    const config = {
      PUBLIC_ORGANIZATION_ID: organization,
      DATABASE_URL: 'postgresql://localhost/fixture'
    };
    const realtime = { publish: vi.fn() };
    const service = new PublicBrandCacheService(
      config as AppConfig,
      { pool } as unknown as Database,
      { warn: vi.fn() } as unknown as Logger,
      realtime
    );
    const watches = {
      department: 'satovi',
      pathname: '/catalog',
      page: 1,
      params: 'sort=newest'
    } as const;
    try {
      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(550);
      expect(realtime.publish).toHaveBeenCalledWith({
        organizationId: organization,
        event: 'catalog.variant-groups.updated',
        payload: {}
      });
      expect(fixture.prepare.mock.calls.map((call) => call[2].pathname)).toEqual([
        '/catalog',
        '/muski-satovi',
        '/zenski-satovi',
        '/naocare',
        '/baterije',
        '/daljinski'
      ]);
      expect(service.get(organization, watches)).toMatchObject({
        expiresAt: startsAt.getTime(),
        value: { configuration }
      });
      expect(
        service.get(organization, { ...watches, configurationVersion: 'first' })?.value
      ).not.toHaveProperty('configuration');
      expect(service.get(organization, { ...watches, params: 'sort=price-asc' })).toBeUndefined();
      expect(service.get('another-org', watches)).toBeUndefined();
      expect(service.get(organization, { ...watches, page: 2 })).toBeUndefined();
      vi.setSystemTime(startsAt);
      expect(service.get(organization, watches)).toBeUndefined();

      pool.query.mockResolvedValue({ rows: [{ starts_at: null }] });
      fixture.publish?.({ channel: 'public_catalog_changed', payload: organization });
      expect(service.get(organization, watches)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(550);
      expect(service.get(organization, watches)?.value.items).toHaveLength(1);
      expect(fixture.invalidate).toHaveBeenCalledWith(organization);
    } finally {
      await service.onModuleDestroy();
      vi.useRealTimers();
    }
  });
});
