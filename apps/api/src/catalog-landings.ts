import { scalarText } from './scalar-text.js';
import type { Node } from './catalog-page.js';
export interface Landing {
  path: string;
  title: string;
  titleEn: string;
  description: string;
  descriptionEn: string;
  brand?: string;
  gender?: string;
  series?: string;
  movement?: string;
  display?: string;
}
// Keep definitions aligned with dajashopweb/src/data/catalogLandings.js.
export const catalogLandings: Landing[] = [
  {
    path: '/orient-bambino',
    title: 'Orient Bambino satovi',
    titleEn: 'Orient Bambino watches',
    description:
      'Pregledajte Orient Bambino satove. Uporedite dimenzije, staklo, mehanizam i cenu prikazanih modela i otvorite detalje sata koji vam odgovara.',
    descriptionEn:
      'Explore Orient Bambino watches. Compare case dimensions, crystal, movement and prices, then view the details of your preferred model.',
    brand: 'ORIENT',
    series: 'Bambino'
  },
  {
    path: '/orient-kamasu',
    title: 'Orient Kamasu satovi',
    titleEn: 'Orient Kamasu watches',
    description:
      'Pregledajte Orient Kamasu satove. Uporedite dimenzije, staklo, mehanizam i cenu prikazanih modela i otvorite detalje sata koji vam odgovara.',
    descriptionEn:
      'Explore Orient Kamasu watches. Compare case dimensions, crystal, movement and prices, then view the details of your preferred model.',
    brand: 'ORIENT',
    series: 'Kamasu'
  },
  {
    path: '/orient-mako',
    title: 'Orient Mako satovi',
    titleEn: 'Orient Mako watches',
    description:
      'Pregledajte Orient Mako satove. Uporedite dimenzije, staklo, mehanizam i cenu prikazanih modela i otvorite detalje sata koji vam odgovara.',
    descriptionEn:
      'Explore Orient Mako watches. Compare case dimensions, crystal, movement and prices, then view the details of your preferred model.',
    brand: 'ORIENT',
    series: 'Mako'
  },
  {
    path: '/orient-sun-and-moon',
    title: 'Orient Sun and Moon satovi',
    titleEn: 'Orient Sun and Moon watches',
    description:
      'Pregledajte Orient Sun and Moon satove. Uporedite dimenzije, staklo, mehanizam i cenu prikazanih modela i otvorite detalje sata koji vam odgovara.',
    descriptionEn:
      'Explore Orient Sun and Moon watches. Compare case dimensions, crystal, movement and prices, then view the details of your preferred model.',
    brand: 'ORIENT',
    series: 'Sun and Moon'
  },
  {
    path: '/daniel-klein-muski-satovi',
    title: 'Daniel Klein muški satovi',
    titleEn: "Daniel Klein men's watches",
    description:
      'Pregledajte Daniel Klein muški satove. Uporedite izgled, dimenzije, narukvicu i cenu dostupnih modela u DajaShop katalogu.',
    descriptionEn:
      "Explore Daniel Klein men's watches. Compare designs, dimensions, straps and prices in the DajaShop catalogue.",
    brand: 'DANIEL KLEIN',
    gender: 'Muški'
  },
  {
    path: '/daniel-klein-zenski-satovi',
    title: 'Daniel Klein ženski satovi',
    titleEn: "Daniel Klein women's watches",
    description:
      'Pregledajte Daniel Klein ženski satove. Uporedite izgled, dimenzije, narukvicu i cenu dostupnih modela u DajaShop katalogu.',
    descriptionEn:
      "Explore Daniel Klein women's watches. Compare designs, dimensions, straps and prices in the DajaShop catalogue.",
    brand: 'DANIEL KLEIN',
    gender: 'Ženski'
  },
  {
    path: '/qq-muski-satovi',
    title: 'Q&Q muški satovi',
    titleEn: "Q&Q men's watches",
    description:
      'Pregledajte Q&Q muški satove. Uporedite izgled, dimenzije, narukvicu i cenu dostupnih modela u DajaShop katalogu.',
    descriptionEn:
      "Explore Q&Q men's watches. Compare designs, dimensions, straps and prices in the DajaShop catalogue.",
    brand: 'Q&Q',
    gender: 'Muški'
  },
  {
    path: '/qq-zenski-satovi',
    title: 'Q&Q ženski satovi',
    titleEn: "Q&Q women's watches",
    description:
      'Pregledajte Q&Q ženski satove. Uporedite izgled, dimenzije, narukvicu i cenu dostupnih modela u DajaShop katalogu.',
    descriptionEn:
      "Explore Q&Q women's watches. Compare designs, dimensions, straps and prices in the DajaShop catalogue.",
    brand: 'Q&Q',
    gender: 'Ženski'
  },
  {
    path: '/casio-muski-satovi',
    title: 'Casio muški satovi',
    titleEn: "Casio men's watches",
    description:
      'Pregledajte Casio muški satove. Uporedite izgled, dimenzije, narukvicu i cenu dostupnih modela u DajaShop katalogu.',
    descriptionEn:
      "Explore Casio men's watches. Compare designs, dimensions, straps and prices in the DajaShop catalogue.",
    brand: 'CASIO',
    gender: 'Muški'
  },
  {
    path: '/casio-zenski-satovi',
    title: 'Casio ženski satovi',
    titleEn: "Casio women's watches",
    description:
      'Pregledajte Casio ženski satove. Uporedite izgled, dimenzije, narukvicu i cenu dostupnih modela u DajaShop katalogu.',
    descriptionEn:
      "Explore Casio women's watches. Compare designs, dimensions, straps and prices in the DajaShop catalogue.",
    brand: 'CASIO',
    gender: 'Ženski'
  },
  {
    path: '/casio-g-shock',
    title: 'Casio G-Shock satovi',
    titleEn: 'Casio G-Shock watches',
    description:
      'Pregledajte Casio G-Shock satove i uporedite dimenzije, funkcije i cenu. Potvrđene karakteristike potražite na stranici svakog modela.',
    descriptionEn:
      'Explore Casio G-Shock watches and compare dimensions, features and prices. See each product page for its confirmed specifications.',
    brand: 'CASIO',
    series: 'G-Shock'
  },
  {
    path: '/casio-edifice',
    title: 'Casio Edifice satovi',
    titleEn: 'Casio Edifice watches',
    description:
      'Pregledajte Casio Edifice satove i uporedite dimenzije, funkcije i cenu. Potvrđene karakteristike potražite na stranici svakog modela.',
    descriptionEn:
      'Explore Casio Edifice watches and compare dimensions, features and prices. See each product page for its confirmed specifications.',
    brand: 'CASIO',
    series: 'Edifice'
  },
  {
    path: '/casio-vintage',
    title: 'Casio Vintage satovi',
    titleEn: 'Casio Vintage watches',
    description:
      'Pregledajte Casio Vintage satove i uporedite dimenzije, funkcije i cenu. Potvrđene karakteristike potražite na stranici svakog modela.',
    descriptionEn:
      'Explore Casio Vintage watches and compare dimensions, features and prices. See each product page for its confirmed specifications.',
    brand: 'CASIO',
    series: 'Vintage'
  },
  {
    path: '/casio-mtp',
    title: 'Casio MTP satovi',
    titleEn: 'Casio MTP watches',
    description:
      'Pregledajte Casio MTP satove i uporedite dimenzije, funkcije i cenu. Potvrđene karakteristike potražite na stranici svakog modela.',
    descriptionEn:
      'Explore Casio MTP watches and compare dimensions, features and prices. See each product page for its confirmed specifications.',
    brand: 'CASIO',
    series: 'MTP'
  },
  {
    path: '/casio-duro',
    title: 'Casio Duro satovi',
    titleEn: 'Casio Duro watches',
    description:
      'Pregledajte Casio Duro satove i uporedite dimenzije, funkcije i cenu. Potvrđene karakteristike potražite na stranici svakog modela.',
    descriptionEn:
      'Explore Casio Duro watches and compare dimensions, features and prices. See each product page for its confirmed specifications.',
    brand: 'CASIO',
    series: 'Duro'
  },
  {
    path: '/automatski-satovi',
    title: 'Automatski satovi',
    titleEn: 'Automatic watches',
    description:
      'Automatski satovi na jednom mestu. Uporedite specifikacije, dimenzije i cene prikazanih modela i pronađite sat prema svojim potrebama.',
    descriptionEn:
      'Automatic watches in one place. Compare specifications, dimensions and prices to find a watch that suits your needs.',
    movement: 'automatic'
  },
  {
    path: '/digitalni-satovi',
    title: 'Digitalni satovi',
    titleEn: 'Digital watches',
    description:
      'Digitalni satovi na jednom mestu. Uporedite specifikacije, dimenzije i cene prikazanih modela i pronađite sat prema svojim potrebama.',
    descriptionEn:
      'Digital watches in one place. Compare specifications, dimensions and prices to find a watch that suits your needs.',
    display: 'digital'
  },
  {
    path: '/casio-digitalni-satovi',
    title: 'Casio digitalni satovi',
    titleEn: 'Casio digital watches',
    description:
      'Casio digitalni satovi na jednom mestu. Uporedite specifikacije, dimenzije i cene prikazanih modela i pronađite sat prema svojim potrebama.',
    descriptionEn:
      'Casio digital watches in one place. Compare specifications, dimensions and prices to find a watch that suits your needs.',
    brand: 'CASIO',
    display: 'digital'
  },
  {
    path: '/muski-automatski-satovi',
    title: 'Muški automatski satovi',
    titleEn: 'Men’s automatic watches',
    description:
      'Muški automatski satovi iz DajaShop ponude. Uporedite veličinu kućišta, mehanizam, staklo i cenu svakog prikazanog modela.',
    descriptionEn:
      'Explore men’s automatic watches at DajaShop. Compare case size, movement, crystal and prices for each listed model.',
    gender: 'Muški',
    movement: 'automatic'
  }
];

export const catalogLanding = (path: string) => catalogLandings.find((page) => page.path === path);
const norm = (value: unknown) =>
  scalarText(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
interface Watch {
  name: string;
  brand: string | null;
  gender: string | null;
  category: string | null;
  attributes: Record<string, unknown>;
}
export function watchSeries(product: Watch): string[] {
  const brand = norm(product.brand);
  if (brand !== 'orient' && brand !== 'casio') return [];
  const declared = Object.entries(product.attributes)
    .filter(([key]) => /^(serija|series|kolekcija|collection)$/.test(norm(key)))
    .flatMap(([, value]) => (Array.isArray(value) ? value.map(String) : [String(value)]));
  const text = norm([product.name, product.category, ...declared].join(' '));
  const model = product.name.toUpperCase().replace(/\s+/g, '');
  const result = new Set<string>();
  const has = (term: string) => ` ${text} `.includes(` ${norm(term)} `);
  if (brand === 'orient') {
    if (
      has('Bambino') ||
      /(?:RA-AC0M(?:0[1-4]|09|10|11)|RA-AC0P0[1-4]|RA-AC00\d{2}|RA-AK080[1-8]|FAC0000(?:8W|9W|DD))/.test(
        model
      )
    )
      result.add('Bambino');
    if (has('Kamasu') || /RA-AA000[1-6]/.test(model)) result.add('Kamasu');
    if (has('Mako') || /(?:RA-AC0Q\d{2}|RA-AA08\d{2})/.test(model)) result.add('Mako');
    if (
      has('Sun and Moon') ||
      has('Sun & Moon') ||
      /(?:RA-AK00(?:07|08|09|10)|RA-AK080[1-8])/.test(model)
    )
      result.add('Sun and Moon');
  }
  if (brand === 'casio') {
    for (const label of ['G-Shock', 'Edifice', 'Vintage', 'Duro'])
      if (has(label)) result.add(label);
    if (/\bMTP-/.test(product.name.toUpperCase())) result.add('MTP');
    if (/\bMDV-(?:106|107)\b/.test(product.name.toUpperCase())) result.add('Duro');
  }
  return [...result];
}
// Snapshot products are immutable. A one-product edit reuses the other objects.
const enrichedSeries = new WeakMap<Watch, string[]>();
const landingMatches = new WeakMap<Watch, Map<Landing, boolean>>();
export function matchesLanding(product: Watch, page: Landing): boolean {
  let matches = landingMatches.get(product);
  if (!matches) {
    matches = new Map();
    landingMatches.set(product, matches);
  }
  const cached = matches.get(page);
  if (cached !== undefined) return cached;
  const result = matchesLandingRules(product, page);
  matches.set(page, result);
  return result;
}
function matchesLandingRules(product: Watch, page: Landing): boolean {
  if (page.brand && norm(product.brand) !== norm(page.brand)) return false;
  if (page.gender && !['unisex', norm(page.gender)].includes(norm(product.gender))) return false;
  if (page.series && !(enrichedSeries.get(product) ?? watchSeries(product)).includes(page.series))
    return false;
  const attributes = Object.entries(product.attributes);
  if (
    page.movement &&
    !attributes.some(
      ([key, value]) =>
        /^(tip mehanizma|mehanizam|movement|movement type)$/.test(norm(key)) &&
        /\b(automatic|automatski|automatik|automat)\b/.test(norm(value))
    )
  )
    return false;
  if (
    page.display &&
    !attributes.some(
      ([key, value]) =>
        /^(prikaz|displej|display|tip prikaza|tip sata|display type)$/.test(norm(key)) &&
        /\b(digital|digitalni|digitalan)\b/.test(norm(value))
    )
  )
    return false;
  return true;
}
// A response-only derived facet: no catalog records or staff filter settings are overwritten.
export function withWatchSeries<T extends Watch>(
  products: T[],
  filters: Node[]
): { products: T[]; filters: Node[] } {
  const labelSet = new Set<string>();
  const enriched = products.map((product) => {
    const cached = enrichedSeries.get(product);
    const series = cached ?? watchSeries(product);
    for (const label of series) labelSet.add(label);
    if (cached) return product;
    const item = { ...product, attributes: { ...product.attributes, seo_watch_series: series } };
    enrichedSeries.set(item, series);
    return item;
  });
  const labels = [...labelSet].sort();
  if (!labels.length) return { products: enriched, filters };
  const series: Node = {
    id: 'watch_series',
    title: 'Serije satova',
    visible: true,
    priority: 3.5,
    mode: 'options',
    style: 'checkbox',
    match: 'any',
    unit: '',
    sources: ['spec:seo_watch_series'],
    children: [],
    autoAddOptions: false,
    urlSlug: 'serija-sata',
    options: labels.map((label) => ({
      id: `watch_series_${norm(label).replace(/ /g, '_')}`,
      label,
      visible: true,
      color: '',
      image: '',
      conditions: [{ source: 'spec:seo_watch_series', values: [label] }]
    }))
  };
  return { products: enriched, filters: [...filters, series] };
}
