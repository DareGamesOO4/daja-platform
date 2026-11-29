import { z } from 'zod';
import type { Database } from '@daja/database';
import { ConflictException, BadRequestException, NotFoundException } from '@nestjs/common';

const condition = z
  .object({
    specId: z.string().uuid().optional(),
    brand: z.boolean().optional(),
    value: z.string().trim().min(1).max(160),
    operator: z.enum(['equals', 'notEquals'])
  })
  .refine((v) => Boolean(v.specId) !== Boolean(v.brand));
const rules = z.array(z.array(condition).min(1).max(20)).max(30);
const field = z.object({
  specId: z.string().uuid(),
  groupId: z.string().max(80),
  order: z.number().int().min(0),
  visibility: rules,
  options: z.array(z.object({ value: z.string().trim().min(1).max(160), rules })).max(100)
});
export const specificationConfigurationSchema = z.object({
  groups: z
    .array(z.object({ id: z.string().min(1).max(80), name: z.string().trim().min(1).max(100) }))
    .max(40),
  fields: z.array(field).max(400)
});
export const specificationEditorRequestSchema = z.object({
  action: z.enum(['get', 'configure', 'option']),
  departmentId: z.string().uuid(),
  brand: z.string().max(240).optional(),
  // Callers can skip usage statistics while keeping all applicable rules.
  includeUsage: z.boolean().optional().default(true),
  specs: z.record(z.string(), z.string()).optional(),
  version: z.number().int().min(0).optional(),
  configuration: specificationConfigurationSchema.optional(),
  specId: z.string().uuid().optional(),
  value: z.string().trim().min(1).max(160).optional(),
  linkType: z.string().trim().max(160).optional()
});
type Configuration = z.infer<typeof specificationConfigurationSchema>;
type Specification = {
  id: string;
  name: string;
  slug: string;
  unit: string | null;
  optionValues: string[];
};
type EditorResult = {
  version: number;
  configuration: Configuration;
  specifications: Specification[];
  ranking: Record<string, Record<string, number>>;
  usageCounts: Record<string, Record<string, number>>;
  brands: { id: string; name: string }[];
  cacheTtlMs?: number;
};
type EditorCacheEntry = { expiresAt: number; data?: EditorResult; pending?: Promise<EditorResult> };

// The editor response is shared by every product form in the same department.
// Its ranking needs a scan of the department's variants, so coalesce concurrent
// reads and retain the ranking for two hours. Taxonomy changes invalidate it.
const editorReadCache = new Map<string, EditorCacheEntry>();
const editorReadCacheTtlMs = 45_000;
const editorUsageCacheTtlMs = 2 * 60 * 60_000;
const editorReadCacheMaxEntries = 32;

function editorCacheKey(
  organizationId: string,
  departmentId: string,
  includeUsage: boolean
): string {
  return `${organizationId}:${departmentId}:${includeUsage ? 'usage' : 'choices'}`;
}

export function invalidateSpecificationEditorCache(
  organizationId: string,
  departmentId?: string
): void {
  const prefix = departmentId ? `${organizationId}:${departmentId}:` : `${organizationId}:`;
  for (const key of editorReadCache.keys()) if (key.startsWith(prefix)) editorReadCache.delete(key);
}

function copyEditorResult(result: EditorResult, expiresAt: number): EditorResult {
  return { ...structuredClone(result), cacheTtlMs: Math.max(0, expiresAt - Date.now()) };
}
const norm = (v: string) =>
  v
    .trim()
    .toLocaleLowerCase('sr-RS')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[-\s]+/g, '_');
const groups = [
  ['general', 'Opšti podaci', ['uzrasna_grupa', 'serija', 'garancija', 'proizvo_ac']],
  ['mechanism', 'Mehanizam', ['tip_mehanizma', 'mehanizam', 'rezerva_snage']],
  [
    'functions',
    'Funkcije',
    [
      'datum',
      'dan_u_nedelji',
      'hronograf',
      'stoperica',
      'alarm',
      'tajmer',
      'svetsko_vreme',
      'dvojno_vreme',
      '12_24_casovni_format',
      'satni_zvucni_signal',
      'osvetljenje_displeja'
    ]
  ],
  [
    'design',
    'Dizajn',
    ['stil', 'oblik', 'prikaz', 'boja_brojcanika', 'boja_kucista', 'luminescencija']
  ],
  [
    'case',
    'Kućište i otpornost',
    [
      'materijal_kucista',
      'precnik_kucista',
      'debljina_kucista',
      'tezina',
      'staklo',
      'vodootpornost'
    ]
  ],
  [
    'strap',
    'Narukvica',
    [
      'materijal_narukvice',
      'stil_narukvice',
      'boja_narukvice',
      'sirina_narukvice',
      'duzina_narukvice'
    ]
  ]
] as const;

function defaults(specs: Specification[], watch: boolean): Configuration {
  const type = specs.find((s) => norm(s.slug) === 'tip_mehanizma');
  return {
    groups: watch ? groups.map((g) => ({ id: g[0], name: g[1] })) : [],
    fields: specs.map((s) => {
      const group = watch
        ? groups.find((g) => (g[2] as readonly string[]).includes(norm(s.slug)))
        : undefined;
      return {
        specId: s.id,
        groupId: group?.[0] || 'other',
        order: group ? (group[2] as readonly string[]).indexOf(norm(s.slug)) : 0,
        visibility:
          watch && norm(s.slug) === 'rezerva_snage' && type
            ? [[{ specId: type.id, operator: 'notEquals' as const, value: 'Kvarc' }]]
            : [],
        options: []
      };
    })
  };
}

function validateConfiguration(config: Configuration, specs: Specification[]) {
  const ids = new Set(specs.map((s) => s.id));
  const groupIds = new Set(config.groups.map((g) => g.id));
  if (
    groupIds.size !== config.groups.length ||
    groupIds.has('other') ||
    new Set(config.fields.map((f) => f.specId)).size !== config.fields.length
  )
    throw new BadRequestException('Kategorije ili polja su duplirani.');
  const graph = new Map<string, Set<string>>();
  for (const f of config.fields) {
    if (!ids.has(f.specId) || (f.groupId !== 'other' && !groupIds.has(f.groupId)))
      throw new BadRequestException('Nepoznata specifikacija ili kategorija.');
    const deps = [...f.visibility, ...f.options.flatMap((o) => o.rules)]
      .flat()
      .flatMap((c) => (c.specId ? [c.specId] : []));
    if (deps.some((id) => !ids.has(id)))
      throw new BadRequestException('Pravilo koristi nepoznatu specifikaciju.');
    if (new Set(f.options.map((o) => norm(o.value))).size !== f.options.length)
      throw new BadRequestException('Ponuđena vrednost ima više konfiguracija.');
    graph.set(f.specId, new Set(deps));
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new BadRequestException('Kružne zavisnosti nisu dozvoljene.');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of graph.get(id) || []) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of graph.keys()) visit(id);
}

export async function specificationEditor(
  database: Database,
  organizationId: string,
  input: z.infer<typeof specificationEditorRequestSchema>
): Promise<EditorResult> {
  const key = editorCacheKey(organizationId, input.departmentId, input.includeUsage);
  if (input.action !== 'get') {
    const result = await specificationEditorNow(database, organizationId, input);
    invalidateSpecificationEditorCache(organizationId, input.departmentId);
    return result;
  }

  const cached = editorReadCache.get(key);
  if (cached?.data && cached.expiresAt > Date.now())
    return copyEditorResult(cached.data, cached.expiresAt);
  if (cached?.pending) {
    const result = await cached.pending;
    return copyEditorResult(result, cached.expiresAt);
  }

  editorReadCache.delete(key);
  if (editorReadCache.size >= editorReadCacheMaxEntries) {
    const oldest = editorReadCache.keys().next();
    if (!oldest.done) editorReadCache.delete(oldest.value);
  }
  const pending = specificationEditorNow(database, organizationId, input);
  const entry: EditorCacheEntry = { expiresAt: 0, pending };
  editorReadCache.set(key, entry);
  try {
    const result = await pending;
    // A save may have invalidated this read while its database query was in
    // flight. Do not put that older snapshot back into the cache.
    if (editorReadCache.get(key) === entry) {
      entry.expiresAt =
        Date.now() + (input.includeUsage ? editorUsageCacheTtlMs : editorReadCacheTtlMs);
      entry.data = result;
      delete entry.pending;
    }
    return copyEditorResult(result, entry.expiresAt);
  } catch (error) {
    if (editorReadCache.get(key) === entry) editorReadCache.delete(key);
    throw error;
  }
}

async function specificationEditorNow(
  database: Database,
  organizationId: string,
  input: z.infer<typeof specificationEditorRequestSchema>
): Promise<EditorResult> {
  const client = await database.pool.connect();
  try {
    await client.query(
      input.action === 'get' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN'
    );
    const department = (
      await client.query<{ slug: string }>(
        'SELECT slug FROM departments WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL',
        [input.departmentId, organizationId]
      )
    ).rows[0];
    if (!department) throw new NotFoundException('Odeljenje nije pronađeno.');
    const specs: Specification[] = (
      await client.query<Specification>(
        `SELECT id,name,slug,unit,option_values AS "optionValues" FROM spec_keys WHERE organization_id=$1 AND department_id=$2 AND deleted_at IS NULL AND active=true ORDER BY name`,
        [organizationId, input.departmentId]
      )
    ).rows;
    let stored = (
      await client.query<{ version: number; configuration: Configuration }>(
        'SELECT version,configuration FROM specification_editor_configurations WHERE organization_id=$1 AND department_id=$2',
        [organizationId, input.departmentId]
      )
    ).rows[0];
    let configuration: Configuration =
      stored?.configuration ?? defaults(specs, norm(department.slug) === 'satovi');
    // New taxonomy fields always remain visible, even with an older saved layout.
    configuration = {
      ...configuration,
      fields: configuration.fields.filter((f) => specs.some((s) => s.id === f.specId))
    };
    for (const s of specs)
      if (!configuration.fields.some((f) => f.specId === s.id))
        configuration.fields.push({
          specId: s.id,
          groupId: 'other',
          order: 999,
          visibility: [],
          options: []
        });
    const typeSpec = specs.find((s) => norm(s.slug) === 'tip_mehanizma');
    const caliberSpec = specs.find((s) => norm(s.slug) === 'mehanizam');
    const caliberField = configuration.fields.find((f) => f.specId === caliberSpec?.id);
    const configuredCalibers = new Set(caliberField?.options.map((o) => norm(o.value)));
    const unconfiguredCalibers =
      input.action !== 'configure' && typeSpec && caliberSpec
        ? caliberSpec.optionValues.filter((value) => !configuredCalibers.has(norm(value)))
        : [];
    const linkCaliber =
      input.action === 'option' &&
      caliberSpec &&
      input.specId === caliberSpec.id &&
      Boolean(input.linkType || input.brand?.trim());
    const brands: { id: string; name: string }[] =
      input.includeUsage || linkCaliber
        ? (
            await client.query<{ id: string; name: string }>(
              'SELECT id,name FROM brands WHERE organization_id=$1 AND department_id=$2 AND deleted_at IS NULL AND active=true ORDER BY name',
              [organizationId, input.departmentId]
            )
          ).rows
        : [];
    const products =
      input.includeUsage || unconfiguredCalibers.length || linkCaliber
        ? (
            await client.query<{ attributes: Record<string, unknown>; brand: string | null }>(
              `SELECT v.attributes, ${linkCaliber ? 'b.name' : 'NULL'} AS brand
         FROM product_variants v JOIN products p ON p.id=v.product_id AND p.organization_id=v.organization_id
         ${linkCaliber ? 'LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id' : ''}
         WHERE v.organization_id=$1 AND v.deleted_at IS NULL AND p.deleted_at IS NULL AND p.department_id=$2`,
              [organizationId, input.departmentId]
            )
          ).rows
        : [];
    const aliases = new Map(
      specs.map((spec) => [spec.id, new Set([norm(spec.slug), norm(spec.name)])])
    );
    const asText = (value: unknown): string | undefined =>
      typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : undefined;
    const get = (
      attributes: Record<string, unknown>,
      spec: Specification | undefined
    ): string | undefined => {
      if (!spec) return undefined;
      return asText(
        Object.entries(attributes || {}).find(([key]) => aliases.get(spec.id)?.has(norm(key)))?.[1]
      );
    };
    if (caliberField && typeSpec && unconfiguredCalibers.length) {
      const remaining = new Set(unconfiguredCalibers.map(norm));
      const inferredTypes = new Map<string, string | null>();
      for (const { attributes } of products) {
        const caliber = norm(get(attributes, caliberSpec) || '');
        if (!remaining.has(caliber)) continue;
        const type = get(attributes, typeSpec)?.trim();
        if (!type) continue;
        const normalizedType = norm(type);
        const previous = inferredTypes.get(caliber);
        inferredTypes.set(
          caliber,
          previous === undefined || previous === normalizedType ? normalizedType : null
        );
      }
      for (const value of unconfiguredCalibers) {
        const key = norm(value);
        if (configuredCalibers.has(key)) continue;
        const type = typeSpec.optionValues.find(
          (option) => norm(option) === inferredTypes.get(key)
        );
        if (!type) continue;
        caliberField.options.push({
          value,
          rules: [[{ specId: typeSpec.id, operator: 'equals', value: type }]]
        });
        configuredCalibers.add(key);
      }
    }
    if (input.action !== 'get') {
      await client.query(
        `INSERT INTO specification_editor_configurations(organization_id,department_id,configuration) VALUES($1,$2,$3::jsonb) ON CONFLICT DO NOTHING`,
        [organizationId, input.departmentId, JSON.stringify(configuration)]
      );
      stored = (
        await client.query<{ version: number; configuration: Configuration }>(
          'SELECT version,configuration FROM specification_editor_configurations WHERE organization_id=$1 AND department_id=$2 FOR UPDATE',
          [organizationId, input.departmentId]
        )
      ).rows[0];
      if (!stored) throw new ConflictException('Podešavanja nisu dostupna.');
      if (input.action === 'configure') {
        if (input.version !== stored.version)
          throw new ConflictException(
            'Podešavanja su promenjena na drugom uređaju. Ponovo učitaj pre čuvanja.'
          );
        if (!input.configuration) throw new BadRequestException('Nedostaju podešavanja.');
        validateConfiguration(input.configuration, specs);
        configuration = input.configuration;
      } else {
        // Re-read under the configuration lock; simultaneous additions cannot overwrite one another.
        const inferred = configuration;
        configuration = stored.configuration;
        configuration.fields = configuration.fields.filter((f) =>
          specs.some((s) => s.id === f.specId)
        );
        for (const original of inferred.fields) {
          const current = configuration.fields.find((f) => f.specId === original.specId);
          if (!current) configuration.fields.push(original);
          else
            for (const option of original.options)
              if (!current.options.some((o) => norm(o.value) === norm(option.value)))
                current.options.push(option);
        }
        const spec = specs.find((s) => s.id === input.specId);
        if (!spec || !input.value)
          throw new BadRequestException('Nedostaje specifikacija ili vrednost.');
        const row = (
          await client.query<{ option_values: string[] | null }>(
            'SELECT option_values FROM spec_keys WHERE id=$1 AND organization_id=$2 AND department_id=$3 AND deleted_at IS NULL AND active FOR UPDATE',
            [spec.id, organizationId, input.departmentId]
          )
        ).rows[0];
        if (!row)
          throw new NotFoundException('Specifikacija je u međuvremenu obrisana. Ponovo učitaj.');
        const values: string[] = row.option_values || [];
        const existing = values.find((v) => norm(v) === norm(input.value!));
        if (!existing && values.length >= 100)
          throw new BadRequestException('Specifikacija već ima 100 ponuđenih vrednosti.');
        const value = existing || input.value;
        spec.optionValues = existing ? values : [...values, value];
        await client.query(
          'UPDATE spec_keys SET option_values=$3::jsonb,version=version+1,updated_at=now() WHERE id=$1 AND organization_id=$2',
          [spec.id, organizationId, JSON.stringify(spec.optionValues)]
        );
        if (spec.id === caliberSpec?.id && (input.linkType || input.brand?.trim())) {
          if (
            input.linkType &&
            (!typeSpec || !typeSpec.optionValues.some((v) => norm(v) === norm(input.linkType!)))
          )
            throw new BadRequestException('Izaberi važeći tip mehanizma.');
          let f = configuration.fields.find((f) => f.specId === spec.id);
          if (!f) {
            f = { specId: spec.id, groupId: 'other', order: 999, visibility: [], options: [] };
            configuration.fields.push(f);
          }
          const previous = f.options.find((o) => norm(o.value) === norm(value));
          const linkedTypes = typeSpec
            ? previous?.rules
                .flat()
                .filter((c) => c.specId === typeSpec.id && c.operator === 'equals')
                .map((c) => norm(c.value)) || []
            : [];
          if (input.linkType && linkedTypes.some((type) => type !== norm(input.linkType!)))
            throw new ConflictException(
              'Kalibar je već povezan sa drugim tipom. Ponovo učitaj; vezu možeš menjati u podešavanjima.'
            );
          let optionRules = previous?.rules || [];
          const requestedBrand = input.brand?.trim();
          const brandName = requestedBrand
            ? brands.find((brand) => norm(brand.name) === norm(requestedBrand))?.name ||
              requestedBrand
            : undefined;
          if (brandName) {
            // A mechanism value is scoped to the product's brand. If it was
            // previously inferred from catalog products, retain a branch for
            // every matching brand instead of leaving the old type-wide rule.
            const inferred = products
              .filter(
                (product) =>
                  norm(String(get(product.attributes, caliberSpec) || '')) === norm(value)
              )
              .flatMap((product) => {
                const productType = String(get(product.attributes, typeSpec) || '').trim();
                const productBrand = String(product.brand || '').trim();
                if (!productBrand || (input.linkType && norm(productType) !== norm(input.linkType)))
                  return [];
                const movementType =
                  input.linkType ||
                  typeSpec?.optionValues.find((option) => norm(option) === norm(productType));
                return [
                  [
                    ...(movementType && typeSpec
                      ? [{ specId: typeSpec.id, operator: 'equals' as const, value: movementType }]
                      : []),
                    { brand: true, operator: 'equals' as const, value: productBrand }
                  ]
                ];
              });
            const hasUnscopedTypeRule = Boolean(
              typeSpec &&
              optionRules.some(
                (row) =>
                  !row.some((condition) => condition.brand) &&
                  row.some((condition) => condition.specId === typeSpec.id)
              )
            );
            const hasBrandRule = optionRules.some((row) =>
              row.some((condition) => condition.brand)
            );
            if (hasUnscopedTypeRule)
              optionRules = optionRules.filter(
                (row) =>
                  row.some((condition) => condition.brand) ||
                  !row.some((condition) => condition.specId === typeSpec?.id)
              );
            if (!hasBrandRule || hasUnscopedTypeRule) {
              for (const rule of inferred) optionRules.push(rule);
            }
            optionRules.push([
              ...(input.linkType && typeSpec
                ? [{ specId: typeSpec.id, operator: 'equals' as const, value: input.linkType }]
                : []),
              { brand: true, operator: 'equals' as const, value: brandName }
            ]);
          } else if (input.linkType && typeSpec) {
            optionRules.push([{ specId: typeSpec.id, operator: 'equals', value: input.linkType }]);
          }
          f.options = f.options.filter((o) => norm(o.value) !== norm(value));
          f.options.push({
            value,
            rules: [...new Map(optionRules.map((row) => [JSON.stringify(row), row])).values()]
          });
        }
        validateConfiguration(configuration, specs);
      }
      stored = (
        await client.query<{ version: number; configuration: Configuration }>(
          `UPDATE specification_editor_configurations SET configuration=$3::jsonb,version=version+1,updated_at=now() WHERE organization_id=$1 AND department_id=$2 RETURNING version`,
          [organizationId, input.departmentId, JSON.stringify(configuration)]
        )
      ).rows[0];
    }
    // Count current catalog variants, once each, regardless of inventory quantity,
    // brand relevance or mechanism type. Deleted products/variants are excluded above.
    const usageCounts: Record<string, Record<string, number>> = {};
    if (input.includeUsage) {
      const specsByAlias = new Map<string, string[]>();
      const countsBySpec = new Map<string, Map<string, number>>();
      for (const spec of specs) {
        countsBySpec.set(spec.id, new Map());
        for (const alias of aliases.get(spec.id) ?? []) {
          const ids = specsByAlias.get(alias) ?? [];
          ids.push(spec.id);
          specsByAlias.set(alias, ids);
        }
      }
      for (const product of products) {
        const seen = new Set<string>();
        for (const [key, rawValue] of Object.entries(product.attributes || {})) {
          const ids = specsByAlias.get(norm(key));
          if (!ids) continue;
          const value = asText(rawValue);
          const normalized = value?.trim() ? norm(value) : undefined;
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            if (normalized === undefined) continue;
            const counts = countsBySpec.get(id)!;
            counts.set(normalized, (counts.get(normalized) || 0) + 1);
          }
        }
      }
      for (const spec of specs) {
        const counts = countsBySpec.get(spec.id)!;
        usageCounts[spec.id] = Object.fromEntries(
          spec.optionValues.map((value) => [value, counts.get(norm(value)) || 0])
        );
      }
    }
    await client.query('COMMIT');
    return {
      version: stored?.version || 0,
      configuration,
      specifications: specs,
      ranking: usageCounts,
      usageCounts,
      brands
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
