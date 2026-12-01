import { catalogLandings, watchSeries } from './catalog-landings.js';
import type { Entry, SearchRow } from './catalog-search.js';

export interface SearchTrait {
  label: string;
  english: string;
  kind: 'brand' | 'collection' | 'movement' | 'material';
  department?: string | null;
  brand?: string | null;
  rows: Map<SearchRow, Entry>;
}
type Kind = SearchTrait['kind'];
type Names = [string, string];
const movementTypes: Record<string, Names> = {
  automatski: ['Automatik', 'Automatic'],
  kvarc: ['Kvarc', 'Quartz'],
  solarni: ['Solarni', 'Solar'],
  mehanicki: ['Mehanički', 'Mechanical'],
  'rucno navijanje': ['Ručno navijanje', 'Manual winding']
};
const materials: Record<string, Names> = {
  celik: ['Čelik', 'Steel'],
  'nerdjajuci celik': ['Nerđajući čelik', 'Stainless steel'],
  metal: ['Metal', 'Metal'],
  titanijum: ['Titanijum', 'Titanium'],
  koza: ['Koža', 'Leather'],
  'vestacka koza': ['Veštačka koža', 'Faux leather'],
  silikon: ['Silikon', 'Silicone'],
  guma: ['Guma', 'Rubber'],
  keramika: ['Keramika', 'Ceramic'],
  plastika: ['Plastika', 'Plastic'],
  tekstil: ['Tekstil', 'Textile'],
  najlon: ['Najlon', 'Nylon'],
  mesing: ['Mesing', 'Brass']
};
const materialGenitives: Record<string, string> = {
  celik: 'čelika',
  'nerdjajuci celik': 'nerđajućeg čelika',
  metal: 'metala',
  titanijum: 'titanijuma',
  koza: 'kože',
  'vestacka koza': 'veštačke kože',
  silikon: 'silikona',
  guma: 'gume',
  keramika: 'keramike',
  plastika: 'plastike',
  tekstil: 'tekstila',
  najlon: 'najlona',
  mesing: 'mesinga'
};
// Both catalog values and customer input pass through these same aliases.
export const traitWordAliases: Record<string, string> = {
  automat: 'automatski',
  automatske: 'automatski',
  automatskim: 'automatski',
  kvarcne: 'kvarc',
  kvarcnim: 'kvarc',
  solar: 'solarni',
  solarna: 'solarni',
  solarno: 'solarni',
  solarne: 'solarni',
  mehanicka: 'mehanicki',
  mehanicke: 'mehanicki',
  celicni: 'celik',
  celicna: 'celik',
  celicne: 'celik',
  celicnom: 'celik',
  celicnim: 'celik',
  nerdjajuca: 'nerdjajuci',
  nerdjajuceg: 'nerdjajuci',
  titan: 'titanijum',
  titanium: 'titanijum',
  titanijumski: 'titanijum',
  titanijumska: 'titanijum',
  titanijumskim: 'titanijum',
  titaniumski: 'titanijum',
  keramicna: 'keramika',
  keramicki: 'keramika',
  ceramic: 'keramika',
  rubber: 'guma',
  gumeni: 'guma',
  gumena: 'guma',
  gumenom: 'guma',
  gumenim: 'guma',
  guma: 'guma',
  silikonsko: 'silikon',
  plastic: 'plastika',
  plasticni: 'plastika',
  plasticna: 'plastika',
  textile: 'tekstil',
  tekstilna: 'tekstil',
  tekstilni: 'tekstil',
  nylon: 'najlon',
  brass: 'mesing',
  manual: 'rucno navijanje',
  rucni: 'rucno navijanje',
  koznih: 'koza',
  kozne: 'koza',
  koze: 'koza',
  narukvicu: 'narukvica',
  kucistem: 'kuciste',
  kucistu: 'kuciste',
  vestackom: 'vestacka',
  vestacke: 'vestacka',
  faux: 'vestacka',
  synthetic: 'vestacka',
  metalne: 'metal',
  metalnu: 'metal',
  metala: 'metal',
  celika: 'celik',
  titanijuma: 'titanijum',
  tekstila: 'tekstil',
  najlona: 'najlon',
  mesinga: 'mesing',
  keramike: 'keramika',
  silikona: 'silikon',
  gume: 'guma',
  plastike: 'plastika',
  mehanizmom: 'mehanizam',
  mehanizma: 'mehanizam',
  kolekcije: 'kolekcija',
  serije: 'serija',
  brenda: 'brend',
  kalibra: 'kalibar',
  sinteticka: 'vestacka',
  sinteticke: 'vestacka'
};

export function buildTraitIndex(entries: Entry[], normalizeTerm: (s: string) => string) {
  const keys = new Map<string, string>();
  function keyOf(value: string) {
    let key = keys.get(value);
    if (key === undefined) {
      key = normalizeTerm(value);
      keys.set(value, key);
    }
    return key;
  }
  const aliases = new Map<string, SearchTrait>();
  const byKind = new Map<string, SearchTrait>();
  const facts = new WeakMap<SearchRow, SearchTrait[]>();
  function term(kind: Kind, label: string, english = label) {
    const key = keyOf(label);
    if (!key || key.length > 112 || !/[a-z]/.test(key)) return;
    const id = kind + ':' + key;
    let trait = byKind.get(id);
    if (!trait) {
      trait = { kind, label, english, rows: new Map() };
      byKind.set(id, trait);
      const known = aliases.get(key);
      const priority = { brand: 4, movement: 3, material: 2, collection: 1 };
      if (!known || priority[kind] > priority[known.kind]) aliases.set(key, trait);
    }
    return trait;
  }
  for (const landing of catalogLandings) {
    if (landing.brand) term('brand', landing.brand);
    if (landing.series) term('collection', landing.series);
  }
  for (const names of Object.values(movementTypes)) term('movement', ...names);
  for (const [token, names] of Object.entries(materials)) {
    term('material', ...names);
    for (const [part, en] of [
      ['narukvica', 'strap'],
      ['kućište', 'case']
    ] as const) {
      const qualified = term(
        'material',
        part + ' od ' + materialGenitives[token],
        names[1] + ' ' + en
      )!;
      aliases.set(keyOf(names[0] + ' ' + part), qualified);
      aliases.set(keyOf(part + ' ' + names[0]), qualified);
    }
  }
  for (const entry of entries) {
    const row = entry.row;
    const offered: SearchTrait[] = [];
    facts.set(row, offered);
    function add(kind: Kind, label: string, english = label, suggest = true) {
      const trait = term(kind, label, english);
      if (!trait) return;
      trait.department =
        !trait.rows.size || trait.department === row.department ? row.department : null;
      trait.brand = !trait.rows.size || trait.brand === row.brand ? row.brand : null;
      trait.rows.set(row, entry);
      if (suggest && !offered.includes(trait)) offered.push(trait);
    }
    if (row.brand) add('brand', row.brand);
    if (row.category) add('collection', row.category);
    if (row.department === 'satovi') {
      const name = [row.name, row.variant_name, row.sku, row.mpn].filter(Boolean).join(' ');
      for (const series of watchSeries({ ...row, name })) add('collection', series);
    }
    for (const [field, value] of Object.entries(row.attributes ?? {})) {
      if (field.startsWith('_')) continue;
      const key = field
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      const collection =
        /^(kolekcija|serija|series|collection|kolekcija sata|serija sata|watch series|watch collection)$/.test(
          key
        );
      const movement =
        /^(tip mehanizma|mehanizam|movement|movement type|type of movement|model mehanizma|movement model|kalibar|calib(?:er|re))$/.test(
          key
        );
      const material = /\b(materijal|material)\b/.test(key);
      if (!collection && !movement && !material) continue;
      const part = /narukvic|kais|bracelet|strap|band/.test(key)
        ? 'narukvica'
        : /kucist|case/.test(key)
          ? 'kućište'
          : '';
      for (const raw of Array.isArray(value) ? value : [value]) {
        if (typeof raw !== 'string' || !raw.trim() || raw.length > 80) continue;
        for (const item of raw
          .split(/\s*[;/|]\s*/)
          .map((s) => s.trim())
          .filter(Boolean)) {
          const normalized = keyOf(item);
          if (!normalized || /^(da|ne|yes|no|none|unknown|n a)$/.test(normalized)) continue;
          if (collection) {
            add('collection', item);
            continue;
          }
          const dictionary = movement ? movementTypes : materials;
          let recognized = false;
          for (const [token, names] of Object.entries(dictionary)) {
            if (!(' ' + normalized + ' ').includes(' ' + token + ' ')) continue;
            if (
              token === 'koza' &&
              /vestacka|sinteticka|imitacija|vegan|leatherette/.test(normalized)
            )
              continue;
            recognized = true;
            add(movement ? 'movement' : 'material', ...names);
            if (movement && ['automatski', 'rucno navijanje'].includes(token))
              add('movement', ...movementTypes.mehanicki!, false);
            if (material) {
              const family = ['celik', 'nerdjajuci celik', 'titanijum', 'mesing'].includes(token)
                ? 'metal'
                : undefined;
              if (family) add('material', ...materials[family]!, false);
              if (part) {
                const suffix = part === 'kućište' ? ' case' : ' strap';
                add('material', part + ' od ' + materialGenitives[token], names[1] + suffix);
                if (family) add('material', part + ' od metala', 'Metal' + suffix, false);
              }
            }
          }
          if (!recognized) {
            add(movement ? 'movement' : 'material', item);
            if (part && material) {
              add(
                'material',
                item + ' ' + part,
                item + (part === 'kućište' ? ' case' : ' strap'),
                false
              );
              const qualified = aliases.get(keyOf(item + ' ' + part));
              if (qualified) aliases.set(keyOf(part + ' ' + item), qualified);
            }
          }
        }
      }
    }
  }
  // Short names and phrases in the browser are drawn only from rows in this scope.
  const combinations = new Map<
    string,
    { count: number; min: number; sr: string; en: string; brand: string }
  >();
  const emitted = new Set<string>();
  const phrases = new Map<
    string,
    {
      label: string;
      key: string;
      department?: string;
      brand?: string;
      collection?: string;
      language?: 'sr' | 'en';
    }
  >();
  for (const entry of entries) {
    const row = entry.row;
    const rowFacts = facts.get(row) ?? [];
    if (row.department === 'satovi' && row.brand) {
      const gender = keyOf(row.gender ?? '');
      const srGender = gender === 'muski' ? 'Muški ' : gender === 'zenski' ? 'Ženski ' : '';
      const enGender = gender === 'muski' ? "Men's " : gender === 'zenski' ? "Women's " : '';
      for (const movement of rowFacts.filter(
        (t) => t.kind === 'movement' && Object.hasOwn(movementTypes, keyOf(t.label))
      )) {
        const sr = srGender + row.brand + ' ' + movement.label.toLocaleLowerCase('sr');
        const en = enGender + row.brand + ' ' + movement.english.toLowerCase();
        const group = combinations.get(sr);
        if (group) {
          group.count++;
          group.min = Math.min(group.min, row.price);
        } else combinations.set(sr, { sr, en, brand: row.brand, count: 1, min: row.price });
      }
    }
    for (const trait of rowFacts) {
      if (aliases.get(keyOf(trait.label)) !== trait) continue;
      const brand =
        row.brand && trait.kind === 'collection' && !keyOf(trait.label).startsWith(keyOf(row.brand))
          ? row.brand + ' '
          : '';
      const combination = JSON.stringify([row.department, brand, trait.label]);
      if (emitted.has(combination)) continue;
      emitted.add(combination);
      for (const language of ['sr', 'en'] as const) {
        const label = brand + (language === 'en' ? trait.english : trait.label);
        const key = searchKey(label);
        if (!key || label.length > 120) continue;
        const id = row.department + ':' + key;
        const prior = phrases.get(id);
        if (prior && prior.language !== language) delete prior.language;
        else if (!prior)
          phrases.set(id, {
            label,
            key,
            language,
            ...(trait.department && { department: trait.department }),
            ...(trait.kind === 'brand' && { brand: trait.label }),
            ...(trait.kind === 'collection' && {
              collection: trait.label,
              ...(row.brand && { brand: row.brand })
            })
          });
      }
    }
  }
  // Keep the focus-time download small. The full index remains available to live requests.
  const compound = [...combinations.values()].sort((a, b) => b.count - a.count).slice(0, 64);
  const previews = [];
  for (const group of compound) {
    const ceiling = Math.ceil(group.min / 500_000) * 5000;
    for (const language of ['sr', 'en'] as const) {
      const base = group[language];
      const labels = [base];
      if (ceiling > 0)
        labels.push(base + (language === 'en' ? ' under ' : ' do ') + ceiling + ' RSD');
      for (const label of labels)
        if (label.length <= 120)
          previews.push({
            label,
            key: searchKey(label),
            department: 'satovi',
            brand: group.brand,
            language
          });
    }
  }
  return { aliases, facts, phrases: [...phrases.values()], previews };
}

function searchKey(label: string) {
  return label
    .toLowerCase()
    .replace(/đ/g, 'dj')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
