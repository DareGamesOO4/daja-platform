import 'dotenv/config';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { NestFactory } from '@nestjs/core';
import { format, resolveConfig } from 'prettier';
import { createApiDocument } from '../apps/api/dist/runtime/api-contract.js';
import { configureApiPrefix } from '../apps/api/dist/runtime/configure-app.js';
import { DATABASE, REDIS } from '../apps/api/dist/tokens.js';
import type { Database, RedisConnection } from '@daja/database';

const { AppModule } = await import('../apps/api/dist/app.module.js');
const app = await NestFactory.create(AppModule, { logger: false });
try {
  configureApiPrefix(app);
  const document = createApiDocument(app);
  const target = 'packages/contracts/generated/openapi.json';
  const generated = await format(JSON.stringify(document), {
    ...(await resolveConfig(target)),
    filepath: target
  });
  if (process.argv.includes('--check')) {
    const current = (await readFile(target, 'utf8')).replaceAll('\r\n', '\n');
    if (current !== generated)
      throw new Error(
        'OpenAPI snapshot differs. Run npm run openapi:generate and commit the result.'
      );
    console.log('OpenAPI snapshot matches the registered API');
  } else {
    await mkdir('packages/contracts/generated', { recursive: true });
    await writeFile(target, generated);
    console.log(`generated ${target}`);
  }
} finally {
  await app.close();
  await app.get<Database>(DATABASE).close();
  // Generating a document does not initialize Redis. Disconnect without opening it.
  app.get<RedisConnection>(REDIS).client.disconnect();
}
