import { Body, Controller, Get, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { type Database, TransactionManager } from '@daja/database';
import type { Logger } from '@daja/observability';
import { ResourceConflictError, ValidationFailedError, requirePermission } from '@daja/security';
import { parseWithSchema, uuidSchema } from '@daja/validation';
import { DATABASE, LOGGER } from './tokens.js';
import { resolveRequestContext } from './runtime/request-context.js';
import { contractBody } from './runtime/api-contract.js';
import { requireScopedPermission } from './access-policy.js';

const documentSchema = z
  .object({
    width_mm: z.union([z.literal(30), z.literal(40), z.literal(109)]),
    height_mm: z.number(),
    flag_tag: z.boolean().optional(),
    paper: z.literal('Gap'),
    elements: z
      .array(
        z
          .object({
            x_mm: z.number(),
            y_mm: z.number(),
            kind: z.object({ typ: z.enum(['Text', 'Qr', 'Barcode', 'Image']) }).passthrough(),
            daja_field: z
              .enum(['price', 'sku', 'name', 'brand', 'model', 'barcode'])
              .nullable()
              .optional()
          })
          .passthrough()
      )
      .max(250)
  })
  .passthrough()
  .refine(
    (d) =>
      d.height_mm === (d.width_mm === 109 ? 12.5 : d.width_mm === 40 ? 12 : 15) &&
      Boolean(d.flag_tag) === (d.width_mm === 109),
    'Nepodržan format etikete.'
  );
const saveSchema = z.object({ revision: z.number().int().nonnegative(), document: documentSchema });

@Controller('sync/brand-labels')
export class BrandLabelTemplatesController {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}

  @Get()
  async list(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'sync.read');
    const result = await this.database.pool.query<{
      brandId: string;
      revision: number;
      width: number;
    }>(
      `SELECT brand_id AS "brandId", revision, (document->>'width_mm')::int AS width FROM brand_label_templates WHERE organization_id=$1`,
      [ctx.organizationId]
    );
    return result.rows;
  }

  @Get(':brandId')
  async get(
    @Req() request: Request,
    @Param('brandId') raw: string,
    @Query('revision') known?: string
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'sync.read');
    const id = parseWithSchema(uuidSchema, raw);
    const result = await this.database.pool.query<{ revision: number; document: unknown }>(
      `SELECT revision, CASE WHEN revision::text = $3 THEN NULL ELSE document END AS document
       FROM brand_label_templates WHERE organization_id=$1 AND brand_id=$2`,
      [ctx.organizationId, id, known ?? '']
    );
    return result.rows[0] ?? { revision: 0, document: null };
  }

  @Post(':brandId')
  @contractBody(saveSchema)
  async save(@Req() request: Request, @Param('brandId') raw: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requireScopedPermission(ctx, ['settings.configure']);
    const id = parseWithSchema(uuidSchema, raw);
    const input = parseWithSchema(saveSchema, body);
    const json = JSON.stringify(input.document);
    if (Buffer.byteLength(json) > 4 * 1024 * 1024)
      throw new ValidationFailedError('Šablon može imati najviše 4 MB.');
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const brand = await client.query(
        'SELECT id FROM brands WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL FOR UPDATE',
        [id, ctx.organizationId]
      );
      if (!brand.rowCount) throw new ValidationFailedError('Brend nije dostupan.');
      const current = await client.query<{ revision: number; identical: boolean }>(
        'SELECT revision, document=$3::jsonb AS identical FROM brand_label_templates WHERE brand_id=$1 AND organization_id=$2',
        [id, ctx.organizationId, json]
      );
      const previous = current.rows[0];
      if (previous?.identical) return { revision: previous.revision };
      if ((previous?.revision ?? 0) !== input.revision)
        throw new ResourceConflictError('Na drugom računaru je sačuvana novija verzija šablona.');
      const revision = input.revision + 1;
      await client.query(
        `INSERT INTO brand_label_templates (brand_id,organization_id,revision,document) VALUES ($1,$2,$3,$4)
        ON CONFLICT (brand_id) DO UPDATE SET revision=excluded.revision,document=excluded.document,updated_at=now()`,
        [id, ctx.organizationId, revision, json]
      );
      return { revision };
    });
  }
}
