/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import type pg from 'pg';
import type { QueryResultRow } from 'pg';
import {
  ResourceConflictError,
  redactCredentials,
  ResourceNotFoundError,
  TenantAccessDeniedError,
  ValidationFailedError
} from '@daja/security';
import type { RequestContext } from '@daja/shared';

export interface SyncPushEvent {
  eventId: string;
  idempotencyKey: string;
  aggregateType: string;
  aggregateId: string;
  operation: string;
  baseVersion?: number | null | undefined;
  payloadVersion: number;
  clientTimestamp?: string | undefined;
  payload: Record<string, unknown>;
  locationId?: string | undefined;
  deviceSequence?: number | undefined;
  basePayload?: Record<string, unknown> | undefined;
  offlinePackageId?: string | undefined;
  baselineRevision?: number | undefined;
  correlationId?: string | undefined;
  businessCommandId?: string | undefined;
}

interface SyncConflictCandidate {
  serverVersion: number;
  serverPayload: Record<string, unknown>;
  details?: Record<string, unknown>;
}

export interface SyncEventRecord {
  id: string;
  schemaVersion: number;
  revision: number;
  organizationId: string;
  locationId: string | null;
  deviceId: string | null;
  userId: string | null;
  aggregateType: string;
  aggregateId: string;
  operation: string;
  payload: Record<string, unknown>;
  payloadVersion: number;
  baseVersion: number | null;
  clientTimestamp: Date | null;
  serverTimestamp: Date;
  idempotencyKey: string | null;
  deviceSequence: number;
  basePayload: Record<string, unknown> | null;
  offlinePackageId: string | null;
  baselineRevision: number | null;
  correlationId: string | null;
  businessCommandId: string | null;
}

function syncLocations(ctx: Pick<RequestContext, 'scopedGrants' | 'isOwner'>): string[] | null {
  if (
    ctx.isOwner ||
    ctx.scopedGrants?.some(
      (grant) => grant.permission === 'sync.read' && grant.scope === 'all_locations'
    )
  )
    return null;
  return [
    ...new Set(
      (ctx.scopedGrants ?? [])
        .filter(
          (grant) =>
            grant.permission === 'sync.read' && grant.scope === 'location' && grant.locationId
        )
        .map((grant) => grant.locationId!)
    )
  ];
}

function transferLocations(ctx: Pick<RequestContext, 'scopedGrants' | 'isOwner'>): string[] | null {
  const grants = (ctx.scopedGrants ?? []).filter((grant) => grant.permission === 'transfers.view');
  if (ctx.isOwner || grants.some((grant) => grant.scope === 'all_locations')) return null;
  return grants.flatMap((grant) => (grant.locationId ? [grant.locationId] : []));
}

export class SyncRepository {
  constructor(private readonly client: Pick<pg.Pool | pg.PoolClient, 'query'>) {}

  async ensureRevisionRow(organizationId: string): Promise<void> {
    await this.client.query(
      `INSERT INTO organization_revisions (organization_id, current_revision)
       VALUES ($1, 0)
       ON CONFLICT (organization_id) DO NOTHING`,
      [organizationId]
    );
  }

  async appendServerEvent(
    ctx: Pick<
      RequestContext,
      'organizationId' | 'requestId' | 'correlationId' | 'deviceId' | 'locationId'
    > & { userId: string | null },
    input: {
      aggregateType: string;
      aggregateId: string;
      operation: string;
      payload: Record<string, unknown>;
      payloadVersion?: number | undefined;
      baseVersion?: number | null | undefined;
      clientTimestamp?: Date | null | undefined;
      idempotencyKey?: string | null | undefined;
      locationId?: string | undefined;
      deviceSequence?: number | undefined;
      basePayload?: Record<string, unknown> | undefined;
      offlinePackageId?: string | undefined;
      baselineRevision?: number | undefined;
      correlationId?: string | undefined;
      businessCommandId?: string | undefined;
    }
  ): Promise<SyncEventRecord> {
    // A website action can publish the same catalog snapshot twice (for
    // example, attaching a first image and then confirming it as primary).
    // Server-side events are intentionally keyed by snapshot content, so an
    // identical event is a successful no-op rather than a database error.
    if (input.idempotencyKey) {
      const existing = await this.client.query<SyncEventRow>(
        `SELECT id, schema_version, revision, organization_id, location_id, device_id, user_id,
                aggregate_type, aggregate_id, operation, payload, payload_version, base_version,
                client_timestamp, server_timestamp, idempotency_key, device_sequence, base_payload,
                offline_package_id, baseline_revision, correlation_id, business_command_id
         FROM server_sync_events
         WHERE organization_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [ctx.organizationId, input.idempotencyKey]
      );
      if (existing.rowCount === 1) return mapSyncEvent(requireRow(existing));
    }
    await this.ensureRevisionRow(ctx.organizationId);
    const next = await this.client.query<{ revision: string }>(
      `UPDATE organization_revisions
       SET current_revision = current_revision + 1, updated_at = now()
       WHERE organization_id = $1
       RETURNING current_revision AS revision`,
      [ctx.organizationId]
    );
    const revision = next.rows[0]?.revision;
    if (!revision) {
      throw new ResourceNotFoundError('organization revision');
    }
    const result = await this.client.query<SyncEventRow>(
      `INSERT INTO server_sync_events (
         revision, organization_id, location_id, device_id, user_id, aggregate_type, aggregate_id,
         operation, payload, payload_version, base_version, client_timestamp, idempotency_key,
         request_id, correlation_id, device_sequence, base_payload, offline_package_id, baseline_revision, business_command_id
       )
       VALUES ($1, $2, COALESCE($3, $16::uuid), $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $17, $18::jsonb, $19::uuid, $20, $21::uuid)
       RETURNING id, schema_version, revision, organization_id, location_id, device_id, user_id,
                 aggregate_type, aggregate_id, operation, payload, payload_version, base_version,
                 client_timestamp, server_timestamp, idempotency_key, device_sequence, base_payload, offline_package_id, baseline_revision, correlation_id, business_command_id`,
      [
        revision,
        ctx.organizationId,
        ctx.locationId ?? null,
        ctx.deviceId ?? null,
        ctx.userId ?? null,
        input.aggregateType,
        input.aggregateId,
        input.operation,
        JSON.stringify(redactCredentials(input.payload)),
        input.payloadVersion ?? 1,
        input.baseVersion ?? null,
        input.clientTimestamp ?? null,
        input.idempotencyKey ?? null,
        ctx.requestId,
        input.correlationId ?? ctx.correlationId,
        input.locationId ?? null,
        input.deviceSequence ?? 0,
        input.basePayload === undefined
          ? null
          : JSON.stringify(redactCredentials(input.basePayload)),
        input.offlinePackageId ?? null,
        input.baselineRevision ?? null,
        input.businessCommandId ?? null
      ]
    );
    return mapSyncEvent(requireRow(result));
  }

  async pushBatch(
    ctx: RequestContext,
    events: SyncPushEvent[],
    materialize?: (
      event: SyncPushEvent
    ) => Promise<SyncPushEvent | { conflict: SyncConflictCandidate }>,
    authorizeConflict?: (event: SyncPushEvent) => Promise<void>
  ): Promise<
    Array<{
      eventId: string;
      status: string;
      revision?: number;
      conflictId?: string;
      code?: string;
    }>
  > {
    if (events.length === 0 || events.length > 100) {
      throw new ValidationFailedError('Sync push batch size must be between 1 and 100');
    }
    const results: Array<{
      eventId: string;
      status: string;
      revision?: number;
      conflictId?: string;
      code?: string;
    }> = [];
    for (const event of events) {
      await this.lockEvent(ctx.organizationId, event.eventId);
      const existing = await this.client.query<{ revision: string }>(
        `SELECT revision
         FROM server_sync_events
         WHERE organization_id = $1 AND idempotency_key = $2`,
        [ctx.organizationId, event.idempotencyKey]
      );
      const existingRow = existing.rows[0];
      if (existingRow) {
        results.push({
          eventId: event.eventId,
          status: 'duplicate',
          revision: Number(existingRow.revision)
        });
        continue;
      }
      const priorConflict = (
        await this.client.query<{ id: string; status: string }>(
          `SELECT id, status FROM sync_conflicts
         WHERE organization_id=$1 AND event_id=$2 AND user_id=$3 AND device_id IS NOT DISTINCT FROM $4`,
          [ctx.organizationId, event.eventId, ctx.userId, ctx.deviceId ?? null]
        )
      ).rows[0];
      if (priorConflict) {
        results.push(
          priorConflict.status === 'unresolved'
            ? { eventId: event.eventId, status: 'conflict', conflictId: priorConflict.id }
            : { eventId: event.eventId, status: 'duplicate' }
        );
        continue;
      }

      // Check the stable aggregate identity before the projector mutates a
      // canonical table. This turns an offline stale write into a durable
      // sync_conflict instead of a transaction error.
      const conflict = await this.detectConflict(ctx.organizationId, event);
      if (conflict) {
        await authorizeConflict?.(event);
        const conflictId = await this.createConflict(ctx, event, conflict);
        results.push({ eventId: event.eventId, status: 'conflict', conflictId });
        continue;
      }
      const projected = materialize === undefined ? event : await materialize(event);
      if ('conflict' in projected) {
        const conflictId = await this.createConflict(ctx, event, projected.conflict);
        results.push({ eventId: event.eventId, status: 'conflict', conflictId });
        continue;
      }

      const appended = await this.appendServerEvent(ctx, {
        aggregateType: projected.aggregateType,
        aggregateId: projected.aggregateId,
        operation: projected.operation,
        payload: projected.payload,
        payloadVersion: projected.payloadVersion,
        baseVersion: projected.baseVersion ?? null,
        clientTimestamp: projected.clientTimestamp ? new Date(projected.clientTimestamp) : null,
        idempotencyKey: projected.idempotencyKey,
        locationId: projected.locationId,
        deviceSequence: projected.deviceSequence,
        basePayload: projected.basePayload,
        offlinePackageId: projected.offlinePackageId,
        baselineRevision: projected.baselineRevision,
        correlationId: projected.correlationId,
        businessCommandId: projected.businessCommandId
      });
      results.push({ eventId: event.eventId, status: 'applied', revision: appended.revision });
    }
    return results;
  }

  async lockEvent(organizationId: string, eventId: string): Promise<void> {
    await this.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `sync-event:${organizationId}:${eventId}`
    ]);
  }

  async pull(
    ctx: Pick<RequestContext, 'organizationId' | 'locationId' | 'scopedGrants' | 'isOwner'>,
    input: { afterRevision: number; limit: number }
  ): Promise<{
    events: SyncEventRecord[];
    nextRevision: number;
    hasMore: boolean;
    serverTime: string;
  }> {
    if (input.afterRevision < 0 || input.limit < 1 || input.limit > 500) {
      throw new ValidationFailedError('Invalid sync pull pagination');
    }
    const result = await this.client.query<SyncEventRow>(
      `SELECT id, schema_version, revision, organization_id, location_id, device_id, user_id,
              aggregate_type, aggregate_id, operation, payload, payload_version, base_version,
              client_timestamp, server_timestamp, idempotency_key, device_sequence, base_payload, offline_package_id, baseline_revision, correlation_id, business_command_id
       FROM server_sync_events
       WHERE organization_id = $1 AND revision > $2
         AND (
           (aggregate_type = 'transfer' AND payload #>> '{operationalSnapshot,kind}' = 'stock.transfer' AND EXISTS (
             SELECT 1 FROM (VALUES (payload #>> '{operationalSnapshot,transfer,sourceLocationId}'),
                                   (payload #>> '{operationalSnapshot,transfer,destinationLocationId}')) AS endpoint(id)
             WHERE ($3::uuid IS NULL OR endpoint.id = $3::text)
               AND ($5::uuid[] IS NULL OR endpoint.id = ANY($5::text[]))
               AND ($7::text[] IS NULL OR endpoint.id = ANY($7::text[]))
           ))
           OR (aggregate_type <> 'transfer'
             AND ($3::uuid IS NULL OR location_id IS NULL OR location_id = $3)
             AND (location_id IS NULL OR $5::uuid[] IS NULL OR location_id = ANY($5::uuid[])))
         )
         AND (aggregate_type NOT IN ('user','role') OR $6)
       ORDER BY revision ASC
       LIMIT $4`,
      [
        ctx.organizationId,
        input.afterRevision,
        ctx.locationId ?? null,
        input.limit + 1,
        syncLocations(ctx),
        ctx.isOwner ||
          ctx.scopedGrants?.some(
            (grant) =>
              ['admin.users', 'users.view', 'roles.view'].includes(grant.permission) &&
              grant.scope === 'all_locations'
          ) ||
          false,
        transferLocations(ctx)
      ]
    );
    const locations = syncLocations(ctx);
    const scanned = result.rows
      .slice(0, input.limit)
      .map(mapSyncEvent)
      .map((event) => {
        if (locations === null) return event;
        const snapshot = event.payload.operationalSnapshot as Record<string, unknown> | undefined;
        if (snapshot?.kind !== 'catalog.item') return event;
        const item = snapshot.record as Record<string, unknown> | undefined;
        if (!item || !Array.isArray(item.locationBalances)) return event;
        const locationBalances = item.locationBalances.filter((balance: { locationId: string }) =>
          locations.includes(balance.locationId)
        );
        return {
          ...event,
          payload: {
            ...event.payload,
            operationalSnapshot: { ...snapshot, record: { ...item, locationBalances } }
          }
        };
      });
    const rows =
      locations === null
        ? scanned
        : scanned.filter((event) => {
            if (event.aggregateType === 'transfer') return true;
            const allowed = new Set(locations);
            const visible = (value: unknown): boolean => {
              if (Array.isArray(value)) return value.every(visible);
              if (value === null || typeof value !== 'object') return true;
              return Object.entries(value).every(([key, item]) => {
                if (/location_?id$/i.test(key)) {
                  return typeof item !== 'string' || allowed.has(item);
                }
                return visible(item);
              });
            };
            return visible(event.payload) && visible(event.basePayload);
          });
    const transferScope = transferLocations(ctx);
    return {
      events: rows.map((event) => {
        if (event.aggregateType !== 'transfer') return event;
        const snapshot = event.payload.operationalSnapshot as {
          balances: { locationId: string }[];
        };
        const balances = snapshot.balances.filter(
          (balance) =>
            (ctx.locationId == null || balance.locationId === ctx.locationId) &&
            (locations === null || locations.includes(balance.locationId)) &&
            (transferScope === null || transferScope.includes(balance.locationId))
        );
        return {
          ...event,
          locationId: null,
          payload: { operationalSnapshot: { ...snapshot, balances } },
          basePayload: null
        };
      }),
      nextRevision: scanned.at(-1)?.revision ?? input.afterRevision,
      hasMore: result.rows.length > input.limit,
      serverTime: new Date().toISOString()
    };
  }

  async status(organizationId: string) {
    const {
      rows: [row]
    } = await this.client.query<{ revision: string | number; policyVersion: string | number }>(
      `SELECT COALESCE((SELECT current_revision FROM organization_revisions WHERE organization_id = $1), 0) AS revision,
              COALESCE((SELECT policy_version FROM organization_access_policies WHERE organization_id = $1), 1) AS "policyVersion"`,
      [organizationId]
    );
    return {
      revision: Number(row?.revision ?? 0),
      policyVersion: Number(row?.policyVersion ?? 1),
      serverTime: new Date().toISOString()
    };
  }

  async mobileStartupSummary(
    ctx: Pick<RequestContext, 'organizationId' | 'scopedGrants' | 'isOwner'>
  ) {
    const [catalog, locations] = await Promise.all([
      this.client.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM product_variants v
         JOIN products p ON p.organization_id = v.organization_id AND p.id = v.product_id AND p.deleted_at IS NULL
         WHERE v.organization_id = $1 AND v.deleted_at IS NULL`,
        [ctx.organizationId]
      ),
      this.client.query(
        `SELECT id, code, name, type, active, version FROM locations
         WHERE organization_id = $1 AND deleted_at IS NULL AND active
           AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
         ORDER BY code, name`,
        [ctx.organizationId, syncLocations(ctx)]
      )
    ]);
    return { catalogVariantCount: Number(catalog.rows[0]?.count ?? 0), locations: locations.rows };
  }

  async bootstrapSnapshot(
    ctx: Pick<RequestContext, 'organizationId' | 'scopedGrants' | 'isOwner'>,
    input: {
      limit: number;
      cursor?: string | undefined;
      mobile?:
        | {
            variantIds?: string[] | undefined;
            productIds?: string[] | undefined;
            includeState: boolean;
          }
        | undefined;
    }
  ) {
    await this.ensureRevisionRow(ctx.organizationId);
    const revision = await this.client.query<{ current_revision: string }>(
      `SELECT current_revision FROM organization_revisions WHERE organization_id = $1`,
      [ctx.organizationId]
    );
    const cursor = input.cursor ?? '';
    const rowKey = input.mobile ? 'v.id' : 'p.id';
    const result = await this.client.query(
      `SELECT p.id AS "productId", p.slug, p.name AS "productName", p.description, p.seo, p.features, p.model_3d_url AS "model3dUrl", p.active AS "productActive", p.published AS "productPublished",
              p.created_at AS "productCreatedAt", p.updated_at AS "productUpdatedAt",
              p.department_id AS "departmentId", d.name AS "departmentName",
              p.brand_id AS "brandId", b.name AS "brandName",
              p.primary_category_id AS "categoryId", c.name AS "categoryName", p.version AS "productVersion",
              v.id AS "variantId", v.sku, v.barcode, v.name AS "variantName", v.gender,
              v.current_price_amount AS "priceAmount", v.currency, (v.attributes - '_posName' - '_labelSku') || jsonb_strip_nulls(jsonb_build_object('_posName', v.pos_name, '_labelSku', v.label_sku)) AS attributes, v.active, v.published,
              v.created_at AS "variantCreatedAt", v.updated_at AS "variantUpdatedAt",
              v.version AS "variantVersion", media.public_url AS "imageUri",
              sale.amount_minor AS "salePriceAmount", sale.currency AS "saleCurrency", sale.valid_from AS "saleValidFrom", sale.valid_until AS "saleValidUntil",
              regular_clock.saved_at AS "regularPriceSavedAt", promotion_clock.saved_at AS "promotionPriceSavedAt",
              cost.amount_minor AS "costAmount",
              COALESCE(inventory.quantity, 0) AS quantity, inventory.location_id AS "locationId",
              inventory.zone_id AS "zoneId", inventory.bin_id AS "binId",
              tag.id AS "tagId", tag.epc, tag.status AS "tagStatus",
              tag.location_id AS "tagLocationId", tag.bin_id AS "tagBinId", tag.in_transit AS "tagInTransit",
              COALESCE(inventory.location_balances, '[]'::jsonb) AS "locationBalances"
              ${input.mobile ? ', media.thumbnail_url AS "thumbnailUri", tag."rfidPieces"' : ''}
       FROM products p
       JOIN product_variants v ON v.organization_id = p.organization_id AND v.product_id = p.id
        AND v.deleted_at IS NULL ${input.mobile ? '' : 'AND v.active'}
       LEFT JOIN departments d ON d.id = p.department_id AND d.organization_id = p.organization_id AND d.deleted_at IS NULL
       LEFT JOIN brands b ON b.id = p.brand_id AND b.organization_id = p.organization_id AND b.deleted_at IS NULL
       LEFT JOIN categories c ON c.id = p.primary_category_id AND c.organization_id = p.organization_id AND c.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT ma.public_url ${input.mobile ? ', derivative.public_url AS thumbnail_url' : ''} FROM product_media pm
         JOIN media_assets ma ON ma.id = pm.media_asset_id AND ma.status = 'ready'
         ${
           input.mobile
             ? `LEFT JOIN LATERAL (
           SELECT md.public_url FROM media_derivatives md WHERE md.media_asset_id = ma.id AND md.public_url IS NOT NULL
           ORDER BY (md.mime_type = 'image/webp') DESC, md.width ASC LIMIT 1
         ) derivative ON true`
             : ''
         }
         WHERE pm.organization_id = p.organization_id AND pm.product_id = p.id
         ORDER BY pm.is_primary DESC, pm.position ASC LIMIT 1
       ) media ON true
       LEFT JOIN LATERAL (
         SELECT SUM(ib.quantity)::integer AS quantity,
                (array_agg(ib.location_id ORDER BY ib.updated_at DESC))[1] AS location_id,
                (array_agg(ib.zone_id ORDER BY ib.updated_at DESC))[1] AS zone_id,
                (array_agg(ib.bin_id ORDER BY ib.updated_at DESC))[1] AS bin_id,
                jsonb_agg(jsonb_build_object('locationId', ib.location_id, 'binId', ib.bin_id, 'quantity', ib.quantity ${input.mobile ? ", 'zoneId', ib.zone_id" : ''})) AS location_balances
         FROM inventory_balances ib
         WHERE ib.organization_id = p.organization_id AND ib.variant_id = v.id
           AND ($4::uuid[] IS NULL OR ib.location_id = ANY($4::uuid[]))
       ) inventory ON true
       LEFT JOIN variant_price_edit_clocks regular_clock ON regular_clock.organization_id=v.organization_id AND regular_clock.variant_id=v.id AND regular_clock.kind='regular'
       LEFT JOIN variant_price_edit_clocks promotion_clock ON promotion_clock.organization_id=v.organization_id AND promotion_clock.variant_id=v.id AND promotion_clock.kind='promotion'
       LEFT JOIN LATERAL (
         SELECT amount_minor, currency, valid_from, valid_until FROM variant_prices
         WHERE organization_id = p.organization_id AND variant_id = v.id AND price_type = 'sale'
           AND cancelled_at IS NULL
         ORDER BY created_at DESC LIMIT 1
       ) sale ON true
       LEFT JOIN LATERAL (
         SELECT amount_minor FROM variant_prices
         WHERE organization_id = p.organization_id AND variant_id = v.id AND price_type = 'cost'
         ORDER BY created_at DESC LIMIT 1
       ) cost ON true
       LEFT JOIN LATERAL (
         SELECT t.id, t.epc, t.status, t.updated_at AS "tagUpdatedAt",
                CASE WHEN placement.id IS NOT NULL THEN placement.location_id ELSE ii.current_location_id END AS location_id,
                CASE WHEN placement.metadata ->> 'binId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                     THEN (placement.metadata ->> 'binId')::uuid ELSE ii.current_bin_id END AS bin_id,
                (t.status = 'transferred' AND placement.location_id IS NULL AND placement.metadata ? 'transferId') AS in_transit
                ${
                  input.mobile
                    ? `, jsonb_agg(jsonb_build_object('tagId', t.id, 'epc', t.epc, 'tagStatus', t.status,
                  'barcode', v.barcode, 'locationId', CASE WHEN placement.id IS NOT NULL THEN placement.location_id ELSE ii.current_location_id END,
                  'zoneId', CASE WHEN placement.id IS NULL THEN ii.current_zone_id
                    WHEN placement.metadata->>'zoneId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN (placement.metadata->>'zoneId')::uuid
                    ELSE COALESCE(placement_bin.zone_id, ii.current_zone_id) END,
                  'binId', CASE WHEN placement.metadata->>'binId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    THEN (placement.metadata->>'binId')::uuid ELSE ii.current_bin_id END))
                  FILTER (WHERE t.status NOT IN ('retired','sold','lost')
                    AND NOT (t.status = 'transferred' AND placement.id IS NOT NULL AND placement.location_id IS NULL)) OVER () AS "rfidPieces"`
                    : ''
                }
         FROM rfid_tags t
         LEFT JOIN inventory_items ii ON ii.id = t.inventory_item_id AND ii.deleted_at IS NULL
         LEFT JOIN LATERAL (
           SELECT id, location_id, metadata FROM rfid_tag_events
           WHERE organization_id = t.organization_id AND tag_id = t.id AND event_type IN ('assigned', 'moved', 'returned')
           ORDER BY occurred_at DESC, id DESC LIMIT 1
         ) placement ON true
         ${
           input.mobile
             ? `LEFT JOIN warehouse_bins placement_bin ON placement_bin.organization_id=t.organization_id
           AND placement_bin.deleted_at IS NULL
           AND placement_bin.id=CASE WHEN placement.metadata->>'binId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
             THEN (placement.metadata->>'binId')::uuid END`
             : ''
         }
         WHERE t.organization_id = p.organization_id AND t.deleted_at IS NULL
           AND (t.variant_id = v.id OR ii.variant_id = v.id)
           AND ($4::uuid[] IS NULL OR (CASE WHEN placement.id IS NOT NULL THEN placement.location_id ELSE ii.current_location_id END) = ANY($4::uuid[]))
         ORDER BY ${input.mobile ? "(t.status IN ('assigned','in_stock','reserved','returned','transferred')) DESC," : ''} t.updated_at DESC, t.id LIMIT 1
       ) tag ON true
       WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND ${rowKey}::text > $2
         ${input.mobile ? 'AND (($5::uuid[] IS NULL AND $6::uuid[] IS NULL) OR v.id=ANY($5::uuid[]) OR p.id=ANY($6::uuid[]))' : ''}
       ORDER BY ${rowKey}
       LIMIT $3`,
      [
        ctx.organizationId,
        cursor,
        input.limit + 1,
        syncLocations(ctx),
        ...(input.mobile ? [input.mobile.variantIds ?? null, input.mobile.productIds ?? null] : [])
      ]
    );
    const rows = result.rows.slice(0, input.limit);
    const pagination = {
      nextCursor:
        result.rows.length > input.limit
          ? rows.at(-1)?.[input.mobile ? 'variantId' : 'productId']
          : null,
      hasMore: result.rows.length > input.limit
    };
    if (input.mobile && !input.mobile.includeState) {
      return {
        watermarkRevision: Number(revision.rows[0]?.current_revision ?? 0),
        items: rows,
        ...pagination
      };
    }
    const [
      departments,
      brands,
      categories,
      specificationKeys,
      locations,
      warehouses,
      zones,
      bins,
      salesConfiguration
    ] = await Promise.all([
      this.client.query(
        `SELECT id, name FROM departments WHERE organization_id = $1 AND deleted_at IS NULL AND active ORDER BY sort_order, name`,
        [ctx.organizationId]
      ),
      this.client.query(
        `SELECT id, name, department_id AS "departmentId" FROM brands WHERE organization_id = $1 AND deleted_at IS NULL AND active ORDER BY name`,
        [ctx.organizationId]
      ),
      this.client.query(
        `SELECT id, name, department_id AS "departmentId", brand_id AS "brandId" FROM categories WHERE organization_id = $1 AND deleted_at IS NULL AND active ORDER BY name`,
        [ctx.organizationId]
      ),
      this.client.query(
        `SELECT id, slug AS key, name, department_id AS "departmentId", unit, option_values AS "optionValues" FROM spec_keys WHERE organization_id = $1 AND deleted_at IS NULL AND active ORDER BY name`,
        [ctx.organizationId]
      ),
      this.client.query(
        `SELECT id, code, name, type, active, version
         FROM locations
         WHERE organization_id = $1 AND deleted_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
         ORDER BY code, name`,
        [ctx.organizationId, syncLocations(ctx)]
      ),
      this.client.query(
        `SELECT id, location_id AS "locationId", code, name, active, version
         FROM warehouses
         WHERE organization_id = $1 AND deleted_at IS NULL AND ($2::uuid[] IS NULL OR location_id = ANY($2::uuid[]))
         ORDER BY code, name`,
        [ctx.organizationId, syncLocations(ctx)]
      ),
      this.client.query(
        `SELECT id, warehouse_id AS "warehouseId", code, name,
                display_order AS "displayOrder", active, version
         FROM warehouse_zones
         WHERE organization_id = $1 AND deleted_at IS NULL AND ($2::uuid[] IS NULL OR warehouse_id IN (SELECT id FROM warehouses WHERE organization_id=$1 AND location_id=ANY($2::uuid[])))
         ORDER BY warehouse_id, display_order, code, name`,
        [ctx.organizationId, syncLocations(ctx)]
      ),
      this.client.query(
        `SELECT id, zone_id AS "zoneId", code, name, capacity,
                low_stock_threshold AS "lowStockThreshold", display_order AS "displayOrder",
                active, status, version
         FROM warehouse_bins
         WHERE organization_id = $1 AND deleted_at IS NULL AND ($2::uuid[] IS NULL OR zone_id IN (SELECT z.id FROM warehouse_zones z JOIN warehouses w ON w.id=z.warehouse_id AND w.organization_id=z.organization_id WHERE z.organization_id=$1 AND w.location_id=ANY($2::uuid[])))
         ORDER BY zone_id, display_order, code, name`,
        [ctx.organizationId, syncLocations(ctx)]
      ),
      this.client.query(
        `SELECT services, staff, shifts, shift_overrides AS "shiftOverrides" FROM organization_sales_configuration WHERE organization_id = $1`,
        [ctx.organizationId]
      )
    ]);
    return {
      watermarkRevision: Number(revision.rows[0]?.current_revision ?? 0),
      items: rows,
      taxonomy: {
        departments: departments.rows,
        brands: brands.rows,
        categories: categories.rows,
        specificationKeys: specificationKeys.rows
      },
      layout: {
        locations: locations.rows,
        warehouses: warehouses.rows,
        zones: zones.rows,
        bins: bins.rows
      },
      salesConfiguration: salesConfiguration.rows[0] ?? {
        services: [],
        staff: [],
        shifts: [],
        shiftOverrides: []
      },
      ...pagination
    };
  }

  async listConflicts(
    ctx: Pick<RequestContext, 'organizationId'>,
    input: { status?: string | undefined; limit: number }
  ) {
    const status = input.status ?? 'unresolved';
    const result = await this.client.query(
      `SELECT id, event_id AS "eventId", aggregate_type AS "aggregateType", aggregate_id AS "aggregateId", operation,
              base_version AS "baseVersion", server_version AS "serverVersion", client_payload AS "clientPayload",
              server_payload AS "serverPayload", status, reason, created_at AS "createdAt",
              resolved_at AS "resolvedAt"
       FROM sync_conflicts
       WHERE organization_id = $1 AND status = $2
       ORDER BY created_at DESC, id DESC
       LIMIT $3`,
      [ctx.organizationId, status, input.limit]
    );
    return result.rows.map((row) => redactCredentials(row));
  }

  async resolveConflict(
    ctx: RequestContext,
    conflictId: string,
    input: { resolution: Record<string, unknown>; status: 'resolved' | 'rejected'; reason: string }
  ) {
    const result = await this.client.query<{
      id: string;
      status: 'resolved' | 'rejected';
      resolution: Record<string, unknown>;
      reason: string;
      resolvedAt: Date;
    }>(
      `UPDATE sync_conflicts
       SET status = $3, resolution = $4::jsonb, reason = $5, resolved_at = now(), resolved_by = $6
       WHERE organization_id = $1 AND id = $2 AND status = 'unresolved'
       RETURNING id, status, resolution, reason, resolved_at AS "resolvedAt"`,
      [
        ctx.organizationId,
        conflictId,
        input.status,
        JSON.stringify(redactCredentials(input.resolution)),
        input.reason,
        ctx.userId
      ]
    );
    const resolved = result.rows[0];
    if (!resolved) throw new TenantAccessDeniedError();
    return resolved;
  }

  private async detectConflict(
    organizationId: string,
    event: SyncPushEvent
  ): Promise<SyncConflictCandidate | null> {
    // The product editor submits one complete catalog form. A normal desktop
    // item save is therefore a deliberate last-save-wins edit, including its
    // selected gender, and must not become a false conflict merely because a
    // website create/update completed moments before it. An explicit desktop
    // delete is intentional as well: it must remove the article instead of
    // leaving a stale copy behind because its local revision was older.
    const command = event.payload.command;
    if (
      typeof command === 'object' &&
      command !== null &&
      (['item.update', 'item.delete'].includes(String((command as Record<string, unknown>).kind)) ||
        ((command as Record<string, unknown>).kind === 'item.promotion.clear' &&
          (event.basePayload?.priceEdit as Record<string, unknown> | undefined)?.version === 1))
    ) {
      return null;
    }
    if (event.baseVersion === undefined || event.baseVersion === null) {
      return null;
    }
    const current = await this.client.query<{ version: string; payload: Record<string, unknown> }>(
      `SELECT version::text, to_jsonb(source) AS payload
       FROM (
         SELECT id, version, jsonb_build_object('name', name, 'active', active) AS summary FROM products WHERE organization_id = $1 AND id = $2 AND $3 = 'product'
         UNION ALL
         SELECT id, version, jsonb_build_object('name', name, 'sku', sku, 'active', active) FROM product_variants WHERE organization_id = $1 AND id = $2 AND $3 IN ('variant', 'product_variant')
         UNION ALL
         SELECT id, version, jsonb_build_object('epc', epc, 'status', status) FROM rfid_tags WHERE organization_id = $1 AND id = $2 AND $3 = 'rfid_tag'
         UNION ALL
         SELECT id, version, jsonb_build_object('status', status) FROM inventory_items WHERE organization_id = $1 AND id = $2 AND $3 = 'inventory_item'
         UNION ALL
         SELECT id, version, document FROM stock_transfers WHERE organization_id = $1 AND id = $2 AND $3 = 'transfer'
       ) source`,
      [organizationId, event.aggregateId, event.aggregateType]
    );
    const row = current.rows[0];
    if (!row) {
      return null;
    }
    const version = Number(row.version);
    return version !== event.baseVersion
      ? { serverVersion: version, serverPayload: row.payload ?? {} }
      : null;
  }

  private async createConflict(
    ctx: RequestContext,
    event: SyncPushEvent,
    conflict: SyncConflictCandidate
  ): Promise<string> {
    const result = await this.client.query<{ id: string }>(
      `INSERT INTO sync_conflicts (
         organization_id, device_id, user_id, aggregate_type, aggregate_id, operation,
         base_version, server_version, client_payload, server_payload, reason, event_id, location_id, details
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14::jsonb)
       ON CONFLICT (organization_id, event_id) WHERE event_id IS NOT NULL
       DO UPDATE SET event_id = EXCLUDED.event_id
       RETURNING id`,
      [
        ctx.organizationId,
        ctx.deviceId ?? null,
        ctx.userId,
        event.aggregateType,
        event.aggregateId,
        event.operation,
        event.baseVersion ?? null,
        conflict.serverVersion,
        JSON.stringify(redactCredentials(event.payload)),
        JSON.stringify(redactCredentials(conflict.serverPayload)),
        conflict.details?.kind === 'price' ? 'PRICE_CHANGED_WITHIN_MINUTE' : 'VERSION_CHANGED',
        event.eventId,
        event.locationId ?? ctx.locationId ?? null,
        JSON.stringify(redactCredentials(conflict.details ?? {}))
      ]
    );
    return requireRow(result).id;
  }
}

export class DeviceRepository {
  constructor(private readonly client: Pick<pg.Pool | pg.PoolClient, 'query'>) {}

  async registerDevice(
    ctx: RequestContext,
    input: {
      deviceKey: string;
      displayName: string;
      deviceType: string;
      locationId?: string | null | undefined;
      offlineAuthorizationExpiresAt?: string | null | undefined;
      metadata?: Record<string, unknown> | undefined;
    }
  ) {
    try {
      const result = await this.client.query(
        `INSERT INTO devices (
           organization_id, user_id, location_id, device_key, display_name, device_type,
           offline_authorization_expires_at, metadata
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (organization_id, device_key) WHERE deleted_at IS NULL
         DO UPDATE SET
           user_id = EXCLUDED.user_id,
           location_id = EXCLUDED.location_id,
           display_name = EXCLUDED.display_name,
           device_type = EXCLUDED.device_type,
           active = true,
           revoked_at = NULL,
           last_seen_at = now(),
           offline_authorization_expires_at = EXCLUDED.offline_authorization_expires_at,
           metadata = EXCLUDED.metadata,
           version = devices.version + 1,
           updated_at = now()
         RETURNING id, organization_id AS "organizationId", user_id AS "userId",
                   location_id AS "locationId", device_key AS "deviceKey",
                   display_name AS "displayName", device_type AS "deviceType",
                   active, revoked_at AS "revokedAt", last_seen_at AS "lastSeenAt",
                   offline_authorization_expires_at AS "offlineAuthorizationExpiresAt", version`,
        [
          ctx.organizationId,
          ctx.userId,
          input.locationId ?? ctx.locationId ?? null,
          input.deviceKey,
          input.displayName,
          input.deviceType,
          input.offlineAuthorizationExpiresAt ?? null,
          JSON.stringify(input.metadata ?? {})
        ]
      );
      return result.rows[0];
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23514'
      ) {
        throw new ResourceConflictError('Device registration violates tenant integrity');
      }
      throw error;
    }
  }

  async assertActiveDevice(organizationId: string, deviceId: string): Promise<void> {
    const result = await this.client.query(
      `UPDATE devices
       SET last_seen_at = now(), updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND active AND revoked_at IS NULL AND deleted_at IS NULL`,
      [organizationId, deviceId]
    );
    if (result.rowCount !== 1) {
      throw new TenantAccessDeniedError();
    }
  }
}

interface SyncEventRow {
  id: string;
  schema_version: number;
  revision: string;
  organization_id: string;
  location_id: string | null;
  device_id: string | null;
  user_id: string | null;
  aggregate_type: string;
  aggregate_id: string;
  operation: string;
  payload: Record<string, unknown>;
  payload_version: number;
  base_version: string | null;
  client_timestamp: Date | null;
  server_timestamp: Date;
  idempotency_key: string | null;
  device_sequence: number;
  base_payload: Record<string, unknown> | null;
  offline_package_id: string | null;
  baseline_revision: string | null;
  correlation_id: string | null;
  business_command_id: string | null;
}

function mapSyncEvent(row: SyncEventRow): SyncEventRecord {
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    revision: Number(row.revision),
    organizationId: row.organization_id,
    locationId: row.location_id,
    deviceId: row.device_id,
    userId: row.user_id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    operation: row.operation,
    payload: redactCredentials(row.payload),
    payloadVersion: row.payload_version,
    baseVersion: row.base_version === null ? null : Number(row.base_version),
    clientTimestamp: row.client_timestamp,
    serverTimestamp: row.server_timestamp,
    idempotencyKey: row.idempotency_key,
    deviceSequence: row.device_sequence,
    basePayload: redactCredentials(row.base_payload),
    offlinePackageId: row.offline_package_id,
    baselineRevision: row.baseline_revision === null ? null : Number(row.baseline_revision),
    correlationId: row.correlation_id,
    businessCommandId: row.business_command_id
  };
}

function requireRow<T extends QueryResultRow>(result: pg.QueryResult<T>): T {
  const row = result.rows[0];
  if (!row) {
    throw new ResourceNotFoundError('database row');
  }
  return row;
}
