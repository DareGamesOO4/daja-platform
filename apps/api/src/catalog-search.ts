import { readSearchChanges, searchIndexState, searchSourceRows } from './catalog-search-store.js';
import { scalarText } from './scalar-text.js';
import { watchSeries } from './catalog-landings.js';
import { createHash } from 'node:crypto';
import type { SearchSynonym } from './catalog-search-settings.js';
import type { Pool } from 'pg';
import { z } from 'zod';
import { CatalogRepository, type PublicProductCard } from '@daja/database';
import { ValidationFailedError } from '@daja/security';
import { initializeCatalogFilters } from './catalog-filters-defaults.js';
import { automaticFilterOptions } from './catalog-filter-options.js';

const departments = ['satovi', 'daljinski', 'baterije', 'naocare'] as const;
const routes: Record<string, string> = {
  satovi: '/catalog',
  daljinski: '/daljinski',
  baterije: '/baterije',
  naocare: '/naocare'
};
export const publicSearchQuerySchema = z.object({
  q: z.string().trim().max(120).default(''),
  mode: z.enum(['suggestions', 'results']).default('suggestions'),
  department: z.enum(departments).optional(),
  sort: z.enum(['relevance', 'price_asc', 'price_desc']).default('relevance'),
  cursor: z.string().max(1000).optional(),
  compact: z.enum(['yes', 'no']).default('no'),
  facets: z.string().max(4000).default(''),
  stock: z.enum(['yes', 'no']).default('no'),
  min: z.coerce.number().finite().nonnegative().optional(),
  max: z.coerce.number().finite().nonnegative().optional(),
  seed: z.string().max(80).default('catalog'),
  literal: z.enum(['yes', 'no']).default('no')
});
type SearchQuery = z.infer<typeof publicSearchQuerySchema>;
export interface SearchRow {
  variant_id?: string;
  variant_name?: string;
  visible?: boolean;
  owner_id?: string | null;
  next_boundary?: string | null;
  id: string;
  name: string;
  slug: string;
  sku: string | null;
  mpn: string | null;
  brand: string | null;
  category: string | null;
  department: string;
  gender: string | null;
  description: string | null;
  attributes: Record<string, unknown>;
  features: Array<{ title: string; subtitle?: string }>;
  price: number;
  in_stock: boolean;
}
interface Condition {
  source: string;
  values: string[];
}
interface Option {
  id: string;
  label: string;
  visible: boolean;
  conditions: Condition[];
}
interface Node {
  id: string;
  title: string;
  visible: boolean;
  mode: string;
  style: string;
  sources: string[];
  options: Option[];
  children: Node[];
  autoAddOptions?: boolean;
  unit?: string;
}
interface Facet {
  department: string;
  node: Node;
  option: Option;
  aliases: string[];
  kind: 'brands' | 'collections' | 'attributes';
}
export interface Suggestion {
  id: string;
  label: string;
  detail: string;
  href: string;
  count: number;
}
export interface CatalogSearchResponse {
  cacheUntil?: number;
  revision?: string | undefined;
  filterGroups?: Array<{
    id: string;
    label: string;
    options: Array<{ id: string; label: string; count: number }>;
  }>;
  availableCount?: number;
  querySuggestions?: string[];
  filterRelaxations?: Array<{
    parameter: 'min' | 'max' | 'stock' | 'filter';
    label: string;
    values: string[];
    count: number;
  }>;
  relaxations?: Array<{ label: string; query: string; count: number }>;
  query: string;
  normalizedQuery: string;
  recognized: string[];
  conditions: Array<{ id: string; label: string; query: string }>;
  appliedCorrection: { query: string; label: string; original: string } | null;
  completions: Array<{ label: string; query: string; count: number }>;
  similar: Array<{ product: PublicProductCard; reason: string }>;
  intent: 'products' | 'brands' | 'collections';
  groups: Record<'brands' | 'collections' | 'attributes', Suggestion[]>;
  items: PublicProductCard[];
  total: number;
  departments: Array<{ id: string; count: number }>;
  corrections: Array<{ label: string; query: string }>;
  recommendations: PublicProductCard[];
  message: string | null;
  nextCursor: string | null;
}
export interface Entry {
  row: SearchRow;
  codes: string[];
  name: string;
  brand: string;
  category: string;
  specs: string;
  features: string;
  description: string;
}
interface Snapshot {
  revision?: string;
  entries: Entry[];
  facets: Facet[];
  synonyms: SearchSynonym[];
  expires: number;
  refreshAfter: number;
}
interface SnapshotSlot {
  current?: Snapshot;
  pending?: Promise<Snapshot>;
  invalidated?: boolean;
}
const snapshots = new Map<string, SnapshotSlot>();
export function invalidateCatalogSearch(organizationId: string) {
  for (const [key, slot] of snapshots) {
    if (key === organizationId || key.startsWith(`${organizationId}:`)) {
      slot.invalidated = true;
      snapshots.delete(key);
    }
  }
}
const searchResults = new WeakMap<
  Snapshot,
  Map<string, { expires: number; promise: Promise<CatalogSearchResponse> }>
>();
const scopes = new WeakMap<Snapshot, Map<string, { entries: Entry[]; facets: Facet[] }>>();

const cyrillic: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  ђ: 'dj',
  е: 'e',
  ж: 'z',
  з: 'z',
  и: 'i',
  ј: 'j',
  к: 'k',
  л: 'l',
  љ: 'lj',
  м: 'm',
  н: 'n',
  њ: 'nj',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  ћ: 'c',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'c',
  џ: 'dz',
  ш: 's'
};
const synonyms: Record<string, string> = {
  muski: 'muski',
  muska: 'muski',
  muske: 'muski',
  muskarce: 'muski',
  men: 'muski',
  male: 'muski',
  zenski: 'zenski',
  zenska: 'zenski',
  zenske: 'zenski',
  zene: 'zenski',
  women: 'zenski',
  female: 'zenski',
  automatik: 'automatski',
  automatic: 'automatski',
  automatska: 'automatski',
  automatsko: 'automatski',
  automatika: 'automatski',
  quartz: 'kvarc',
  kvarcni: 'kvarc',
  kvarcna: 'kvarc',
  kvarcno: 'kvarc',
  srebrni: 'srebrna',
  srebrno: 'srebrna',
  srebrne: 'srebrna',
  silver: 'srebrna',
  zlatni: 'zlatna',
  zlatno: 'zlatna',
  zlatne: 'zlatna',
  gold: 'zlatna',
  crni: 'crna',
  crno: 'crna',
  crne: 'crna',
  black: 'crna',
  beli: 'bela',
  belo: 'bela',
  bele: 'bela',
  white: 'bela',
  plavi: 'plava',
  plavo: 'plava',
  plave: 'plava',
  blue: 'plava',
  zeleni: 'zelena',
  zeleno: 'zelena',
  zelene: 'zelena',
  green: 'zelena',
  crveni: 'crvena',
  crveno: 'crvena',
  crvene: 'crvena',
  red: 'crvena',
  braon: 'braon',
  brown: 'braon',
  sivi: 'siva',
  sivo: 'siva',
  sive: 'siva',
  gray: 'siva',
  grey: 'siva',
  kozna: 'koza',
  kozni: 'koza',
  kozno: 'koza',
  leather: 'koza',
  silikonska: 'silikon',
  silikonski: 'silikon',
  silicone: 'silikon',
  hronograf: 'hronograf',
  chronograph: 'hronograf',
  datum: 'datum',
  date: 'datum',
  sat: 'satovi',
  satove: 'satovi',
  satova: 'satovi',
  watch: 'satovi',
  watches: 'satovi',
  daljinski: 'daljinski',
  daljinske: 'daljinski',
  naocare: 'naocare',
  baterija: 'baterije',
  battery: 'baterije'
};
Object.assign(synonyms, {
  srebran: 'srebrna',
  zlatan: 'zlatna',
  crn: 'crna',
  beo: 'bela',
  plav: 'plava',
  zelen: 'zelena',
  crven: 'crvena',
  mens: 'muski',
  man: 'muski',
  muskim: 'muski',
  muskog: 'muski',
  muskom: 'muski',
  muskarca: 'muski',
  womens: 'zenski',
  woman: 'zenski',
  ladies: 'zenski',
  lady: 'zenski',
  zenskim: 'zenski',
  zenskog: 'zenski',
  zenskom: 'zenski',
  zenu: 'zenski',
  srebrnim: 'srebrna',
  srebrnog: 'srebrna',
  srebrnom: 'srebrna',
  srebrnu: 'srebrna',
  zlatnim: 'zlatna',
  zlatnog: 'zlatna',
  zlatnom: 'zlatna',
  zlatnu: 'zlatna',
  crnim: 'crna',
  crnog: 'crna',
  crnom: 'crna',
  crnu: 'crna',
  belim: 'bela',
  belog: 'bela',
  belom: 'bela',
  belu: 'bela',
  plavim: 'plava',
  plavog: 'plava',
  plavom: 'plava',
  plavu: 'plava',
  zelenim: 'zelena',
  zelenog: 'zelena',
  zelenom: 'zelena',
  zelenu: 'zelena',
  crvenim: 'crvena',
  crvenog: 'crvena',
  crvenom: 'crvena',
  crvenu: 'crvena',
  purple: 'ljubicasta',
  violet: 'ljubicasta',
  orange: 'narandzasta',
  beige: 'bez',
  cream: 'krem',
  burgundy: 'bordo',
  pink: 'roze',
  rose: 'roze',
  yellow: 'zuta',
  strap: 'narukvica',
  bracelet: 'narukvica',
  band: 'narukvica',
  kais: 'narukvica',
  kaisem: 'narukvica',
  kaisa: 'narukvica',
  narukvicom: 'narukvica',
  narukvice: 'narukvica',
  dial: 'brojcanik',
  brojcanikom: 'brojcanik',
  brojcanika: 'brojcanik',
  case: 'kuciste',
  kucistem: 'kuciste',
  kucista: 'kuciste',
  koznim: 'koza',
  koznoj: 'koza',
  koznu: 'koza',
  koznom: 'koza',
  guma: 'silikon',
  gumeni: 'silikon',
  gumena: 'silikon',
  rubber: 'silikon',
  silikonskim: 'silikon',
  metalni: 'metal',
  metalna: 'metal',
  metalnim: 'metal',
  metalnom: 'metal',
  steel: 'celik',
  stainless: 'nerdjajuci',
  sapphire: 'safirno',
  safir: 'safirno',
  mineral: 'mineralno',
  glass: 'staklo',
  rectangular: 'pravougaoni',
  pravougaoni: 'pravougaoni',
  pravougaona: 'pravougaoni',
  pravougaono: 'pravougaoni',
  square: 'kvadratni',
  kvadratna: 'kvadratni',
  round: 'okrugao',
  okrugli: 'okrugao',
  okrugla: 'okrugao',
  elegant: 'elegantni',
  elegantan: 'elegantni',
  elegantna: 'elegantni',
  dress: 'elegantni',
  sport: 'sportski',
  sports: 'sportski',
  sporty: 'sportski',
  casual: 'svakodnevni',
  everyday: 'svakodnevni',
  automatic: 'automatski',
  automatskim: 'automatski',
  automatskog: 'automatski',
  mehanicki: 'mehanicki',
  mechanical: 'mehanicki',
  datuma: 'datum',
  day: 'dan',
  weekday: 'dan_u_nedelji',
  crown: 'krunica',
  hands: 'analogni',
  kazaljke: 'analogni',
  kazaljkama: 'analogni',
  numbers: 'brojevi',
  remote: 'daljinski',
  remotes: 'daljinski',
  batteries: 'baterije',
  glasses: 'naocare',
  sunglasses: 'naocare',
  under: 'do',
  below: 'do',
  over: 'preko',
  above: 'preko',
  from: 'od',
  between: 'izmedju',
  to: 'do',
  and: 'i',
  or: 'ili',
  without: 'bez',
  not: 'nije',
  with: 'sa',
  bicolor: 'dvobojni',
  dvobojna: 'dvobojni',
  dvobojno: 'dvobojni',
  danielklein: 'daniel klein',
  klajn: 'klein',
  dk: 'daniel klein',
  qandq: 'q q',
  uskoro: 'uskoro',
  datumom: 'datum'
});
const phrases: Record<string, string> = {
  'daniel klajn': 'daniel klein',
  'q&q': 'q q',
  'q & q': 'q q',
  'men’s': 'muski',
  "men's": 'muski',
  "women's": 'zenski',
  'women’s': 'zenski',
  'sat sa kazaljkama': 'analogni',
  'sat sa ciframa': 'brojevi',
  'sat sa brojevima': 'brojevi',
  'sat na navijanje': 'rucno navijanje',
  'hand winding': 'rucno navijanje',
  'manual winding': 'rucno navijanje',
  'sat bez baterije': 'mehanicki',
  'self winding': 'automatski',
  'self-winding': 'automatski',
  'stainless steel': 'nerdjajuci celik',
  'two tone': 'dvobojni',
  'two-tone': 'dvobojni',
  'srebrno zlatni': 'dvobojni',
  'water resistant': 'vodootpornost',
  waterproof: 'vodootpornost',
  'in stock': 'na stanju',
  'dostupan odmah': 'na stanju',
  'samo dostupni': 'na stanju',
  'available now': 'na stanju',
  'za odelo': 'elegantni',
  'za svaki dan': 'svakodnevni',
  'sa brojevima': 'brojevi',
  'thin watch': 'tanak sat',
  'za muskarce': 'muski',
  'za zene': 'zenski',
  muskisat: 'muski sat',
  zenskisat: 'zenski sat',
  crniili: 'crni ili'
};
function prepareQuery(query: string, custom: SearchSynonym[] = []): string {
  let text = query
    .toLowerCase()
    .replace(/[а-яђјљњћџ]/g, (l) => cyrillic[l] ?? l)
    .replace(/đ/g, 'dj')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const replacements = [
    ...custom.map((s) => [normalize(s.alias), normalize(s.target)] as const),
    ...Object.entries(phrases)
  ].sort((a, b) => b[0].length - a[0].length);
  const lookup = new Map(replacements);
  if (replacements.length) {
    const pattern = replacements
      .map(([alias]) => escapePattern(alias).replace(/ /g, '\\s+'))
      .join('|');
    text = text.replace(
      new RegExp(`(?<![a-z0-9])(?:${pattern})(?![a-z0-9])`, 'g'),
      (match) => lookup.get(match.replace(/\s+/g, ' ')) ?? match
    );
  }
  return text
    .replace(/[a-z]+/g, (word: string, offset: number) =>
      /\d/.test(text[offset + word.length] || '') ||
      (word === 'dk' && /^\s+\d/.test(text.slice(offset + word.length)))
        ? word
        : (synonyms[word] ?? word)
    )
    .replace(/\s+/g, ' ')
    .trim();
}
const colors = new Set([
  'bela',
  'crna',
  'plava',
  'zelena',
  'crvena',
  'srebrna',
  'zlatna',
  'braon',
  'siva',
  'bez',
  'krem',
  'bordo',
  'ljubicasta',
  'narandzasta',
  'roze',
  'zuta'
]);
function normalize(value: unknown): string {
  return scalarText(value)
    .toLowerCase()
    .replace(/[а-яђјљњћџ]/g, (letter) => cyrillic[letter] ?? letter)
    .replace(/đ/g, 'dj')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}
function canonical(value: unknown) {
  return normalize(value)
    .split(' ')
    .map((word) => synonyms[word] ?? word)
    .join(' ');
}
function compact(value: unknown) {
  return normalize(value).replace(/ /g, '');
}
function internal(key: string) {
  return key.startsWith('_') || /^(additional_?barcodes|rfid_?piece_?placements)$/i.test(key);
}
const attributeCache = new WeakMap<Record<string, unknown>, Record<string, unknown>>();
function publicAttributes(attributes: Record<string, unknown>) {
  if (!attributes) return {};
  let result = attributeCache.get(attributes);
  if (!result) {
    result = Object.fromEntries(Object.entries(attributes).filter(([key]) => !internal(key)));
    attributeCache.set(attributes, result);
  }
  return result;
}
function publicFeatures(features: SearchRow['features']) {
  return (features ?? []).filter(
    (feature) => feature.title && !internal(feature.title) && !/^rfid\b/i.test(feature.title)
  );
}
const sourceCache = new WeakMap<SearchRow, Map<string, string[]>>();
const normalizedAttributes = new WeakMap<SearchRow, Map<string, unknown>>();
function values(row: SearchRow, source: string): string[] {
  let cached = sourceCache.get(row);
  if (!cached) {
    cached = new Map();
    sourceCache.set(row, cached);
  }
  const known = cached.get(source);
  if (known) return known;
  const result = readValues(row, source);
  cached.set(source, result);
  return result;
}
function readValues(row: SearchRow, source: string): string[] {
  if (source.startsWith('feature:'))
    return publicFeatures(row.features).some((feature) => feature.title.trim() === source.slice(8))
      ? ['Da']
      : [];
  if (source === 'gender') {
    const gender = canonical(row.gender);
    return gender === 'unisex'
      ? ['Muški', 'Ženski']
      : gender === 'muski'
        ? ['Muški']
        : gender === 'zenski'
          ? ['Ženski']
          : [String(row.gender ?? '')];
  }
  if (source === 'price') return [String(Number(row.price) / 100)];
  if (source.startsWith('spec:')) {
    const key = source.slice(5);
    if (internal(key)) return [];
    const attrs = publicAttributes(row.attributes);
    let raw = attrs[key];
    if (raw === null || raw === undefined) {
      let index = normalizedAttributes.get(row);
      if (!index) {
        index = new Map();
        for (const [name, value] of Object.entries(attrs)) {
          const normalized = normalize(name);
          if (!index.has(normalized)) index.set(normalized, value);
        }
        normalizedAttributes.set(row, index);
      }
      raw = index.get(normalize(key));
    }
    return (Array.isArray(raw) ? raw : [raw])
      .filter(
        (item: unknown): item is string | number | boolean =>
          typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
      )
      .map(String);
  }
  return [
    String(
      source === 'brand' ? (row.brand ?? '') : source === 'category' ? (row.category ?? '') : ''
    )
  ];
}
const membershipCache = new WeakMap<SearchRow, WeakMap<Facet, boolean>>();
function optionMatches(row: SearchRow, facet: Facet) {
  if (row.department !== facet.department) return false;
  let cached = membershipCache.get(row);
  if (!cached) {
    cached = new WeakMap();
    membershipCache.set(row, cached);
  }
  const known = cached.get(facet);
  if (known !== undefined) return known;
  const result = facet.option.conditions.some((condition) =>
    condition.values.some((value) => values(row, condition.source).includes(value))
  );
  cached.set(facet, result);
  return result;
}
function collectFacets(department: string, nodes: Node[], result: Facet[]) {
  for (const node of nodes) {
    if (!node.visible) continue;
    if (node.mode === 'group') {
      collectFacets(department, node.children ?? [], result);
      continue;
    }
    if (node.style === 'range') continue;
    for (const option of node.options ?? []) {
      if (!option.visible || !option.conditions.length) continue;
      const aliases = [option.label];
      for (const condition of option.conditions) {
        if (condition.source.startsWith('feature:')) aliases.push(condition.source.slice(8));
        for (const value of condition.values) {
          if (!/^(da|ne|yes|no|true|false|0|1)$/i.test(value.trim())) aliases.push(value);
          else if (/^(da|yes|true|1)$/i.test(value.trim())) aliases.push(node.title);
        }
      }
      const kind = option.conditions.every((condition) => condition.source === 'brand')
        ? 'brands'
        : option.conditions.every((condition) => condition.source === 'category')
          ? 'collections'
          : 'attributes';
      result.push({
        department,
        node,
        option,
        kind,
        aliases: [
          ...new Set(
            aliases
              .map(canonical)
              .filter((alias) => alias.length >= 2 && !/^(da|ne|yes|no)$/.test(alias))
          )
        ]
      });
    }
  }
}

async function snapshot(
  pool: Pool,
  organizationId: string,
  staff?: { contributorId?: string | undefined },
  timings?: string[]
): Promise<Snapshot> {
  const cacheKey = staff ? `${organizationId}:${staff.contributorId ?? 'staff'}` : organizationId;
  let slot = snapshots.get(cacheKey);
  if (!slot) {
    if (snapshots.size >= 20) snapshots.delete(snapshots.keys().next().value!);
    slot = {};
    snapshots.set(cacheKey, slot);
  }
  const now = Date.now();
  const current = slot.current;
  if (current && current.expires > now) {
    // Refresh in the background only when a real search is still using this
    // scope. A scheduled sale boundary still ends the usable lifetime.
    if (current.refreshAfter <= now && !slot.pending) {
      current.refreshAfter = Infinity;
      void refreshSnapshot(slot, pool, organizationId, staff).catch(() => {});
    }
    return current;
  }
  const loaded = await (slot.pending ??
    refreshSnapshot(slot, pool, organizationId, staff, timings));
  return slot.invalidated ? snapshot(pool, organizationId, staff, timings) : loaded;
}

function refreshSnapshot(
  slot: SnapshotSlot,
  pool: Pool,
  organizationId: string,
  staff?: { contributorId?: string | undefined },
  timings?: string[]
): Promise<Snapshot> {
  slot.pending = loadSnapshot(pool, organizationId, staff, timings)
    .then((next) => {
      slot.current = next;
      return next;
    })
    .finally(() => {
      delete slot.pending;
    });
  return slot.pending;
}

async function loadSnapshot(
  pool: Pool,
  organizationId: string,
  staff?: { contributorId?: string | undefined },
  timings?: string[]
): Promise<Snapshot> {
  const databaseStarted = performance.now();
  // Only lightweight searchable metadata is cached on the server. Images and
  // current public cards are loaded for the selected IDs, never for every keypress.
  const [products, initialConfigs, searchSettings, priceBoundary] = await Promise.all([
    pool.query<SearchRow>(
      `SELECT p.id, p.name, p.slug, p.description, p.features, v.id AS variant_id, v.name AS variant_name,
      v.sku, v.mpn, v.gender, v.attributes, b.name AS brand, c.name AS category, d.slug AS department,
      COALESCE(sale.amount_minor, v.current_price_amount) AS price,
      EXISTS (SELECT 1 FROM inventory_balances ib WHERE ib.organization_id = p.organization_id
        AND ib.variant_id = v.id AND ib.quantity > 0) AS in_stock
      FROM products p
      JOIN product_variants v ON v.organization_id=p.organization_id AND v.product_id=p.id AND v.deleted_at IS NULL
        AND ((v.active AND v.published) OR ($3::boolean AND NOT (p.active AND p.published)))
      JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id AND d.deleted_at IS NULL
      LEFT JOIN brands b ON b.id = p.brand_id AND b.organization_id = p.organization_id AND b.deleted_at IS NULL
      LEFT JOIN categories c ON c.id = p.primary_category_id AND c.organization_id = p.organization_id AND c.deleted_at IS NULL
      LEFT JOIN LATERAL (SELECT amount_minor FROM variant_prices vp WHERE vp.organization_id = p.organization_id AND vp.variant_id = v.id
        AND vp.price_type = 'sale' AND vp.valid_from <= now() AND vp.cancelled_at IS NULL AND (vp.valid_until IS NULL OR vp.valid_until > now())
        ORDER BY vp.valid_from DESC, vp.created_at DESC LIMIT 1) sale ON true
      WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND d.slug = ANY($2::text[])
        AND ((p.active AND p.published) OR ($3::boolean AND d.slug='satovi'
          AND ($4::uuid IS NULL OR p.created_by_user_id=$4)))`,
      [organizationId, departments, Boolean(staff), staff?.contributorId ?? null]
    ),
    pool.query<{ department: string; published: { filters: Node[] } | null }>(
      'SELECT department, published FROM catalog_filter_configurations WHERE organization_id = $1',
      [organizationId]
    ),
    pool.query<{ synonyms: SearchSynonym[] }>(
      'SELECT synonyms FROM catalog_search_settings WHERE organization_id=$1',
      [organizationId]
    ),
    pool.query<{ at: Date | null }>(
      `SELECT min(boundary) AS at FROM (
      SELECT min(valid_from) AS boundary FROM variant_prices WHERE organization_id=$1 AND price_type='sale' AND cancelled_at IS NULL AND valid_from>now()
      UNION ALL
      SELECT min(valid_until) AS boundary FROM variant_prices WHERE organization_id=$1 AND price_type='sale' AND cancelled_at IS NULL AND valid_until>now()
    ) boundaries`,
      [organizationId]
    )
  ]);
  let configs = initialConfigs;
  const missing = departments.filter(
    (department) => !configs.rows.some((config) => config.department === department)
  );
  if (missing.length) {
    // Use the same one-time baseline as the public filters endpoint. Never
    // regenerate an existing configuration or approve a new option here.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const department of missing)
        await initializeCatalogFilters(client, organizationId, department);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    configs = await pool.query<{ department: string; published: { filters: Node[] } | null }>(
      'SELECT department, published FROM catalog_filter_configurations WHERE organization_id = $1',
      [organizationId]
    );
  }
  timings?.push(`snapshot_db;dur=${(performance.now() - databaseStarted).toFixed(1)}`);
  const indexStarted = performance.now();
  const facets = buildSearchFacets(configs.rows, products.rows);
  const entries = products.rows.map(prepareSearchEntry);
  timings?.push(`snapshot_index;dur=${(performance.now() - indexStarted).toFixed(1)}`);
  const boundary = priceBoundary.rows[0]?.at?.getTime() ?? Infinity;
  const preparedAt = Date.now();
  // Catalog, inventory, price and media events invalidate this snapshot.
  // Keep the index between searches; scheduled sale boundaries still expire it.
  return {
    entries,
    facets,
    synonyms: searchSettings.rows[0]?.synonyms || [],
    expires: Math.min(preparedAt + 60_000, boundary),
    refreshAfter: boundary > preparedAt + 60_000 ? preparedAt + 50_000 : Infinity
  };
}

export function prepareSearchEntry(row: SearchRow): Entry {
  row = {
    ...row,
    attributes: publicAttributes(row.attributes),
    features: publicFeatures(row.features)
  };
  return {
    row,
    codes: [
      ...new Set([row.sku, row.mpn, row.name, row.variant_name].filter(Boolean).map(compact))
    ],
    name: canonical([row.name, row.variant_name].filter(Boolean).join(' ')),
    brand: canonical(row.brand),
    category: canonical(row.category),
    // Boolean specification keys cannot imply function presence: only an
    // approved condition or an explicit feature title can establish it.
    specs: canonical(
      [
        ...watchSeries(row),
        ...Object.entries(publicAttributes(row.attributes)).flatMap(([key, value]) => {
          const items = (Array.isArray(value) ? value : [value]).filter(
            (item: unknown): item is string | number | boolean =>
              typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
          );
          return items.length &&
            !items.every((item) => /^(da|ne|yes|no|true|false|0|1)$/i.test(String(item).trim()))
            ? [key, ...items]
            : [];
        })
      ].join(' ')
    ),
    features: canonical(
      publicFeatures(row.features)
        .map((feature) => `${feature.title} ${feature.subtitle ?? ''}`)
        .join(' ')
    ),
    description: canonical(
      String(row.description ?? '')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>|&(?:[a-z]+|#\d+);/gi, ' ')
    )
  };
}

function buildSearchFacets(
  configs: Array<{ department: string; published: { filters: Node[] } | null }>,
  rowsByProduct: SearchRow[]
) {
  const facets: Facet[] = [];
  for (const config of configs) {
    const rows = rowsByProduct.filter((row) => row.department === config.department);
    const optionsBySource = new Map<string, string[]>();
    const filters = automaticFilterOptions(
      config.published?.filters ?? [],
      (source) => {
        let options = optionsBySource.get(source);
        if (!options) {
          const distinct = new Set<string>();
          for (const row of rows) for (const value of values(row, source)) distinct.add(value);
          options = [...distinct];
          optionsBySource.set(source, options);
        }
        return options;
      },
      config.department
    );
    collectFacets(config.department, filters, facets);
  }
  return facets;
}

function searchIdentifier(raw: string) {
  const code = compact(raw);
  if (code.length < 3 || !/\d/.test(code) || !/^[a-z0-9]+(?:[ ./_-]+[a-z0-9]+)*$/i.test(raw))
    return '';
  if (/\b(?:do|od|za|ispod|preko|din|rsd|mm|atm|bar|under|over)\b/i.test(raw)) return '';
  return raw.split(/\s+/).every((part) => /\d/.test(part) || part.length <= 3) ? code : '';
}

// Use the persisted B-tree for exact identifiers and the trigram index for fragments.
// Other query shapes retain the full language parser and its correction vocabulary.
async function modelSnapshot(
  pool: Pool,
  org: string,
  input: SearchQuery,
  staff?: { contributorId?: string | undefined }
): Promise<Snapshot | null> {
  const code = searchIdentifier(input.q.trim());
  if (!code) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const state = await searchIndexState(client, org);
    if (!state?.ready || state.pending) {
      await client.query('COMMIT');
      return null;
    }
    const eligible = `organization_id=$1 AND ($3::text IS NULL OR document->'row'->>'department'=$3)
      AND ((document->'row'->>'visible')::boolean OR ($4::boolean AND
        ($5::text IS NULL OR document->'row'->>'owner_id'=$5)))`;
    const params = [
      org,
      code,
      input.department ?? null,
      Boolean(staff),
      staff?.contributorId ?? null
    ];
    const exact = await client.query<{ document: Entry }>(
      `SELECT document FROM catalog_search_documents WHERE ${eligible} AND (sku=$2 OR mpn=$2 OR model=$2)`,
      params
    );
    const docs = exact.rows.length
      ? exact
      : await client.query<{ document: Entry }>(
          `SELECT document FROM catalog_search_documents WHERE ${eligible} AND search_text LIKE '%' || $2 || '%'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(document->'codes') code WHERE code LIKE '%' || $2 || '%')`,
          params
        );
    if (!docs.rows.length) {
      await client.query('COMMIT');
      return null;
    }
    const entries = docs.rows.map((row) => row.document);
    const configs = await client.query<{
      department: string;
      published: { filters: Node[] } | null;
    }>('SELECT department,published FROM catalog_filter_configurations WHERE organization_id=$1', [
      org
    ]);
    await client.query('COMMIT');
    return {
      revision: `${state.revision}.${state.settings_revision}`,
      entries,
      facets: buildSearchFacets(
        configs.rows,
        entries.map((e) => e.row)
      ),
      synonyms: [],
      expires: Math.min(Date.now() + 4000, state.next_due ?? Infinity),
      refreshAfter: Infinity
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

interface PreparedCatalog {
  revision: string;
  settings: string;
  snapshot: Snapshot;
}
const preparedCatalogs = new Map<string, PreparedCatalog>();

async function indexedSnapshot(
  pool: Pool,
  org: string,
  staff?: { contributorId?: string | undefined }
) {
  const key = JSON.stringify([org, staff ? (staff.contributorId ?? 'staff') : null]);
  const previous = preparedCatalogs.get(key);
  const state = await searchIndexState(pool, org);
  if (!state?.ready) return null;
  if (
    !state.pending &&
    previous?.revision === state.revision &&
    previous.settings === state.settings_revision &&
    previous.snapshot.expires > Date.now()
  )
    return previous.snapshot;

  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const current = await searchIndexState(client, org);
    if (!current?.ready) {
      await client.query('COMMIT');
      return null;
    }
    const changes = await readSearchChanges(client, org, previous?.revision);
    const changed = new Set(changes.map((item) => item.product_id));
    const pending = [
      ...new Set(changes.filter((item) => item.pending).map((item) => item.product_id))
    ];
    const fresh = (await searchSourceRows(client, org, pending)).map(prepareSearchEntry);
    const updated = changes.flatMap((item) => (item.document ? [item.document] : [])).concat(fresh);
    const before = previous?.snapshot.entries ?? [];
    const removed = before.filter((entry) => changed.has(entry.row.id));
    const added = updated.filter(
      ({ row }) =>
        row.visible || (staff && (!staff.contributorId || row.owner_id === staff.contributorId))
    );
    const entries =
      removed.length || added.length
        ? before.filter((entry) => !changed.has(entry.row.id)).concat(added)
        : before;
    const previousRows = new Map(removed.map(({ row }) => [row.variant_id, row]));
    const sameSettings = previous?.settings === current.settings_revision;
    const sameFacets =
      sameSettings &&
      removed.length === added.length &&
      added.every(({ row }) => {
        const old = previousRows.get(row.variant_id);
        return (
          old &&
          old.brand === row.brand &&
          old.category === row.category &&
          old.department === row.department &&
          old.gender === row.gender &&
          old.price === row.price &&
          JSON.stringify(old.attributes) === JSON.stringify(row.attributes) &&
          JSON.stringify(old.features) === JSON.stringify(row.features)
        );
      });
    let facets = previous?.snapshot.facets ?? [];
    if (!sameFacets) {
      const configs = await client.query<{
        department: string;
        published: { filters: Node[] } | null;
      }>(
        'SELECT department,published FROM catalog_filter_configurations WHERE organization_id=$1',
        [org]
      );
      if (configs.rows.length < departments.length) {
        await client.query('COMMIT');
        return null;
      }
      facets = buildSearchFacets(
        configs.rows,
        entries.map((entry) => entry.row)
      );
    }
    let synonyms = previous?.snapshot.synonyms ?? [];
    if (!sameSettings) {
      const settings = await client.query<{ synonyms: SearchSynonym[] }>(
        'SELECT synonyms FROM catalog_search_settings WHERE organization_id=$1',
        [org]
      );
      synonyms = settings.rows[0]?.synonyms ?? [];
    }
    await client.query('COMMIT');
    if (before !== entries) updateKeywordPostings(before, entries, removed, added);
    const next: Snapshot = {
      entries,
      facets,
      synonyms,
      revision: `${current.revision}.${current.settings_revision}${current.pending ? '.pending' : ''}`,
      expires: current.pending ? Date.now() + 250 : (current.next_due ?? Infinity),
      refreshAfter: Infinity
    };
    // A reader seeing unprocessed changes must never advance the reusable revision.
    if (!current.pending && preparedCatalogs.get(key) === previous) {
      if (preparedCatalogs.size >= 20 && !previous)
        preparedCatalogs.delete(preparedCatalogs.keys().next().value!);
      preparedCatalogs.set(key, {
        revision: current.revision,
        settings: current.settings_revision,
        snapshot: next
      });
    }
    return next;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function warmPublicSearch(pool: Pool, org: string) {
  const data = await indexedSnapshot(pool, org);
  if (data) keywordPostings(data.entries);
}

function amount(value: string): number {
  const multiplier = /(?:k|hiljada)$/i.test(value) ? 1000 : 1;
  let numeric = value.replace(/(?:k|hiljada)$/i, '').replace(/\s/g, '');
  numeric = numeric.replace(/[.,](?=\d{3}(?:[.,]|$))/g, '').replace(',', '.');
  return Number(numeric) * multiplier * 100;
}
interface SearchConstraint {
  id: string;
  label: string;
  test: (row: SearchRow) => boolean;
  query: string;
}
interface Parsed {
  tests: Array<(row: SearchRow) => boolean>;
  terms: string[];
  labels: string[];
  model: string;
  conditions: SearchConstraint[];
}
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const rowTests = new WeakMap<SearchRow, Map<string, unknown>>();
function cachedRowTest<T>(row: SearchRow, key: string, read: () => T): T {
  let cached = rowTests.get(row);
  if (!cached) {
    cached = new Map();
    rowTests.set(row, cached);
  }
  if (cached.has(key)) return cached.get(key) as T;
  const result = read();
  cached.set(key, result);
  return result;
}
function numericAttribute(row: SearchRow, pattern: RegExp): number | undefined {
  return cachedRowTest(row, `number:${pattern.source}`, () => {
    for (const [key, value] of Object.entries(publicAttributes(row.attributes))) {
      if (!pattern.test(normalize(key))) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        const match = String(item ?? '')
          .replace(',', '.')
          .match(/^(\d+(?:\.\d+)?)\s*(?:mm)?$/i);
        if (match) return Number(match[1]);
      }
    }
    return undefined;
  });
}
function booleanAttribute(row: SearchRow, pattern: RegExp, expected: boolean) {
  return cachedRowTest(row, `boolean:${pattern.source}:${expected}`, () =>
    Object.entries(publicAttributes(row.attributes)).some(
      ([key, value]) =>
        pattern.test(normalize(key)) &&
        (Array.isArray(value) ? value : [value]).some((v) =>
          (expected ? /^(da|yes|true|1)$/i : /^(ne|no|false|0)$/i).test(String(v).trim())
        )
    )
  );
}
function colorMatch(row: SearchRow, color: string, part?: string) {
  const qualifier =
    part === 'narukvica'
      ? /narukvic|kais|strap|bracelet/
      : part === 'brojcanik'
        ? /brojcanik|dial/
        : part === 'kuciste'
          ? /kucist|case/
          : null;
  return cachedRowTest(row, `color:${color}:${part || ''}`, () =>
    Object.entries(publicAttributes(row.attributes)).some(
      ([key, value]) =>
        /boja|color|colour/.test(normalize(key)) &&
        (!qualifier || qualifier.test(normalize(key))) &&
        canonical(Array.isArray(value) ? value.join(' ') : value)
          .split(' ')
          .includes(color)
    )
  );
}
const parsedQueries = new WeakMap<Facet[], Map<string, Parsed>>();
const parserIndexes = new WeakMap<
  Facet[],
  { alternatives: RegExp; aliases: Array<{ alias: string; pattern: RegExp; matching: Facet[] }> }
>();
function parserIndex(facets: Facet[]) {
  let cached = parserIndexes.get(facets);
  if (cached) return cached;
  const byAlias = new Map<string, Facet[]>();
  for (const facet of facets)
    for (const alias of facet.aliases) {
      if (colors.has(alias)) continue;
      const matching = byAlias.get(alias) || [];
      matching.push(facet);
      byAlias.set(alias, matching);
    }
  const aliases = [...byAlias.keys()].sort((a, b) => b.length - a.length);
  const atom = `(?:${[...aliases, ...colors, 'muski', 'zenski', 'unisex'].map(escapePattern).join('|')})`;
  cached = {
    alternatives: new RegExp(
      `\\b(${atom}(?:\\s+ili\\s+${atom})+)(?:\\s+(narukvica|brojcanik|kuciste))?\\b`,
      'g'
    ),
    aliases: aliases.map((alias) => ({
      alias,
      pattern: new RegExp(
        `(?<![a-z0-9])(?:(bez|nije)\\s+)?${escapePattern(alias)}(?![a-z0-9])`,
        'g'
      ),
      matching: byAlias.get(alias)!
    }))
  };
  parserIndexes.set(facets, cached);
  return cached;
}
function parseQuery(query: string, facets: Facet[], custom: SearchSynonym[] = []): Parsed {
  let cached = parsedQueries.get(facets);
  if (!cached) {
    cached = new Map();
    parsedQueries.set(facets, cached);
  }
  const key = JSON.stringify([query, custom]);
  const known = cached.get(key);
  if (known) return known;
  const result = parseUncachedQuery(query, facets, custom);
  cached.set(key, result);
  while (cached.size > 256) cached.delete(cached.keys().next().value!);
  return result;
}
function parseUncachedQuery(query: string, facets: Facet[], custom: SearchSynonym[]): Parsed {
  const conditions: SearchConstraint[] = [];
  const colorPattern = [...colors].join('|');
  const whole = prepareQuery(query, custom)
    .replace(
      new RegExp(
        `\\b(brojcanik|narukvica|kuciste)\\s+((?:${colorPattern})(?:\\s+ili\\s+(?:${colorPattern}))+)\\b`,
        'g'
      ),
      (_match, part: string, choices: string) => `${choices} ${part}`
    )
    .replace(
      new RegExp(`\\b(brojcanik|narukvica|kuciste)\\s+(${colorPattern})\\b`, 'g'),
      (_match, part: string, color: string) => `${color} ${part}`
    );
  let text = whole;
  const add = (match: string, label: string, test: (row: SearchRow) => boolean) => {
    conditions.push({
      id: `condition-${conditions.length}`,
      label,
      test,
      query: whole.replace(match, ' ').replace(/\s+/g, ' ').trim()
    });
    return ' ';
  };
  const number = '(\\d+(?:[.,]\\d+)*(?:\\s*(?:k|hiljada))?)';
  // Read dimensions before money: "do 40 mm" is never a 40 RSD price.
  text = text.replace(
    /\b(?:(?:od|izmedju)\s+)?(\d+(?:[.,]\d+)?)\s*(?:mm\s*)?(?:[-–]|do|i)\s*(\d+(?:[.,]\d+)?)\s*mm\b/g,
    (match, a: string, b: string) => {
      const min = Number(a.replace(',', '.')),
        max = Number(b.replace(',', '.'));
      return add(match, `Prečnik: ${min}–${max} mm`, (row) => {
        const n = numericAttribute(row, /precnik|diameter/);
        return n !== undefined && n >= min && n <= max;
      });
    }
  );
  text = text.replace(
    /\b(?:(do|ispod|preko|od)\s+)?(\d+(?:[.,]\d+)?)\s*mm\b/g,
    (match, direction: string | undefined, raw: string) => {
      const n = Number(raw.replace(',', '.'));
      return add(match, `Prečnik: ${direction ? direction + ' ' : ''}${n} mm`, (row) => {
        const value = numericAttribute(row, /precnik|diameter/);
        return (
          value !== undefined &&
          (direction === 'do' || direction === 'ispod'
            ? value <= n
            : direction === 'od' || direction === 'preko'
              ? value >= n
              : value === n)
        );
      });
    }
  );
  text = text.replace(/\b(?:tanak|tanki)\b/g, (match) =>
    add(match, 'Debljina: do 10 mm', (row) => {
      const n = numericAttribute(row, /debljina|thickness/);
      return n !== undefined && n <= 10;
    })
  );
  text = text.replace(
    new RegExp(
      `\\b(?:od|izmedju)\\s+${number}\\s*(?:rsd|din(?:ara|ar|ari|arima)?)?\\s+(?:do|i|-)\\s+${number}\\s*(?:rsd|din(?:ara|ar|ari|arima)?)?\\b`,
      'g'
    ),
    (match, a: string, b: string) => {
      const min = amount(a),
        max = amount(b);
      return add(
        match,
        `Cena: ${min / 100}–${max / 100} RSD`,
        (row) => row.price >= min && row.price <= max
      );
    }
  );
  text = text.replace(
    new RegExp(`\\b(do|ispod|od|preko)\\s+${number}\\s*(?:rsd|din(?:ara|ar|ari|arima)?)?\\b`, 'g'),
    (match, direction: string, raw: string) => {
      const n = amount(raw),
        minimum = direction === 'od' || direction === 'preko';
      return add(match, `Cena ${minimum ? 'od' : 'do'} ${n / 100} RSD`, (row) =>
        minimum ? row.price >= n : row.price <= n
      );
    }
  );
  text = text.replace(/\b(?:na stanju|dostupni|dostupan|dostupna)\b/g, (match) =>
    add(match, 'Na stanju', (row) => row.in_stock)
  );
  text = text.replace(
    /\b(?:vodootpornost\s+)?(\d+)\s*(atm|bar|m)\b/g,
    (match, n: string, unit: string) => {
      const atm = unit === 'm' ? Number(n) / 10 : Number(n);
      return add(match, `Vodootpornost: ${atm} ATM (oznaka)`, (row) =>
        Object.entries(publicAttributes(row.attributes)).some(
          ([key, value]) =>
            /vodootpor|water/.test(normalize(key)) &&
            (Array.isArray(value) ? value : [value]).some((v) => {
              const m = String(v)
                .toLowerCase()
                .match(/(\d+(?:[.,]\d+)?)\s*(atm|bar|m)\b/);
              return m && Number(m[1]!.replace(',', '.')) / (m[2] === 'm' ? 10 : 1) === atm;
            })
        )
      );
    }
  );
  text = text.replace(/\b(bez|sa)\s+datum\b/g, (match, mode: string) =>
    add(match, mode === 'bez' ? 'Bez datuma' : 'Sa datumom', (row) =>
      booleanAttribute(row, /^datum$|^date$/, mode === 'sa')
    )
  );
  text = text.replace(/\b(?:rucno navijanje|mehanicki)\b/g, (match) =>
    add(
      match,
      match === 'mehanicki' ? 'Mehanički (ručni ili automatski)' : 'Ručno navijanje',
      (row) =>
        Object.entries(publicAttributes(row.attributes)).some(
          ([key, value]) =>
            /tip.*mehaniz|movement.*type/.test(normalize(key)) &&
            (/rucn|manual|hand|mehanick/.test(canonical(value)) ||
              (match === 'mehanicki' && /automat/.test(canonical(value))))
        )
    )
  );
  text = text.replace(/\b(?:nerdjajuci\s+)?celik\b/g, (match) =>
    add(match, 'Nerđajući čelik', (row) =>
      Object.entries(publicAttributes(row.attributes)).some(
        ([key, value]) =>
          /materijal|narukvic|kucist|material/.test(normalize(key)) &&
          !/boja|color/.test(normalize(key)) &&
          /celik|stainless|steel/.test(canonical(value))
      )
    )
  );
  text = text.replace(/\bmetal\b/g, (match) =>
    add(match, 'Metalna narukvica / kućište', (row) =>
      Object.entries(publicAttributes(row.attributes)).some(
        ([key, value]) =>
          /materijal|narukvic|kucist|material/.test(normalize(key)) &&
          !/boja|color/.test(normalize(key)) &&
          /metal|celik|titan|mesing|steel/.test(canonical(value))
      )
    )
  );
  text = text.replace(/\bdvobojni\b/g, (match) =>
    add(match, 'Dvobojni', (row) =>
      Object.entries(publicAttributes(row.attributes)).some(([key, value]) => {
        const text = canonical(value);
        return (
          /dvoboj|bicolor|two tone/.test(text) ||
          (/boja|color/.test(normalize(key)) &&
            /narukvic|kucist|strap|case/.test(normalize(key)) &&
            [...colors].filter((color) => text.split(' ').includes(color)).length >= 2)
        );
      })
    )
  );
  text = text.replace(/\bvodootpornost\b/g, (match) =>
    add(match, 'Vodootpornost navedena', (row) =>
      Object.entries(publicAttributes(row.attributes)).some(
        ([key, value]) =>
          /vodootpor|water/.test(normalize(key)) && Number.parseFloat(String(value)) > 0
      )
    )
  );
  // Group adjacent alternatives into one OR condition, rather than requiring both brands/colors.
  const index = parserIndex(facets);
  {
    text = text.replace(index.alternatives, (match, choices: string, part: string | undefined) => {
      const list = choices.split(/\s+ili\s+/);
      return add(
        match,
        (part
          ? `Boja ${part === 'narukvica' ? 'narukvice' : part === 'brojcanik' ? 'brojčanika' : 'kućišta'}: `
          : '') +
          list
            .map((alias) =>
              displayValue(
                facets.find((f) => f.aliases.includes(alias) && f.kind !== 'attributes')?.option
                  .label ?? alias
              )
            )
            .join(' ili '),
        (row) =>
          list.some((alias) =>
            colors.has(alias)
              ? colorMatch(row, alias, part)
              : ['muski', 'zenski', 'unisex'].includes(alias)
                ? canonical(row.gender) === alias || canonical(row.gender) === 'unisex'
                : facets.some((f) => f.aliases.includes(alias) && optionMatches(row, f))
          )
      );
    });
  }
  for (const gender of ['muski', 'zenski', 'unisex']) {
    text = text.replace(new RegExp(`\\b${gender}\\b`, 'g'), (match) =>
      add(
        match,
        gender === 'muski' ? 'Muški' : gender === 'zenski' ? 'Ženski' : 'Unisex',
        (row) =>
          canonical(row.gender) === gender ||
          (gender !== 'unisex' && canonical(row.gender) === 'unisex')
      )
    );
  }
  const colorWords = [...colors].join('|');
  // Accept both "crni brojčanik" and "brojčanik crni".
  text = text.replace(
    new RegExp(`\\b(brojcanik|narukvica|kuciste)\\s+(${colorWords})\\b`, 'g'),
    (_match, part: string, color: string) => `${color} ${part}`
  );
  text = text.replace(
    new RegExp(
      `\\b(?:(bez|nije)\\s+)?(${colorWords})(?:\\s+(?:boja\\s+)?(narukvica|brojcanik|kuciste))?\\b`,
      'g'
    ),
    (match, negative: string | undefined, color: string, part: string | undefined) =>
      add(
        match,
        `${negative ? 'Isključena boja' : 'Boja'}${part ? ` ${part === 'narukvica' ? 'narukvice' : part === 'brojcanik' ? 'brojčanika' : 'kućišta'}` : ''}: ${displayValue(color)}`,
        (row) => (negative ? !colorMatch(row, color, part) : colorMatch(row, color, part))
      )
  );
  for (const { alias, pattern, matching } of index.aliases) {
    if (!text.includes(alias)) continue;
    text = text.replace(pattern, (match, negative: string | undefined) => {
      const facet = matching[0];
      const label =
        facet && /^(da|ne|yes|no|true|false|0|1)$/i.test(facet.option.label)
          ? `${displayValue(facet.node.title)}: ${/^(da|yes|true|1)$/i.test(facet.option.label) ? 'Da' : 'Ne'}`
          : displayValue(facet!.option.label);
      return add(match, `${negative ? 'Bez: ' : ''}${label}`, (row) =>
        negative
          ? !matching.some((f) => optionMatches(row, f))
          : matching.some((f) => optionMatches(row, f))
      );
    });
  }
  let terms = normalize(text).split(/\s+/).filter(Boolean);
  for (const department of departments) {
    if (terms.includes(department)) {
      add(department, displayValue(department), (row) => row.department === department);
      terms = terms.filter((t) => t !== department);
    }
  }
  const stop = new Set([
    'trazim',
    'zelim',
    'treba',
    'mi',
    'molim',
    'neki',
    'neka',
    'neko',
    'satovi',
    'sa',
    's',
    'za',
    'na',
    'od',
    'i',
    'ili',
    'koji',
    'koja',
    'koje',
    'ima',
    'imaju',
    'looking',
    'for',
    'a',
    'the',
    'please',
    'find',
    'show',
    'me',
    'watch',
    'boja',
    'narukvica',
    'brojcanik',
    'kuciste',
    'vodootpornost',
    'staklo',
    'text',
    'model',
    'modeli',
    'want',
    'need',
    'zaista'
  ]);
  terms = terms.filter((t) => !stop.has(t));
  // Compact split model codes before matching, without changing ordinary numeric price/dimension conditions.
  if (terms.some((t) => /\d/.test(t)) && terms.every((t) => /^[a-z0-9]+$/.test(t))) {
    const joined = terms.join('');
    if (/^(?:dk|ra|cr|sr|lr|ag|r|ae|a|f|w|mtp|lq|ga|gma|ecb)\d/i.test(joined)) terms = [joined];
  }
  return {
    tests: conditions.map((c) => c.test),
    terms,
    labels: conditions.map((c) => c.label),
    conditions,
    model: terms.some((t) => /[a-z]/.test(t) && /\d/.test(t)) ? terms.join('') : ''
  };
}
function keywordScore(entry: Entry, term: string, code: string): number {
  return entry.codes.some((value) => value.includes(code))
    ? 1200
    : entry.name.includes(term)
      ? 1000
      : entry.brand.includes(term)
        ? 800
        : entry.category.includes(term)
          ? 700
          : entry.specs.includes(term) || entry.features.includes(term)
            ? 400
            : entry.description.includes(term)
              ? 100
              : 0;
}
interface RankedEntry {
  entry: Entry;
  score: number;
}
// Token postings support two-letter prefixes and longer substring queries. Entries
// shared between incremental snapshots retain their already prepared grams.
const gramsForEntry = new WeakMap<Entry, Set<string>>();
const postingsForScope = new WeakMap<Entry[], Map<string, Entry[]>>();
function entryGrams(entry: Entry) {
  let grams = gramsForEntry.get(entry);
  if (!grams) {
    grams = new Set();
    for (const word of [
      ...entry.codes,
      entry.name,
      entry.brand,
      entry.category,
      entry.specs,
      entry.features,
      entry.description
    ]
      .join(' ')
      .split(/\s+/)) {
      for (let i = 0; i + 1 < word.length; i++) {
        grams.add(word.slice(i, i + 2));
        if (i + 2 < word.length) grams.add(word.slice(i, i + 3));
      }
    }
    gramsForEntry.set(entry, grams);
  }
  return grams;
}
function keywordPostings(entries: Entry[]) {
  const existing = postingsForScope.get(entries);
  if (existing) return existing;
  const postings = new Map<string, Entry[]>();
  for (const entry of entries) {
    for (const gram of entryGrams(entry)) {
      const bucket = postings.get(gram);
      if (bucket) bucket.push(entry);
      else postings.set(gram, [entry]);
    }
  }
  postingsForScope.set(entries, postings);
  return postings;
}

// Share unchanged posting lists with readers using the previous revision.
function updateKeywordPostings(
  before: Entry[],
  entries: Entry[],
  removed: Entry[],
  added: Entry[]
) {
  const previous = postingsForScope.get(before);
  if (!previous || added.length + removed.length > entries.length / 4) return;
  const removedSet = new Set(removed);
  const changes = new Map<string, Entry[]>();
  for (const entry of removed)
    for (const gram of entryGrams(entry)) if (!changes.has(gram)) changes.set(gram, []);
  for (const entry of added)
    for (const gram of entryGrams(entry)) {
      const bucket = changes.get(gram);
      if (bucket) bucket.push(entry);
      else changes.set(gram, [entry]);
    }
  const next = new Map(previous);
  for (const [gram, additions] of changes) {
    const bucket = (previous.get(gram) || [])
      .filter((entry) => !removedSet.has(entry))
      .concat(additions);
    if (bucket.length) next.set(gram, bucket);
    else next.delete(gram);
  }
  postingsForScope.set(entries, next);
}

const keywordMatches = new WeakMap<Entry[], Map<string, RankedEntry[]>>();
function matchKeyword(entries: Entry[], term: string, code: string): RankedEntry[] {
  let cache = keywordMatches.get(entries);
  if (!cache) {
    cache = new Map();
    keywordMatches.set(entries, cache);
  }
  const known = cache.get(term);
  if (known) return known;
  const rows: RankedEntry[] = [];
  let candidates = entries;
  if (term.length >= 2 && entries.length >= 32) {
    const postings = keywordPostings(entries);
    const size = Math.min(3, term.length);
    for (let i = 0; i <= term.length - size; i++) {
      const bucket = postings.get(term.slice(i, i + size)) || [];
      if (bucket.length < candidates.length) candidates = bucket;
    }
  }
  for (const entry of candidates) {
    const score = keywordScore(entry, term, code);
    if (score) rows.push({ entry, score });
  }
  cache.set(term, rows);
  while (cache.size > 16) cache.delete(cache.keys().next().value!);
  return rows;
}
const rankedQueries = new WeakMap<Entry[], Map<Parsed, { query: string; rows: RankedEntry[] }>>();
const productNames = new Intl.Collator('sr-Latn', { numeric: true });
function rankEntries(entries: Entry[], parsed: Parsed, query: string): readonly RankedEntry[] {
  let cached = rankedQueries.get(entries);
  if (!cached) {
    cached = new Map();
    rankedQueries.set(entries, cached);
  }
  const known = cached.get(parsed);
  if (known?.query === query) return known.rows;
  const rows: RankedEntry[] = [];
  const whole = compact(query);
  const terms = parsed.terms
    .map((text) => ({ text, code: compact(text) }))
    .sort((a, b) => b.text.length - a.text.length);
  const [first, ...remaining] = terms;
  const add = (entry: Entry, score: number) => {
    if (!parsed.tests.every((test) => test(entry.row))) return;
    for (const { text, code } of remaining) {
      const part = keywordScore(entry, text, code);
      if (!part) return;
      score += part;
    }
    if (entry.codes.includes(whole)) score += 5000;
    else if (whole && entry.codes.some((code) => code.startsWith(whole))) score += 4000;
    rows.push({ entry, score: score + parsed.tests.length * 500 });
  };
  // Scan only for the most specific word first. A cold search no longer builds
  // a trigram index for every description just to look up one model or word.
  if (first) {
    for (const { entry, score } of matchKeyword(entries, first.text, first.code)) add(entry, score);
  } else {
    for (const entry of entries) add(entry, 0);
  }
  cached.set(parsed, { query, rows });
  while (cached.size > 64) cached.delete(cached.keys().next().value!);
  return rows;
}
function facetHref(facet: Facet): string {
  const params = new URLSearchParams({ [`cf_${facet.node.id}`]: facet.option.id });
  return `${routes[facet.department] ?? '/catalog'}?${params.toString()}`;
}
function aliasScore(alias: string, query: string): number {
  if (!query) return 1;
  if (alias === query) return 100;
  if (alias.startsWith(query)) return 80;
  if (alias.includes(query)) return 70;
  if (` ${query} `.includes(` ${alias} `)) return 60;
  return 0;
}
function suggestions(facets: Facet[], entries: Entry[], query: string) {
  const groups: Record<'brands' | 'collections' | 'attributes', Suggestion[]> = {
    brands: [],
    collections: [],
    attributes: []
  };
  const scored = facets
    .map((facet) => ({
      facet,
      score: Math.max(0, ...facet.aliases.map((alias) => aliasScore(alias, query)))
    }))
    .filter((item) => item.score && (query || item.facet.kind !== 'attributes'))
    .map((item) => ({
      ...item,
      count: entries.reduce(
        (count, entry) => count + Number(optionMatches(entry.row, item.facet)),
        0
      )
    }))
    .filter((item) => item.count)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.count - a.count ||
        a.facet.option.label.localeCompare(b.facet.option.label)
    );
  for (const { facet, count } of scored) {
    const group = groups[facet.kind];
    const limit = facet.kind === 'attributes' ? 4 : 3;
    if (group.length >= limit) continue;
    const label = /^(da|yes|true|1)$/i.test(facet.option.label)
      ? facet.node.title
      : facet.option.label;
    if (group.some((item) => item.label === label && item.detail === facet.department)) continue;
    group.push({
      id: `${facet.department}:${facet.node.id}:${facet.option.id}`,
      label,
      detail:
        facet.kind === 'attributes'
          ? `${facet.node.title} · ${facet.department}`
          : facet.department,
      href: facetHref(facet),
      count
    });
  }
  return groups;
}
function distance(a: string, b: string, maximum: number): number {
  if (Math.abs(a.length - b.length) > maximum) return maximum + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  let beforePrevious: number[] = [];
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) {
      let value = Math.min(
        next[j]! + 1,
        previous[j + 1]! + 1,
        previous[j]! + Number(a[i] !== b[j])
      );
      if (i > 0 && j > 0 && a[i] === b[j - 1] && a[i - 1] === b[j])
        value = Math.min(value, beforePrevious[j - 1]! + 1);
      next.push(value);
    }
    beforePrevious = previous;
    previous = next;
  }
  return previous[b.length]!;
}
interface WordFix {
  query: string;
  label: string;
  safe: boolean;
  cost: number;
  token: string;
}
const vocabularies = new WeakMap<Entry[], { facets: Facet[]; words: Map<string, string> }>();
function vocabularyFor(entries: Entry[], facets: Facet[]) {
  const known = vocabularies.get(entries);
  if (known?.facets === facets) return known.words;
  const vocabulary = new Map<string, string>();
  const add = (alias: string, target: string) => {
    if (alias.length >= 3 && !/\d/.test(alias)) vocabulary.set(alias, target);
  };
  for (const [alias, target] of Object.entries(synonyms))
    if (!target.includes(' ')) add(alias, target);
  for (const facet of facets)
    for (const alias of facet.aliases) for (const word of alias.split(' ')) add(word, word);
  for (const entry of entries)
    for (const word of `${entry.brand} ${entry.category} ${entry.specs} ${entry.features}`.split(
      ' '
    ))
      if (word.length <= 30) add(word, word);
  vocabularies.set(entries, { facets, words: vocabulary });
  return vocabulary;
}
function wordCorrections(
  query: string,
  entries: Entry[],
  facets: Facet[],
  custom: SearchSynonym[]
): WordFix[] {
  const text = prepareQuery(query, custom);
  const unresolved = new Set(parseQuery(text, facets).terms);
  const tokens = text.match(/[a-z0-9]+/g) || [];
  // Model-only queries have no words to correct. Avoid building the vocabulary.
  if (!tokens.some((token) => unresolved.has(token) && !/\d/.test(token) && token.length >= 4))
    return [];
  const vocabulary = vocabularyFor(entries, facets);
  const fixes: WordFix[] = [];
  for (const token of [...new Set(tokens)]) {
    // Model numbers and short brand abbreviations require explicit user confirmation.
    if (
      !unresolved.has(token) ||
      /\d/.test(token) ||
      token.length < 4 ||
      vocabulary.has(token) ||
      [
        'trazim',
        'zelim',
        'treba',
        'please',
        'looking',
        'izmedju',
        'hiljada',
        'stanju',
        'navijanje'
      ].includes(token)
    )
      continue;
    const swapped = token.replace(/[yz]/g, (c) => (c === 'y' ? 'z' : 'y'));
    const maximum = token.length >= 7 ? 3 : token.length >= 5 ? 2 : 1;
    const matches = new Map<string, number>();
    for (const [alias, target] of vocabulary) {
      const cost = alias === swapped ? 1 : distance(token, alias, maximum);
      if (cost <= maximum) matches.set(target, Math.min(matches.get(target) ?? Infinity, cost));
    }
    // Missing space: only join two known words, never invent a product code.
    for (let i = 3; i <= token.length - 3; i++)
      if (vocabulary.has(token.slice(0, i)) && vocabulary.has(token.slice(i)))
        matches.set(`${vocabulary.get(token.slice(0, i))} ${vocabulary.get(token.slice(i))}`, 1);
    const best = [...matches]
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0], 'sr'))
      .slice(0, 3);
    for (const [candidate, cost] of best) {
      const safe =
        (cost <= 2 || (cost === 3 && candidate.slice(0, 2) === token.slice(0, 2))) &&
        (best.length === 1 || best[1]![1] > cost);
      fixes.push({
        query: text.replace(new RegExp(`\\b${escapePattern(token)}\\b`, 'g'), candidate),
        label: candidate,
        safe,
        cost,
        token
      });
    }
  }
  return fixes.sort((a, b) => a.cost - b.cost);
}
function modelCorrections(
  query: string,
  parsed: Parsed,
  entries: Entry[]
): Array<{ label: string; query: string }> {
  if (!parsed.model && !parsed.terms.some((t) => /\d/.test(t))) return [];
  const needle = compact(parsed.model || parsed.terms.join(' '));
  const maximum = needle.length >= 8 ? 2 : 1;
  const matches = new Map<string, number>();
  for (const { row } of entries) {
    for (const label of [row.sku, row.mpn, row.variant_name, row.name]) {
      if (!label || matches.has(label)) continue;
      const cost = distance(needle, compact(label), maximum);
      if (cost > 0 && cost <= maximum) matches.set(label, cost);
    }
  }
  return [...matches]
    .sort((a, b) => a[1] - b[1] || productNames.compare(a[0], b[0]))
    .slice(0, 3)
    .map(([label]) => ({
      label,
      query: searchIdentifier(query)
        ? label
        : query.replace(new RegExp(parsed.terms.map(escapePattern).join('[\\s_-]*'), 'i'), label)
    }));
}
// Canonical tokens are for matching only. Customer-facing suggestions use Serbian agreement.
const colorForms: Record<string, [string, string, string, string]> = {
  bela: ['beli', 'bele', 'belim', 'belom'],
  crna: ['crni', 'crne', 'crnim', 'crnom'],
  plava: ['plavi', 'plave', 'plavim', 'plavom'],
  zelena: ['zeleni', 'zelene', 'zelenim', 'zelenom'],
  crvena: ['crveni', 'crvene', 'crvenim', 'crvenom'],
  srebrna: ['srebrni', 'srebrne', 'srebrnim', 'srebrnom'],
  zlatna: ['zlatni', 'zlatne', 'zlatnim', 'zlatnom'],
  siva: ['sivi', 'sive', 'sivim', 'sivom'],
  ljubicasta: ['ljubičasti', 'ljubičaste', 'ljubičastim', 'ljubičastom'],
  narandzasta: ['narandžasti', 'narandžaste', 'narandžastim', 'narandžastom'],
  zuta: ['žuti', 'žute', 'žutim', 'žutom'],
  braon: ['braon', 'braon', 'braon', 'braon'],
  bez: ['bež', 'bež', 'bež', 'bež'],
  krem: ['krem', 'krem', 'krem', 'krem'],
  bordo: ['bordo', 'bordo', 'bordo', 'bordo'],
  roze: ['roze', 'roze', 'roze', 'roze']
};
const adjectiveForms: Record<string, [string, string]> = {
  muski: ['muški', 'muške'],
  zenski: ['ženski', 'ženske'],
  unisex: ['unisex', 'unisex'],
  automatski: ['automatski', 'automatske'],
  kvarc: ['kvarcni', 'kvarcne'],
  okrugao: ['okrugli', 'okrugle'],
  pravougaoni: ['pravougaoni', 'pravougaone'],
  kvadratni: ['kvadratni', 'kvadratne'],
  elegantni: ['elegantni', 'elegantne'],
  sportski: ['sportski', 'sportske'],
  svakodnevni: ['svakodnevni', 'svakodnevne'],
  analogni: ['analogni', 'analogne'],
  digitalni: ['digitalni', 'digitalne'],
  dvobojni: ['dvobojni', 'dvobojne']
};
const displayWords: Record<string, string> = {
  naocare: 'naočare',
  kuciste: 'kućište',
  brojcanik: 'brojčanik',
  datum: 'datum',
  rucno: 'ručno',
  mehanicki: 'mehanički',
  nerdjajuci: 'nerđajući',
  celik: 'čelik',
  koza: 'koža',
  ljubicasta: 'ljubičasta',
  narandzasta: 'narandžasta',
  zuta: 'žuta',
  muski: 'muški',
  zenski: 'ženski',
  bez: 'bez'
};
function displayValue(value: string): string {
  return value.replace(/[A-Za-z]+/g, (word) => {
    const replacement = displayWords[word.toLowerCase()];
    return replacement
      ? word[0] === word[0]?.toUpperCase()
        ? replacement[0]!.toUpperCase() + replacement.slice(1)
        : replacement
      : word;
  });
}
function colorPhrase(color: string, part: string): string {
  const forms = colorForms[color];
  if (!forms) return displayValue(color);
  return part === 'narukvica'
    ? `sa ${forms[3]} narukvicom`
    : part === 'brojcanik'
      ? `sa ${forms[2]} brojčanikom`
      : `sa ${forms[2]} kućištem`;
}
const displayQueries = new WeakMap<Facet[], Map<string, string>>();
function displaySearchQuery(query: string, facets: Facet[], departmentHint?: string): string {
  let cached = displayQueries.get(facets);
  if (!cached) {
    cached = new Map();
    displayQueries.set(facets, cached);
  }
  const key = JSON.stringify([query, departmentHint]);
  const known = cached.get(key);
  if (known !== undefined) return known;
  const result = formatSearchQuery(query, facets, departmentHint);
  cached.set(key, result);
  while (cached.size > 256) cached.delete(cached.keys().next().value!);
  return result;
}
function formatSearchQuery(query: string, facets: Facet[], departmentHint?: string): string {
  let text = prepareQuery(query);
  const parts: string[] = [];
  // Keep negation and alternatives as explicit conditions rather than rewriting their meaning.
  if (/\b(?:bez|nije|ili)\b/.test(text)) {
    const parsed = parseQuery(text, facets);
    return [...parsed.labels, ...parsed.terms.map(displayValue)].join(' · ');
  }
  text = text.replace(
    new RegExp(`\\b(?:sa\\s+)?(${[...colors].join('|')})\\s+(narukvica|brojcanik|kuciste)\\b`, 'g'),
    (_match, color: string, part: string) => {
      parts.push(colorPhrase(color, part));
      return ' ';
    }
  );
  text = text.replace(/\b(?:sa\s+)?datum\b/g, () => {
    parts.push('sa datumom');
    return ' ';
  });
  const tokens = text.split(/\s+/).filter(Boolean);
  const department =
    tokens.find((token) => (departments as readonly string[]).includes(token)) || departmentHint;
  if (department) {
    const feminine = department === 'naocare' || department === 'baterije';
    const adjectives: string[] = [];
    const remaining = tokens.filter((token) => {
      const forms = colorForms[token] || adjectiveForms[token];
      if (forms) {
        adjectives.push(forms[feminine ? 1 : 0]);
        return false;
      }
      return token !== department;
    });
    const remainder = parseQuery(remaining.join(' '), facets);
    const details = [...remainder.labels, ...remainder.terms.map(displayValue)];
    text = [[...adjectives, displayValue(department), ...parts].join(' '), ...details].join(' · ');
  } else {
    const parsed = parseQuery(text, facets);
    text = [...parsed.labels, ...parsed.terms.map(displayValue), ...parts].join(' · ');
  }
  // Preserve the configured spelling of brands and collections, including model names.
  for (const facet of facets.filter((f) => f.kind !== 'attributes'))
    for (const alias of facet.aliases) {
      if (alias)
        text = text.replace(
          new RegExp(`(?<![a-z0-9])${escapePattern(alias)}(?![a-z0-9])`, 'gi'),
          () => facet.option.label
        );
    }
  return text.replace(/\s+/g, ' ').trim();
}
type FacetsBySource = Map<string, Map<string, Facet[]>>;
const completionFacets = new WeakMap<
  Facet[],
  {
    departments: Map<string, FacetsBySource>;
    matches: WeakMap<SearchRow, Set<Facet>>;
  }
>();

function facetIndex(facets: Facet[]) {
  let index = completionFacets.get(facets);
  if (!index) {
    const departments = new Map<string, FacetsBySource>();
    for (const facet of facets) {
      let sources = departments.get(facet.department);
      if (!sources) {
        sources = new Map();
        departments.set(facet.department, sources);
      }
      for (const condition of facet.option.conditions) {
        let byValue = sources.get(condition.source);
        if (!byValue) {
          byValue = new Map();
          sources.set(condition.source, byValue);
        }
        for (const value of condition.values) {
          let options = byValue.get(value);
          if (!options) {
            options = [];
            byValue.set(value, options);
          }
          options.push(facet);
        }
      }
    }
    index = { departments, matches: new WeakMap() };
    completionFacets.set(facets, index);
  }
  return index;
}
function rowFacets(index: ReturnType<typeof facetIndex>, row: SearchRow) {
  let options = index.matches.get(row);
  if (!options) {
    options = new Set();
    const sources = index.departments.get(row.department);
    if (sources)
      for (const [source, byValue] of sources) {
        for (const value of values(row, source)) {
          const matched = byValue.get(value);
          if (matched) for (const facet of matched) options.add(facet);
        }
      }
    index.matches.set(row, options);
  }
  return options;
}
function countCompletionFacets(facets: Facet[], matching: readonly RankedEntry[]) {
  const counts = new Map<Facet, number>();
  const index = facetIndex(facets);
  for (const {
    entry: { row }
  } of matching) {
    for (const facet of rowFacets(index, row)) counts.set(facet, (counts.get(facet) ?? 0) + 1);
  }
  return counts;
}

// Offer a phrase only when it can be searched in the current catalog scope.
const storefrontPhrases = [
  'Muški satovi', 'Ženski satovi', 'Automatski satovi', 'Satovi sa datumom', 'Satovi do 10000 RSD',
  'Muški automatski satovi', 'Muški satovi do 10000 RSD', 'Ženski automatski satovi', 'Ženski satovi do 10000 RSD',
  'Naočare', 'Naočare na stanju', 'Baterije CR2032', 'Baterije na stanju', 'Daljinski na stanju',
  "Men's watches", "Women's watches", 'Automatic watches', 'Watches under 10000 RSD',
  "Men's automatic watches", "Women's automatic watches", 'Sunglasses', 'Batteries CR2032', 'Remotes in stock'
];

function suggestedSearches(raw: string, entries: Entry[], ranked: readonly RankedEntry[], facets: Facet[], synonyms: SearchSynonym[]) {
  const prefix = normalize(raw);
  const result: string[] = [];
  const seen = new Set([prefix]);
  if (prefix.length < 2) return result;

  function offer(label: string | null | undefined, example?: Entry) {
    if (!label || label.length > 120 || result.length >= 3) return;
    const key = normalize(label);
    if (seen.has(key) || !(' ' + key).includes(' ' + prefix)) return;
    const parsed = parseQuery(label, facets, synonyms);
    const code = searchIdentifier(label);
    const terms = parsed.terms.map(term => ({ term, compact: compact(term) }));
    const matches = (entry: Entry) => {
      if (code && !parsed.conditions.length) return entry.codes.some(value => value.includes(code));
      return parsed.tests.every(test => test(entry.row)) &&
        terms.every(({ term, compact }) => keywordScore(entry, term, compact) > 0);
    };
    if (example ? matches(example) : entries.some(matches)) {
      result.push(label);
      seen.add(key);
    }
  }

  // Prefer phrases starting with the input, then phrases matching a later word.
  for (const phrase of storefrontPhrases) if (normalize(phrase).startsWith(prefix)) offer(phrase);
  for (const phrase of storefrontPhrases) if (!normalize(phrase).startsWith(prefix)) offer(phrase);
  for (const { entry } of ranked.slice(0, 16)) {
    const { brand, name, sku, variant_name } = entry.row;
    offer(brand, entry);
    offer(name, entry);
    if (brand && !entry.name.startsWith(entry.brand)) offer(brand + ' ' + name, entry);
    offer(variant_name, entry);
    offer(sku, entry);
    if (result.length >= 3) break;
  }
  return result;
}

function completionQueries(
  query: string,
  entries: Entry[],
  facets: Facet[],
  custom: SearchSynonym[]
) {
  const base = prepareQuery(query, custom),
    result: Array<{ label: string; query: string; count: number }> = [];
  if (!base || /\b(?:bez|nije)\b/.test(base)) return result;
  const baseParsed = parseQuery(base, facets, custom);
  const matching = uniqueProducts(rankEntries(entries, baseParsed, base));
  if (!matching.length) return result;
  const counts = countCompletionFacets(facets, matching);
  const candidates = facets
    .filter((facet) => counts.has(facet))
    .sort((a, b) => counts.get(b)! - counts.get(a)!)
    .slice(0, 12);
  const canonicalBase = ` ${canonical(base)} `;
  for (const facet of candidates) {
    const value = /^(da|yes|true|1)$/i.test(facet.option.label)
      ? facet.node.title
      : facet.option.label;
    if (facet.aliases.some((a) => canonicalBase.includes(` ${a} `))) continue;
    const token = canonical(value);
    const source = normalize(
      facet.option.conditions.map((condition) => condition.source).join(' ')
    );
    const part = colors.has(token)
      ? /narukvic/.test(source)
        ? 'narukvica'
        : /brojcanik/.test(source)
          ? 'brojcanik'
          : /kucist/.test(source)
            ? 'kuciste'
            : undefined
      : undefined;
    const addition = part ? `${token} ${part}` : value;
    const next = `${base} ${addition}`.slice(0, 120),
      parsed = parseQuery(next, facets, custom);
    const count = uniqueProducts(rankEntries(entries, parsed, next)).length;
    let label = displaySearchQuery(next, facets, facet.department);
    if (token === 'dan u nedelji')
      label = `${displaySearchQuery(base, facets, facet.department)} sa prikazom dana u nedelji`;
    else if (token === 'datum')
      label = `${displaySearchQuery(base, facets, facet.department)} sa datumom`;
    else if (!part && !colorForms[token] && !adjectiveForms[token])
      label = `${displaySearchQuery(base, facets, facet.department)} · ${displayValue(facet.node.title)}: ${/^(da|yes|true|1)$/i.test(facet.option.label) ? 'Da' : displayValue(value)}`;
    if (count && !result.some((r) => canonical(r.query) === canonical(next) || r.label === label))
      result.push({ label, query: next, count });
    if (result.length >= 5) break;
  }
  return result
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'sr'))
    .slice(0, 5);
}

function cursorOffset(cursor: string | undefined, key: string): number {
  if (!cursor) return 0;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      key?: string;
      offset?: number;
    };
    if (
      decoded.key !== key ||
      !Number.isSafeInteger(decoded.offset) ||
      decoded.offset! < 0 ||
      decoded.offset! > 1_000_000
    )
      throw new Error('cursor');
    return decoded.offset!;
  } catch {
    throw new ValidationFailedError('Neispravan kursor pretrage.');
  }
}
// Resolve model fragments against database indexes without preparing the full catalog.
async function indexedModelSuggestions(
  pool: Pool,
  organizationId: string,
  input: SearchQuery,
  staff?: { contributorId?: string | undefined }
): Promise<CatalogSearchResponse | null> {
  const query = input.q.trim();
  if (
    input.mode !== 'suggestions' ||
    input.sort !== 'relevance' ||
    !/^[a-z0-9][a-z0-9._/-]*$/i.test(query) ||
    !/[a-z]/i.test(query) ||
    !/\d/.test(query)
  )
    return null;
  const code = compact(query);
  if (code.length < 3) return null;
  // The public branches still use their partial trigram indexes. The staff
  // branch only checks hidden watches visible to this staff member.
  const hiddenWatch = `d.slug='satovi' AND NOT (p.active AND p.published)
    AND ($5::uuid IS NULL OR p.created_by_user_id=$5)`;
  const hiddenCandidates = staff
    ? `
      UNION ALL
      SELECT p.id, v.id AS variant_id, greatest(
        CASE WHEN codes.name=$2 THEN 5 WHEN codes.name LIKE $2 || '%' THEN 3 WHEN codes.name LIKE '%' || $2 || '%' THEN 1 ELSE 0 END,
        CASE WHEN codes.sku=$2 THEN 6 WHEN codes.sku LIKE $2 || '%' THEN 4 WHEN codes.sku LIKE '%' || $2 || '%' THEN 2 ELSE 0 END,
        CASE WHEN codes.mpn=$2 THEN 6 WHEN codes.mpn LIKE $2 || '%' THEN 4 WHEN codes.mpn LIKE '%' || $2 || '%' THEN 2 ELSE 0 END
      ) AS priority
      FROM products p
      JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id AND d.deleted_at IS NULL
      JOIN product_variants v ON v.product_id=p.id AND v.organization_id=p.organization_id AND v.deleted_at IS NULL
      CROSS JOIN LATERAL (SELECT
        regexp_replace(lower(p.name), '[^a-z0-9]', '', 'g') AS name,
        regexp_replace(lower(v.sku), '[^a-z0-9]', '', 'g') AS sku,
        regexp_replace(lower(v.mpn), '[^a-z0-9]', '', 'g') AS mpn
      ) codes
      WHERE p.organization_id=$1 AND p.deleted_at IS NULL AND ${hiddenWatch}
        AND ($4::text IS NULL OR $4='satovi')
        AND (codes.name LIKE '%' || $2 || '%' OR codes.sku LIKE '%' || $2 || '%' OR codes.mpn LIKE '%' || $2 || '%')
  `
    : '';
  const matches = await pool.query<{ id: string; variant_id: string; department: string; priority: number }>(
    `
    WITH candidates AS (
      SELECT product_id AS id, id AS variant_id, CASE WHEN regexp_replace(lower(sku), '[^a-z0-9]', '', 'g') = $2 THEN 6
        WHEN regexp_replace(lower(sku), '[^a-z0-9]', '', 'g') LIKE $2 || '%' THEN 4 ELSE 2 END AS priority
      FROM product_variants WHERE organization_id = $1 AND deleted_at IS NULL AND active AND published
        AND regexp_replace(lower(sku), '[^a-z0-9]', '', 'g') LIKE '%' || $2 || '%'
      UNION ALL
      SELECT product_id AS id, id AS variant_id, CASE WHEN regexp_replace(lower(mpn), '[^a-z0-9]', '', 'g') = $2 THEN 6
        WHEN regexp_replace(lower(mpn), '[^a-z0-9]', '', 'g') LIKE $2 || '%' THEN 4 ELSE 2 END AS priority
      FROM product_variants WHERE organization_id = $1 AND deleted_at IS NULL AND active AND published
        AND regexp_replace(lower(mpn), '[^a-z0-9]', '', 'g') LIKE '%' || $2 || '%'
      UNION ALL
      SELECT p.id, v.id AS variant_id, CASE WHEN regexp_replace(lower(p.name), '[^a-z0-9]', '', 'g') = $2 THEN 5
        WHEN regexp_replace(lower(p.name), '[^a-z0-9]', '', 'g') LIKE $2 || '%' THEN 3 ELSE 1 END AS priority
      FROM products p JOIN LATERAL (
        SELECT pv.id FROM product_variants pv WHERE pv.product_id=p.id AND pv.organization_id=p.organization_id
          AND pv.deleted_at IS NULL AND pv.active AND pv.published ORDER BY pv.current_price_amount DESC,pv.id LIMIT 1
      ) v ON true WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND p.active AND p.published
        AND regexp_replace(lower(p.name), '[^a-z0-9]', '', 'g') LIKE '%' || $2 || '%'
      ${hiddenCandidates}
    )
    SELECT p.id, d.slug AS department, max(candidate.priority) AS priority,
      (array_agg(candidate.variant_id ORDER BY candidate.priority DESC, candidate.variant_id))[1] AS variant_id
    FROM candidates candidate
    JOIN products p ON p.id = candidate.id AND p.organization_id = $1
    JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id AND d.deleted_at IS NULL
    WHERE p.deleted_at IS NULL
      AND d.slug = ANY($3::text[]) AND ($4::text IS NULL OR d.slug = $4)
      AND ((p.active AND p.published AND EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id
        AND v.organization_id = p.organization_id AND v.deleted_at IS NULL AND v.active AND v.published))
        ${staff ? `OR (${hiddenWatch})` : ''})
    GROUP BY p.id, d.slug ORDER BY priority DESC, p.name, p.id`,
    [
      organizationId,
      code,
      departments,
      input.department ?? null,
      ...(staff ? [staff.contributorId ?? null] : [])
    ]
  );
  // Unknown codes still receive the existing spelling corrections and fallback search.
  if (!matches.rows.length) return null;
  const selected = matches.rows.slice(0, 6);
  const ids = selected.map((row) => row.id);
  const { items } = await new CatalogRepository(pool).listPublicProducts(
    { organizationId },
    { productIds: ids, variantIds: selected.map((row) => row.variant_id), limit: ids.length,
      hiddenWatches: staff, thumbnailOnly: input.compact === 'yes' }
  );
  if (!items.length) return null;
  const priority = new Map(selected.map((row) => [row.id, row.priority]));
  items.sort(
    (a, b) =>
      (priority.get(b.productId) || 0) - (priority.get(a.productId) || 0) ||
      Number(b.availability.inStock) - Number(a.availability.inStock) ||
      productNames.compare(a.name, b.name) ||
      a.productId.localeCompare(b.productId)
  );
  return {
    query: input.q,
    normalizedQuery: normalize(query),
    querySuggestions: [...new Set(items.map(item => item.name))].filter(name =>
      name.length <= 120 && compact(name) !== code && compact(name).includes(code)).slice(0, 3),
    recognized: [],
    conditions: [],
    appliedCorrection: null,
    completions: [],
    similar: [],
    intent: 'products',
    groups: { brands: [], collections: [], attributes: [] },
    items,
    total: matches.rows.length,
    departments: departments.map((id) => ({
      id,
      count: matches.rows.filter((item) => item.department === id).length
    })),
    corrections: [],
    recommendations: [],
    message: null,
    nextCursor: null
  };
}

export async function searchPublicCatalog(
  pool: Pool,
  organizationId: string,
  input: SearchQuery,
  staff?: { contributorId?: string | undefined },
  timings?: string[]
): Promise<CatalogSearchResponse> {
  let started = performance.now();
  let data =
    (await modelSnapshot(pool, organizationId, input, staff)) ??
    (await indexedSnapshot(pool, organizationId, staff));
  if (!data) {
    // Keep serving the catalog throughout the one-time background backfill.
    if (
      !input.facets &&
      input.min === undefined &&
      input.max === undefined &&
      input.stock !== 'yes' &&
      input.mode === 'suggestions'
    ) {
      const exact = await indexedModelSuggestions(pool, organizationId, input, staff);
      if (exact) return exact;
    }
    data = await snapshot(pool, organizationId, staff, timings);
  }
  timings?.push(`snapshot;dur=${(performance.now() - started).toFixed(1)}`);
  started = performance.now();
  let cached = searchResults.get(data);
  if (!cached) {
    cached = new Map();
    searchResults.set(data, cached);
  }
  const { seed: _seed, ...searchInput } = input;
  const key = JSON.stringify(searchInput);
  const known = cached.get(key);
  if (known && known.expires > Date.now()) {
    const result = await known.promise;
    timings?.push(`match;dur=${(performance.now() - started).toFixed(1)}`);
    return result;
  }
  const entry = {
    expires: Math.min(data.expires, Date.now() + 4000),
    promise: searchSnapshot(pool, organizationId, input, data, staff)
  };
  cached.set(key, entry);
  while (cached.size > 64) cached.delete(cached.keys().next().value!);
  try {
    const result = await entry.promise;
    const cards = [
      ...result.items,
      ...result.similar.map((item) => item.product),
      ...result.recommendations
    ];
    for (const card of cards)
      for (const time of [card.saleValidUntil, card.nextSaleStartsAt]) {
        const expiry = Date.parse(time ?? '');
        if (Number.isFinite(expiry)) entry.expires = Math.min(entry.expires, expiry);
      }
    result.cacheUntil = Math.min(entry.expires, Date.now() + 4000);
    timings?.push(`match;dur=${(performance.now() - started).toFixed(1)}`);
    return result;
  } catch (error) {
    if (cached.get(key) === entry) cached.delete(key);
    throw error;
  }
}
type SearchFilterGroup = NonNullable<CatalogSearchResponse['filterGroups']>[number];

function applyResultFilters(rows: readonly RankedEntry[], facets: Facet[], input: SearchQuery) {
  if (
    input.mode !== 'results' &&
    !input.facets &&
    input.stock !== 'yes' &&
    input.min === undefined &&
    input.max === undefined
  ) {
    return { rows, groups: [], availableCount: 0 };
  }
  const options = new Map(facets.map((f) => [`${f.department}:${f.node.id}:${f.option.id}`, f]));
  const requested = new Map<string, Facet[]>();
  for (const id of input.facets.split(',').filter(Boolean)) {
    const facet = options.get(id);
    if (!facet) return { rows: [], groups: [], availableCount: 0 };
    const key = `${facet.department}:${facet.node.id}`;
    requested.set(key, [...(requested.get(key) || []), facet]);
  }
  const groups = new Map<string, SearchFilterGroup>();
  const counts = new Map<string, Set<string>>();
  const available = new Set<string>();
  const singleMisses = new Map<string, Set<string>>();
  const matched: RankedEntry[] = [];
  const membership = facetIndex(facets);
  for (const item of rows) {
    const row = item.entry.row;
    const belowMin = input.min !== undefined && row.price < Math.round(input.min * 100);
    const aboveMax = input.max !== undefined && row.price > Math.round(input.max * 100);
    const outOfStock = input.stock === 'yes' && !row.in_stock;
    const missed = [...requested].filter(
      ([, group]) => !group.some((facet) => optionMatches(row, facet))
    );
    if (input.mode === 'results' && Number(belowMin) + Number(aboveMax) + Number(outOfStock) + missed.length === 1) {
      const key = belowMin ? 'min' : aboveMax ? 'max' : outOfStock ? 'stock' : missed[0]![0];
      let products = singleMisses.get(key);
      if (!products) singleMisses.set(key, products = new Set());
      products.add(row.id);
    }
    if (belowMin || aboveMax) continue;
    if (!missed.length && row.in_stock) available.add(row.id);
    if (input.stock === 'yes' && !row.in_stock) continue;
    if (!missed.length) matched.push(item);
    if (input.mode !== 'results' || missed.length > 1) continue;
    for (const facet of rowFacets(membership, row)) {
      const id = `${facet.department}:${facet.node.id}:${facet.option.id}`;
      const groupKey = `${facet.department}:${facet.node.id}`;
      if (missed.length && missed[0]![0] !== groupKey) continue;
      let ids = counts.get(id);
      if (!ids) {
        ids = new Set();
        counts.set(id, ids);
      }
      ids.add(row.id);
    }
  }
  for (const [id, facet] of options) {
    const selected = requested.get(`${facet.department}:${facet.node.id}`)?.includes(facet);
    const count = counts.get(id)?.size ?? 0;
    if (!selected && !count) continue;
    const key = `${facet.department}:${facet.node.id}`;
    let group = groups.get(key);
    if (!group) {
      group = { id: key, label: facet.node.title, options: [] };
      groups.set(key, group);
    }
    group.options.push({ id, label: facet.option.label, count });
  }
  const filterRelaxations: NonNullable<CatalogSearchResponse['filterRelaxations']> = [];
  if (!matched.length) {
    for (const [key, products] of singleMisses) {
      const group = requested.get(key);
      if (group?.length) {
        filterRelaxations.push({
          parameter: 'filter',
          label: group[0]!.node.title,
          values: group.map(f => key + ':' + f.option.id),
          count: products.size
        });
      } else if (key === 'min' || key === 'max' || key === 'stock') {
        const label = key === 'min' ? 'Minimalna cena' : key === 'max' ? 'Maksimalna cena' : 'Na stanju';
        filterRelaxations.push({ parameter: key, label, values: [], count: products.size });
      }
    }
    filterRelaxations.sort((a, b) => b.count - a.count);
  }
  return { rows: matched, groups: [...groups.values()], availableCount: available.size, filterRelaxations };
}

function uniqueProducts(rows: readonly RankedEntry[]) {
  const ids = new Set<string>();
  return rows.filter(({ entry }) => {
    if (ids.has(entry.row.id)) return false;
    ids.add(entry.row.id);
    return true;
  });
}

export function searchResponseBody(data: CatalogSearchResponse, compact: boolean) {
  if (!compact) return data;
  let remaining = 6;
  const take = <T>(list: T[], limit = 6) => {
    const items = list.slice(0, Math.min(remaining, limit));
    remaining -= items.length;
    return items;
  };
  const card = (p: PublicProductCard) => ({
    productId: p.productId,
    variantId: p.variantId,
    name: p.name,
    brand: p.brand,
    slug: p.slug,
    price: p.price,
    salePrice: p.salePrice,
    currency: p.currency,
    thumbnailUrl: p.thumbnailUrl || p.primaryImageUrl,
    availability: { inStock: p.availability.inStock },
    published: p.published,
    isVisible: p.isVisible,
    saleValidUntil: p.saleValidUntil,
    nextSaleStartsAt: p.nextSaleStartsAt
  });
  const querySuggestions = take(data.querySuggestions || [], 3);
  const productSlot = data.items.length ? 1 : 0;
  const groups: CatalogSearchResponse['groups'] = { brands: [], collections: [], attributes: [] };
  if (data.intent !== 'products') {
    for (const kind of data.intent === 'collections'
      ? (['collections', 'brands'] as const)
      : (['brands', 'collections'] as const))
      groups[kind] = take(data.groups[kind], Math.min(2, remaining - productSlot));
  }
  if (data.intent !== 'products') groups.attributes = take(data.groups.attributes, Math.min(1, remaining - productSlot));
  const corrections = take(data.corrections, remaining - productSlot);
  const relaxations = take(data.relaxations || [], remaining - productSlot);
  const completions = take(data.completions, remaining > 2 ? 1 : 0);
  const items = take(data.items).map(card);
  const similar = take(data.similar).map((item) => ({ ...item, product: card(item.product) }));
  return {
    ...data,
    groups,
    querySuggestions,
    relaxations,
    corrections,
    completions,
    items,
    similar,
    recommendations: [],
    filterGroups: undefined
  };
}
async function searchSnapshot(
  pool: Pool,
  organizationId: string,
  input: SearchQuery,
  data: Snapshot,
  staff?: { contributorId?: string | undefined }
): Promise<CatalogSearchResponse> {
  let departmentsCache = scopes.get(data);
  if (!departmentsCache) {
    departmentsCache = new Map();
    scopes.set(data, departmentsCache);
  }
  const scopeKey = input.department || '';
  let scoped = departmentsCache.get(scopeKey);
  if (!scoped) {
    scoped = {
      entries: input.department
        ? data.entries.filter((entry) => entry.row.department === input.department)
        : data.entries,
      facets: input.department
        ? data.facets.filter((f) => f.department === input.department)
        : data.facets
    };
    departmentsCache.set(scopeKey, scoped);
  }
  const { entries: scope, facets } = scoped;
  const raw = input.q.length >= 2 ? input.q : '';
  const find = (p: Parsed, q: string) => rankEntries(scope, p, q);
  const code = searchIdentifier(raw);
  function directMatches(query: string, identifier = searchIdentifier(query)) {
    const effective = prepareQuery(query, data.synonyms);
    const parsed = parseQuery(query, facets, data.synonyms);
    if (identifier) {
      const exact = scope.filter(entry => entry.codes.includes(identifier));
      if (exact.length || !parsed.conditions.length) {
        // An exact variant SKU takes precedence over a shared product name.
        const specific = exact.filter(({ row }) => compact(row.sku) === identifier || compact(row.mpn) === identifier);
        const productIds = new Set(specific.map(({ row }) => row.id));
        const candidates = exact.length
          ? [...specific, ...exact.filter(({ row }) => !productIds.has(row.id))]
          : scope.filter(entry => entry.codes.some(value => value.includes(identifier)));
        const model = { tests: [], terms: [identifier], labels: [], conditions: [], model: identifier };
        return { effective: identifier, parsed: model, ranked: rankEntries(candidates, model, identifier) };
      }
    }
    return { effective, parsed, ranked: query ? find(parsed, effective) : [] };
  }
  let { effective, parsed, ranked } = directMatches(raw, code);
  const exactEmpty = Boolean(raw && !ranked.length);
  const fixes = exactEmpty ? wordCorrections(raw, scope, facets, data.synonyms) : [];
  const corrected: Array<{ label: string; query: string }> = [];
  let appliedCorrection: CatalogSearchResponse['appliedCorrection'] = null;
  if (exactEmpty) {
    // Apply only unambiguous word corrections that actually yield matching catalog products.
    let candidate = effective;
    for (let pass = 0; !code && pass < 4; pass++) {
      const safe = wordCorrections(candidate, scope, facets, []).find(
        (f) => f.safe && f.query !== candidate
      );
      if (!safe) break;
      candidate = safe.query;
      const next = parseQuery(candidate, facets),
        matches = find(next, candidate);
      if (matches.length) {
        if (input.literal !== 'yes') {
          effective = candidate;
          parsed = next;
          ranked = matches;
          appliedCorrection = {
            query: candidate,
            label: displaySearchQuery(candidate, facets),
            original: input.q
          };
        }
        break;
      }
    }
    for (const fix of fixes) {
      if (
        find(parseQuery(fix.query, facets), fix.query).length &&
        !corrected.some((c) => c.query === fix.query)
      )
        corrected.push({ label: displaySearchQuery(fix.query, facets), query: fix.query });
    }
    // Bounded combinations cover several misspelled words without dropping other conditions.
    if (!corrected.length && !ranked.length) {
      let beam: Array<{ query: string; cost: number }> = [{ query: effective, cost: 0 }];
      const seen = new Set<string>([effective]);
      for (let depth = 0; depth < 4 && beam.length && corrected.length < 3; depth++) {
        const next: Array<{ query: string; cost: number }> = [];
        for (const node of beam) {
          const options = wordCorrections(node.query, scope, facets, []),
            token = options[0]?.token;
          for (const fix of options.filter((f) => f.token === token).slice(0, 3)) {
            if (seen.has(fix.query)) continue;
            seen.add(fix.query);
            if (find(parseQuery(fix.query, facets), fix.query).length)
              corrected.push({ label: displaySearchQuery(fix.query, facets), query: fix.query });
            else next.push({ query: fix.query, cost: node.cost + fix.cost });
          }
        }
        beam = next.sort((a, b) => a.cost - b.cost).slice(0, 8);
      }
    }
    corrected.push(...modelCorrections(effective, parsed, scope));
  }
  const filtered = applyResultFilters(ranked, facets, input);
  ranked = filtered.rows;
  // Cached ranks are shared by suggestions, pagination and sorting requests.
  ranked = [...ranked].sort((a, b) => {
    const price = a.entry.row.price - b.entry.row.price;
    if (input.sort !== 'relevance' && price) return input.sort === 'price_asc' ? price : -price;
    return (
      b.score - a.score ||
      Number(b.entry.row.in_stock) - Number(a.entry.row.in_stock) ||
      productNames.compare(a.entry.row.name, b.entry.row.name) ||
      a.entry.row.id.localeCompare(b.entry.row.id) ||
      (a.entry.row.variant_id || '').localeCompare(b.entry.row.variant_id || '')
    );
  });
  ranked = uniqueProducts(ranked);
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        organizationId,
        input.q,
        effective,
        input.department,
        input.sort,
        input.literal,
        input.facets,
        input.stock,
        input.min,
        input.max,
        ...(staff ? [staff.contributorId ?? 'staff'] : [])
      ])
    )
    .digest('hex')
    .slice(0, 24);
  const offset = input.mode === 'results' ? cursorOffset(input.cursor, key) : 0,
    size = input.mode === 'results' ? 24 : 6;
  const selected = ranked.slice(offset, offset + size).map((v) => v.entry.row.id);
  // Similar products relax exactly one explicit condition. Never silently relax codes or words.
  const relaxations: NonNullable<CatalogSearchResponse['relaxations']> = [];
  const alternatives: Array<{
    id: string;
    variantId?: string | undefined;
    reason: string;
    score: number;
  }> = [];
  const includedIds = new Set(ranked.map((result) => result.entry.row.id));
  if (
    raw &&
    parsed.conditions.length &&
    (input.compact !== 'yes' || !ranked.length)
  ) {
    for (let i = 0; i < parsed.conditions.length; i++) {
      const condition = parsed.conditions[i]!;
      if (!ranked.length && condition.query.length >= 2 && condition.query !== effective) {
        const { ranked: rows } = directMatches(condition.query);
        const count = uniqueProducts(applyResultFilters(rows, facets, { ...input, mode: 'suggestions' }).rows).length;
        if (count && !relaxations.some(item => item.query === condition.query))
          relaxations.push({ label: condition.label, query: condition.query, count });
      }
      if (
        parsed.model ||
        departments.some((d) => d === normalize(condition.label)) ||
        parsed.conditions[i]!.label === 'Na stanju' ||
        /^(Bez|Isključena boja)/.test(parsed.conditions[i]!.label)
      )
        continue;
      const relaxed = { ...parsed, tests: parsed.tests.filter((_, j) => j !== i) };
      const broader = uniqueProducts(
        applyResultFilters(find(relaxed, effective), facets, { ...input, mode: 'suggestions' }).rows
      );
      for (const result of broader) {
        if (includedIds.has(result.entry.row.id)) continue;
        includedIds.add(result.entry.row.id);
        alternatives.push({
          id: result.entry.row.id,
          variantId: result.entry.row.variant_id,
          reason: `Ne ispunjava uslov: ${parsed.conditions[i]!.label}`,
          score: result.score
        });
      }
    }
  }
  alternatives.sort((a, b) => b.score - a.score);
  const nearby = alternatives.slice(0, 6);
  const ids = [...new Set([...selected, ...nearby.map((a) => a.id)])];
  const variantIds = [
    ...ranked.slice(offset, offset + size).map((v) => v.entry.row.variant_id),
    ...nearby.map((v) => v.variantId)
  ].filter((id): id is string => Boolean(id));
  const cards = ids.length
    ? (
        await new CatalogRepository(pool).listPublicProducts(
          { organizationId },
          {
            productIds: ids,
            variantIds,
            limit: ids.length,
            hiddenWatches: staff,
            thumbnailOnly: input.compact === 'yes'
          }
        )
      ).items
    : [];
  const byId = new Map(cards.map((card) => [card.productId, card]));
  const ordered = (keys: string[]) => keys.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  const groups = parsed.model
    ? { brands: [], collections: [], attributes: [] }
    : suggestions(facets, raw ? ranked.map((v) => v.entry) : scope, canonical(effective));
  return {
    query: input.q,
    normalizedQuery: canonical(effective),
    revision: data.revision,
    recognized: parsed.labels,
    conditions: parsed.conditions.map(({ id, label, query }) => ({ id, label, query })),
    appliedCorrection,
    // Model codes already identify products; facet completions would rerank
    // the catalog repeatedly before returning those products.
    completions:
      raw && !parsed.model && input.mode === 'suggestions'
        ? completionQueries(effective, scope, facets, [])
        : [],
    similar: nearby.flatMap((a) =>
      byId.has(a.id) ? [{ product: byId.get(a.id)!, reason: a.reason }] : []
    ),
    intent: parsed.model
      ? 'products'
      : groups.brands.length
        ? 'brands'
        : groups.collections.length
          ? 'collections'
          : 'products',
    groups,
    items: ordered(selected),
    querySuggestions: raw && input.mode === 'suggestions' ? suggestedSearches(raw, scope, ranked, facets, data.synonyms) : [],
    filterGroups: filtered.groups,
    availableCount: filtered.availableCount,
    filterRelaxations: filtered.filterRelaxations ?? [],
    relaxations,
    total: ranked.length,
    departments: departments.map((d) => ({
      id: d,
      count: ranked.filter((v) => v.entry.row.department === d).length
    })),
    corrections: corrected.slice(0, 3),
    recommendations: [],
    message:
      raw && !ranked.length
        ? parsed.model
          ? 'Nemamo taj model ili oznaka nije tačno ukucana.'
          : 'Nema rezultata koji ispunjavaju sve uslove.'
        : null,
    nextCursor:
      offset + size < ranked.length
        ? Buffer.from(JSON.stringify({ key, offset: offset + size })).toString('base64url')
        : null
  };
}
