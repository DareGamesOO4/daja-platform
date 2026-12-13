import { createPublicKey, verify } from 'node:crypto';
import { Controller, Get, Header, Headers, Inject, Query } from '@nestjs/common';
import { ApiQuery } from '@nestjs/swagger';
import type { AppConfig } from '@daja/config';
import type { Database } from '@daja/database';
import { InvalidTokenError, ValidationFailedError } from '@daja/security';
import { z } from 'zod';
import { pomocCatalog } from './pomoc-catalog.js';
import { specificationEditor } from './specification-editor.js';
import { CONFIG, DATABASE } from './tokens.js';

// The public verification key belongs to the owner's enrolled Windows device.
// Device signatures are deliberately incompatible with staff/customer access tokens.
const enrolledKey = 'MCowBQYDK2VwAyEAOU/atQ6mateE8tdrS3scKl7fyejM2o9fEb3U2PVkqSg=';
const catalogOrganization = '00000000-0000-4000-8000-000000000101';

@Controller('pomoc')
export class PomocController {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CONFIG) private readonly config: AppConfig
  ) {}

  private verifyRequest(authorization: string | undefined, path: string, cursor = '') {
    const parts = /^DajaPomoc (\d{10})\.([0-9a-f]{32})\.([\w-]{86})$/.exec(authorization || '');
    if (!parts || Math.abs(Date.now() / 1000 - Number(parts[1])) > 60)
      throw new InvalidTokenError();
    if (
      this.config.PUBLIC_ORGANIZATION_ID &&
      this.config.PUBLIC_ORGANIZATION_ID !== catalogOrganization
    )
      throw new InvalidTokenError();
    const encoded = this.config.DAJA_POMOC_READ_PUBLIC_KEY || enrolledKey;
    if (encoded === 'disabled') throw new InvalidTokenError();
    const key = createPublicKey({
      key: Buffer.from(encoded, 'base64'),
      format: 'der',
      type: 'spki'
    });
    const body = ['daja-pomoc-v1', 'GET', path, cursor, parts[1], parts[2]].join('\n');
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from(body), key, Buffer.from(parts[3]!, 'base64url'))
    )
      throw new InvalidTokenError();
  }

  @Get('catalog')
  @ApiQuery({ name: 'after', required: false, type: String })
  @Header('Cache-Control', 'private, no-store')
  async catalog(
    @Headers('authorization') authorization: string | undefined,
    @Query('after') after?: string
  ) {
    if (after !== undefined && !z.string().uuid().safeParse(after).success)
      throw new ValidationFailedError('Invalid cursor');
    this.verifyRequest(authorization, '/api/v1/pomoc/catalog', after);
    return pomocCatalog(this.database, catalogOrganization, after || null);
  }

  @Get('watch-specifications')
  @Header('Cache-Control', 'private, no-store')
  async watchSpecifications(@Headers('authorization') authorization: string | undefined) {
    this.verifyRequest(authorization, '/api/v1/pomoc/watch-specifications');
    const { rows } = await this.database.pool.query<{ id: string }>(
      "SELECT id FROM departments WHERE organization_id=$1 AND slug='satovi' AND deleted_at IS NULL",
      [catalogOrganization]
    );
    if (!rows[0]) throw new ValidationFailedError('Odeljenje satova nije pronađeno.');
    const { configuration, specifications, usageCounts } = await specificationEditor(
      this.database,
      catalogOrganization,
      { action: 'get', departmentId: rows[0].id, includeUsage: true }
    );
    return { configuration, specifications, usageCounts };
  }
}
