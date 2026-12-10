import { config as loadEnvironment } from 'dotenv';
import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from '@daja/config';
import { startSearchMetrics } from './catalog-search-metrics.js';
import { startSearchIndexer } from './catalog-search-store.js';
import { expireCatalogPageCaches } from './catalog-page.js';
import { expireIdleStaffSearch, prepareSearchEntry, warmPublicSearch } from './catalog-search.js';
import { type Database } from '@daja/database';
import { createLogger } from '@daja/observability';
import { EmailWorker } from '@daja/worker/email-worker';
import { DATABASE } from './tokens.js';
import { listenSupplierChanges } from './supplier-wake.js';
import { CatalogBulkService } from './catalog-bulk.service.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { startSupplierChecks } from './supplier-checks.js';
import { startMilanoWorkbookImport } from './milano-workbook-import.js';

loadEnvironment({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });

const config = loadConfig();
const logger = createLogger(config, 'api-bootstrap');
const { AppModule } = await import('./app.module.js');
const { configureApiApp } = await import('./runtime/configure-app.js');

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'Unhandled rejection');
  process.exitCode = 1;
});

process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'Uncaught exception');
  process.exit(1);
});

const app = await NestFactory.create(AppModule, { bufferLogs: true, bodyParser: false });
configureApiApp(app, config, logger);
const server = app.getHttpServer() as Server;
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 60;

await app.listen(config.PORT);
const database = app.get<Database>(DATABASE);
const stopSearchMetrics = startSearchMetrics(logger);
const cacheExpiry = setInterval(() => {
  const now = Date.now();
  expireCatalogPageCaches(now);
  expireIdleStaffSearch(now);
}, 60_000).unref();
const stopSearchIndexer = startSearchIndexer(
  database.pool,
  prepareSearchEntry,
  warmPublicSearch,
  logger
);
const realtime = app.get(RealtimeGateway);
const catalogBulk = app.get(CatalogBulkService);
const stopSupplierListener = listenSupplierChanges(
  config.DATABASE_URL,
  logger,
  (org, event, collection) => {
    const organizationId = org === '*' ? config.PUBLIC_ORGANIZATION_ID : org;
    if (organizationId)
      realtime.publish({ organizationId, event, payload: collection ? { collection } : {} });
  },
  () => catalogBulk.wake()
);
const stopSupplierChecks = startSupplierChecks(database, logger);
if (config.NODE_ENV === 'production') {
  const stopMilanoImport = startMilanoWorkbookImport(config, database, logger);
  const emailWorker = new EmailWorker(config, logger, database);
  emailWorker.start();
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(cacheExpiry);
    stopSearchIndexer();
    stopSupplierChecks();
    stopSupplierListener();
    void (async () => {
      await stopMilanoImport();
      await emailWorker.close();
      await app.close();
      stopSearchMetrics();
      await database.close();
      process.exit(0);
    })().catch((error: unknown) => {
      logger.error({ err: error }, 'API shutdown failed');
      process.exit(1);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
logger.info({ port: config.PORT }, 'DAJA API listening');
