import { catalogGeneration, projectedSearchCards } from './catalog-projection.js';
import { readSearchChanges, searchIndexState, searchSourceRows } from './catalog-search-store.js';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { recordSearchTiming } from './catalog-search-metrics.js';
import { batchCatalogReads } from './catalog-read-batch.js';
import { HttpException } from '@nestjs/common';
import { buildTraitIndex, traitWordAliases, type SearchTrait } from './catalog-search-traits.js';
import { SearchWordIndex } from './catalog-search-prediction.js';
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
  preferDepartment: z.enum(departments).optional(),
  language: z.enum(['sr', 'en']).default('sr'),
  sort: z.enum(['relevance', 'price_asc', 'price_desc']).default('relevance'),
  cursor: z.string().max(1000).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).optional(),
  phase: z.enum(['instant', 'assist']).optional(),
  compact: z.enum(['yes', 'no']).default('no'),
  facets: z.string().max(4000).default(''),
  ranges: z.string().max(4000).optional(),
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
  color?: string;
  image?: string;
  visible: boolean;
  conditions: Condition[];
}
interface Node {
  id: string;
  title: string;
  visible: boolean;
  mode: string;
  style: string;
  open?: boolean;
  columns?: number;
  showCounts?: boolean;
  priority?: number;
  description?: string;
  match?: string;
  sources: string[];
  options: Option[];
  children: Node[];
  autoAddOptions?: boolean;
  unit?: string;
}
interface Facet {
  department: string;
  parents: Node[];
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
  needsAssistance?: boolean;
  cacheUntil?: number;
  revision?: string | undefined;
  filterGroups?: Array<{
    id: string;
    label: string;
    display: ReturnType<typeof filterDisplay>;
    parents: ReturnType<typeof filterDisplay>[];
    numbers?: number[];
    options: Array<{ id: string; label: string; count: number; color?: string; image?: string }>;
  }>;
  priceCeiling?: number;
  page?: number;
  perPage?: number;
  availableCount?: number;
  querySuggestions?: string[];
  querySuggestionContexts?: {
    label: string;
    department?: string;
    brand?: string;
    collection?: string;
  }[];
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
  staffUsedAt?: number;
  current?: Snapshot;
  pending?: Promise<Snapshot>;
  invalidated?: boolean;
}
const snapshots = new Map<string, SnapshotSlot>();
// A scope holds a whole catalog. Keep room for the shop and active staff searches.
const maxCatalogScopes = 3;
const staffIndexIdleMs = 5 * 60_000;

function storeSearchScope<T extends { staffUsedAt?: number }>(
  cache: Map<string, T>,
  key: string,
  value: T
) {
  if (!cache.has(key) && cache.size >= maxCatalogScopes) {
    let oldestStaff: string | undefined;
    let oldestUse = Infinity;
    for (const [candidate, scope] of cache) {
      if (scope.staffUsedAt !== undefined && scope.staffUsedAt < oldestUse) {
        oldestStaff = candidate;
        oldestUse = scope.staffUsedAt;
      }
    }
    // Staff traffic must not displace a warm public index.
    if (oldestStaff === undefined && value.staffUsedAt !== undefined) return;
    cache.delete(oldestStaff ?? cache.keys().next().value!);
  }
  cache.set(key, value);
}

function snapshotKey(organizationId: string, staff?: { contributorId?: string | undefined }) {
  return staff ? `${organizationId}:${staff.contributorId ?? 'staff'}` : organizationId;
}
export function invalidateCatalogSearch(organizationId: string) {
  for (const prepared of preparedCatalogs.values()) {
    if (prepared.organizationId === organizationId) {
      searchResults.delete(prepared.snapshot);
      searchSuggestions.delete(prepared.snapshot);
      resultMatches.delete(prepared.snapshot);
    }
  }
  for (const [key, slot] of snapshots) {
    if (key === organizationId || key.startsWith(`${organizationId}:`)) {
      slot.invalidated = true;
      snapshots.delete(key);
    }
  }
}
const RESULT_PAGE_TTL = 5 * 60_000;
const SUGGESTION_TTL = 4_000;
type SearchResponseCache = Map<
  string,
  {
    expires: number;
    promise: Promise<CatalogSearchResponse>;
    waiters: Set<() => boolean>;
  }
>;
const searchResults = new WeakMap<Snapshot, SearchResponseCache>();
const searchSuggestions = new WeakMap<Snapshot, SearchResponseCache>();
const scopes = new WeakMap<
  Snapshot,
  Map<string, { entries: Entry[]; facets: Facet[]; resultFacets: Facet[] }>
>();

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
  silikonskom: 'silikon',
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
Object.assign(synonyms, traitWordAliases);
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
  'date window': 'datum',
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
const defaultSearchSynonyms: SearchSynonym[] = [];
const phraseMatchers = new WeakMap<
  SearchSynonym[],
  { lookup: Map<string, string>; pattern: RegExp }
>();
function phraseMatcher(custom: SearchSynonym[]) {
  const key = custom.length ? custom : defaultSearchSynonyms;
  let cached = phraseMatchers.get(key);
  if (!cached) {
    const replacements = [
      ...custom.map((s) => [normalize(s.alias), normalize(s.target)] as const),
      ...Object.entries(phrases)
    ].sort((a, b) => b[0].length - a[0].length);
    const pattern = replacements
      .map(([alias]) => escapePattern(alias).replace(/ /g, '\\s+'))
      .join('|');
    cached = {
      lookup: new Map(replacements),
      pattern: new RegExp('(?<![a-z0-9])(?:' + pattern + ')(?![a-z0-9])', 'g')
    };
    phraseMatchers.set(key, cached);
  }
  return cached;
}
function prepareQuery(query: string, custom: SearchSynonym[] = defaultSearchSynonyms): string {
  let text = query
    .toLowerCase()
    .replace(/[а-яђјљњћџ]/g, (l) => cyrillic[l] ?? l)
    .replace(/đ/g, 'dj')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const matcher = phraseMatcher(custom);
  text = text.replace(
    matcher.pattern,
    (match) => matcher.lookup.get(match.replace(/\s+/g, ' ')) ?? match
  );
  return text
    .replace(/[a-z]+/g, (word: string, offset: number) =>
      /\d/.test(text[offset + word.length] || '') ||
      (word === 'dk' && /^\s+\d/.test(text.slice(offset + word.length)))
        ? word
        : (synonyms[word] ?? word)
    )
    .replace(/\b(narukvica|kuciste)\s+(?:od|from|made of)\s+/g, '$1 ')
    .replace(/\b([a-z]+)[-–](?=[a-z]+\b)/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();
}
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
    result = Object.keys(attributes).some(internal)
      ? Object.fromEntries(Object.entries(attributes).filter(([key]) => !internal(key)))
      : attributes;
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
const emptyFilterValues: string[] = [];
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
  const cachedValues = result.length ? result : emptyFilterValues;
  cached.set(source, cachedValues);
  return cachedValues;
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
function filterDisplay(department: string, node: Node) {
  const { title, open, priority, description, columns, showCounts, style, sources, mode, unit } =
    node;
  return {
    id: department + ':' + node.id,
    title,
    open,
    priority,
    description,
    columns,
    showCounts,
    style,
    sources,
    mode,
    unit
  };
}

function collectFacets(department: string, nodes: Node[], result: Facet[], parents: Node[] = []) {
  for (const node of nodes) {
    if (!node.visible) continue;
    if (node.mode === 'group') {
      collectFacets(department, node.children ?? [], result, [...parents, node]);
      continue;
    }
    if (node.style === 'range' && node.sources[0] === 'price') continue;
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
        parents,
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
  const cacheKey = snapshotKey(organizationId, staff);
  let slot = snapshots.get(cacheKey);
  const now = Date.now();
  if (!slot) {
    slot = staff ? { staffUsedAt: now } : {};
    storeSearchScope(snapshots, cacheKey, slot);
  } else if (staff) slot.staffUsedAt = now;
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
  const entries = products.rows.map(prepareSearchEntry);
  products.rows = [];
  const facets = buildSearchFacets(
    configs.rows,
    entries.map((entry) => entry.row)
  );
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
  const description = row.description;
  row = {
    ...row,
    description: null,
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
        ...Object.entries(row.attributes).flatMap(([key, value]) => {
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
      row.features.map((feature) => `${feature.title} ${feature.subtitle ?? ''}`).join(' ')
    ),
    description: canonical(
      String(description ?? '')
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
      expires: Math.min(
        Date.now() + (input.mode === 'results' ? RESULT_PAGE_TTL : SUGGESTION_TTL),
        state.next_due ?? Infinity
      ),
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
  staffUsedAt?: number;
  organizationId: string;
  revision: string;
  settings: string;
  snapshot: Snapshot;
}
const preparedCatalogs = new Map<string, PreparedCatalog>();
const preparingCatalogs = new Map<string, Promise<Snapshot | null>>();
const batchPendingReads = batchCatalogReads<Snapshot | null>();
const pendingLoads = new Map<string, Promise<Snapshot | null>>();

export function expireIdleStaffSearch(now: number) {
  for (const cache of [snapshots, preparedCatalogs]) {
    for (const [key, scope] of cache) {
      if (scope.staffUsedAt !== undefined && now - scope.staffUsedAt >= staffIndexIdleMs)
        cache.delete(key);
    }
  }
}

async function indexedSnapshot(
  pool: Pool,
  org: string,
  staff?: { contributorId?: string | undefined }
) {
  const key = JSON.stringify([org, staff ? (staff.contributorId ?? 'staff') : null]);
  const previous = preparedCatalogs.get(key);
  if (staff && previous) previous.staffUsedAt = Date.now();
  const state = await searchIndexState(pool, org);
  if (!state?.ready) return null;
  if (
    !state.pending &&
    previous?.revision === state.revision &&
    previous.settings === state.settings_revision &&
    previous.snapshot.expires > Date.now()
  ) {
    const boundary = state.next_due ?? Infinity;
    if (boundary < previous.snapshot.expires) {
      previous.snapshot.expires = boundary;
      searchResults.delete(previous.snapshot);
      searchSuggestions.delete(previous.snapshot);
    }
    return previous.snapshot;
  }

  // Typing and opening results can both arrive while a new revision loads.
  if (state.pending) {
    // Unprocessed writes need not change the index revision. Readers arriving
    // after a transaction started must join a later batch with a fresh DB snapshot.
    const running = pendingLoads.get(key);
    if (running) await running.catch(() => {});
    return batchPendingReads(key, () => {
      const read = loadIndexedSnapshot(pool, org, key, preparedCatalogs.get(key), staff).finally(
        () => pendingLoads.delete(key)
      );
      pendingLoads.set(key, read);
      return read;
    });
  }
  const revisionKey = JSON.stringify([
    key,
    state.revision,
    state.settings_revision,
    state.next_due
  ]);
  const running = preparingCatalogs.get(revisionKey);
  if (running) return running;
  const pending = loadIndexedSnapshot(pool, org, key, previous, staff);
  preparingCatalogs.set(revisionKey, pending);
  try {
    return await pending;
  } finally {
    preparingCatalogs.delete(revisionKey);
  }
}

async function loadIndexedSnapshot(
  pool: Pool,
  org: string,
  key: string,
  previous: PreparedCatalog | undefined,
  staff?: { contributorId?: string | undefined }
): Promise<Snapshot | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const current = await searchIndexState(client, org);
    if (!current?.ready) {
      await client.query('COMMIT');
      return null;
    }
    const changes = await readSearchChanges(client, org, previous?.revision, staff);
    const changed = new Set(changes.map((item) => item.product_id));
    const pending = [
      ...new Set(changes.filter((item) => item.pending).map((item) => item.product_id))
    ];
    const fresh = (await searchSourceRows(client, org, pending)).map(prepareSearchEntry);
    const updated = changes
      .flatMap((item) => {
        if (!item.document) return [];
        // Older persisted documents also contain the unprocessed HTML.
        item.document.row.description = null;
        return [item.document];
      })
      .concat(fresh);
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
      snapshots.delete(snapshotKey(org, staff));
      storeSearchScope(preparedCatalogs, key, {
        ...(staff && { staffUsedAt: Date.now() }),
        organizationId: org,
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
  if (!data) return;
  for (let i = 0; i < data.entries.length; i++) {
    keywordSignature(data.entries[i]!);
    if (i % 128 === 127) await yieldToRequests();
  }
  conditionIndex(data.entries);
  const facets = searchFacets(data.entries, data.facets);
  predictionWords(facets);
  for (const { label } of catalogColorIndex(data.entries).phrases) {
    await yieldToRequests();
    phraseAvailable(label, data.entries, facets, data.synonyms);
  }
}

function amount(value: string): number {
  const multiplier = /(?:k|hiljada)$/i.test(value) ? 1000 : 1;
  let numeric = value.replace(/(?:k|hiljada)$/i, '').replace(/\s/g, '');
  numeric = numeric.replace(/[.,](?=\d{3}(?:[.,]|$))/g, '').replace(',', '.');
  return Number(numeric) * multiplier * 100;
}
interface IndexedCondition {
  trait?: SearchTrait;
  color?: string;
  department?: string;
  gender?: string;
  stock?: boolean;
  min?: number;
  max?: number;
}
interface SearchConstraint {
  index?: IndexedCondition | undefined;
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
interface VariantColors {
  all: Set<string>;
  parts: Map<string, Set<string>>;
}
const variantColors = new WeakMap<SearchRow, VariantColors>();
function palette(row: SearchRow): VariantColors {
  const known = variantColors.get(row);
  if (known) return known;
  const all = new Set<string>();
  const parts = new Map<string, Set<string>>();
  function collect(value: unknown, part?: string) {
    const words = canonical(Array.isArray(value) ? value.join(' ') : value).split(' ');
    for (const word of words) {
      if (!colors.has(word)) continue;
      all.add(word);
      if (part) {
        let set = parts.get(part);
        if (!set) parts.set(part, (set = new Set()));
        set.add(word);
      }
    }
  }
  for (const [field, value] of Object.entries(publicAttributes(row.attributes))) {
    const key = normalize(field);
    const part = /narukvic|kais|strap|bracelet|band/.test(key)
      ? 'narukvica'
      : /brojcanik|dial/.test(key)
        ? 'brojcanik'
        : /kucist|case/.test(key)
          ? 'kuciste'
          : undefined;
    if (
      /boja|boj[aeu]|colou?r/.test(key) ||
      /^(brojcanik|dial|narukvica|strap|kuciste|case)$/.test(key)
    )
      collect(value, part);
  }
  // A variant can carry its finish only in its own name. Structured colors take priority.
  if (!all.size) collect((row.variant_name || row.name).replace(/\bbez\b/gi, ' '));
  const result = { all, parts };
  variantColors.set(row, result);
  return result;
}
function colorMatch(row: SearchRow, color: string, part?: string) {
  const value = palette(row);
  return part ? value.parts.get(part)?.has(color) === true : value.all.has(color);
}
type TraitIndex = ReturnType<typeof buildTraitIndex>;
const variantTraits = new WeakMap<Entry[], TraitIndex>();
const traitsByFacets = new WeakMap<Facet[], TraitIndex>();
const scopedFacets = new WeakMap<Entry[], WeakMap<Facet[], Facet[]>>();
function searchFacets(entries: Entry[], facets: Facet[]) {
  let bySettings = scopedFacets.get(entries);
  if (!bySettings) scopedFacets.set(entries, (bySettings = new WeakMap()));
  let scoped = bySettings.get(facets);
  if (!scoped) {
    scoped = facets.filter((facet) => facet.node.style !== 'range');
    let index = variantTraits.get(entries);
    if (!index) {
      index = buildTraitIndex(entries, (value) => normalize(prepareQuery(value)));
      variantTraits.set(entries, index);
    }
    traitsByFacets.set(scoped, index);
    bySettings.set(facets, scoped);
  }
  return scoped;
}
const parsedQueries = new WeakMap<Facet[], Map<string, Parsed>>();
const parserIndexes = new WeakMap<Facet[], Array<[string, Facet[]]>>();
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
  const traits = traitsByFacets.get(facets);
  if (traits)
    for (const alias of traits.aliases.keys()) {
      if (!byAlias.has(alias)) byAlias.set(alias, []);
    }
  cached = [...byAlias].sort(([a], [b]) => b.length - a.length);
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
  const add = (
    match: string,
    label: string,
    test: (row: SearchRow) => boolean,
    index?: IndexedCondition
  ) => {
    conditions.push({
      id: `condition-${conditions.length}`,
      index,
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
        (row) => row.price >= min && row.price <= max,
        { min, max }
      );
    }
  );
  text = text.replace(
    new RegExp(`\\b(do|ispod|od|preko)\\s+${number}\\s*(?:rsd|din(?:ara|ar|ari|arima)?)?\\b`, 'g'),
    (match, direction: string, raw: string) => {
      const n = amount(raw),
        minimum = direction === 'od' || direction === 'preko';
      return add(
        match,
        `Cena ${minimum ? 'od' : 'do'} ${n / 100} RSD`,
        (row) => (minimum ? row.price >= n : row.price <= n),
        minimum ? { min: n } : { max: n }
      );
    }
  );
  text = text.replace(/\b(?:na stanju|dostupni|dostupan|dostupna)\b/g, (match) =>
    add(match, 'Na stanju', (row) => row.in_stock, { stock: true })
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
  const traits = traitsByFacets.get(facets)?.aliases;
  if (/\sili\s/.test(text)) {
    // Keep the regular expression independent of the size of the catalog.
    const present = index.filter(([alias]) => text.includes(alias)).map(([alias]) => alias);
    const atom = `(?:${[...present, ...colors, 'muski', 'zenski', 'unisex'].map(escapePattern).join('|')})`;
    const alternatives = new RegExp(
      `\\b(${atom}(?:\\s+ili\\s+${atom})+)(?:\\s+(narukvica|brojcanik|kuciste))?\\b`,
      'g'
    );
    text = text.replace(alternatives, (match, choices: string, part: string | undefined) => {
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
                : (traits?.get(alias)?.rows.has(row) ??
                  facets.some((f) => f.aliases.includes(alias) && optionMatches(row, f)))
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
          (gender !== 'unisex' && canonical(row.gender) === 'unisex'),
        { gender }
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
        (row) => (negative ? !colorMatch(row, color, part) : colorMatch(row, color, part)),
        negative ? undefined : { color }
      )
  );
  for (const [alias, matching] of index) {
    if (!text.includes(alias)) continue;
    const pattern = new RegExp(
      `(?<![a-z0-9])(?:(bez|nije)\\s+)?${escapePattern(alias)}(?![a-z0-9])`,
      'g'
    );
    text = text.replace(pattern, (match, negative: string | undefined) => {
      // A department noun is a scope, even when a configured facet has the same label.
      if (!negative && (departments as readonly string[]).includes(alias)) return match;
      const trait = traits?.get(alias);
      if (trait)
        return add(
          match,
          negative ? 'Bez: ' + trait.label : trait.label,
          (row) => (negative ? !trait.rows.has(row) : trait.rows.has(row)),
          negative ? undefined : { trait }
        );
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
  const requestedKinds = new Set(
    conditions.flatMap((c) => (c.index?.trait ? [c.index.trait.kind] : []))
  );
  if (requestedKinds.has('brand')) text = text.replace(/\b(?:brend|brand|marka|marke)\b/g, ' ');
  if (requestedKinds.has('collection'))
    text = text.replace(/\b(?:kolekcija|serija|collection|series)\b/g, ' ');
  if (requestedKinds.has('movement'))
    text = text.replace(/\b(?:tip|mehanizam|movement|kalibar|calib(?:er|re))\b/g, ' ');
  if (requestedKinds.has('material'))
    text = text.replace(/\b(?:materijal|material|made of)\b/g, ' ');
  let terms = normalize(text).split(/\s+/).filter(Boolean);
  for (const department of departments) {
    if (terms.includes(department)) {
      add(department, displayValue(department), (row) => row.department === department, {
        department
      });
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
    'an',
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
// Store a fixed-size signature per variant. Collisions only add candidates:
// keywordScore still checks the original fields before returning a match.
const signatureWords = 64;
const keywordSignatures = new WeakMap<Entry, Uint32Array>();

function gramBit(first: number, second: number, third: number) {
  return ((first * 31 + second) * 31 + third) & (signatureWords * 32 - 1);
}

function keywordSignature(entry: Entry) {
  const cached = keywordSignatures.get(entry);
  if (cached) return cached;
  const signature = new Uint32Array(signatureWords);
  for (const field of [
    ...entry.codes,
    entry.name,
    entry.brand,
    entry.category,
    entry.specs,
    entry.features,
    entry.description
  ]) {
    for (let i = 1; i < field.length; i++) {
      const first = field.charCodeAt(i - 1);
      const second = field.charCodeAt(i);
      const pair = gramBit(first, second, 0);
      signature[pair >>> 5] = signature[pair >>> 5]! | (1 << (pair & 31));
      if (i + 1 < field.length) {
        const triple = gramBit(first, second, field.charCodeAt(i + 1));
        signature[triple >>> 5] = signature[triple >>> 5]! | (1 << (triple & 31));
      }
    }
  }
  keywordSignatures.set(entry, signature);
  return signature;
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
  const bits: number[] = [];
  if (code === term && entries.length >= 32) {
    if (term.length === 2) bits.push(gramBit(term.charCodeAt(0), term.charCodeAt(1), 0));
    for (let i = 2; i < term.length; i++) {
      bits.push(gramBit(term.charCodeAt(i - 2), term.charCodeAt(i - 1), term.charCodeAt(i)));
    }
  }
  for (const entry of entries) {
    if (bits.length) {
      const signature = keywordSignature(entry);
      if (bits.some((bit) => !(signature[bit >>> 5]! & (1 << (bit & 31))))) continue;
    }
    const score = keywordScore(entry, term, code);
    if (score) rows.push({ entry, score });
  }
  cache.set(term, rows);
  while (cache.size > 16) cache.delete(cache.keys().next().value!);
  return rows;
}
interface ConditionBucket {
  department: string;
  gender: string;
  stock: boolean;
  entries: Entry[];
}
const conditionIndexes = new WeakMap<Entry[], ConditionBucket[]>();
function conditionIndex(entries: Entry[]) {
  const cached = conditionIndexes.get(entries);
  if (cached) return cached;
  const buckets = new Map<string, ConditionBucket>();
  for (const entry of entries) {
    const { department, in_stock: stock } = entry.row;
    const gender = canonical(entry.row.gender);
    const key = [department, gender, stock].join(':');
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { department, gender, stock, entries: [] };
      buckets.set(key, bucket);
    }
    bucket.entries.push(entry);
  }
  const index = [...buckets.values()];
  for (const bucket of index) bucket.entries.sort((a, b) => a.row.price - b.row.price);
  conditionIndexes.set(entries, index);
  return index;
}
function priceBoundary(entries: Entry[], price: number, inclusiveEnd: boolean) {
  let lo = 0,
    hi = entries.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const amount = Number(entries[mid]!.row.price);
    if (amount < price || (inclusiveEnd && amount === price)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function* conditionCandidates(entries: Entry[], parsed: Parsed): Generator<Entry> {
  const filters = parsed.conditions.flatMap((c) => (c.index ? [c.index] : []));
  const traits = filters.flatMap((filter) => (filter.trait ? [filter.trait] : []));
  if (traits.length) {
    const smallest = traits.reduce((a, b) => (a.rows.size <= b.rows.size ? a : b));
    yield* smallest.rows.values();
    return;
  }
  const colorFilters = filters.flatMap((filter) => (filter.color ? [filter.color] : []));
  if (colorFilters.length) {
    const index = catalogColorIndex(entries);
    // The remaining predicates are checked on this same variant by the caller.
    const smallest = colorFilters
      .map((color) => index.rows.get(color) ?? [])
      .sort((a, b) => a.length - b.length)[0]!;
    yield* smallest;
    return;
  }
  if (!filters.length) {
    yield* entries;
    return;
  }
  const min = Math.max(...filters.map((f) => f.min ?? -Infinity));
  const max = Math.min(...filters.map((f) => f.max ?? Infinity));
  for (const bucket of conditionIndex(entries)) {
    if (
      filters.some(
        (f) =>
          (f.department && f.department !== bucket.department) ||
          (f.gender && f.gender !== bucket.gender && bucket.gender !== 'unisex') ||
          (f.stock && !bucket.stock)
      )
    )
      continue;
    const start = min === -Infinity ? 0 : priceBoundary(bucket.entries, min, false);
    const end = max === Infinity ? bucket.entries.length : priceBoundary(bucket.entries, max, true);
    for (let i = start; i < end; i++) yield bucket.entries[i]!;
  }
}
const rankedQueries = new WeakMap<Entry[], Map<Parsed, { query: string; rows: RankedEntry[] }>>();
const productNames = new Intl.Collator('sr-Latn', { numeric: true });
function rankEntries(entries: Entry[], parsed: Parsed, query: string): readonly RankedEntry[] {
  if (!parsed.terms.length && !parsed.conditions.length && !parsed.model) return [];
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
    for (const condition of parsed.conditions) {
      const hint = condition.index;
      if (hint?.gender && canonical(entry.row.gender) === hint.gender) score += 20;
      if (hint?.color && colorMatch(entry.row, hint.color, 'brojcanik')) score += 8;
    }
    rows.push({ entry, score: score + parsed.tests.length * 500 });
  };
  // Scan only for the most specific word first. A cold search no longer builds
  // a trigram index for every description just to look up one model or word.
  if (first) {
    for (const { entry, score } of matchKeyword(entries, first.text, first.code)) add(entry, score);
  } else {
    for (const entry of conditionCandidates(entries, parsed)) add(entry, 0);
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
async function checkSearchConnection(disconnected: () => boolean) {
  await yieldToRequests();
  if (disconnected()) throw new HttpException('Search request closed', 499);
}
async function wordCorrections(
  query: string,
  entries: Entry[],
  facets: Facet[],
  custom: SearchSynonym[],
  disconnected?: () => boolean
): Promise<WordFix[]> {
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
    let checked = 0;
    for (const [alias, target] of vocabulary) {
      if (disconnected && ++checked % 512 === 0) await checkSearchConnection(disconnected);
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
async function modelCorrections(
  query: string,
  parsed: Parsed,
  entries: Entry[],
  disconnected?: () => boolean
): Promise<Array<{ label: string; query: string }>> {
  if (!parsed.model && !parsed.terms.some((t) => /\d/.test(t))) return [];
  const needle = compact(parsed.model || parsed.terms.join(' '));
  const maximum = needle.length >= 8 ? 2 : 1;
  const matches = new Map<string, number>();
  let checked = 0;
  for (const { row } of entries) {
    if (disconnected && ++checked % 256 === 0) await checkSearchConnection(disconnected);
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
  roze: ['roze', 'roze', 'roze', 'roze'],
  tirkizna: ['tirkizni', 'tirkizne', 'tirkiznim', 'tirkiznom'],
  maslinasta: ['maslinasti', 'maslinaste', 'maslinastim', 'maslinastom'],
  bakarna: ['bakarni', 'bakarne', 'bakarnim', 'bakarnom'],
  providna: ['providni', 'providne', 'providnim', 'providnom']
};
const colors = new Set(Object.keys(colorForms));
for (const [color, forms] of Object.entries(colorForms)) {
  for (const form of forms) synonyms[normalize(form)] = color;
}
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
  const byProduct = new Map<string, Set<Facet>>();
  for (const {
    entry: { row }
  } of matching) {
    let seen = byProduct.get(row.id);
    if (!seen) byProduct.set(row.id, (seen = new Set()));
    for (const facet of rowFacets(index, row)) {
      if (seen.has(facet)) continue;
      seen.add(facet);
      counts.set(facet, (counts.get(facet) ?? 0) + 1);
    }
  }
  return counts;
}

// Offer a phrase only when it can be searched in the current catalog scope.
const storefrontPhrases = {
  sr: [
    'Muški satovi',
    'Ženski satovi',
    'Automatski satovi',
    'Satovi sa datumom',
    'Satovi do 10000 RSD',
    'Muški automatski satovi',
    'Muški satovi do 10000 RSD',
    'Ženski automatski satovi',
    'Ženski satovi do 10000 RSD',
    'Naočare',
    'Naočare na stanju',
    'Baterije CR2032',
    'Baterije na stanju',
    'Daljinski na stanju'
  ],
  en: [
    "Men's watches",
    "Women's watches",
    'Automatic watches',
    'Watches under 10000 RSD',
    "Men's automatic watches",
    "Women's automatic watches",
    'Sunglasses',
    'Batteries CR2032',
    'Remotes in stock'
  ]
};

const englishColors: Record<string, string> = {
  zelena: 'Green',
  zlatna: 'Gold',
  crna: 'Black',
  bela: 'White',
  plava: 'Blue',
  crvena: 'Red',
  srebrna: 'Silver',
  siva: 'Grey',
  ljubicasta: 'Purple',
  narandzasta: 'Orange',
  zuta: 'Yellow',
  braon: 'Brown',
  bez: 'Beige',
  krem: 'Cream',
  bordo: 'Burgundy',
  roze: 'Pink',
  tirkizna: 'Turquoise',
  maslinasta: 'Olive',
  bakarna: 'Copper',
  providna: 'Transparent'
};
Object.assign(
  synonyms,
  Object.fromEntries(Object.entries(englishColors).map(([color, name]) => [normalize(name), color]))
);
interface IndexedPhrase {
  label: string;
  key: string;
  meaning: string;
  department?: string;
  language: 'sr' | 'en';
}
const normalizedStorefrontPhrases = (['sr', 'en'] as const).flatMap((language) =>
  storefrontPhrases[language].map((label) => {
    const department = departments.find((id) => prepareQuery(label).split(' ').includes(id));
    return {
      label,
      language,
      key: normalize(label),
      meaning: normalize(prepareQuery(label)),
      ...(department ? { department } : {})
    };
  })
);
const colorIndexes = new WeakMap<
  Entry[],
  { rows: Map<string, Entry[]>; phrases: IndexedPhrase[] }
>();
function catalogColorIndex(entries: Entry[]) {
  const known = colorIndexes.get(entries);
  if (known) return known;
  const rows = new Map<string, Entry[]>();
  const labels = new Map<string, IndexedPhrase>();
  function add(label: string, department: string, language: 'sr' | 'en') {
    if (!labels.has(label))
      labels.set(label, {
        label: label[0]!.toLocaleUpperCase(language) + label.slice(1),
        key: normalize(label),
        meaning: normalize(prepareQuery(label)),
        department,
        language
      });
  }
  const englishNouns: Record<string, string> = {
    satovi: 'watches',
    naocare: 'sunglasses',
    baterije: 'batteries',
    daljinski: 'remotes'
  };
  for (const entry of entries) {
    const { department, gender } = entry.row;
    const noun = displayValue(department);
    const feminine = department === 'naocare' || department === 'baterije';
    const form = feminine ? 1 : 0;
    const normalizedGender = canonical(gender);
    const genderForm = adjectiveForms[normalizedGender]?.[form];
    const englishGender =
      normalizedGender === 'muski'
        ? "Men's"
        : normalizedGender === 'zenski'
          ? "Women's"
          : normalizedGender === 'unisex'
            ? 'Unisex'
            : undefined;
    const paletteForVariant = palette(entry.row);
    for (const color of paletteForVariant.all) {
      let bucket = rows.get(color);
      if (!bucket) rows.set(color, (bucket = []));
      bucket.push(entry);
      const adjective = colorForms[color]![form];
      add(adjective + ' ' + noun, department, 'sr');
      const english = englishColors[color]!.toLowerCase();
      add(english + ' ' + englishNouns[department], department, 'en');
      if (englishGender)
        add(englishGender + ' ' + english + ' ' + englishNouns[department], department, 'en');
      if (genderForm) add(genderForm + ' ' + adjective + ' ' + noun, department, 'sr');
      if (department === 'satovi') {
        for (const [part, values] of paletteForVariant.parts) {
          if (!values.has(color)) continue;
          add(noun + ' ' + colorPhrase(color, part), department, 'sr');
          const englishPart =
            part === 'brojcanik' ? 'dial' : part === 'narukvica' ? 'strap' : 'case';
          add(
            'Watches with ' +
              (/^[aeiou]/.test(english) ? 'an ' : 'a ') +
              english +
              ' ' +
              englishPart,
            department,
            'en'
          );
        }
      }
    }
  }
  const index = { rows, phrases: [...normalizedStorefrontPhrases, ...labels.values()] };
  colorIndexes.set(entries, index);
  return index;
}
const wordIndexes = new WeakMap<Facet[], SearchWordIndex>();
function predictionWords(facets: Facet[]) {
  const known = wordIndexes.get(facets);
  if (known) return known;
  const index = new SearchWordIndex();
  const concepts = new Set([...colors, ...departments, ...Object.keys(adjectiveForms)]);
  for (const facet of facets) {
    for (const alias of facet.aliases)
      if (/^[a-z]{3,30}$/.test(alias)) concepts.add(canonical(alias));
  }
  for (const alias of traitsByFacets.get(facets)?.aliases.keys() ?? []) {
    for (const word of alias.split(' ')) concepts.add(word);
  }
  for (const concept of concepts) index.add(concept, concept);
  for (const [alias, target] of Object.entries(synonyms))
    if (concepts.has(target)) index.add(alias, target);
  wordIndexes.set(facets, index);
  return index;
}
const phraseCaches = new WeakMap<
  Entry[],
  { facets: Facet[]; synonyms: SearchSynonym[]; available: Map<string, boolean> }
>();

function phrasePredicate(label: string, parsed: Parsed) {
  const code = searchIdentifier(label);
  const terms = parsed.terms.map((term) => ({ term, code: compact(term) }));
  return (entry: Entry) => {
    if (code && !parsed.conditions.length) return entry.codes.some((value) => value.includes(code));
    return (
      parsed.tests.every((test) => test(entry.row)) &&
      terms.every((term) => keywordScore(entry, term.term, term.code) > 0)
    );
  };
}

function hasPhraseMatch(
  label: string,
  entries: Entry[],
  facets: Facet[],
  synonyms: SearchSynonym[]
) {
  const parsed = parseQuery(label, facets, synonyms);
  const matches = phrasePredicate(label, parsed);
  for (const entry of conditionCandidates(entries, parsed)) {
    if (matches(entry)) return true;
  }
  return false;
}

function phraseAvailable(
  label: string,
  entries: Entry[],
  facets: Facet[],
  synonyms: SearchSynonym[]
) {
  let cache = phraseCaches.get(entries);
  if (!cache || cache.facets !== facets || cache.synonyms !== synonyms) {
    cache = { facets, synonyms, available: new Map() };
    phraseCaches.set(entries, cache);
  }
  const known = cache.available.get(label);
  if (known !== undefined) return known;
  const available = hasPhraseMatch(label, entries, facets, synonyms);
  cache.available.set(label, available);
  return available;
}

export async function publicSearchPhrases(pool: Pool, organizationId: string) {
  // Opening the field must not trigger a second catalog build during a cold start.
  const prepared = preparedCatalogs.get(JSON.stringify([organizationId, null]));
  const empty = { phrases: [], cacheUntil: Date.now() + 1_000 };
  if (!prepared || prepared.snapshot.expires <= Date.now()) return empty;
  const data = prepared.snapshot;
  const cache = phraseCaches.get(data.entries);
  if (
    !cache ||
    cache.facets !== searchFacets(data.entries, data.facets) ||
    cache.synonyms !== data.synonyms
  )
    return empty;
  const state = await searchIndexState(pool, organizationId);
  if (
    !state?.ready ||
    state.pending ||
    state.revision !== prepared.revision ||
    state.settings_revision !== prepared.settings
  )
    return empty;
  const available = catalogColorIndex(data.entries)
    .phrases.filter(({ label }) => cache.available.get(label))
    .map(({ label, key, department, language }) => ({ label, key, department, language }));
  const traits = traitsByFacets.get(cache.facets)!;
  return {
    phrases: [...available, ...traits.previews, ...traits.phrases.slice(0, 320)],
    cacheUntil: Math.min(data.expires, state.next_due ?? Infinity, Date.now() + 30_000)
  };
}

// Build each compound suggestion on a matching variant and parse the finished query
// again. In particular, a numeric ceiling cannot be lost when appending a series.
function traitSuggestions(
  base: string,
  raw: string,
  parsed: Parsed,
  ranked: readonly RankedEntry[],
  facets: Facet[],
  custom: SearchSynonym[],
  language: 'en' | 'sr'
) {
  const index = traitsByFacets.get(facets);
  const result: string[] = [];
  const selected = parsed.conditions.flatMap((c) => (c.index?.trait ? [c.index.trait] : []));
  if (!index || !selected.length || !ranked.length || parsed.model) return result;
  const used = new Set(selected);
  const seen = new Set([normalize(raw)]);
  const termLabel = (t: SearchTrait) => (language === 'en' ? t.english : t.label);
  const first = ranked[0]!.entry;
  function offer(label: string, entry: Entry) {
    const key = normalize(label);
    if (result.length === 3 || label.length > 120 || seen.has(key)) return;
    const next = parseQuery(label, facets, custom);
    if (
      !parsed.conditions.every((c) => next.labels.includes(c.label)) ||
      !parsed.terms.every((term) => next.terms.includes(term)) ||
      !phrasePredicate(label, next)(entry)
    )
      return;
    seen.add(key);
    result.push(label[0]!.toLocaleUpperCase(language) + label.slice(1));
  }
  offer(base, first);
  const watch = first.row.department === 'satovi';
  const hasPrice = parsed.conditions.some(
    (c) => c.index?.max !== undefined || c.index?.min !== undefined
  );
  if (watch && !hasPrice && used.size >= 2) {
    const cheapest = ranked.reduce((a, b) =>
      a.entry.row.price <= b.entry.row.price ? a : b
    ).entry;
    const ceiling = Math.ceil(cheapest.row.price / 500_000) * 5000;
    if (ceiling > 0)
      offer(base + (language === 'en' ? ' under ' : ' do ') + ceiling + ' RSD', cheapest);
  }
  // Prefer a named series, then the movement or material already present on the row.
  const kinds = ['collection', 'brand', 'movement', 'material'] as const;
  for (const kind of kinds) {
    if (selected.some((t) => t.kind === kind)) continue;
    for (const { entry } of ranked.slice(0, 24)) {
      for (const trait of index.facts.get(entry.row) ?? []) {
        if (trait.kind !== kind || used.has(trait)) continue;
        if (departments.some((department) => department === canonical(trait.label))) continue;
        if (index.aliases.get(normalize(prepareQuery(trait.label))) !== trait) continue;
        used.add(trait);
        const label = termLabel(trait);
        // Preserve a trailing price expression, including the shopper's own ceiling.
        const bound =
          /\s+(?:do|ispod|od|preko|under|below|over|above|from|izme(?:đ|dj)u|between)\s+\d.*$/iu.exec(
            base
          );
        const withoutPrice = bound ? base.slice(0, bound.index) : base;
        const extended =
          kind === 'brand' && selected.some((t) => t.kind === 'collection')
            ? label + ' ' + withoutPrice
            : withoutPrice + ' ' + label;
        const next = extended + (bound?.[0] ?? '');
        offer(next, entry);
        if (result.length === 3) return result;
      }
    }
  }
  return result;
}

function suggestedSearches(
  raw: string,
  effective: string,
  entries: Entry[],
  ranked: readonly RankedEntry[],
  facets: Facet[],
  synonyms: SearchSynonym[],
  preferred: string,
  language: 'sr' | 'en'
) {
  const prefix = normalize(raw)
    .replace(/^(?:(?:trazim|zelim|treba mi|molim vas|i am looking for|i want|looking for)\s+)+/, '')
    .replace(/\bsat(?=\s)/g, 'satovi');
  const result: string[] = [];
  const seen = new Set([prefix]);
  if (prefix.length < 2) return result;

  function offer(label: string | null | undefined, example?: Entry, semanticMatch = false) {
    if (!label || label.length > 120 || result.length >= 3) return;
    const key = normalize(label);
    if (seen.has(key) || (!semanticMatch && !(' ' + key).includes(' ' + prefix))) return;
    if (
      example
        ? phrasePredicate(label, parseQuery(label, facets, synonyms))(example)
        : phraseAvailable(label, entries, facets, synonyms)
    ) {
      result.push(label);
      seen.add(key);
    }
  }
  // Very short or ambiguous prefixes still get meaningful choices, without silently
  // applying one brand or series to the product list.
  if (!searchIdentifier(raw)) {
    for (const phrase of traitsByFacets.get(facets)?.phrases ?? []) {
      if (
        (!phrase.language || phrase.language === language) &&
        (' ' + phrase.key).includes(' ' + prefix)
      )
        offer(phrase.label, undefined, true);
      if (result.length === 3) return result;
    }
  }
  const natural = normalize(effective).replace(
    /^(?:(?:trazim|zelim|treba mi|molim vas|i am looking for|i want|looking for)\s+)+/,
    ''
  );
  const words = natural.split(' ');
  const reorderable = words.every(
    (word) =>
      colors.has(word) ||
      Object.hasOwn(adjectiveForms, word) ||
      (departments as readonly string[]).includes(word) ||
      ['brojcanik', 'kuciste', 'narukvica'].includes(word)
  );
  const choices = searchIdentifier(raw)
    ? normalizedStorefrontPhrases
    : catalogColorIndex(entries).phrases;
  // Once a price is specific, a longer number is a different budget.
  const bound = /\b(?:do|od|under|over|below|above)\s+(\d{3,})$/.exec(prefix);
  const phrases = choices
    .flatMap((phrase) => {
      if (phrase.language !== language) return [];
      if (bound && !phrase.meaning.split(' ').includes(bound[1]!)) return [];
      const rawMatch = (' ' + phrase.key).includes(' ' + prefix);
      const semantic =
        natural.length >= 2 &&
        ((' ' + phrase.meaning).includes(' ' + natural) ||
          (reorderable &&
            words.every((word) => (' ' + phrase.meaning + ' ').includes(' ' + word + ' '))));
      if (!rawMatch && !semantic) return [];
      const score =
        Number(rawMatch) * 4 +
        Number(phrase.department === preferred) * 2 +
        Number(phrase.key.startsWith(prefix));
      return [{ phrase, score }];
    })
    .sort((a, b) => b.score - a.score);
  for (const { phrase } of phrases) {
    offer(phrase.label, undefined, true);
    if (result.length === 3) return result;
  }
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

const watchRefinements = [
  ['sa metalnom narukvicom', 'with a metal bracelet'],
  ['sa kožnom narukvicom', 'with a leather strap'],
  ['sa automatskim mehanizmom', 'with an automatic movement'],
  ['sa silikonskom narukvicom', 'with a silicone strap'],
  ['sa kvarcnim mehanizmom', 'with a quartz movement'],
  ['sa datumom', 'with a date window'],
  ['sa narukvicom od titanijuma', 'with a titanium bracelet'],
  ['sa solarnim mehanizmom', 'with a solar movement']
] as const;

function indexEndings(phrases: string[], connector: RegExp) {
  const forms = new Set(phrases.flatMap((phrase) => [phrase, phrase.replace(connector, '')]));
  return [...forms].map((label) => ({ label, key: normalize(label) }));
}
const refinementEndings = {
  sr: indexEndings(
    [
      ...watchRefinements.map(([sr]) => sr),
      'sa narukvicom od silikona',
      'na stanju',
      ...Object.keys(colorForms).flatMap((color) =>
        ['narukvica', 'brojcanik', 'kuciste'].map((part) => colorPhrase(color, part))
      )
    ],
    /^sa /
  ),
  en: indexEndings([...watchRefinements.map(([, en]) => en), 'in stock'], /^with (?:an? )?/)
};

// Finish the longest overlapping phrase before offering another search condition.
function unfinishedRefinements(raw: string, language: 'sr' | 'en') {
  const endings = refinementEndings[language];
  for (const word of [...raw.matchAll(/\S+/gu)].slice(-5)) {
    const prefix = normalize(raw.slice(word.index));
    if (prefix.length < 2) continue;
    if (word.index === 0 && !prefix.includes(' ') && prefix.length < 3) return [];
    const matches = endings.filter((ending) => ending.key.startsWith(prefix));
    if (!matches.length) continue;
    if (matches.some((ending) => ending.key === prefix)) return [];
    const start = raw.slice(0, word.index);
    return matches.map((ending) => start + ending.label).filter((label) => label.length <= 120);
  }
  return [];
}

function completionQueries(
  base: string,
  baseParsed: Parsed,
  matching: readonly RankedEntry[],
  facets: Facet[],
  language: 'sr' | 'en',
  custom: SearchSynonym[]
) {
  const result: CatalogSearchResponse['completions'] = [];
  if (!base || !matching.length || /\b(?:bez|nije)\b/.test(prepareQuery(base, custom)))
    return result;
  const limit = 8;
  const seen = new Set<string>();
  function offer(root: string, addition: string, label: string) {
    const next = root + ' ' + addition;
    const key = normalize(label);
    if (result.length >= limit || next.length > 120 || seen.has(key)) return;
    const parsed = parseQuery(next, facets, custom);
    if (
      !baseParsed.terms.every((term) => parsed.terms.includes(term)) ||
      !baseParsed.labels.every((value) => parsed.labels.includes(value))
    )
      return;
    const extra = parsed.conditions.filter(
      (condition) => !baseParsed.labels.includes(condition.label)
    );
    const words = parsed.terms
      .filter((term) => !baseParsed.terms.includes(term))
      .map((term) => ({ term, code: compact(term) }));
    if (!extra.length && !words.length) return;
    const products = new Set<string>();
    for (const { entry } of matching) {
      if (
        parsed.tests.every((test) => test(entry.row)) &&
        words.every(({ term, code }) => keywordScore(entry, term, code) > 0)
      )
        products.add(entry.row.id);
    }
    if (products.size) {
      seen.add(key);
      result.push({ label, query: next, count: products.size });
    }
  }

  if (matching.some(({ entry }) => entry.row.department === 'satovi')) {
    const hasDepartment = baseParsed.conditions.some((c) => c.index?.department);
    const simple =
      !baseParsed.terms.length &&
      baseParsed.conditions.every(
        (c) =>
          c.index?.department === 'satovi' ||
          c.index?.gender ||
          (c.index?.color && c.label.startsWith('Boja:'))
      );
    const noun = language === 'sr' ? 'satovi' : 'watches';
    let root = hasDepartment ? base : base + ' ' + noun;
    if (simple) {
      const adjectives = baseParsed.conditions.flatMap(({ index }) => {
        if (index?.gender)
          return [
            language === 'sr'
              ? adjectiveForms[index.gender]![0]
              : index.gender === 'muski'
                ? "men's"
                : index.gender === 'zenski'
                  ? "women's"
                  : 'unisex'
          ];
        return index?.color
          ? [
              language === 'sr'
                ? colorForms[index.color]![0]
                : englishColors[index.color]!.toLowerCase()
            ]
          : [];
      });
      root = [...adjectives, noun].join(' ');
    }
    for (const [sr, en] of watchRefinements) {
      const addition = language === 'sr' ? sr : en;
      offer(root, addition, addition[0]!.toLocaleUpperCase(language) + addition.slice(1));
    }
  }
  const stock = language === 'sr' ? 'na stanju' : 'in stock';
  offer(base, stock, language === 'sr' ? 'Na stanju' : 'In stock');
  if (result.length < limit) {
    const counts = countCompletionFacets(facets, matching);
    const names = [...counts]
      .filter(([facet]) => facet.kind === 'brands' || facet.kind === 'collections')
      .sort((a, b) => b[1] - a[1]);
    for (const [facet] of names.slice(0, 24)) {
      offer(base, facet.option.label, facet.option.label);
      if (result.length === limit) break;
    }
  }
  return result;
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
  staff?: { contributorId?: string | undefined },
  disconnected?: () => boolean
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
  const matchStarted = performance.now();
  const matches = await pool.query<{
    id: string;
    name: string;
    variant_id: string;
    department: string;
    priority: number;
    in_stock: boolean;
  }>(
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
    ), matched AS (
    SELECT p.id, p.name, d.slug AS department, max(candidate.priority) AS priority,
      (array_agg(candidate.variant_id ORDER BY candidate.priority DESC, candidate.variant_id))[1] AS variant_id
    FROM candidates candidate
    JOIN products p ON p.id = candidate.id AND p.organization_id = $1
    JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id AND d.deleted_at IS NULL
    WHERE p.deleted_at IS NULL
      AND d.slug = ANY($3::text[]) AND ($4::text IS NULL OR d.slug = $4)
      AND ((p.active AND p.published AND EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id
        AND v.organization_id = p.organization_id AND v.deleted_at IS NULL AND v.active AND v.published))
        ${staff ? `OR (${hiddenWatch})` : ''})
    GROUP BY p.id, d.slug
    ), first_six AS (
      SELECT id, variant_id FROM matched ORDER BY priority DESC, name, id LIMIT 6
    ), stock AS (
      SELECT f.id, SUM(ib.quantity) > 0 AS in_stock
      FROM first_six f JOIN inventory_balances ib ON ib.organization_id=$1 AND ib.variant_id=f.variant_id
      GROUP BY f.id
    )
    SELECT m.*, COALESCE(stock.in_stock, false) AS in_stock FROM matched m
    LEFT JOIN stock ON stock.id=m.id ORDER BY m.priority DESC, m.name, m.id`,
    [
      organizationId,
      code,
      departments,
      input.department ?? null,
      ...(staff ? [staff.contributorId ?? null] : [])
    ]
  );
  recordSearchTiming('matching', performance.now() - matchStarted);
  // Unknown codes still receive the existing spelling corrections and fallback search.
  if (!matches.rows.length) return null;
  if (disconnected) await checkSearchConnection(disconnected);
  const suggestionsStarted = performance.now();
  const candidates = matches.rows
    .slice(0, 6)
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        Number(b.in_stock) - Number(a.in_stock) ||
        productNames.compare(a.name, b.name) ||
        a.id.localeCompare(b.id)
    );
  const querySuggestions = [...new Set(candidates.map((row) => row.name))]
    .filter((name) => name.length <= 120 && compact(name) !== code && compact(name).includes(code))
    .slice(0, 3);
  recordSearchTiming('suggestionBuild', performance.now() - suggestionsStarted);
  const cardsStarted = performance.now();
  const ids = candidates.map((row) => row.id);
  const projection = catalogGeneration.getStore();
  const { items } =
    projection && !staff
      ? {
          items: await projectedSearchCards(
            pool,
            projection,
            ids,
            candidates.map((row) => row.variant_id),
            input.compact === 'yes'
          )
        }
      : await new CatalogRepository(pool).listPublicProducts(
          { organizationId },
          {
            productIds: ids,
            variantIds: candidates.map((row) => row.variant_id),
            limit: ids.length,
            hiddenWatches: staff,
            thumbnailOnly: input.compact === 'yes'
          }
        );
  recordSearchTiming('cards', performance.now() - cardsStarted);
  if (!items.length) return null;
  const priority = new Map(candidates.map((row) => [row.id, row.priority]));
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
    querySuggestions,
    querySuggestionContexts: querySuggestions.map((label) => {
      const rows = matches.rows.filter((row) => row.name === label);
      const department = rows[0]?.department;
      const products = items.filter((item) => item.name === label);
      const brand = products[0]?.brand;
      return {
        label,
        ...(department && rows.every((row) => row.department === department) && { department }),
        ...(brand &&
          products.length === rows.length &&
          products.every((item) => item.brand === brand) && { brand })
      };
    }),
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
  timings?: string[],
  disconnected?: () => boolean
): Promise<CatalogSearchResponse> {
  let started = performance.now();
  let data =
    (await modelSnapshot(pool, organizationId, input, staff)) ??
    (await indexedSnapshot(pool, organizationId, staff));
  if (!data) {
    if (disconnected && input.mode === 'suggestions') await checkSearchConnection(disconnected);
    // Keep serving the catalog throughout the one-time background backfill.
    if (
      !input.facets &&
      !input.ranges &&
      input.min === undefined &&
      input.max === undefined &&
      input.stock !== 'yes' &&
      input.mode === 'suggestions'
    ) {
      const exact = await indexedModelSuggestions(pool, organizationId, input, staff, disconnected);
      if (exact) return exact;
    }
    data = await snapshot(pool, organizationId, staff, timings);
  }
  timings?.push(`snapshot;dur=${(performance.now() - started).toFixed(1)}`);
  started = performance.now();
  const results = input.mode === 'results';
  const responses = results ? searchResults : searchSuggestions;
  let cached = responses.get(data);
  if (!cached) {
    cached = new Map();
    responses.set(data, cached);
  }
  const { seed: _seed, ...searchInput } = input;
  const key = JSON.stringify(searchInput);
  const known = cached.get(key);
  const callerClosed = disconnected ?? (() => false);
  if (known && known.expires > Date.now()) {
    known.waiters.add(callerClosed);
    const result = await known.promise.finally(() => known.waiters.delete(callerClosed));
    timings?.push(`match;dur=${(performance.now() - started).toFixed(1)}`);
    return result;
  }
  const waiters = new Set([callerClosed]);
  const check =
    disconnected && input.mode === 'suggestions' && input.compact === 'yes'
      ? () => [...waiters].every((closed) => closed())
      : undefined;
  const ttl = results ? RESULT_PAGE_TTL : SUGGESTION_TTL;
  const snapshotUsed = data;
  const promise = searchSnapshot(pool, organizationId, input, data, staff, check);
  const entry = {
    waiters,
    // A slow card query is still shared while it is in flight.
    expires: snapshotUsed.expires,
    promise: promise.then((result) => {
      const cards = [
        ...result.items,
        ...result.similar.map((item) => item.product),
        ...result.recommendations
      ];
      let expires = Math.min(snapshotUsed.expires, Date.now() + ttl);
      for (const card of cards)
        for (const time of [card.saleValidUntil, card.nextSaleStartsAt]) {
          const boundary = Date.parse(time ?? '');
          if (Number.isFinite(boundary)) expires = Math.min(expires, boundary);
        }
      entry.expires = expires;
      result.cacheUntil = expires;
      return result;
    })
  };
  cached.set(key, entry);
  while (cached.size > (results ? 16 : 64)) cached.delete(cached.keys().next().value!);
  try {
    const result = await entry.promise;
    timings?.push(`match;dur=${(performance.now() - started).toFixed(1)}`);
    return result;
  } catch (error) {
    if (cached.get(key) === entry) cached.delete(key);
    throw error;
  } finally {
    waiters.delete(callerClosed);
  }
}
type SearchFilterGroup = NonNullable<CatalogSearchResponse['filterGroups']>[number];

function applyResultFilters(rows: readonly RankedEntry[], facets: Facet[], input: SearchQuery) {
  if (
    input.mode !== 'results' &&
    !input.facets &&
    !input.ranges &&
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
  const numericValues = new Map<string, Set<number>>();
  const rangeParams = new URLSearchParams(input.ranges);
  const rangeTests = new Map<string, (row: SearchRow) => boolean>();
  for (const [key, bounds] of rangeParams) {
    const edges = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(bounds);
    const choices = facets.filter(
      (f) => f.node.style === 'range' && f.department + ':' + f.node.id === key
    );
    if (!edges || Number(edges[1]) > Number(edges[2]) || !choices.length)
      return { rows: [], groups: [], availableCount: 0 };
    const allowed = new Set(
      choices
        .flatMap((f) => f.option.conditions.flatMap((c) => c.values))
        .filter((raw) => {
          const value = parseFloat(raw.replace(',', '.'));
          return value >= Number(edges[1]) && value <= Number(edges[2]);
        })
    );
    const { department, node } = choices[0]!;
    rangeTests.set(
      key,
      (row) =>
        row.department === department && values(row, node.sources[0]!).some((v) => allowed.has(v))
    );
  }
  let priceCeiling = 0;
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
    const missed = [...requested]
      .filter(([, group]) =>
        group[0]?.node.match === 'all'
          ? !group.every((facet) => optionMatches(row, facet))
          : !group.some((facet) => optionMatches(row, facet))
      )
      .map(([key]) => key);
    for (const [key, matches] of rangeTests) if (!matches(row)) missed.push(key);
    if (!missed.length && !outOfStock) priceCeiling = Math.max(priceCeiling, row.price / 100);
    if (
      input.mode === 'results' &&
      Number(belowMin) + Number(aboveMax) + Number(outOfStock) + missed.length === 1
    ) {
      const key = belowMin ? 'min' : aboveMax ? 'max' : outOfStock ? 'stock' : missed[0]!;
      let products = singleMisses.get(key);
      if (!products) singleMisses.set(key, (products = new Set()));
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
      if (missed.length && missed[0] !== groupKey) continue;
      if (facet.node.style === 'range') {
        let numbers = numericValues.get(groupKey);
        if (!numbers) numericValues.set(groupKey, (numbers = new Set()));
        for (const c of facet.option.conditions)
          for (const v of values(row, c.source)) {
            const n = parseFloat(v.replace(',', '.'));
            if (c.values.includes(v) && Number.isFinite(n)) numbers.add(n);
          }
        continue;
      }
      if (
        facet.node.match === 'all' &&
        requested.get(groupKey)?.some((other) => other !== facet && !optionMatches(row, other))
      )
        continue;
      let ids = counts.get(id);
      if (!ids) {
        ids = new Set();
        counts.set(id, ids);
      }
      ids.add(row.id);
    }
  }
  for (const [id, facet] of options) {
    const key = `${facet.department}:${facet.node.id}`;
    const selected = requested.get(key)?.includes(facet);
    const count = counts.get(id)?.size ?? 0;
    if (!selected && !count && !numericValues.has(key) && !rangeTests.has(key)) continue;
    let group = groups.get(key);
    if (!group) {
      group = {
        id: key,
        label: facet.node.title,
        options: [],
        display: filterDisplay(facet.department, facet.node),
        parents: facet.parents.map((node) => filterDisplay(facet.department, node)),
        ...(facet.node.style === 'range'
          ? { numbers: [...(numericValues.get(key) ?? [])].sort((a, b) => a - b) }
          : {})
      };
      groups.set(key, group);
    }
    if (facet.node.style !== 'range') {
      const { color, image } = facet.option;
      group.options.push({
        id,
        label: facet.option.label,
        count,
        ...(color && { color }),
        ...(image && { image })
      });
    }
  }
  const filterRelaxations: NonNullable<CatalogSearchResponse['filterRelaxations']> = [];
  if (!matched.length) {
    for (const [key, products] of singleMisses) {
      const group = requested.get(key);
      if (group?.length) {
        filterRelaxations.push({
          parameter: 'filter',
          label: group[0]!.node.title,
          values: group.map((f) => key + ':' + f.option.id),
          count: products.size
        });
      } else if (key === 'min' || key === 'max' || key === 'stock') {
        const label =
          key === 'min' ? 'Minimalna cena' : key === 'max' ? 'Maksimalna cena' : 'Na stanju';
        filterRelaxations.push({ parameter: key, label, values: [], count: products.size });
      }
    }
    filterRelaxations.sort((a, b) => b.count - a.count);
  }
  return {
    rows: matched,
    groups: [...groups.values()],
    availableCount: available.size,
    filterRelaxations,
    priceCeiling
  };
}

function uniqueProducts(rows: readonly RankedEntry[]) {
  const ids = new Set<string>();
  return rows.filter(({ entry }) => {
    if (ids.has(entry.row.id)) return false;
    ids.add(entry.row.id);
    return true;
  });
}

type SuggestionRows = Pick<
  CatalogSearchResponse,
  'intent' | 'groups' | 'corrections' | 'relaxations' | 'querySuggestions'
>;

function compactRows(data: SuggestionRows, hasProduct: boolean) {
  let remaining = 6;
  const take = <T>(list: T[], limit: number) => {
    const items = list.slice(0, Math.max(0, Math.min(remaining, limit)));
    remaining -= items.length;
    return items;
  };
  const querySuggestions = take(data.querySuggestions || [], 3);
  const productSlot = Number(hasProduct);
  const groups: CatalogSearchResponse['groups'] = { brands: [], collections: [], attributes: [] };
  if (data.intent !== 'products') {
    const order =
      data.intent === 'collections'
        ? (['collections', 'brands'] as const)
        : (['brands', 'collections'] as const);
    for (const kind of order)
      groups[kind] = take(data.groups[kind], Math.min(2, remaining - productSlot));
    groups.attributes = take(data.groups.attributes, Math.min(1, remaining - productSlot));
  }
  const corrections = take(data.corrections, remaining - productSlot);
  const relaxations = take(data.relaxations || [], remaining - productSlot);
  return { groups, querySuggestions, corrections, relaxations };
}

export function searchResponseBody(data: CatalogSearchResponse, compact: boolean) {
  if (!compact) return data;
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
  const rows = compactRows(data, data.items.length > 0);
  const items = data.items.slice(0, 6).map(card);
  const similar = data.similar
    .slice(0, 6 - items.length)
    .map((item) => ({ ...item, product: card(item.product) }));
  return { ...data, ...rows, items, similar, recommendations: [], filterGroups: undefined };
}
type SearchHit = { id: string; variantId?: string | undefined };
interface SearchMatches {
  response: Omit<CatalogSearchResponse, 'items' | 'similar' | 'nextCursor'>;
  hits: SearchHit[];
  similar: Array<SearchHit & { reason: string }>;
  cursorKey: string;
}

// A snapshot belongs to a single organization and visibility scope. Replacing
// the snapshot after an index or settings change also replaces its rankings.
const resultMatches = new WeakMap<Snapshot, Map<string, Promise<SearchMatches>>>();
async function searchSnapshot(
  pool: Pool,
  organizationId: string,
  input: SearchQuery,
  data: Snapshot,
  staff?: { contributorId?: string | undefined },
  disconnected?: () => boolean
): Promise<CatalogSearchResponse> {
  let matches: SearchMatches;
  if (input.mode === 'results') {
    let cache = resultMatches.get(data);
    if (!cache) {
      cache = new Map<string, Promise<SearchMatches>>();
      resultMatches.set(data, cache);
    }
    const { page: _page, cursor: _cursor, seed: _seed, ...criteria } = input;
    const key = JSON.stringify(criteria);
    let pending = cache.get(key);
    if (!pending) {
      pending = matchSearch(organizationId, input, data, staff);
      cache.set(key, pending);
      if (cache.size > 32) cache.delete(cache.keys().next().value!);
    }
    try {
      matches = await pending;
    } catch (error) {
      if (cache.get(key) === pending) cache.delete(key);
      throw error;
    }
  } else {
    matches = await matchSearch(organizationId, input, data, staff, disconnected);
  }
  if (disconnected) await checkSearchConnection(disconnected);
  return loadSearchCards(pool, organizationId, input, matches, staff);
}

async function matchSearch(
  organizationId: string,
  input: SearchQuery,
  data: Snapshot,
  staff?: { contributorId?: string | undefined },
  disconnected?: () => boolean
): Promise<SearchMatches> {
  if (disconnected) await checkSearchConnection(disconnected);
  const matchingStarted = performance.now();
  const instant =
    input.phase === 'instant' && input.mode === 'suggestions' && input.compact === 'yes';
  let departmentsCache = scopes.get(data);
  if (!departmentsCache) {
    departmentsCache = new Map();
    scopes.set(data, departmentsCache);
  }
  const scopeKey = input.department || '';
  let scoped = departmentsCache.get(scopeKey);
  if (!scoped) {
    const entries = input.department
      ? data.entries.filter((entry) => entry.row.department === input.department)
      : data.entries;
    const resultFacets = input.department
      ? data.facets.filter((f) => f.department === input.department)
      : data.facets;
    scoped = { entries, resultFacets, facets: searchFacets(entries, resultFacets) };
    departmentsCache.set(scopeKey, scoped);
  }
  const { entries: scope, facets, resultFacets } = scoped;
  const raw = input.q.length >= 2 ? input.q : '';
  const find = (p: Parsed, q: string) => rankEntries(scope, p, q);
  const code = searchIdentifier(raw);
  function directMatches(query: string, identifier = searchIdentifier(query)) {
    const effective = prepareQuery(query, data.synonyms);
    const parsed = parseQuery(query, facets, data.synonyms);
    if (identifier) {
      const exact = scope.filter((entry) => entry.codes.includes(identifier));
      if (exact.length || !parsed.conditions.length) {
        // An exact variant SKU takes precedence over a shared product name.
        const specific = exact.filter(
          ({ row }) => compact(row.sku) === identifier || compact(row.mpn) === identifier
        );
        const productIds = new Set(specific.map(({ row }) => row.id));
        const candidates = exact.length
          ? [...specific, ...exact.filter(({ row }) => !productIds.has(row.id))]
          : scope.filter((entry) => entry.codes.some((value) => value.includes(identifier)));
        const model = {
          tests: [],
          terms: [identifier],
          labels: [],
          conditions: [],
          model: identifier
        };
        return {
          effective: identifier,
          parsed: model,
          ranked: rankEntries(candidates, model, identifier)
        };
      }
    }
    return { effective, parsed, ranked: query ? find(parsed, effective) : [] };
  }
  let { effective, parsed, ranked } = directMatches(raw, code);
  let completedInput = raw;
  let appliedCorrection: CatalogSearchResponse['appliedCorrection'] = null;
  if (input.literal !== 'yes' && !code && !parsed.model && parsed.terms.length) {
    const words = predictionWords(facets);
    const replacements = new Map<string, string>();
    let misspelling = false;
    for (const term of parsed.terms) {
      const prefix = words.predict(term, false);
      const target = prefix ?? (!ranked.length ? words.predict(term, true) : undefined);
      if (!target || target === term) continue;
      // An exact model, product word or brand takes precedence over a longer attribute.
      if (
        ranked.some(
          ({ entry }) =>
            entry.codes.includes(term) ||
            entry.name.split(' ').includes(term) ||
            entry.brand.split(' ').includes(term)
        )
      )
        continue;
      replacements.set(term, target);
      if (!prefix) misspelling = true;
    }
    if (replacements.size) {
      const candidate = effective.replace(/\b[a-z]+\b/g, (term) => replacements.get(term) ?? term);
      const next = parseQuery(candidate, facets);
      const matches = find(next, candidate);
      if (matches.length) {
        effective = candidate;
        parsed = next;
        ranked = matches;
        completedInput = raw.replace(/[\p{L}]+/gu, (word) => {
          const target = replacements.get(normalize(word));
          if (!target) return word;
          const trait = traitsByFacets.get(facets)?.aliases.get(target);
          return trait
            ? input.language === 'en'
              ? trait.english
              : trait.label
            : displayValue(target);
        });
        if (misspelling)
          appliedCorrection = {
            original: raw,
            query: candidate,
            label: displaySearchQuery(candidate, facets)
          };
      }
    }
  }
  const searchable =
    parsed.terms.length > 0 || parsed.conditions.length > 0 || Boolean(parsed.model);
  const exactEmpty = Boolean(raw && searchable && !ranked.length);
  const assist = exactEmpty && !instant && parsed.terms.length > 0;
  const fixes = assist
    ? await wordCorrections(raw, scope, facets, data.synonyms, disconnected)
    : [];
  const corrected: Array<{ label: string; query: string }> = [];
  if (assist) {
    // Apply only unambiguous word corrections that actually yield matching catalog products.
    let candidate = effective;
    for (let pass = 0; !code && pass < 4; pass++) {
      const options =
        pass === 0 ? fixes : await wordCorrections(candidate, scope, facets, [], disconnected);
      const safe = options.find((f) => f.safe && f.query !== candidate);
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
      if (disconnected) await checkSearchConnection(disconnected);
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
          if (disconnected) await checkSearchConnection(disconnected);
          const options =
              depth === 0
                ? fixes
                : await wordCorrections(node.query, scope, facets, [], disconnected),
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
    corrected.push(...(await modelCorrections(effective, parsed, scope, disconnected)));
  }
  const filtered = applyResultFilters(ranked, resultFacets, input);
  ranked = filtered.rows;
  // A color or gender alone describes many departments. Use the catalog the
  // shopper is browsing to break relevance ties. Keep other departments searchable.
  const broadAttribute =
    !parsed.model &&
    !parsed.terms.length &&
    parsed.conditions.some((condition) => condition.index?.color || condition.index?.gender);
  const preferred = input.department ?? input.preferDepartment ?? 'satovi';
  const departmentPriority = (row: SearchRow) =>
    Number(broadAttribute && row.department === preferred);
  const compare = (a: RankedEntry, b: RankedEntry) => {
    const price = a.entry.row.price - b.entry.row.price;
    if (input.sort !== 'relevance' && price) return input.sort === 'price_asc' ? price : -price;
    return (
      departmentPriority(b.entry.row) - departmentPriority(a.entry.row) ||
      Number(broadAttribute && b.entry.row.in_stock) -
        Number(broadAttribute && a.entry.row.in_stock) ||
      b.score - a.score ||
      Number(b.entry.row.in_stock) - Number(a.entry.row.in_stock) ||
      productNames.compare(a.entry.row.name, b.entry.row.name) ||
      a.entry.row.id.localeCompare(b.entry.row.id) ||
      (a.entry.row.variant_id || '').localeCompare(b.entry.row.variant_id || '')
    );
  };
  // Rank each product by its best matching variant, including the selected sort order.
  const bestVariants = new Map<string, RankedEntry>();
  for (const match of ranked) {
    const id = match.entry.row.id;
    const previous = bestVariants.get(id);
    if (!previous || compare(match, previous) < 0) bestVariants.set(id, match);
  }
  ranked = [...bestVariants.values()].sort(compare);
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        organizationId,
        input.q,
        effective,
        input.department,
        input.preferDepartment,
        input.sort,
        input.literal,
        input.facets,
        input.stock,
        input.min,
        input.max,
        ...(input.ranges ? [input.ranges] : []),
        ...(staff ? [staff.contributorId ?? 'staff'] : [])
      ])
    )
    .digest('hex')
    .slice(0, 24);
  // Similar products relax exactly one explicit condition. Never silently relax codes or words.
  const relaxations: NonNullable<CatalogSearchResponse['relaxations']> = [];
  const alternatives: Array<{
    id: string;
    variantId?: string | undefined;
    reason: string;
    score: number;
  }> = [];
  if (
    !instant &&
    raw &&
    !parsed.conditions.some((condition) => condition.index?.trait) &&
    parsed.conditions.length &&
    (input.compact !== 'yes' || !ranked.length)
  ) {
    const includedIds = new Set(ranked.map((result) => result.entry.row.id));
    for (let i = 0; i < parsed.conditions.length; i++) {
      if (disconnected) await checkSearchConnection(disconnected);
      const condition = parsed.conditions[i]!;
      if (!ranked.length && condition.query.length >= 2 && condition.query !== effective) {
        const { ranked: rows } = directMatches(condition.query);
        const count = uniqueProducts(
          applyResultFilters(rows, resultFacets, { ...input, mode: 'suggestions' }).rows
        ).length;
        if (count && !relaxations.some((item) => item.query === condition.query))
          relaxations.push({ label: condition.label, query: condition.query, count });
      }
      if (
        parsed.model ||
        departments.some((d) => d === normalize(condition.label)) ||
        parsed.conditions[i]!.label === 'Na stanju' ||
        /^(Bez|Isključena boja)/.test(parsed.conditions[i]!.label)
      )
        continue;
      const relaxed = {
        ...parsed,
        tests: parsed.tests.filter((_, j) => j !== i),
        conditions: parsed.conditions.filter((_, j) => j !== i)
      };
      if (!relaxed.terms.length && !relaxed.conditions.length) continue;
      const broader = uniqueProducts(
        applyResultFilters(find(relaxed, effective), resultFacets, {
          ...input,
          mode: 'suggestions'
        }).rows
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
  recordSearchTiming('matching', performance.now() - matchingStarted);
  if (disconnected) await checkSearchConnection(disconnected);
  const suggestionsStarted = performance.now();
  const groups = parsed.model
    ? { brands: [], collections: [], attributes: [] }
    : suggestions(facets, raw ? ranked.map((v) => v.entry) : scope, canonical(effective));
  const intent = parsed.model
    ? 'products'
    : groups.brands.length
      ? 'brands'
      : groups.collections.length
        ? 'collections'
        : 'products';
  let querySuggestions: string[] = [];
  const unfinished =
    raw && input.mode === 'suggestions' && !parsed.model && input.literal !== 'yes'
      ? unfinishedRefinements(raw, input.language)
      : [];
  if (raw && input.mode === 'suggestions') {
    // With an unfinished price, predict the rest of the query. The product list
    // still uses the actual number the shopper typed.
    const pendingPrice = /\s+(?:do|ispod|under|below)(?:\s+(\d{1,2}))?$/iu.exec(raw.trim());
    if (unfinished.length) {
      for (const label of unfinished) {
        if (hasPhraseMatch(label, scope, facets, data.synonyms))
          querySuggestions.push(label[0]!.toLocaleUpperCase(input.language) + label.slice(1));
        if (querySuggestions.length === 3) break;
      }
    } else if (pendingPrice && (!pendingPrice[1] || !ranked.length) && input.literal !== 'yes') {
      const base = raw.slice(0, pendingPrice.index);
      const prior = directMatches(base);
      if (prior.parsed.conditions.some((c) => c.index?.trait)) {
        const candidates = applyResultFilters(prior.ranked, resultFacets, input).rows;
        if (candidates.length) {
          const cheapest = candidates.reduce((a, b) =>
            a.entry.row.price <= b.entry.row.price ? a : b
          );
          for (const ceiling of [5000, 10000, 15000, 20000, 25000, 30000, 50000, 100000, 200000]) {
            if (
              ceiling * 100 < cheapest.entry.row.price ||
              !String(ceiling).startsWith(pendingPrice[1] ?? '')
            )
              continue;
            const label = base + (input.language === 'en' ? ' under ' : ' do ') + ceiling + ' RSD';
            if (
              label.length <= 120 &&
              phrasePredicate(label, parseQuery(label, facets, data.synonyms))(cheapest.entry)
            )
              querySuggestions.push(label);
            if (querySuggestions.length === 3) break;
          }
        }
      }
    } else {
      querySuggestions = traitSuggestions(
        completedInput,
        raw,
        parsed,
        ranked,
        facets,
        data.synonyms,
        input.language
      );
    }
    if (querySuggestions.length < 3) {
      const existing = suggestedSearches(
        raw,
        effective,
        scope,
        ranked,
        facets,
        data.synonyms,
        preferred,
        input.language
      );
      const seen = new Set(querySuggestions.map(normalize));
      for (const label of existing) {
        if (!seen.has(normalize(label))) querySuggestions.push(label);
        if (querySuggestions.length === 3) break;
      }
    }
  }
  const corrections = corrected.slice(0, 3);
  const completions =
    raw && !parsed.model && !unfinished.length && input.mode === 'suggestions'
      ? completionQueries(
          completedInput,
          parsed,
          filtered.rows,
          facets,
          input.language,
          data.synonyms
        )
      : [];
  for (const { query } of completions) {
    if (querySuggestions.length >= 3) break;
    if (!querySuggestions.some((label) => normalize(label) === normalize(query))) {
      querySuggestions.push(query[0]!.toLocaleUpperCase(input.language) + query.slice(1));
    }
  }
  const querySuggestionContexts = querySuggestions.map((label) => {
    const conditions = parseQuery(label, facets, data.synonyms).conditions;
    const traits = conditions.flatMap((c) => (c.index?.trait ? [c.index.trait] : []));
    const brandTrait = traits.find((trait) => trait.kind === 'brand');
    const collection = traits.find((trait) => trait.kind === 'collection');
    const department =
      input.department ||
      conditions.find((c) => c.index?.department)?.index?.department ||
      collection?.department ||
      brandTrait?.department ||
      traits.find((trait) => trait.department)?.department;
    const brand = brandTrait?.label || collection?.brand;
    return {
      label,
      ...(department && { department }),
      ...(brand && { brand }),
      ...(collection && { collection: collection.label })
    };
  });
  const hits = input.mode === 'results' ? ranked : ranked.slice(0, 6);
  recordSearchTiming('suggestionBuild', performance.now() - suggestionsStarted);
  return {
    hits: hits.map(({ entry }) => ({ id: entry.row.id, variantId: entry.row.variant_id })),
    similar: alternatives.slice(0, 6),
    cursorKey: key,
    response: {
      needsAssistance:
        instant &&
        Boolean(
          raw &&
          !ranked.length &&
          (parsed.terms.length ||
            (parsed.conditions.length &&
              !parsed.conditions.some((condition) => condition.index?.trait)))
        ),
      query: input.q,
      normalizedQuery: canonical(effective),
      revision: data.revision,
      recognized: parsed.labels,
      conditions: parsed.conditions.map(({ id, label, query }) => ({ id, label, query })),
      appliedCorrection,
      completions,
      intent,
      groups,
      querySuggestions,
      ...(querySuggestionContexts.length > 0 && { querySuggestionContexts }),
      filterGroups: filtered.groups,
      ...(input.mode === 'results' && { priceCeiling: filtered.priceCeiling ?? 0 }),
      availableCount: filtered.availableCount,
      filterRelaxations: filtered.filterRelaxations ?? [],
      relaxations,
      total: ranked.length,
      departments: departments.map((d) => ({
        id: d,
        count: ranked.filter((v) => v.entry.row.department === d).length
      })),
      corrections,
      recommendations: [],
      message:
        raw && !ranked.length
          ? parsed.model
            ? 'Nemamo taj model ili oznaka nije tačno ukucana.'
            : 'Nema rezultata koji ispunjavaju sve uslove.'
          : null
    }
  };
}

async function loadSearchCards(
  pool: Pool,
  organizationId: string,
  input: SearchQuery,
  matches: SearchMatches,
  staff?: { contributorId?: string | undefined }
): Promise<CatalogSearchResponse> {
  const numbered = input.mode === 'results' && input.page !== undefined;
  const size = numbered ? 32 : input.mode === 'results' ? 24 : 6;
  const page = Math.min(input.page ?? 1, Math.max(1, Math.ceil(matches.response.total / size)));
  const offset = numbered
    ? (page - 1) * size
    : input.mode === 'results'
      ? cursorOffset(input.cursor, matches.cursorKey)
      : 0;
  const visible = matches.hits.slice(offset, offset + size);
  const selected = visible.map((hit) => hit.id);
  const nearby = matches.similar.slice(
    0,
    input.compact === 'yes' && input.mode === 'suggestions' ? 6 - selected.length : 6
  );
  const cardsStarted = performance.now();
  const ids = [...new Set([...selected, ...nearby.map((a) => a.id)])];
  const variantIds = [...visible.map((v) => v.variantId), ...nearby.map((v) => v.variantId)].filter(
    (id): id is string => Boolean(id)
  );
  const projection = catalogGeneration.getStore();
  const cards = ids.length
    ? projection && !staff
      ? await projectedSearchCards(pool, projection, ids, variantIds, input.compact === 'yes')
      : (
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
  if (ids.length) recordSearchTiming('cards', performance.now() - cardsStarted);
  const byId = new Map(cards.map((card) => [card.productId, card]));
  const ordered = (keys: string[]) => keys.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  return {
    ...matches.response,
    ...(numbered && { page, perPage: size }),
    items: ordered(selected),
    similar: nearby.flatMap((hit) =>
      byId.has(hit.id) ? [{ product: byId.get(hit.id)!, reason: hit.reason }] : []
    ),
    nextCursor:
      offset + size < matches.response.total
        ? Buffer.from(JSON.stringify({ key: matches.cursorKey, offset: offset + size })).toString(
            'base64url'
          )
        : null
  };
}
