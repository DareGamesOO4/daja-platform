import { measureCatalogWait, catalogRequestTiming } from '@daja/database';
import type { Logger } from '@daja/observability';
import { catalogProcessMemory } from './catalog-search-metrics.js';
import {
  catalogGeneration,
  projectedCards,
  projectionPlanChanges,
  type CatalogGeneration
} from './catalog-projection.js';
import { scalarText } from './scalar-text.js';
import {
  cachedCatalogEntry,
  catalogListingListeners,
  invalidatePublicCatalogCache,
  reusablePageCards,
  type ListingChange
} from './public-catalog-cache.js';
import {
  catalogLandings,
  catalogLanding,
  matchesLanding,
  withWatchSeries
} from './catalog-landings.js';
import {
  catalogOptionEntries,
  catalogUrlSlug,
  publicListingParams
} from './catalog-page-params.js';
import { createHash } from 'node:crypto';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import type { Pool } from 'pg';
import type { PublicProductCard } from '@daja/database';
import {
  productsSnapshot,
  loadCards,
  compactCatalogCard,
  type Product
} from './catalog-product-source.js';
import { z } from 'zod';
import { automaticFilterOptions } from './catalog-filter-options.js';
import { initializeCatalogFilters } from './catalog-filters-defaults.js';
import { departmentBrandNames } from './catalog-department-brands.js';

export interface Option {
  urlSlug?: string;
  id: string;
  label: string;
  visible: boolean;
  color: string;
  image: string;
  conditions: Array<{ source: string; values: string[] }>;
}
export interface Node {
  urlSlug?: string;
  id: string;
  title: string;
  visible: boolean;
  priority: number;
  mode: string;
  style: string;
  match: string;
  unit: string;
  sources: string[];
  options: Option[];
  children: Node[];
  autoAddOptions?: boolean | undefined;
}
export interface Configuration {
  schemaVersion: number;
  filters: Node[];
}
export const catalogPageSchema = z.object({
  department: z.enum(['satovi', 'daljinski', 'baterije', 'naocare']).default('satovi'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  params: z.string().max(16000).default(''),
  pathname: z
    .string()
    .max(200)
    .refine(
      (path) =>
        /^\/(?:catalog|muski-satovi|zenski-satovi|naocare|baterije|daljinski|brend\/[^/]+)\/?$/.test(
          path
        ) || Boolean(catalogLanding(path))
    )
    .optional(),
  fixedGender: z.enum(['Muški', 'Ženski']).optional(),
  configurationVersion: z.string().max(64).optional(),
  prepareOnly: z.enum(['0', '1']).optional()
});
export const catalogPreparationSchema = z.object({
  requests: z.array(catalogPageSchema).min(1).max(32)
});
type Query = z.infer<typeof catalogPageSchema>;
const normalize = (value: unknown) =>
  scalarText(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_\s-]+/g, ' ')
    .trim();
const specKey = (value: string) =>
  normalize(value)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
const gender = (value: unknown) => {
  const text = normalize(value);
  return !text || text === 'unisex'
    ? 'unisex'
    : ['muski', 'm'].includes(text)
      ? 'muski'
      : ['zenski', 'z'].includes(text)
        ? 'zenski'
        : text;
};
const numeric = (value: unknown) => {
  const match = scalarText(value)
    .trim()
    .replace(',', '.')
    .match(/^(\d+(?:\.\d+)?)\s*([^\d]*)$/);
  return match ? { number: Number(match[1]), unit: match[2]!.trim().toLowerCase() } : null;
};
const productValues = new WeakMap<Product, Map<string, string[]>>();
const emptyFilterValues: string[] = [];
const attributeIndexes = new WeakMap<Product, Map<string, unknown>>();
const optionResults = new WeakMap<Product, WeakMap<Option, boolean>>();
function values(product: Product, source: string): string[] {
  let cached = productValues.get(product);
  if (!cached) {
    cached = new Map();
    productValues.set(product, cached);
  }
  const known = cached.get(source);
  if (known) return known;
  const result = readValues(product, source);
  const values = result.length ? result : emptyFilterValues;
  cached.set(source, values);
  return values;
}
function readValues(product: Product, source: string): string[] {
  if (source.startsWith('feature:'))
    return product.features.some(
      (feature) =>
        feature.title?.trim() === source.slice(8) &&
        !feature.title.startsWith('_') &&
        !/^rfid\b/i.test(feature.title)
    )
      ? ['Da']
      : [];
  if (source === 'gender') {
    const value = gender(product.gender);
    return value === 'unisex'
      ? ['Muški', 'Ženski']
      : value === 'muski'
        ? ['Muški']
        : value === 'zenski'
          ? ['Ženski']
          : [String(product.gender ?? '')];
  }
  const key = source.slice(5);
  let attributes = attributeIndexes.get(product);
  if (source.startsWith('spec:') && !attributes) {
    attributes = new Map();
    for (const [name, value] of Object.entries(product.attributes)) {
      const normalized = specKey(name);
      if (!attributes.has(normalized)) attributes.set(normalized, value);
    }
    attributeIndexes.set(product, attributes);
  }
  const raw = source.startsWith('spec:')
    ? (product.attributes[key] ?? attributes?.get(specKey(key)))
    : product[source as 'brand' | 'category' | 'price'];
  return (Array.isArray(raw) ? raw : [raw])
    .filter((value) => value !== null && value !== undefined && typeof value !== 'object')
    .map((value) => String(value).trim())
    .filter(Boolean);
}
const leaves = (nodes: Node[]): Node[] =>
  [...nodes]
    .sort((a, b) => a.priority - b.priority)
    .flatMap((node) =>
      !node.visible ? [] : node.mode === 'group' ? leaves(node.children) : [node]
    );
function optionMatches(product: Product, option: Option) {
  let cached = optionResults.get(product);
  if (!cached) {
    cached = new WeakMap();
    optionResults.set(product, cached);
  }
  const known = cached.get(option);
  if (known !== undefined) return known;
  const result = option.conditions.some((condition) =>
    condition.values.some((value) => values(product, condition.source).includes(value))
  );
  cached.set(option, result);
  return result;
}
function activeFilters(
  params: URLSearchParams,
  nodes: Node[],
  fixedGender?: string,
  matches = optionMatches
) {
  return nodes.flatMap((node) => {
    if (fixedGender && node.sources.includes('gender')) return [];
    if (node.style === 'range') {
      const min = params.get(`cf_min_${node.id}`);
      const max = params.get(`cf_max_${node.id}`);
      if (min === null && max === null) return [];
      const lower = min === null ? -Infinity : Number(min),
        upper = max === null ? Infinity : Number(max);
      return [
        {
          id: node.id,
          test: (product: Product) =>
            values(product, node.sources[0]!).some((value) => {
              const number = numeric(value)?.number;
              return number !== undefined && number >= lower && number <= upper;
            })
        }
      ];
    }
    const ids = params.getAll(`cf_${node.id}`);
    const selected = node.options.filter((option) => option.visible && ids.includes(option.id));
    return selected.length
      ? [
          {
            id: node.id,
            test: (product: Product) =>
              node.match === 'all'
                ? selected.every((option) => matches(product, option))
                : selected.some((option) => matches(product, option))
          }
        ]
      : [];
  });
}
type Card = Awaited<ReturnType<typeof loadCards>>[number];
const cardCache = new Map<string, { pool: Pool; card: Card; expires: number }>();
const STAFF_LISTING_TTL = 15 * 60_000;
let cardGeneration = 0;

async function cards(
  pool: Pool,
  org: string,
  ids: string[],
  includeHidden = false,
  previous?: Card[]
) {
  const g = catalogGeneration.getStore();
  if (!includeHidden && g?.org === org) return projectedCards(pool, g, ids);
  if (!catalogListingListeners.has(org)) return loadCards(pool, org, ids, includeHidden);
  const prefix = `${org}:${includeHidden ? 'staff' : 'public'}:`;
  const now = Date.now();
  const found = new Map<string, Card>();
  for (const card of previous ?? []) {
    if (
      [card.saleValidUntil, card.nextSaleStartsAt].some((date) => date && Date.parse(date) <= now)
    )
      continue;
    found.set(card.productId, card);
  }
  const generation = cardGeneration;
  const missing = ids.filter((id) => {
    const cached = cardCache.get(prefix + id);
    if (!cached || cached.pool !== pool || cached.expires <= now) return !found.has(id);
    found.set(id, cached.card);
    return false;
  });
  for (const card of await loadCards(pool, org, missing, includeHidden)) {
    found.set(card.productId, card);
    if (generation !== cardGeneration || !catalogListingListeners.has(org)) continue;
    const boundaries = [card.saleValidUntil, card.nextSaleStartsAt].flatMap((date) =>
      date ? [Date.parse(date)] : []
    );
    const expires = Math.min(now + (includeHidden ? STAFF_LISTING_TTL : 60_000), ...boundaries);
    if (expires <= Date.now() || JSON.stringify(card).length > 16_384) continue;
    const key = prefix + card.productId;
    cardCache.delete(key);
    cardCache.set(key, { pool, card, expires });
    if (cardCache.size > 256) cardCache.delete(cardCache.keys().next().value!);
  }
  return ids.flatMap((id) => found.get(id) ?? []);
}

export const catalogPageReadSchema = catalogPageSchema.extend({
  knownCards: z
    .string()
    .regex(/^[A-Za-z0-9_-]{22}(?:,[A-Za-z0-9_-]{22}){0,31}$/)
    .optional()
});

// Apply only to the outgoing representation. The server always caches complete pages.
export function catalogPageDelta<T extends { items: Card[] }>(page: T, knownCards?: string) {
  if (!knownCards) return page;
  const known = new Set(knownCards.split(','));
  return {
    ...page,
    cardOrder: page.items.map((card) => card.cardVersion),
    items: page.items.filter((card) => !known.has(card.cardVersion))
  };
}
type Facet = {
  values: Array<{ value: string; label: string; color: string; image: string; count: number }>;
  selected: string[];
  numbers: number[];
};
interface Selection {
  products: Product[];
  facets?: Record<string, Facet>;
}
interface Snapshot {
  publishedFilters: Configuration;
  products: Product[];
  brands: string[];
  configuration: Configuration;
  version: string;
  nodes: Node[];
  selections: Map<string, Selection>;
  orders: Map<string, Product[]>;
  namedOrders?: Set<string>;
  namedSelections?: Set<string>;
}
// Reuse source-value posting lists across all combinations of facets.
const sourcePostings = new WeakMap<Snapshot, Map<string, Map<string, Set<Product>>>>();
const optionPostings = new WeakMap<Snapshot, Map<Option, Set<Product>>>();
function optionMembers(data: Snapshot, option: Option): Set<Product> {
  let options = optionPostings.get(data);
  if (!options) {
    options = new Map();
    optionPostings.set(data, options);
  }
  let members = options.get(option);
  if (!members) {
    members = new Set();
    let sources = sourcePostings.get(data);
    if (!sources) {
      sources = new Map();
      sourcePostings.set(data, sources);
    }
    for (const condition of option.conditions) {
      let posting = sources.get(condition.source);
      if (!posting) {
        posting = new Map();
        for (const entry of data.products)
          for (const value of values(entry, condition.source)) {
            let products = posting.get(value);
            if (!products) {
              products = new Set();
              posting.set(value, products);
            }
            products.add(entry);
          }
        sources.set(condition.source, posting);
      }
      if (option.conditions.length === 1 && condition.values.length === 1) {
        members = posting.get(condition.values[0]!) ?? members;
      } else {
        for (const value of condition.values)
          for (const entry of posting.get(value) || []) members.add(entry);
      }
    }
    options.set(option, members);
  }
  return members;
}
const snapshots = new Map<
  string,
  { pool: Pool; expires: number; promise: Promise<Snapshot>; dirty: Set<string> }
>();
const SNAPSHOT_TTL = 60_000;
export function invalidateCatalogPages(
  organizationId: string,
  change?: ListingChange,
  productId?: string,
  replan = true,
  productSlug?: string
) {
  invalidatePublicCatalogCache(organizationId, change, productSlug, productId, replan);
  cardGeneration++;
  if (productId) {
    cardCache.delete(`${organizationId}:public:${productId}`);
    cardCache.delete(`${organizationId}:staff:${productId}`);
    if (!replan) return;
  } else {
    for (const key of cardCache.keys())
      if (key.startsWith(organizationId + ':')) cardCache.delete(key);
  }
  const prefix = change ? `${organizationId}:${change.department}:` : `${organizationId}:`;
  for (const [key, entry] of snapshots) {
    if (!key.startsWith(prefix)) continue;
    if (productId && entry.dirty.size < 256) entry.dirty.add(productId);
    else snapshots.delete(key);
  }
}
async function loadSnapshot(
  pool: Pool,
  organizationId: string,
  department: string,
  includeHidden: boolean,
  supplied?: Product[]
): Promise<Snapshot> {
  const [products, configResult, brands] = await Promise.all([
    supplied ?? productsSnapshot(pool, organizationId, department, includeHidden),
    pool.query<{ configuration: Configuration }>(
      'SELECT published AS configuration FROM catalog_filter_configurations WHERE organization_id=$1 AND department=$2',
      [organizationId, department]
    ),
    departmentBrandNames(pool, organizationId, department)
  ]);
  let saved = configResult.rows[0]?.configuration;
  // Initialization is a one-time fallback, not a transaction on every read.
  if (!saved) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await initializeCatalogFilters(client, organizationId, department);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    saved = (
      await pool.query<{ configuration: Configuration }>(
        'SELECT published AS configuration FROM catalog_filter_configurations WHERE organization_id=$1 AND department=$2',
        [organizationId, department]
      )
    ).rows[0]?.configuration;
  }
  if (!saved) throw new Error('Published catalog filters unavailable');
  return buildSnapshot(products, saved, brands, department);
}

function buildSnapshot(
  products: Product[],
  saved: Configuration,
  brands: string[],
  department: string
): Snapshot {
  const derived = withWatchSeries(products, saved.filters);
  const sources = new Map<string, string[]>();
  const configuration = {
    ...saved,
    filters: automaticFilterOptions(
      derived.filters,
      (source) => {
        let known = sources.get(source);
        if (!known) {
          known = [
            ...new Set([
              ...(source === 'brand' ? brands : []),
              ...derived.products.flatMap((product) => values(product, source))
            ])
          ];
          sources.set(source, known);
        }
        return known;
      },
      department
    )
  };
  return {
    products: derived.products,
    publishedFilters: saved,
    brands,
    configuration,
    nodes: leaves(configuration.filters),
    selections: new Map(),
    orders: new Map(),
    version: createHash('sha256').update(JSON.stringify(configuration)).digest('hex')
  };
}
type PreparedDepartment = { revision: string; data: Snapshot };
type GenerationDepartments = Map<
  string,
  { settings: string; request: Promise<PreparedDepartment> }
>;
const preparedDepartments = new WeakMap<object, GenerationDepartments>();
const listBatchSize = 4;

// Keep named routes ready across arbitrary searches and user-selected filters.
function keepNamedPlan(data: Snapshot, params: URLSearchParams) {
  const selection = new URLSearchParams(params);
  selection.delete('sort');
  (data.namedOrders ??= new Set()).add(JSON.stringify([null, params.toString()]));
  (data.namedSelections ??= new Set()).add(JSON.stringify([null, selection.toString()]));
}
function trimQueryPlans<T>(cache: Map<string, T>, named?: Set<string>) {
  if (cache.size <= 64 + (named?.size ?? 0)) return;
  for (const key of cache.keys())
    if (!named?.has(key)) {
      cache.delete(key);
      break;
    }
}

function departmentStamp(data: Snapshot) {
  const digest = createHash('sha256').update(data.version);
  for (const product of data.products) digest.update(JSON.stringify(product));
  return digest.digest('hex');
}

async function restorePreparedLists(
  pool: Pool,
  g: CatalogGeneration,
  department: string,
  data: Snapshot
) {
  const stamp = departmentStamp(data);
  const byId = new Map(data.products.map((product) => [product.id, product]));
  let after = '';
  for (;;) {
    const result = await pool.query<{
      params: string;
      ids: string[];
      facets: Record<string, Facet>;
    }>(
      `SELECT params,ids,facets FROM public_catalog_lists JOIN public_catalog_list_state USING(organization_id,generation,department)
        WHERE organization_id=$1 AND generation=$2 AND department=$3 AND stamp=$4 AND params>$5
        ORDER BY params LIMIT $6`,
      [g.org, g.id, department, stamp, after, listBatchSize]
    );
    for (const row of result.rows) {
      const params = new URLSearchParams(row.params);
      keepNamedPlan(data, params);
      const products = row.ids.flatMap((id) => byId.get(id) ?? []);
      if (products.length !== row.ids.length) continue;
      data.orders.set(JSON.stringify([null, row.params]), products);
      params.delete('sort');
      const members = new Set(row.ids);
      data.selections.set(JSON.stringify([null, params.toString()]), {
        products: data.products.filter((p) => members.has(p.id)),
        facets: row.facets
      });
    }
    if (result.rows.length < listBatchSize) return;
    after = result.rows[result.rows.length - 1]!.params;
  }
}

export async function warmPublicLists(pool: Pool, g: CatalogGeneration, logger: Logger) {
  // A time-bounded claim survives process exits and works with a single pool connection.
  const claim = await pool.query<{
    department: string;
    revision: string;
    lease: string;
    plan_settings: Record<string, string>;
  }>(
    `WITH target AS (SELECT department FROM public_catalog_list_state
       WHERE organization_id=$1 AND generation=$2
         AND (dirty OR first_page_index->>'revision' IS DISTINCT FROM revision::text)
         AND (lease_until IS NULL OR lease_until<=now())
       ORDER BY (department='satovi' AND first_page_index IS NULL) DESC, department FOR UPDATE SKIP LOCKED LIMIT 1)
     UPDATE public_catalog_list_state l SET lease=gen_random_uuid(), lease_until=now()+interval '5 minutes'
       FROM target,public_catalog_store s WHERE l.organization_id=$1 AND l.generation=$2 AND l.department=target.department
       AND s.organization_id=l.organization_id RETURNING l.department,l.revision,l.lease,s.plan_settings`,
    [g.org, g.id]
  );
  const job = claim.rows[0];
  if (!job) return;
  const { department } = job;
  const logMemory = (phase: string) =>
    logger.info(
      { generation: g.id, department, revision: job.revision, phase, ...catalogProcessMemory() },
      'Catalog list rebuild memory'
    );
  logMemory('snapshot.start');
  const data = await projectedSnapshot(pool, { ...g, planSettings: job.plan_settings }, department);
  logMemory('snapshot.end');
  const queries = [new URLSearchParams()];
  for (const node of data.nodes.filter((n) => n.sources.includes('brand')))
    for (const option of node.options.filter((o) => o.visible))
      queries.push(new URLSearchParams({ ['cf_' + node.id]: option.id }));
  const paths = new Set(['', department === 'satovi' ? '/catalog' : '/' + department]);
  if (department === 'satovi') {
    paths.add('/muski-satovi');
    paths.add('/zenski-satovi');
    for (const { path } of catalogLandings) paths.add(path);
    for (const node of data.nodes.filter((n) => n.sources.includes('brand'))) {
      for (const { slug, option } of catalogOptionEntries(node)) {
        if (option.visible) paths.add('/brend/' + slug);
      }
    }
  }
  const routes: Record<string, string> = {};
  for (const path of paths) {
    const params = publicListingParams(
      new URLSearchParams({ sort: 'newest' }),
      data.configuration,
      path
    );
    params.sort();
    routes[path] = params.toString();
    queries.push(params);
  }
  const keys = new Set<string>();
  for (const params of queries) {
    params.set('sort', 'newest');
    params.sort();
    keys.add(params.toString());
  }
  const planKeys = [...keys];
  logMemory('batches.start');
  let stagedPlans = 0;
  for (let offset = 0; offset < planKeys.length; offset += listBatchSize) {
    const batch = [];
    for (const key of planKeys.slice(offset, offset + listBatchSize)) {
      await yieldToRequests();
      const { filtered, facets } = planCatalogPage(data, new URLSearchParams(key), {
        cacheResult: false
      });
      batch.push({ params: key, ids: filtered.map((p) => p.id), facets });
    }
    // Release the pool connection between batches. Only the current lease can stage rows.
    const staged = await pool.query(
      `WITH owned AS (
         UPDATE public_catalog_list_state SET lease_until=now()+interval '5 minutes'
         WHERE organization_id=$1 AND generation=$2 AND department=$3 AND lease=$4 AND revision=$5
         RETURNING organization_id,generation,department,lease
       )
       INSERT INTO public_catalog_list_staging (organization_id,generation,department,lease,params,ids,facets)
       SELECT o.organization_id,o.generation,o.department,o.lease,x.params,x.ids,x.facets
       FROM owned o CROSS JOIN jsonb_to_recordset($6::jsonb) AS x(params text,ids uuid[],facets jsonb)
       ON CONFLICT (organization_id,generation,department,params)
       DO UPDATE SET lease=excluded.lease,ids=excluded.ids,facets=excluded.facets`,
      [g.org, g.id, department, job.lease, job.revision, JSON.stringify(batch)]
    );
    stagedPlans += staged.rowCount ?? 0;
    if (staged.rowCount !== batch.length) break;
  }
  logMemory('batches.end');
  logMemory('publish.start');
  const stamp = departmentStamp(data);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query<{ dirty: boolean }>(
      `UPDATE public_catalog_list_state SET lease=NULL,lease_until=NULL,dirty=revision<>$5,
      stamp=CASE WHEN revision=$5 THEN $6 ELSE stamp END,
      first_page_index=CASE WHEN revision=$5 THEN $7::jsonb ELSE first_page_index END
      WHERE organization_id=$1 AND generation=$2 AND department=$3 AND lease=$4 RETURNING dirty`,
      [
        g.org,
        g.id,
        department,
        job.lease,
        job.revision,
        stamp,
        JSON.stringify({
          revision: job.revision,
          routes,
          configuration: data.configuration,
          configurationVersion: data.version,
          landingPages: availableLandings(data.products)
        })
      ]
    );
    if (current.rows[0]?.dirty === false) {
      if (stagedPlans !== planKeys.length) throw new Error('Catalog list staging incomplete');
      await client.query(
        `INSERT INTO public_catalog_lists AS l(organization_id,generation,department,params,ids,facets)
        SELECT organization_id,generation,department,params,ids,facets FROM public_catalog_list_staging
        WHERE organization_id=$1 AND generation=$2 AND department=$3 AND lease=$4
        ON CONFLICT(organization_id,generation,department,params) DO UPDATE SET ids=excluded.ids,facets=excluded.facets
        WHERE (l.ids,l.facets) IS DISTINCT FROM (excluded.ids,excluded.facets)`,
        [g.org, g.id, department, job.lease]
      );
      await client.query(
        `DELETE FROM public_catalog_lists WHERE organization_id=$1 AND generation=$2 AND department=$3 AND NOT(params=ANY($4::text[]))`,
        [g.org, g.id, department, planKeys]
      );
    }
    if (current.rowCount)
      await client.query(
        'DELETE FROM public_catalog_list_staging WHERE organization_id=$1 AND generation=$2 AND department=$3',
        [g.org, g.id, department]
      );
    await client.query('COMMIT');
    logMemory(current.rows[0]?.dirty === false ? 'publish.end' : 'publish.superseded');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
async function projectedSnapshot(pool: Pool, g: CatalogGeneration, department: string) {
  // In-flight readers keep their snapshot. Retired generations cannot repopulate the shared cache.
  const scope = g.listCacheScope;
  let entries = scope && preparedDepartments.get(scope);
  if (scope && !entries) {
    entries = new Map();
    preparedDepartments.set(scope, entries);
  }
  const settings = String(g.planSettings[department] ?? 0);
  const cached = entries?.get(department);
  const previous = cached?.settings === settings ? cached.request : undefined;
  const read = async (): Promise<PreparedDepartment> => {
    const base = await previous;
    const changes = await projectionPlanChanges(pool, g, base?.revision ?? '0', department);
    if (base && !changes.length) return base;
    const revision = changes.at(-1)?.revision ?? base?.revision ?? '0';
    const updates = changes.flatMap((row) => row.plan ?? []);
    const compare = (a: Product, b: Product) =>
      b.updatedMicros - a.updatedMicros || b.id.localeCompare(a.id);
    if (!base) {
      const data = await loadSnapshot(pool, g.org, department, false, updates.sort(compare));
      // The nightly builder stages one department at a time and releases it after publishing.
      if (entries) await restorePreparedLists(pool, g, department, data);
      return { revision, data };
    }
    const ids = new Set(changes.map((row) => row.product_id));
    if (!updates.length && !base.data.products.some((p) => ids.has(p.id)))
      return { revision, data: base.data };
    const products = [...base.data.products.filter((p) => !ids.has(p.id)), ...updates].sort(
      compare
    );
    const brands = await departmentBrandNames(pool, g.org, department);
    const data = buildSnapshot(products, base.data.publishedFilters, brands, department);
    // Foreground reads plan only the requested page. The background warmer fills
    // the remaining named routes without making this revision wait for all of them.
    return { revision, data };
  };
  const request = read();
  if (entries) {
    entries.set(department, { settings, request });
    if (entries.size > 16) entries.delete(entries.keys().next().value!);
  }
  try {
    return (await request).data;
  } catch (e) {
    if (entries?.get(department)?.request === request) entries.delete(department);
    throw e;
  }
}
function snapshot(
  pool: Pool,
  organizationId: string,
  department: string,
  includeHidden = false,
  observe?: (cache: 'warm' | 'cold') => void
) {
  const g = catalogGeneration.getStore();
  if (!includeHidden && g?.org === organizationId) {
    observe?.('warm');
    return projectedSnapshot(pool, g, department);
  }
  const key = `${organizationId}:${department}:${includeHidden ? 'admin' : 'public'}`;
  const cached = snapshots.get(key);
  if (cached && cached.pool === pool && cached.expires > Date.now()) {
    observe?.('warm');
    if (cached.dirty.size) {
      const dirty = cached.dirty;
      cached.dirty = new Set();
      const previous = cached.promise;
      const patch = Promise.all([
        previous,
        productsSnapshot(pool, organizationId, department, includeHidden, undefined, [...dirty]),
        departmentBrandNames(pool, organizationId, department)
      ]).then(([base, changed, brands]) => {
        const products = [...base.products.filter((product) => !dirty.has(product.id)), ...changed];
        products.sort((a, b) => b.updatedMicros - a.updatedMicros || b.id.localeCompare(a.id));
        return buildSnapshot(products, base.publishedFilters, brands, department);
      });
      cached.promise = patch;
      void patch.catch(() => {
        if (snapshots.get(key) === cached && cached.promise === patch) snapshots.delete(key);
      });
    }
    return cached.promise;
  }
  observe?.('cold');
  const entry = {
    pool,
    expires:
      Date.now() +
      (includeHidden && catalogListingListeners.has(organizationId)
        ? STAFF_LISTING_TTL
        : SNAPSHOT_TTL),
    dirty: new Set<string>(),
    promise: loadSnapshot(pool, organizationId, department, includeHidden)
  };
  snapshots.set(key, entry);
  while (snapshots.size > 40) snapshots.delete(snapshots.keys().next().value!);
  void entry.promise.catch(() => {
    if (snapshots.get(key) === entry) snapshots.delete(key);
  });
  return entry.promise;
}
export async function publicCatalogConfiguration(
  pool: Pool,
  organizationId: string,
  department: string
) {
  const data = await snapshot(pool, organizationId, department);
  return { configuration: data.configuration, version: data.version };
}
function selectProducts(
  data: Snapshot,
  params: URLSearchParams,
  fixedGender?: string,
  withFacets = true,
  cacheResult = true
): Selection {
  // Pagination and sorting cannot change facet counts. Ignore tracking keys too.
  const selectionParams = new URLSearchParams(
    [...params].filter(([key]) => key === 'q' || key === 'landing' || key.startsWith('cf_'))
  );
  selectionParams.sort();
  const key = JSON.stringify([fixedGender, selectionParams.toString()]);
  const cached = data.selections.get(key);
  if (cached && (!withFacets || cached.facets)) return cached;
  const { products, nodes } = data;
  const matches = (product: Product, option: Option) => optionMembers(data, option).has(product);
  const tests = activeFilters(params, nodes, fixedGender, matches);
  const query = params.get('q')?.trim().toLowerCase();
  const failures = new Map<Product, string[]>();
  const landing = catalogLanding('/' + params.get('landing'));
  const eligible = products.filter((product) => {
    if (landing && !matchesLanding(product, landing)) return false;
    if (query && !`${product.brand || ''} ${product.name}`.toLowerCase().includes(query))
      return false;
    if (
      fixedGender &&
      !values(product, 'gender').some((value) => gender(value) === gender(fixedGender))
    )
      return false;
    failures.set(
      product,
      tests.filter((test) => !test.test(product)).map((test) => test.id)
    );
    return true;
  });
  const filtered =
    cached?.products || eligible.filter((product) => failures.get(product)!.length === 0);
  if (!withFacets) {
    const selection = { products: filtered };
    if (cacheResult) {
      data.selections.set(key, selection);
      trimQueryPlans(data.selections, data.namedSelections);
    }
    return selection;
  }
  const facets = Object.fromEntries(
    nodes.map((node) => {
      const candidates = eligible.filter((product) => {
        const failed = failures.get(product)!;
        return failed.length === 0 || (failed.length === 1 && failed[0] === node.id);
      });
      const options = node.options.filter((option) => option.visible);
      const selected = params.getAll(`cf_${node.id}`);
      const selectedOptions = options.filter((option) => selected.includes(option.id));
      const subset = candidates.length === products.length ? undefined : new Set(candidates);
      const choices = options
        .map((option) => {
          const others =
            node.match === 'all' ? selectedOptions.filter((other) => other.id !== option.id) : [];
          const members = optionMembers(data, option);
          let count = members.size;
          if (subset || others.length) {
            count = 0;
            const smaller = subset && subset.size < members.size ? subset : members;
            const larger = smaller === members ? subset : members;
            for (const product of smaller)
              if (
                (!larger || larger.has(product)) &&
                others.every((other) => matches(product, other))
              )
                count++;
          }
          return {
            value: option.id,
            label: option.label,
            color: option.color,
            image: option.image,
            count
          };
        })
        .filter((value) => value.count > 0 || selected.includes(value.value));
      const approved = options
        .flatMap((option) => option.conditions.flatMap((condition) => condition.values))
        .map(numeric)
        .filter((value) => value !== null);
      const numbers =
        node.style === 'range'
          ? [
              ...new Set(
                candidates
                  .flatMap((product) => values(product, node.sources[0]!))
                  .map(numeric)
                  .filter((value) => value !== null)
                  .filter(
                    (value) =>
                      node.sources[0] === 'price' ||
                      approved.some(
                        (number) => number.number === value.number && number.unit === value.unit
                      )
                  )
                  .map((value) => value.number)
              )
            ].sort((a, b) => a - b)
          : [];
      return [node.id, { values: choices, selected, numbers }];
    })
  );
  const result = { products: filtered, facets };
  if (cacheResult) {
    data.selections.set(key, result);
    trimQueryPlans(data.selections, data.namedSelections);
  }
  return result;
}
function planCatalogPage(
  data: Snapshot,
  params: URLSearchParams,
  {
    fixedGender,
    includeHidden = false,
    withFacets = true,
    cacheResult = true
  }: {
    fixedGender?: string | undefined;
    includeHidden?: boolean;
    withFacets?: boolean;
    cacheResult?: boolean;
  } = {}
) {
  const selection = selectProducts(data, params, fixedGender, withFacets, cacheResult);
  const sort = params.get('sort') || 'newest';
  const orderParams = new URLSearchParams(
    [...params].filter(
      ([key]) => key === 'sort' || key === 'q' || key === 'landing' || key.startsWith('cf_')
    )
  );
  orderParams.set('sort', sort);
  orderParams.sort();
  const orderKey = JSON.stringify([fixedGender, orderParams.toString()]);
  const preparedOrder = data.orders.get(orderKey);
  const filtered = preparedOrder || [...selection.products];
  const collator = new Intl.Collator('sr-RS', { sensitivity: 'base' });
  if (!preparedOrder)
    filtered.sort((a, b) => {
      if (includeHidden) {
        const aHidden = !a.active || !a.published;
        const bHidden = !b.active || !b.published;
        if (aHidden !== bHidden) return aHidden ? 1 : -1;
      }
      if (sort === 'newest') {
        return b.publicationTime - a.publicationTime || b.id.localeCompare(a.id);
      }
      if (sort === 'price-asc') return a.price - b.price;
      if (sort === 'price-desc') return b.price - a.price;
      if (sort === 'name') return collator.compare(a.name, b.name);
      if (sort === 'name-desc') return collator.compare(b.name, a.name);
      return 0;
    });
  if (!preparedOrder && cacheResult) {
    data.orders.set(orderKey, filtered);
    trimQueryPlans(data.orders, data.namedOrders);
  }
  return { filtered, facets: selection.facets || {} };
}

const CATALOG_PAGE_SIZE = 32;
// One database snapshot supplies the prepared order, counts, filters and the
// current projected cards. A card-only write never requires rebuilding a brand.
export async function readPreparedFirstPage(pool: Pool, g: CatalogGeneration, input: Query) {
  const result = await pool.query<{
    total: number;
    facets: Record<string, Facet>;
    configuration: Configuration;
    version: string;
    landings: ReturnType<typeof availableLandings>;
    cards: { card: PublicProductCard; version: string }[];
  }>(
    `
    SELECT cardinality(l.ids) AS total,l.facets,s.first_page_index->'configuration' AS configuration,
      s.first_page_index->>'configurationVersion' AS version,s.first_page_index->'landingPages' AS landings,
      ARRAY(SELECT jsonb_build_object('card',r.card - ARRAY['attributes','features'],'version',r.card_tag)
        FROM unnest(l.ids[1:$5]) WITH ORDINALITY AS ids(id,position)
        JOIN public_catalog_records r ON r.organization_id=l.organization_id AND r.generation=l.generation
          AND r.product_id=ids.id AND r.card IS NOT NULL ORDER BY ids.position) AS cards
    FROM public_catalog_list_state s JOIN public_catalog_lists l USING(organization_id,generation,department)
    WHERE s.organization_id=$1 AND s.generation=$2 AND s.department=$3 AND NOT s.dirty
      AND s.first_page_index->>'revision'=s.revision::text
      AND l.params=(s.first_page_index->'routes'->>$4::text)`,
    [g.org, g.id, input.department, input.pathname ?? '', CATALOG_PAGE_SIZE]
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    total: row.total,
    page: 1,
    perPage: CATALOG_PAGE_SIZE,
    landingPages: row.landings,
    configurationVersion: row.version,
    facets: row.facets,
    items: row.cards.map(({ card, version }) => compactCatalogCard(g.org, card, version)),
    ...(input.pathname ? { pathname: input.pathname } : {}),
    configuration: row.configuration
  };
}

function catalogPageMetadata(
  data: Snapshot,
  total: number,
  requestedPage: number,
  facets: Record<string, Facet>
) {
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / CATALOG_PAGE_SIZE)));
  return {
    total,
    page,
    perPage: CATALOG_PAGE_SIZE,
    landingPages: availableLandings(data.products),
    configurationVersion: data.version,
    facets
  };
}
type CachedBrandPage = ReturnType<typeof catalogPageMetadata> & {
  items: Awaited<ReturnType<typeof cards>>;
};
type CachedBrandPages = Map<number, CachedBrandPage>;

export async function publicCatalogPage(
  pool: Pool,
  organizationId: string,
  input: Query,
  includeHidden = false,
  observe?: (data: {
    cache: 'warm' | 'cold';
    snapshotMs: number;
    cardQueryMs: number;
    productCount: number;
  }) => void,
  previousCards?: Card[]
) {
  const started = performance.now();
  let cache: 'warm' | 'cold' = 'cold';
  const data = await measureCatalogWait('snapshot', () =>
    snapshot(pool, organizationId, input.department, includeHidden, (value) => {
      cache = value;
    })
  );
  const planned = catalogRequestTiming.getStore()?.begin('plan');
  const snapshotMs = performance.now() - started;
  const rawParams = new URLSearchParams(input.params);
  const params = input.pathname
    ? publicListingParams(rawParams, data.configuration, input.pathname)
    : rawParams;
  const { filtered, facets } = planCatalogPage(data, params, {
    fixedGender: input.fixedGender,
    includeHidden,
    withFacets: input.prepareOnly !== '1'
  });
  const metadata = catalogPageMetadata(data, filtered.length, input.page, facets);
  const { page, perPage } = metadata;
  const hiddenCount = includeHidden
    ? filtered.filter((product) => !product.active || !product.published).length
    : undefined;
  const productIds = filtered
    .slice((page - 1) * perPage, page * perPage)
    .map((product) => product.id);
  // Planning resolves membership/order only. No card, gallery or stock query.
  planned?.();
  const cardQueryStarted = performance.now();
  const items =
    input.prepareOnly === '1'
      ? []
      : await measureCatalogWait('cards', () =>
          cards(pool, organizationId, productIds, includeHidden, previousCards)
        );
  observe?.({
    cache,
    snapshotMs,
    cardQueryMs: performance.now() - cardQueryStarted,
    productCount: data.products.length
  });
  return {
    ...metadata,
    items,
    ...(input.pathname ? { pathname: input.pathname } : {}),
    ...(input.configurationVersion === data.version ? {} : { configuration: data.configuration }),
    ...(input.prepareOnly === '1' ? { productIds } : {}),
    ...(hiddenCount === undefined ? {} : { hiddenCount })
  };
}

export function cachedStaffListing(pool: Pool, organizationId: string, input: Query) {
  const { department, page, pathname } = input;
  const query = { department, page, params: 'sort=newest', ...(pathname && { pathname }) };
  return cachedCatalogEntry(
    `${organizationId}:page:staff:${JSON.stringify(query)}`,
    (previous?: Awaited<ReturnType<typeof publicCatalogPage>>) =>
      publicCatalogPage(pool, organizationId, query, true, undefined, reusablePageCards(previous)),
    STAFF_LISTING_TTL
  );
}

export async function prepareNewestBrandPages(
  pool: Pool,
  organizationId: string,
  signal: AbortSignal
) {
  const data = await snapshot(pool, organizationId, 'satovi');
  const brandNodes = data.nodes.filter((node) => node.sources.includes('brand'));
  const paths = new Set(data.brands.map((brand) => `/brend/${catalogUrlSlug(brand)}`));
  for (const node of brandNodes) {
    for (const { option, slug } of catalogOptionEntries(node))
      if (option.visible) paths.add(`/brend/${slug}`);
  }
  const pages = new Map<string, CachedBrandPages>();
  const byFilter = new Map<string, CachedBrandPages>();
  let expiresAt = Infinity;
  for (const path of paths) {
    signal.throwIfAborted();
    const params = publicListingParams(new URLSearchParams(), data.configuration, path);
    if (!brandNodes.some((node) => params.has(`cf_${node.id}`))) continue;
    params.sort();
    const key = params.toString();
    let brandPages = byFilter.get(key);
    if (!brandPages) {
      const { filtered, facets } = planCatalogPage(data, params);
      const ids = filtered.slice(0, CATALOG_PAGE_SIZE * 2).map((product) => product.id);
      const itemsById = new Map(
        (await cards(pool, organizationId, ids)).map((item) => [item.productId, item])
      );
      for (const item of itemsById.values()) {
        if (item.saleValidUntil) expiresAt = Math.min(expiresAt, Date.parse(item.saleValidUntil));
        if (item.nextSaleStartsAt)
          expiresAt = Math.min(expiresAt, Date.parse(item.nextSaleStartsAt));
      }
      brandPages = new Map();
      for (const requestedPage of [1, 2]) {
        const metadata = catalogPageMetadata(data, filtered.length, requestedPage, facets);
        const start = (metadata.page - 1) * metadata.perPage;
        const items = ids
          .slice(start, start + metadata.perPage)
          .flatMap((id) => itemsById.get(id) ?? []);
        brandPages.set(requestedPage, { ...metadata, items });
      }
      byFilter.set(key, brandPages);
    }
    pages.set(path, brandPages);
  }
  return { pages, byFilter, configuration: data.configuration, expiresAt };
}
// Batch the options of an opened filter into bounded, read-only planning work.
export async function prepareCatalogPages(
  pool: Pool,
  organizationId: string,
  input: z.infer<typeof catalogPreparationSchema>,
  includeHidden = false
) {
  const plans = [];
  for (const request of input.requests) {
    const plan = await publicCatalogPage(
      pool,
      organizationId,
      { ...request, prepareOnly: '1' },
      includeHidden
    );
    plans.push({
      productIds: plan.productIds || [],
      page: plan.page,
      total: plan.total,
      perPage: plan.perPage,
      configurationVersion: plan.configurationVersion
    });
  }
  return { plans };
}
const homeSlugs = [
  'casio-mtp-1314pl-8a',
  'daniel-3271',
  'qq-classic-qw12',
  'ga-100-1a1',
  'orient-diver',
  'daniel-klein-dk13965-4'
];
export async function publicHomeProducts(pool: Pool, organizationId: string) {
  // Same selection as the former 64-card homepage seed; send only the six
  // cards that its public recommendations section actually renders.
  const g = catalogGeneration.getStore();
  const products =
    g?.org === organizationId
      ? (
          await pool.query<{ plan: Product }>(
            `SELECT plan FROM public_catalog_records
    WHERE organization_id=$1 AND generation=$2 AND plan IS NOT NULL ORDER BY modified DESC,product_id DESC LIMIT 64`,
            [g.org, g.id]
          )
        ).rows.map((row) => row.plan)
      : await productsSnapshot(pool, organizationId, undefined, false, 64);
  const curated = homeSlugs.flatMap((slug) => products.filter((product) => product.slug === slug));
  const chosen = [
    ...curated,
    ...products.filter((product) => !curated.some((item) => item.id === product.id))
  ].slice(0, 6);
  return {
    items: await cards(
      pool,
      organizationId,
      chosen.map((product) => product.id)
    )
  };
}

const landingLists = new WeakMap<
  Product[],
  Array<{ path: string; title: string; count: number }>
>();
function availableLandings(products: Product[]) {
  let cached = landingLists.get(products);
  if (!cached) {
    cached = catalogLandings
      .map((page) => ({
        path: page.path,
        title: page.title,
        count: products.filter(
          (product) => product.active && product.published && matchesLanding(product, page)
        ).length
      }))
      .filter((page) => page.count > 0);
    landingLists.set(products, cached);
  }
  return cached;
}
export async function publicLandingPages(pool: Pool, organizationId: string) {
  return availableLandings((await snapshot(pool, organizationId, 'satovi')).products);
}

// One public snapshot and one batched media lookup, rather than one request per tile.
export async function publicCollectionPreviews(pool: Pool, organizationId: string) {
  const data = await snapshot(pool, organizationId, 'satovi');
  const visible = data.products.filter((product) => product.active && product.published);
  const groups = [
    ...['ORIENT', 'ORIENT STAR', 'DANIEL KLEIN', 'CASIO', 'Q&Q'].map((brand) => ({
      path: `/brend/${brand.toLowerCase().replace(/&/g, '-').replace(/ /g, '-')}`,
      title: brand,
      brand,
      products: visible.filter((product) => normalize(product.brand) === normalize(brand))
    })),
    ...catalogLandings.map((page) => ({
      ...page,
      products: visible.filter((product) => matchesLanding(product, page))
    }))
  ].filter((group) => group.products.length);
  const ids = [
    ...new Set(groups.flatMap((group) => group.products.slice(0, 3).map((product) => product.id)))
  ];
  const previews = await cards(pool, organizationId, ids);
  const byId = new Map(previews.map((product) => [product.productId, product]));
  return {
    groups: groups.map(({ products, ...group }) => ({
      ...group,
      count: products.length,
      items: products.slice(0, 3).flatMap((product) => {
        const card = byId.get(product.id);
        return card ? [card] : [];
      })
    }))
  };
}
