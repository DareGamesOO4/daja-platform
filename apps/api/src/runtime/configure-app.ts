import { CatalogRequestTiming, catalogRequestTiming } from '@daja/database';
import { recordSearchTiming } from '../catalog-search-metrics.js';
import { performance } from 'node:perf_hooks';
import { json, raw, urlencoded } from 'express';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import type { AbstractHttpAdapter } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import type { AppConfig } from '@daja/config';
import type { Logger } from '@daja/observability';
import { createRequestId } from '@daja/shared';
import { ApiExceptionFilter } from './api-exception.filter.js';
import { EnvelopeInterceptor } from './envelope.interceptor.js';
import { allowedCorsOrigins } from './cors-policy.js';
import { admissionMiddleware } from './abuse-protection.js';
import { SharedRateStorage } from './shared-rate-storage.js';
import { edgeIngress } from './edge-ingress.js';
import { BrowserSessionInterceptor, browserSessionMiddleware } from './browser-session.js';
import { createApiDocument } from './api-contract.js';

declare module 'express-serve-static-core' {
  interface Locals {
    staffCatalogTiming?: {
      startedAt: number;
      admittedAt?: number;
      authenticatedAt?: number;
      stages?: Record<string, number>;
    };
  }
}

export function configureApiPrefix(app: INestApplication): void {
  app.setGlobalPrefix('api/v1', { exclude: ['/health/live', '/health/ready'] });
}

export function configureApiApp(app: INestApplication, config: AppConfig, logger: Logger): void {
  // Trust only the configured number of proxies, not an arbitrary forwarded
  // chain. Render terminates public requests before they reach Express.
  const adapter = app.getHttpAdapter() as AbstractHttpAdapter;
  adapter
    .getInstance<{ set(name: string, value: number): void }>()
    .set('trust proxy', config.TRUST_PROXY_HOPS);
  app.use((req: Request & { id?: string }, res: Response, next: NextFunction) => {
    // APIs may return customer data, staff records or signed download URLs.
    // Public handlers can explicitly opt into caching when appropriate.
    res.setHeader('Cache-Control', 'no-store');
    if (
      /^\/api\/v1\/(?:customer-auth(?:\/|$)|privacy\/(?:me|unsubscribe)(?:\/|$)|newsletter(?:\/|$)|products\/[^/]+\/alerts(?:\/|$)|product-alerts\/(?:confirm|wishlist)(?:\/|$)|admin\/emails(?:\/|$)|contact(?:\/|$))/.test(
        req.path
      )
    ) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }
    const startedAt = performance.now();
    const staffCatalog = req.method === 'GET' && req.path === '/api/v1/admin/catalog/page';
    const timedCatalog =
      req.method === 'GET' && /^\/api\/v1\/(public|admin)\/catalog\/page\/?$/.test(req.path);
    const profile = timedCatalog ? new CatalogRequestTiming() : undefined;
    if (profile) {
      res.writeHead = new Proxy(res.writeHead.bind(res), {
        apply(target, receiver, args) {
          profile.mark('headers');
          res.append('Server-Timing', profile.header());
          return Reflect.apply(target, receiver, args) as Response;
        }
      });
      const sendJson = res.json;
      res.json = function (body) {
        const end = profile.begin('json_send');
        try {
          return sendJson.call(this, body);
        } finally {
          end();
        }
      };
      res.once('close', () => {
        if (!res.writableFinished)
          logger.info(
            {
              requestId,
              catalogProfile: profile.report(),
              durationMs: performance.now() - startedAt
            },
            'Catalog request interrupted'
          );
      });
    }
    if (staffCatalog) res.locals.staffCatalogTiming = { startedAt };
    const requestId =
      typeof req.headers['x-request-id'] === 'string' &&
      /^[A-Za-z0-9_-]{1,100}$/.test(req.headers['x-request-id'])
        ? req.headers['x-request-id']
        : createRequestId();
    req.id = requestId;
    req.headers['x-request-id'] = requestId;
    res.setHeader('x-request-id', requestId);
    const isSearch =
      req.method === 'GET' && /^\/api\/v1\/(?:public|staff)\/catalog\/search\/?$/i.test(req.path);
    const searchMetric = isSearch
      ? req.query.mode === 'results'
        ? 'results'
        : 'suggestions'
      : null;
    res.on('finish', () => {
      const durationMs = performance.now() - startedAt;
      if (searchMetric) recordSearchTiming(searchMetric, durationMs);
      logger.info(
        {
          requestId,
          // Log the route template, never query strings, raw route parameters
          // or untrusted caller-provided identity fields.
          route: (req.route as { path?: string } | undefined)?.path || '[unmatched]',
          method: req.method,
          statusCode: res.statusCode,
          responseBytes: Number(res.getHeader('Content-Length')) || undefined,
          serverTiming: res.getHeader('Server-Timing'),
          ...(profile && { catalogProfile: profile.report() }),
          ...(staffCatalog && { catalogStagesMs: res.locals.staffCatalogTiming?.stages }),
          durationMs
        },
        'HTTP request completed'
      );
    });
    if (profile) catalogRequestTiming.run(profile, next);
    else next();
  });

  app.use(helmet());
  app.use(edgeIngress(config));
  const corsOrigins = allowedCorsOrigins(config.CORS_ALLOWED_ORIGINS, config.NODE_ENV);
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
    exposedHeaders: [
      'X-Request-Id',
      'Location',
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Burst',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset'
    ]
  });
  // Admission control precedes body parsing and AuthMiddleware.
  app.use(admissionMiddleware(app.get(SharedRateStorage)));
  app.use((_req: Request, res: Response, next: NextFunction) => {
    catalogRequestTiming.getStore()?.mark('admitted');
    if (res.locals.staffCatalogTiming) res.locals.staffCatalogTiming.admittedAt = performance.now();
    next();
  });
  // Meta signs the original bytes. Parse only this exact callback as a Buffer.
  app.use('/api/v1/whatsapp/webhook', raw({ type: 'application/json', limit: '1mb' }));
  app.use(
    '/api/v1/email/ses-feedback',
    json({ type: ['application/json', 'text/plain'], limit: '320kb' })
  );
  app.use('/api/v1/admin/catalog/jobs', json({ limit: '8mb' }));
  app.use('/api/v1/sync/brand-labels', json({ limit: '5mb' }));
  app.use(json({ limit: '1mb' }));
  app.use(urlencoded({ extended: false, limit: '1mb' }));
  app.use(browserSessionMiddleware(config));
  configureApiPrefix(app);
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true
    })
  );
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useGlobalInterceptors(new EnvelopeInterceptor(), app.get(BrowserSessionInterceptor));

  if (config.NODE_ENV !== 'production') {
    const document = createApiDocument(app);
    SwaggerModule.setup('/api/v1/docs', app, document);
  }
}
