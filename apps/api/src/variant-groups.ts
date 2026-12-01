import type { Database } from '@daja/database';
import type { RequestContext } from '@daja/shared';
import {
  ResourceConflictError,
  ResourceNotFoundError,
  ValidationFailedError
} from '@daja/security';
import { z } from 'zod';
import { createHash } from 'node:crypto';

type Client = Pick<Database['pool'], 'query'>;
export interface GroupProduct {
  id: string;
  name: string;
  slug: string;
  brand: string | null;
  department: string | null;
  image: string | null;
  public: boolean;
  departmentSlug?: string | null;
  brandId?: string | null;
}
export interface GroupRecord {
  id: string;
  kind: 'automatic' | 'custom';
  source_prefix: string | null;
  internal_name: string | null;
  follow_auto: boolean;
  customized: boolean;
  created_by_user_id: string | null;
}
export interface ProductPolicy {
  product_id: string;
  group_id: string | null;
  origin_group_id: string | null;
  kind: 'manual' | 'snapshot' | 'detached';
}
export interface GroupState {
  products: GroupProduct[];
  groups: GroupRecord[];
  policies: ProductPolicy[];
  revision: number;
  catalogRevision: string;
}
export interface VariantGroup {
  key: string;
  id: string | null;
  kind: 'automatic' | 'custom';
  prefix: string | null;
  internalName: string | null;
  name: string;
  followAuto: boolean;
  customized: boolean;
  createdBy: string | null;
  revision: number;
  catalogRevision: string;
  memberIds: string[];
  automaticMemberIds: string[];
  manualMemberIds: string[];
  excludedIds: string[];
}
export interface GroupOverview {
  groups: VariantGroup[];
  products: GroupProduct[];
  ungroupedIds: string[];
  assignments: Record<string, string>;
  revision: number;
  catalogRevision: string;
}
export const groupSaveSchema = z
  .object({
    key: z.string().max(500).nullable(),
    expectedRevision: z.number().int().nonnegative(),
    expectedCatalogRevision: z.string().length(32),
    internalName: z.string().trim().max(240).nullable(),
    followAuto: z.boolean(),
    editMembers: z.boolean(),
    memberIds: z.array(z.string().uuid()).max(10000),
    removedIds: z.array(z.string().uuid()).max(10000)
  })
  .strict();
export const groupRevisionSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    expectedCatalogRevision: z.string().length(32)
  })
  .strict();

const orientStarBrand = 'ORIENT STAR';
const orientStarKeyPrefix = 'orient-star:';
// The family ends before the two-digit model number and dial letter.
// Accept the optional three-character suffix on full manufacturer references.
const orientStarReference = '^(RE-[A-Z]{2}[0-9][0-9A-Z])[0-9]{2}[A-Z](?:[0-9]{2}[A-Z])?$';
const orientStarReferencePattern = new RegExp(orientStarReference);

function isOrientStar(product: GroupProduct): boolean {
  return product.brand?.trim().toUpperCase() === orientStarBrand;
}

function prefix(product: GroupProduct): string | null {
  if (product.departmentSlug === 'naocare' || /^nao[čc]are$/i.test(product.department || '')) {
    const model = product.name
      .toUpperCase()
      .match(/(?:^|[^A-Z0-9])([A-Z]{0,8}[0-9]{3,}[A-Z]?)(?=[\s-]|$)/)?.[1];
    return model ? `naocare:${product.brandId || product.brand || ''}:${model}` : null;
  }
  if (isOrientStar(product)) {
    const family = orientStarReferencePattern.exec(product.name.trim().toUpperCase())?.[1];
    return family ? orientStarKeyPrefix + family : null;
  }
  const name = product.name;
  const parts = name.split('-');
  return parts.length < 2 ? null : parts.slice(0, -1).join('-');
}
function matchesPrefix(product: GroupProduct, value: string): boolean {
  if (
    value.startsWith('naocare:') ||
    value.startsWith(orientStarKeyPrefix) ||
    isOrientStar(product)
  ) {
    return prefix(product) === value;
  }
  return product.name.startsWith(value);
}
function key(group: GroupRecord): string {
  return group.kind === 'automatic' ? `auto:${group.source_prefix!}` : group.id;
}

export async function loadGroupState(
  db: Client,
  organizationId: string,
  includeImages = true
): Promise<GroupState> {
  // A single statement keeps products, assignments and revision in one MVCC snapshot.
  const result = await db.query<GroupState>(
    `SELECT
    COALESCE((SELECT jsonb_agg(entry) FROM (
      SELECT p.id, p.name, p.slug, b.name AS brand, d.name AS department,
        d.slug AS "departmentSlug", p.brand_id AS "brandId",
        CASE WHEN $2::boolean THEN (SELECT ma.public_url FROM product_media pm JOIN media_assets ma ON ma.id=pm.media_asset_id AND ma.status='ready'
         WHERE pm.organization_id=p.organization_id AND pm.product_id=p.id
         ORDER BY pm.is_primary DESC, pm.position, pm.id LIMIT 1) ELSE NULL END AS image,
        (p.active AND p.published AND EXISTS (SELECT 1 FROM product_variants v
          WHERE v.organization_id=p.organization_id AND v.product_id=p.id AND v.active AND v.published AND v.deleted_at IS NULL)) AS public
      FROM products p LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id
      LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id
      WHERE p.organization_id=$1 AND p.deleted_at IS NULL ORDER BY p.name, p.id
    ) entry), '[]'::jsonb) AS products,
    COALESCE((SELECT jsonb_agg(g) FROM catalog_variant_groups g WHERE g.organization_id=$1), '[]'::jsonb) AS groups,
    COALESCE((SELECT jsonb_agg(m) FROM catalog_variant_group_products m WHERE m.organization_id=$1), '[]'::jsonb) AS policies,
    COALESCE((SELECT revision FROM catalog_variant_group_versions WHERE organization_id=$1),0) AS revision,
    (SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(p.id,p.name) ORDER BY p.id)::text,'[]'))
     FROM products p WHERE p.organization_id=$1 AND p.deleted_at IS NULL) AS "catalogRevision"`,
    [organizationId, includeImages]
  );
  return result.rows[0]!;
}

function ownership(state: GroupState) {
  const policies = new Map(state.policies.map((p) => [p.product_id, p]));
  const configured = state.groups
    .filter((g) => g.kind === 'automatic' && g.customized)
    .sort((a, b) => b.source_prefix!.length - a.source_prefix!.length);
  const owners = new Map<string, string | null>();
  for (const product of state.products) {
    const policy = policies.get(product.id);
    if (policy) {
      owners.set(product.id, policy.group_id);
      continue;
    }
    const group = configured.find((g) => matchesPrefix(product, g.source_prefix!));
    if (group) owners.set(product.id, group.follow_auto ? group.id : null);
  }
  return { policies, owners };
}

export function groupOverview(state: GroupState): GroupOverview {
  const { owners, policies } = ownership(state);
  const records = new Map(state.groups.map((g) => [key(g), g]));
  for (const product of state.products) {
    const base = prefix(product);
    if (base !== null && !records.has(`auto:${base}`))
      records.set(`auto:${base}`, {
        id: '',
        kind: 'automatic',
        source_prefix: base,
        internal_name: null,
        follow_auto: true,
        customized: false,
        created_by_user_id: null
      });
  }
  const groups: VariantGroup[] = [];
  for (const [groupKey, record] of records) {
    const memberIds = state.products
      .filter((p) => {
        if (owners.has(p.id)) return Boolean(record.id) && owners.get(p.id) === record.id;
        return (
          record.kind === 'automatic' &&
          !record.customized &&
          matchesPrefix(p, record.source_prefix!)
        );
      })
      .map((p) => p.id);
    const automaticMemberIds =
      record.kind === 'automatic'
        ? state.products
            .filter((p) => {
              const policy = policies.get(p.id);
              const longerRule = state.groups.some(
                (g) =>
                  g.kind === 'automatic' &&
                  g.customized &&
                  g.id !== record.id &&
                  g.source_prefix!.length > record.source_prefix!.length &&
                  matchesPrefix(p, g.source_prefix!)
              );
              return (
                matchesPrefix(p, record.source_prefix!) &&
                (!policy || policy.group_id === record.id) &&
                ((policy?.group_id === record.id && policy.kind === 'manual') || !longerRule)
              );
            })
            .map((p) => p.id)
        : [];
    const first = state.products.find((p) => memberIds.includes(p.id));
    const sourcePrefix = record.source_prefix || '';
    const automaticName = sourcePrefix.startsWith('naocare:')
      ? `${first?.brand || ''} ${sourcePrefix.split(':').at(-1)}`.trim()
      : sourcePrefix.startsWith(orientStarKeyPrefix)
        ? sourcePrefix.slice(orientStarKeyPrefix.length)
        : sourcePrefix;
    groups.push({
      key: groupKey,
      id: record.id || null,
      kind: record.kind,
      prefix: record.source_prefix,
      internalName: record.internal_name,
      name:
        record.internal_name ||
        (record.kind === 'automatic'
          ? automaticName
          : first
            ? `Grupa — ${first.name}`
            : 'Nova grupa'),
      followAuto: record.follow_auto,
      customized: record.customized,
      createdBy: record.created_by_user_id,
      revision: state.revision,
      catalogRevision: state.catalogRevision,
      memberIds,
      automaticMemberIds,
      manualMemberIds: state.policies
        .filter((p) => p.group_id === record.id && p.kind === 'manual')
        .map((p) => p.product_id),
      excludedIds: state.policies
        .filter((p) => p.origin_group_id === record.id && p.kind === 'detached')
        .map((p) => p.product_id)
    });
  }
  const assignments: Record<string, string> = {};
  for (const p of state.products) {
    if (owners.has(p.id)) {
      const owner = state.groups.find((g) => g.id === owners.get(p.id));
      if (owner) assignments[p.id] = key(owner);
    } else {
      const base = prefix(p);
      if (base !== null) assignments[p.id] = `auto:${base}`;
    }
  }
  return {
    groups: groups.sort((a, b) => a.name.localeCompare(b.name)),
    products: state.products,
    assignments,
    ungroupedIds: state.products.filter((p) => !assignments[p.id]).map((p) => p.id),
    revision: state.revision,
    catalogRevision: state.catalogRevision
  };
}

export function resolveGroupMembers(state: GroupState, productId: string): string[] {
  const product = state.products.find((p) => p.id === productId);
  if (!product) return [];
  const { owners } = ownership(state);
  if (owners.has(productId)) {
    const owner = owners.get(productId);
    return owner
      ? state.products.filter((p) => owners.get(p.id) === owner).map((p) => p.id)
      : [productId];
  }
  const base = prefix(product);
  if (base === null) return [productId];
  return state.products.filter((p) => matchesPrefix(p, base) && !owners.has(p.id)).map((p) => p.id);
}

const orientStarBrandSql = `upper(btrim(b.name)) = '${orientStarBrand}'`;
const orientStarKeySql = `'${orientStarKeyPrefix}' || substring(upper(btrim(p.name)) FROM $3::text)`;

function matchesAutomaticPrefixSql(value: string): string {
  return `CASE WHEN left(${value},8)='naocare:' THEN catalog_eyewear_group_key(p.name,d.slug,p.brand_id::text)=${value}
    WHEN left(${value},${orientStarKeyPrefix.length})='${orientStarKeyPrefix}' OR ${orientStarBrandSql}
      THEN d.slug IS DISTINCT FROM 'naocare' AND ${orientStarBrandSql} AND (${orientStarKeySql})=${value}
    ELSE left(p.name, length(${value}))=${value} END`;
}

// Public product pages need only one group, not the admin catalog snapshot.
export async function loadPublicGroupMembers(
  db: Client,
  organizationId: string,
  slug: string
): Promise<{ sourceId: string; ids: string[]; groupId: string } | null> {
  const result = await db.query<{ sourceId: string; ids: string[]; groupKey: string }>(
    `WITH source AS (
    SELECT p.id, p.name,
      (policy.product_id IS NOT NULL OR rule.id IS NOT NULL) AS has_owner,
      CASE WHEN policy.product_id IS NOT NULL THEN policy.group_id
        WHEN rule.follow_auto THEN rule.id ELSE NULL END AS owner_id,
      CASE WHEN d.slug='naocare' THEN catalog_eyewear_group_key(p.name,d.slug,p.brand_id::text)
        WHEN ${orientStarBrandSql} THEN ${orientStarKeySql}
        WHEN strpos(p.name, '-') > 0 THEN regexp_replace(p.name, '-[^-]*$', '') ELSE NULL END AS base
    FROM products p
    LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id
    LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id
    LEFT JOIN catalog_variant_group_products policy ON policy.organization_id=p.organization_id AND policy.product_id=p.id
    LEFT JOIN LATERAL (
      SELECT g.id, g.follow_auto FROM catalog_variant_groups g
      WHERE g.organization_id=p.organization_id AND g.kind='automatic' AND g.customized
        AND ${matchesAutomaticPrefixSql('g.source_prefix')}
      ORDER BY length(g.source_prefix) DESC LIMIT 1
    ) rule ON true
    WHERE p.organization_id=$1 AND p.slug=$2 AND p.deleted_at IS NULL AND p.active AND p.published
      AND EXISTS (SELECT 1 FROM product_variants v WHERE v.organization_id=p.organization_id
        AND v.product_id=p.id AND v.active AND v.published AND v.deleted_at IS NULL)
  ), target AS MATERIALIZED (
    SELECT s.*, CASE WHEN NOT s.has_owner THEN s.base
      WHEN g.kind='automatic' AND g.customized AND g.follow_auto THEN g.source_prefix END AS auto_prefix
    FROM source s LEFT JOIN catalog_variant_groups g ON g.organization_id=$1 AND g.id=s.owner_id
  ), candidate_ids AS MATERIALIZED (
    SELECT t.id FROM target t WHERE t.owner_id IS NULL AND t.auto_prefix IS NULL
    UNION
    SELECT m.product_id FROM target t JOIN catalog_variant_group_products m
      ON m.organization_id=$1 AND m.group_id=t.owner_id
    UNION
    SELECT p.id FROM target t
    JOIN departments d ON d.organization_id=$1 AND d.slug='naocare'
    JOIN products p ON p.organization_id=d.organization_id AND p.department_id=d.id
      AND catalog_eyewear_group_key(p.name,'naocare',p.brand_id::text)=t.auto_prefix
    WHERE left(t.auto_prefix,8)='naocare:' AND p.active AND p.published AND p.deleted_at IS NULL
    UNION
    SELECT p.id FROM target t
    JOIN products p ON p.organization_id=$1 AND p.active AND p.published AND p.deleted_at IS NULL
    LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id
    LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id
    WHERE left(t.auto_prefix,8)<>'naocare:' AND ${matchesAutomaticPrefixSql('t.auto_prefix')}
  )
  SELECT t.id AS "sourceId",
    CASE WHEN t.owner_id IS NOT NULL THEN 'group:' || t.owner_id::text
      WHEN NOT t.has_owner AND t.base IS NOT NULL THEN 'auto:' || t.base
      ELSE 'product:' || t.id::text END AS "groupKey", ARRAY(
    SELECT p.id FROM candidate_ids c JOIN products p ON p.id=c.id
    LEFT JOIN departments d ON d.id=p.department_id AND d.organization_id=p.organization_id
    LEFT JOIN brands b ON b.id=p.brand_id AND b.organization_id=p.organization_id
    LEFT JOIN catalog_variant_group_products policy ON policy.organization_id=p.organization_id AND policy.product_id=p.id
    LEFT JOIN LATERAL (
      SELECT g.id, g.follow_auto FROM catalog_variant_groups g
      WHERE g.organization_id=p.organization_id AND g.kind='automatic' AND g.customized
        AND ${matchesAutomaticPrefixSql('g.source_prefix')}
      ORDER BY length(g.source_prefix) DESC LIMIT 1
    ) rule ON true
    WHERE p.organization_id=$1 AND p.deleted_at IS NULL AND p.active AND p.published
      AND EXISTS (SELECT 1 FROM product_variants v WHERE v.organization_id=p.organization_id
        AND v.product_id=p.id AND v.active AND v.published AND v.deleted_at IS NULL)
      AND (
        (t.has_owner AND t.owner_id IS NULL AND p.id=t.id)
        OR (t.has_owner AND t.owner_id IS NOT NULL AND (
          policy.group_id=t.owner_id
          OR (policy.product_id IS NULL AND t.auto_prefix IS NOT NULL AND rule.id=t.owner_id AND rule.follow_auto)
        ))
        OR (NOT t.has_owner AND policy.product_id IS NULL AND rule.id IS NULL)
      )
    ORDER BY p.name, p.id
  ) AS ids FROM target t`,
    [organizationId, slug, orientStarReference]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    sourceId: row.sourceId,
    ids: row.ids,
    // Public SEO identifiers must fit Google's 50-character limit. Keep a
    // deterministic 160-bit prefix; internal group identities remain unchanged.
    groupId: createHash('sha256')
      .update(`${organizationId}:${row.groupKey}`)
      .digest('hex')
      .slice(0, 40)
  };
}

export async function mutateGroups(
  db: Database['pool'],
  ctx: RequestContext,
  action: 'save' | 'reset' | 'delete' | 'product-reset',
  input: z.infer<typeof groupSaveSchema> | ({ key: string } & z.infer<typeof groupRevisionSchema>)
): Promise<GroupOverview> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `variant-groups:${ctx.organizationId}`
    ]);
    const state = await loadGroupState(client, ctx.organizationId);
    if (state.revision !== input.expectedRevision)
      throw new ResourceConflictError(
        'Grupe su u međuvremenu promenjene. Osveži podatke i ponovi izmenu.'
      );
    if (state.catalogRevision !== input.expectedCatalogRevision)
      throw new ResourceConflictError(
        'Katalog je u međuvremenu promenjen. Osveži podatke i ponovi izmenu.'
      );
    const overview = groupOverview(state);
    let group = state.groups.find((g) => key(g) === input.key);
    if (action === 'product-reset') {
      const id = z.string().uuid().parse(input.key);
      if (!state.products.some((p) => p.id === id)) throw new ResourceNotFoundError('Product');
      await client.query(
        'DELETE FROM catalog_variant_group_products WHERE organization_id=$1 AND product_id=$2',
        [ctx.organizationId, id]
      );
    } else if (action === 'save') {
      const save = groupSaveSchema.parse(input);
      const ids = [...new Set(save.memberIds)];
      if (save.editMembers && ids.some((id) => !state.products.some((p) => p.id === id)))
        throw new ValidationFailedError('Proizvod je obrisan ili ne pripada organizaciji.');
      const before = overview.groups.find((g) => g.key === save.key);
      if (save.key !== null && !before) throw new ResourceNotFoundError('Variant group');
      if (!before && !save.editMembers)
        throw new ValidationFailedError('Nova grupa zahteva izbor članstva.');
      if (!group) {
        const automatic = before?.kind === 'automatic';
        const created = await client.query<GroupRecord>(
          `INSERT INTO catalog_variant_groups
          (organization_id,kind,source_prefix,follow_auto,created_by_user_id) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
          [
            ctx.organizationId,
            automatic ? 'automatic' : 'custom',
            automatic ? before.prefix : null,
            automatic,
            ctx.userId
          ]
        );
        group = created.rows[0]!;
      }
      // Naming is a metadata operation, even when the live catalog changed since opening the editor.
      const customize = group.customized || save.editMembers;
      const follow =
        group.kind === 'automatic' && (save.editMembers ? save.followAuto : group.follow_auto);
      if (save.editMembers) {
        // Include natural candidates on a live rule so omitted candidates remain excluded.
        const removed = new Set(
          [
            ...(before?.memberIds || []),
            ...(follow ? before?.automaticMemberIds || [] : [])
          ].filter((id) => !ids.includes(id))
        );
        for (const id of removed) {
          const policy = state.policies.find((p) => p.product_id === id);
          if (policy?.group_id && policy.group_id !== group.id) continue;
          if (follow && policy?.kind === 'snapshot' && !save.removedIds.includes(id)) {
            // Unfreezing releases historical snapshots, including renamed products.
            await client.query(
              'DELETE FROM catalog_variant_group_products WHERE organization_id=$1 AND product_id=$2 AND group_id=$3',
              [ctx.organizationId, id, group.id]
            );
            continue;
          }
          await client.query(
            `INSERT INTO catalog_variant_group_products (organization_id,product_id,kind,origin_group_id)
            VALUES ($1,$2,'detached',$3) ON CONFLICT (organization_id,product_id) DO UPDATE
            SET group_id=NULL,kind='detached',origin_group_id=EXCLUDED.origin_group_id`,
            [ctx.organizationId, id, group.id]
          );
        }
        for (const id of ids) {
          const product = state.products.find((p) => p.id === id)!;
          const policy = state.policies.find((p) => p.product_id === id);
          const belongsElsewhere =
            !before?.memberIds.includes(id) &&
            Boolean(overview.assignments[id] && overview.assignments[id] !== key(group));
          const manual =
            group.kind === 'custom' ||
            !matchesPrefix(product, group.source_prefix!) ||
            policy?.kind === 'manual' ||
            belongsElsewhere ||
            policy?.kind === 'detached';
          if (follow && !manual) {
            await client.query(
              'DELETE FROM catalog_variant_group_products WHERE organization_id=$1 AND product_id=$2 AND group_id=$3',
              [ctx.organizationId, id, group.id]
            );
          } else {
            await client.query(
              `INSERT INTO catalog_variant_group_products (organization_id,product_id,group_id,kind)
              VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,product_id) DO UPDATE
              SET group_id=EXCLUDED.group_id,kind=EXCLUDED.kind,origin_group_id=NULL`,
              [ctx.organizationId, id, group.id, manual ? 'manual' : 'snapshot']
            );
          }
        }
      }
      await client.query(
        `UPDATE catalog_variant_groups SET internal_name=$3,follow_auto=$4,customized=$5,
        updated_by_user_id=$6,updated_at=now() WHERE organization_id=$1 AND id=$2`,
        [ctx.organizationId, group.id, save.internalName || null, follow, customize, ctx.userId]
      );
    } else {
      if (!group) throw new ResourceNotFoundError('Variant group');
      if (action === 'reset') {
        if (group.kind !== 'automatic')
          throw new ValidationFailedError('Sopstvena grupa nema automatsko pravilo.');
        await client.query(
          `DELETE FROM catalog_variant_group_products WHERE organization_id=$1 AND
          (group_id=$2 OR (kind='detached' AND origin_group_id=$2))`,
          [ctx.organizationId, group.id]
        );
        await client.query(
          `UPDATE catalog_variant_groups SET follow_auto=true,customized=false,updated_at=now(),updated_by_user_id=$3
          WHERE organization_id=$1 AND id=$2`,
          [ctx.organizationId, group.id, ctx.userId]
        );
      } else {
        if (group.kind !== 'custom')
          throw new ValidationFailedError('Automatska grupa se vraća na automatiku, ne briše se.');
        await client.query(
          'DELETE FROM catalog_variant_group_products WHERE organization_id=$1 AND group_id=$2',
          [ctx.organizationId, group.id]
        );
        await client.query(
          'DELETE FROM catalog_variant_groups WHERE organization_id=$1 AND id=$2',
          [ctx.organizationId, group.id]
        );
      }
    }
    await client.query(
      `INSERT INTO catalog_variant_group_versions(organization_id,revision) VALUES ($1,1)
      ON CONFLICT (organization_id) DO UPDATE SET revision=catalog_variant_group_versions.revision+1`,
      [ctx.organizationId]
    );
    const result = groupOverview(await loadGroupState(client, ctx.organizationId));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
