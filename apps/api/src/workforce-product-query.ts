import { z } from 'zod';

export const meaningfulSpecsSql = `(SELECT count(*) FROM jsonb_each_text(COALESCE(v.attributes, '{}'::jsonb)) a
 WHERE btrim(COALESCE(a.value, '')) NOT IN ('', 'null', '[]', '{}')
 AND a.key NOT IN ('additional_barcodes', '_additionalBarcodes', 'additionalbarcodes', 'rfid_piece_placements', '_rfidPiecePlacements', 'rfidpieceplacements')
 AND left(a.key, 1) <> '_')`;

export const workforceVariantJoin = `LEFT JOIN LATERAL (SELECT * FROM product_variants
 WHERE organization_id=p.organization_id AND product_id=p.id AND deleted_at IS NULL
 ORDER BY created_at,id LIMIT 1) v ON true`;
export const workforceInventoryJoin = `LEFT JOIN LATERAL (SELECT location_id,quantity FROM inventory_balances
 WHERE organization_id=p.organization_id AND variant_id=v.id
 ORDER BY updated_at DESC,location_id LIMIT 1) inventory ON true`;
const readyMediaFrom = `FROM product_media pm JOIN media_assets ma ON ma.id=pm.media_asset_id AND ma.status='ready'
 WHERE pm.organization_id=p.organization_id AND pm.product_id=p.id`;
export const mediaCountSql = `(SELECT count(*)::int ${readyMediaFrom})`;
export const lastReturnedSql = `(SELECT max(a.occurred_at) FROM audit_events a WHERE a.organization_id=p.organization_id
 AND a.aggregate_type='product' AND a.aggregate_id=p.id AND a.operation='quality_changes_requested')`;

// Each predicate is used for both the displayed checklist and the matching filter.
export const workforceChecks = {
  name: ['Naziv', "btrim(COALESCE(p.name,'')) <> ''"],
  price: ['Cena', 'COALESCE(v.current_price_amount,0) > 0'],
  barcode: ['GTIN proizvoda', "btrim(COALESCE(v.barcode,'')) <> ''"],
  description: ['Opis', "btrim(COALESCE(p.description,'')) <> ''"],
  department: ['Odeljenje', 'p.department_id IS NOT NULL'],
  brand: ['Brend', 'p.brand_id IS NOT NULL'],
  category: ['Kategorija', 'p.primary_category_id IS NOT NULL'],
  gender: ['Pol', "btrim(COALESCE(v.gender,'')) <> ''"],
  location: ['Glavna lokacija', 'inventory.location_id IS NOT NULL'],
  quantity: ['Količina', 'COALESCE(inventory.quantity,0) > 0'],
  features: ['Istaknute kartice', 'COALESCE(jsonb_array_length(p.features),0) >= 3'],
  specs: ['Specifikacije', `${meaningfulSpecsSql} >= 5`],
  images: ['Slike', `EXISTS(SELECT 1 ${readyMediaFrom})`]
} as const;
type Check = keyof typeof workforceChecks;
const checkKeys = Object.keys(workforceChecks) as Check[];
export const incompleteWorkforceProductSql = `NOT (${checkKeys.map((key) => workforceChecks[key][1]).join(' AND ')})`;
export function workforceChecklist(
  missing: string[],
  counts: { features: number; specs: number; images: number }
) {
  return checkKeys.map((key) => {
    let label: string = workforceChecks[key][0];
    if (key === 'features') label += ` (${counts.features}/3)`;
    if (key === 'specs') label += ` (${counts.specs}/5)`;
    if (key === 'images') label += ` (${counts.images}/1)`;
    const complete =
      key === 'features'
        ? counts.features >= 3
        : key === 'specs'
          ? counts.specs >= 5
          : key === 'images'
            ? counts.images >= 1
            : !missing.includes(key);
    return { key, label, complete };
  });
}
const missingSql = (keys: Check[]) =>
  `array_remove(ARRAY[${keys.map((key) => `CASE WHEN NOT (${workforceChecks[key][1]}) THEN '${key}' END`).join(',')}],NULL)`;
const scalarMissingSql = missingSql(checkKeys);
export const basicMissingSql = missingSql(
  checkKeys.filter((key) => !['features', 'specs', 'images'].includes(key))
);
const taxonomy = {
  brand: '(SELECT name FROM brands WHERE organization_id=p.organization_id AND id=p.brand_id)',
  department:
    '(SELECT name FROM departments WHERE organization_id=p.organization_id AND id=p.department_id)',
  category:
    '(SELECT name FROM categories WHERE organization_id=p.organization_id AND id=p.primary_category_id)'
};
const sortColumns = {
  priority: "(p.quality_review_status='changes_requested')",
  created: 'p.created_at',
  updated: 'p.updated_at',
  name: 'lower(p.name)',
  sku: 'lower(v.sku)',
  status:
    "CASE WHEN p.deleted_at IS NOT NULL THEN 3 WHEN p.quality_review_status='approved' THEN 2 WHEN p.quality_review_status='pending' THEN 1 ELSE 0 END",
  brand: taxonomy.brand,
  missing: `CASE WHEN p.deleted_at IS NULL THEN cardinality(${scalarMissingSql}) END`
};
const repeatedCheck = z.enum(checkKeys);
const qualitySelection = z
  .union([repeatedCheck.transform((key) => [key]), z.array(repeatedCheck).max(checkKeys.length)])
  .optional();
const hour = z.coerce.number().int().min(0).max(23);
export const workforceProductPageSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(30).default(30),
    offset: z.coerce.number().int().min(0).default(0),
    search: z.string().trim().max(300).default(''),
    status: z
      .enum(['all', 'active', 'pending', 'changes_requested', 'approved', 'incomplete', 'deleted'])
      .default('all'),
    completeness: z.enum(['complete', 'incomplete']).optional(),
    missing: qualitySelection,
    present: qualitySelection,
    department: z.string().max(300).optional(),
    brand: z.string().max(300).optional(),
    category: z.string().max(300).optional(),
    dateField: z.enum(['created', 'updated']).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    periodStart: z.iso.datetime().optional(),
    periodEnd: z.iso.datetime().optional(),
    hourFrom: hour.optional(),
    hourTo: hour.optional(),
    payment: z.enum(['credited', 'uncredited']).optional(),
    returned: z.literal('yes').optional(),
    waiting: z.enum(['under1', '1to3', '3to7', 'over7', 'unknown']).optional(),
    asOf: z.iso.datetime().optional(),
    productId: z.string().uuid().optional(),
    sort: z
      .enum(['priority', 'created', 'updated', 'name', 'sku', 'status', 'fee', 'brand', 'missing'])
      .default('priority'),
    direction: z.enum(['asc', 'desc']).default('desc')
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to)
  .refine((q) => q.hourFrom == null || q.hourTo == null || q.hourFrom <= q.hourTo);
// The client sends IDs it can reuse in this window; omitted rows need fresh details.
export const workforceWindowSchema = z.object({
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(500),
  known: z.array(z.object({ id: z.string().uuid(), version: z.string().max(80) })).max(500)
});
export type WorkforceProductOptions = Partial<z.infer<typeof workforceProductPageSchema>> & {
  overview?: boolean;
  onlyIds?: string[];
};

export function workforcePageSelection(
  options: WorkforceProductOptions,
  values: unknown[],
  rateSql: string
) {
  const bind = (value: unknown) => {
    values.push(value);
    return '$' + values.length;
  };
  const where = ['p.organization_id=$1', 'p.created_by_user_id=$2'];
  if (options.onlyIds) where.push(`p.id=ANY(${bind(options.onlyIds)}::uuid[])`);
  if (options.productId) where.push(`p.id=${bind(options.productId)}`);
  if (options.search) {
    const term = bind('%' + options.search + '%');
    where.push(
      `(p.name ILIKE ${term} OR v.sku ILIKE ${term} OR v.barcode ILIKE ${term} OR ${taxonomy.brand} ILIKE ${term})`
    );
  }
  if (options.status === 'deleted') where.push('p.deleted_at IS NOT NULL');
  else if (options.status === 'active') where.push('p.deleted_at IS NULL');
  else if (options.status && options.status !== 'all' && options.status !== 'incomplete')
    where.push(`p.deleted_at IS NULL AND p.quality_review_status=${bind(options.status)}`);
  if (
    options.status === 'incomplete' ||
    options.completeness ||
    options.missing?.length ||
    options.present?.length
  ) {
    where.push('p.deleted_at IS NULL');
    if (options.status === 'incomplete' || options.completeness === 'incomplete')
      where.push(incompleteWorkforceProductSql);
    if (options.completeness === 'complete') where.push(`NOT (${incompleteWorkforceProductSql})`);
    for (const key of options.present ?? []) where.push(workforceChecks[key][1]);
    for (const key of options.missing ?? []) where.push(`NOT (${workforceChecks[key][1]})`);
  }
  for (const key of ['department', 'brand', 'category'] as const) {
    if (options[key])
      where.push(`COALESCE(${taxonomy[key]},'Neraspoređeno')=${bind(options[key])}`);
  }
  const time = options.dateField === 'updated' ? 'p.updated_at' : 'p.created_at';
  if (options.periodStart) where.push(`p.created_at >= ${bind(options.periodStart)}::timestamptz`);
  if (options.periodEnd) where.push(`p.created_at <= ${bind(options.periodEnd)}::timestamptz`);
  if (options.from)
    where.push(
      `${time} >= (${bind(options.from)}::date::timestamp AT TIME ZONE 'Europe/Belgrade')`
    );
  if (options.to)
    where.push(
      `${time} < ((${bind(options.to)}::date+1)::timestamp AT TIME ZONE 'Europe/Belgrade')`
    );
  const localHour = `extract(hour FROM ${time} AT TIME ZONE 'Europe/Belgrade')`;
  if (options.hourFrom != null) where.push(`${localHour} >= ${bind(options.hourFrom)}::int`);
  if (options.hourTo != null) where.push(`${localHour} <= ${bind(options.hourTo)}::int`);
  if (options.payment)
    where.push(`p.compensation_approved_at IS ${options.payment === 'credited' ? 'NOT ' : ''}NULL`);
  if (options.returned) where.push(`${lastReturnedSql} IS NOT NULL`);
  if (options.waiting) {
    where.push(
      "p.deleted_at IS NULL AND p.quality_review_status IN ('pending','changes_requested')"
    );
    const since = `CASE WHEN p.quality_review_status='changes_requested' THEN ${lastReturnedSql} ELSE p.created_at END`;
    if (options.waiting === 'unknown') where.push(`(${since}) IS NULL`);
    else {
      const now = options.asOf ? bind(options.asOf) + '::timestamptz' : 'now()';
      const age = `extract(epoch FROM (${now} - (${since}))) / 86400`;
      const conditions = {
        under1: `${age} < 1`,
        '1to3': `${age} >= 1 AND ${age} < 3`,
        '3to7': `${age} >= 3 AND ${age} < 7`,
        over7: `${age} >= 7`
      };
      where.push(conditions[options.waiting]);
    }
  }
  const sort =
    options.sort === 'fee'
      ? `CASE WHEN p.compensation_approved_at IS NOT NULL THEN p.compensation_amount_minor ELSE ${rateSql} END`
      : sortColumns[options.sort || 'priority'];
  const direction = options.direction === 'asc' ? 'ASC' : 'DESC';
  const order = `sort_value ${direction} NULLS LAST, p.created_at DESC, p.id`;
  // Only join the variant and balance when the filter or sort actually needs them.
  const expressions = [sort, ...where].join(' ');
  const needsInventory = expressions.includes('inventory.');
  const cte = `WITH selected_products AS (SELECT p.*, ${sort} AS sort_value, count(*) OVER() AS matched_total
    FROM products p ${needsInventory || expressions.includes('v.') ? workforceVariantJoin : ''}
    ${needsInventory ? workforceInventoryJoin : ''}
    WHERE ${where.join(' AND ')} ORDER BY ${order}
    LIMIT ${bind(options.limit)} OFFSET ${bind(options.offset || 0)})`;
  return { cte, order };
}
