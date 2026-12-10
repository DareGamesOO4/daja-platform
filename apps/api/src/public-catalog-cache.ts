import { catalogRequestTiming } from '@daja/database';
import { catalogGeneration } from './catalog-generation.js';
import { createHash } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import type { Request, Response } from 'express';

const FRESH_MS = 30_000;
type Value = object;
type Entry<T extends Value = Value> = {
  value: T;
  etag: string;
  generatedAt: number;
  freshUntil: number;
  staleUntil: number;
};

const publicEntries = new Map<string, Entry>();
const staffPages = new Map<string, Entry>();

export function expireCatalogEntries(now: number) {
  for (const cache of [publicEntries, staffPages]) {
    for (const [key, entry] of cache) if (entry.freshUntil <= now) cache.delete(key);
  }
}
const inflight = new Map<string, Promise<unknown>>();
let activeReads = 0;

export const productCacheKey = (organizationId: string, slug: string) =>
  `catalog:slug:public-v5:${organizationId}:${slug}`;
export const productCacheEpoch = (organizationId: string) =>
  `catalog:public-epoch:${organizationId}`;

export interface ListingChange {
  department: string;
  // Absent for a department-wide change.
  brandPaths?: string[];
}

export const catalogListingListeners = new Set<string>();

// Public change notices can match a card without disclosing unpublished product IDs or slugs.
export const catalogChangeKey = (org: string, productId: string) =>
  createHash('sha256')
    .update(org + ':' + productId)
    .digest('base64url')
    .slice(0, 22);

const changedPages = new WeakMap<object, Set<string>>();

export function markCatalogPage(
  page: { items: { productId: string }[] },
  productId: string,
  replan: boolean
) {
  const onPage = page.items.some((card) => card.productId === productId);
  if (!onPage && !replan) return;
  const dirty = changedPages.get(page) ?? new Set<string>();
  if (onPage) dirty.add(productId);
  changedPages.set(page, dirty);
}

export function reusablePageCards<T extends { productId: string }>(page?: { items: T[] }) {
  const dirty = page && changedPages.get(page);
  return dirty ? page.items.filter((card) => !dirty.has(card.productId)) : undefined;
}

export function invalidatePublicCatalogCache(
  organizationId: string,
  listing?: ListingChange | 'preserve',
  productSlug?: string,
  productId?: string,
  replan = true
) {
  const prefix = organizationId + ':';
  const pagePrefix = prefix + 'page:';
  const affected = (key: string) => {
    if (!key.startsWith(prefix) || key.startsWith(prefix + 'metadata:')) return false;
    if (typeof productSlug === 'string') {
      const productPrefix = prefix + 'product:';
      if (key.startsWith(productPrefix))
        return key.slice(productPrefix.length).replace(/:refresh$/, '') === productSlug;
      if (
        [prefix + 'brands', prefix + 'categories', prefix + 'hero-slides'].some(
          (name) => key === name || key === name + ':refresh'
        )
      )
        return false;
    }
    if (!key.startsWith(pagePrefix) || !listing) return true;
    if (listing === 'preserve') return false;
    const input = JSON.parse(
      key
        .slice(pagePrefix.length)
        .replace(/^staff:/, '')
        .replace(/:refresh$/, '')
    ) as { department: string; pathname?: string };
    const path = input.pathname?.replace(/\/$/, '');
    return (
      input.department === listing.department &&
      (!path?.startsWith('/brend/') || !listing.brandPaths || listing.brandPaths.includes(path))
    );
  };
  for (const memory of [publicEntries, staffPages]) {
    for (const [key, entry] of memory) {
      if (!affected(key)) continue;
      if (
        productId &&
        key.startsWith(pagePrefix) &&
        'items' in entry.value &&
        Array.isArray(entry.value.items)
      ) {
        markCatalogPage(entry.value as { items: { productId: string }[] }, productId, replan);
      } else memory.delete(key);
    }
  }
  for (const key of inflight.keys()) if (affected(key)) inflight.delete(key);
}

export function readPublicCatalog<T>(
  key: string,
  load: (current: () => boolean) => Promise<T>
): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  if (activeReads >= 12) throw new ServiceUnavailableException('Catalog temporarily busy');
  activeReads++;
  const request: Promise<T> = Promise.resolve()
    .then(() => load(() => inflight.get(key) === request))
    .finally(() => {
      activeReads--;
      if (inflight.get(key) === request) inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}

export function catalogEntry<T extends Value>(
  value: T,
  generatedAt: number,
  ttl = FRESH_MS
): Entry<T> {
  const end = catalogRequestTiming.getStore()?.begin('etag');
  try {
    const boundary = (input: unknown): number => {
      if (!input || typeof input !== 'object') return Infinity;
      if (Array.isArray(input))
        return (input as unknown[]).reduce<number>(
          (end, item) => Math.min(end, boundary(item)),
          Infinity
        );
      const item = input as Record<string, unknown>;
      const times = [item.saleValidUntil, item.nextSaleStartsAt]
        .map((date) => (typeof date === 'string' ? Date.parse(date) : NaN))
        .filter(Number.isFinite);
      return Math.min(
        ...times,
        boundary(item.items),
        boundary(item.groups),
        boundary(item.variantGroup)
      );
    };
    return {
      value,
      generatedAt,
      freshUntil: Math.min(generatedAt + ttl, boundary(value)),
      staleUntil: generatedAt + 300_000,
      etag: `W/"catalog-${createHash('sha256').update(JSON.stringify(value)).digest('base64url')}"`
    };
  } finally {
    end?.();
  }
}

export function bypassCatalogCache(request: Request) {
  return request.get('X-Daja-Catalog-Refresh') === '1';
}

export function replyCatalog<T extends Value>(
  request: Request,
  response: Response,
  entry: Entry<T>,
  source: string,
  started: number
) {
  const { value, ...metadata } = entry;
  response.setHeader('Cache-Control', 'no-store');
  if (entry.freshUntil > Date.now()) response.setHeader('ETag', entry.etag);
  response.setHeader('X-Daja-Catalog-Cache', JSON.stringify(metadata));
  response.setHeader(
    'Server-Timing',
    `catalog;dur=${(performance.now() - started).toFixed(1)}, catalog_cache;desc="${source}"`
  );
  if (
    entry.freshUntil > Date.now() &&
    request
      .get('If-None-Match')
      ?.split(',')
      .some(
        (tag) =>
          tag.trim() === '*' || tag.trim().replace(/^W\//, '') === entry.etag.replace(/^W\//, '')
      )
  ) {
    response.status(304);
    return undefined;
  }
  return Array.isArray(value) ? value : { ...value, _catalogCache: metadata };
}

export async function publicCatalogResponse<T extends Value>(
  enabled: boolean,
  request: Request,
  response: Response,
  key: string,
  load: () => Promise<T>,
  ttl = FRESH_MS
) {
  const g = catalogGeneration.getStore();
  if (g) {
    const start = performance.now();
    const catalogSettings = ['brands', 'categories', 'hero-slides'].some(
      (name) => key === g.org + ':' + name
    );
    const settingsKey = g.org + ':metadata:' + g.id + ':' + g.settings + ':' + key;
    const value = catalogSettings
      ? (await cachedCatalogEntry(settingsKey, load, 86_400_000)).entry.value
      : await load();
    return replyCatalog(request, response, catalogEntry(value, Date.now()), 'projection', start);
  }
  if (!enabled) return load();
  const started = performance.now();
  const force = bypassCatalogCache(request);
  const { entry, source } = await cachedCatalogEntry(key, load, ttl, force);
  return replyCatalog(request, response, entry, source, started);
}

export async function cachedCatalogEntry<T extends Value>(
  key: string,
  load: (previous?: T) => Promise<T>,
  ttl = FRESH_MS,
  force = false
) {
  const isStaffPage = /^[^:]+:page:staff:/.test(key);
  const memory = isStaffPage ? staffPages : publicEntries;
  const cached = memory.get(key);
  const fresh = cached && cached.freshUntil > Date.now() ? cached : undefined;
  if (!force && fresh && !changedPages.has(fresh.value)) {
    if (isStaffPage) {
      memory.delete(key);
      memory.set(key, fresh);
    }
    return { entry: fresh as Entry<T>, source: 'memory' };
  }
  const entry = await readPublicCatalog(key + (force ? ':refresh' : ''), async (current) => {
    const confirmedAt = Date.now();
    const result = catalogEntry(await load(fresh?.value as T | undefined), confirmedAt, ttl);
    if (
      current() &&
      result.freshUntil > Date.now() &&
      (memory.get(key)?.generatedAt ?? 0) <= result.generatedAt
    ) {
      memory.delete(key);
      memory.set(key, result);
      if (memory.size > (isStaffPage ? 8 : 96)) memory.delete(memory.keys().next().value!);
    }
    return result;
  });
  return { entry, source: 'database' };
}
