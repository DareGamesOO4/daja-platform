import { watchAnswers } from '../watch-recommendations.js';
import type { INestApplication } from '@nestjs/common';
import {
  ApiBody,
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
  type ParameterObject,
  type SchemaObject
} from '@nestjs/swagger';
import { z } from 'zod';
import { workforceProductPageSchema } from '../workforce-product-query.js';

export function contractBody(schema: z.ZodType) {
  return ApiBody({
    schema: z.toJSONSchema(schema, {
      target: 'openapi-3.0',
      io: 'input',
      unrepresentable: 'any'
    }) as SchemaObject
  });
}

const uuid: SchemaObject = { type: 'string', format: 'uuid' };
const text: SchemaObject = { type: 'string' };
const record: SchemaObject = { type: 'object', additionalProperties: true };
const revision: SchemaObject = { type: 'integer', minimum: 0 };
const order: SchemaObject = {
  type: 'object',
  required: ['docId', 'displayId', 'status', 'version', 'finalTotal'],
  properties: {
    docId: uuid,
    displayId: text,
    status: text,
    version: { oneOf: [revision, text] },
    finalTotal: { type: 'number', description: 'Amount in RSD.' },
    claimToken: { type: 'string', description: 'Present on a guest checkout receipt.' }
  }
};
const orderPage: SchemaObject = {
  type: 'object',
  required: ['items', 'nextCursor'],
  properties: {
    items: { type: 'array', items: order },
    nextCursor: { type: 'string', nullable: true }
  }
};
const session: SchemaObject = {
  type: 'object',
  required: ['accessToken', 'refreshToken', 'user'],
  properties: { accessToken: text, refreshToken: text, user: record }
};
const errorSchema: SchemaObject = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'details'],
      properties: { code: text, message: text, details: record, requestId: text }
    }
  }
};

export function createApiDocument(app: INestApplication): OpenAPIObject {
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('DAJA Platform API')
      .setDescription('DAJA retail, native sync, and store administration API.')
      .setVersion('1.0')
      .addBearerAuth()
      .addCookieAuth('__Host-daja_customer', { type: 'apiKey', in: 'cookie' }, 'customerCookie')
      .addCookieAuth('__Host-daja_staff', { type: 'apiKey', in: 'cookie' }, 'staffCookie')
      .build()
  );
  for (const path of [
    '/api/v1/public/catalog/products/{slug}',
    '/api/v1/staff/catalog/products/{slug}'
  ]) {
    for (const parameter of document.paths[path]?.get?.parameters ?? []) {
      if (
        'in' in parameter &&
        parameter.in === 'query' &&
        ['variant', 'realtime'].includes(parameter.name)
      )
        parameter.required = false;
    }
  }
  const recommendations = document.paths['/api/v1/public/catalog/recommendations']?.get;
  if (recommendations) {
    const schema = z.toJSONSchema(watchAnswers, {
      target: 'openapi-3.0',
      io: 'input'
    }) as SchemaObject;
    recommendations.parameters = Object.entries(schema.properties ?? {}).map(([name, value]) => ({
      name,
      in: 'query',
      required: false,
      schema: value
    }));
    recommendations.responses['200'] = {
      description: 'Public watch recommendations',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['items', 'hasHigher'],
            properties: {
              items: { type: 'array', maxItems: 6, items: record },
              hasHigher: { type: 'boolean' }
            }
          }
        }
      }
    };
  }
  for (const route of ['/api/v1/public/catalog/page', '/api/v1/admin/catalog/page']) {
    const operation = document.paths[route]?.get;
    if (operation)
      operation.parameters = [
        ...(operation.parameters ?? []),
        {
          name: 'knownCards',
          in: 'query',
          required: false,
          schema: {
            type: 'string',
            maxLength: 735,
            pattern: '^[A-Za-z0-9_-]{22}(?:,[A-Za-z0-9_-]{22}){0,31}$'
          },
          description:
            'Comma-separated cardVersion values currently held by the client. The response includes the complete cardOrder and only new or changed entries in items.'
        }
      ];
  }
  const syncPage = document.paths['/api/v1/admin/workforce/{userId}/products/sync']?.post;
  for (const workforcePage of [
    document.paths['/api/v1/admin/workforce/{userId}/products']?.get,
    syncPage
  ]) {
    if (!workforcePage) continue;
    const query = z.toJSONSchema(workforceProductPageSchema, {
      target: 'openapi-3.0',
      io: 'input',
      unrepresentable: 'any'
    }) as SchemaObject;
    workforcePage.parameters = [
      ...(workforcePage.parameters ?? []),
      ...Object.entries(query.properties ?? {})
        .filter(([name]) => workforcePage !== syncPage || (name !== 'offset' && name !== 'limit'))
        .map(([name, schema]) => ({
          name,
          in: 'query' as const,
          required: false,
          schema
        }))
    ];
  }
  const checkoutHeaders: ParameterObject[] = [
    { name: 'Idempotency-Key', in: 'header', required: true, schema: uuid },
    {
      name: 'X-Daja-Checkout-Proof',
      in: 'header',
      required: true,
      schema: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' }
    }
  ];
  const pageQuery: ParameterObject[] = [
    {
      name: 'limit',
      in: 'query',
      schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 }
    },
    { name: 'cursor', in: 'query', schema: text }
  ];
  function annotate(
    path: string,
    method: 'get' | 'post' | 'patch',
    status: number,
    data: SchemaObject,
    description: string,
    errors: Record<number, string>,
    options?: Pick<
      NonNullable<NonNullable<OpenAPIObject['paths'][string]>['get']>,
      'security' | 'parameters'
    >
  ) {
    const operation = document.paths['/api/v1' + path]?.[method];
    if (!operation) throw new Error(`Missing documented operation: ${method} ${path}`);
    Object.assign(operation, options);
    operation.summary = description;
    operation.responses[status] = {
      description,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['data', 'meta', 'requestId'],
            properties: { data, meta: record, requestId: text }
          }
        }
      }
    };
    for (const [code, message] of Object.entries(errors)) {
      operation.responses[code] = {
        description: message,
        content: { 'application/json': { schema: errorSchema } }
      };
    }
    return operation;
  }

  annotate('/auth/login', 'post', 201, session, 'Start a native staff session', {
    400: 'Invalid input',
    401: 'Invalid credentials',
    429: 'Try again after Retry-After'
  });
  annotate('/auth/refresh', 'post', 201, session, 'Rotate the native refresh token', {
    400: 'Invalid input',
    401: 'Token expired, revoked, or already used'
  });
  annotate(
    '/customer-auth/email/verify',
    'post',
    201,
    {
      type: 'object',
      required: ['status', 'email'],
      properties: { status: { type: 'string', enum: ['verified'] }, email: text }
    },
    'Verify a customer email from a signed-in or anonymous browser',
    { 400: 'Invalid or expired token' }
  );
  document.paths['/api/v1/customer-auth/email/verify']!.get!.deprecated = true;
  annotate(
    '/orders/cart-prices',
    'post',
    201,
    {
      type: 'object',
      required: ['prices'],
      properties: {
        prices: {
          type: 'array',
          items: { type: 'number', minimum: 0, nullable: true },
          description:
            'Unit prices in RSD in request order. Null means the selected item is unavailable.'
        }
      }
    },
    'Look up current prices for saved cart items',
    { 400: 'Invalid cart input' }
  );
  annotate(
    '/orders/attempt',
    'post',
    201,
    order,
    'Create or replay a checkout attempt',
    {
      400: 'Invalid input',
      401: 'Expired customer session',
      403: 'Attempt access denied',
      409: 'Attempt conflict or quote changed',
      429: 'Try again after Retry-After'
    },
    { parameters: checkoutHeaders, security: [{}, { customerCookie: [] }, { bearer: [] }] }
  );
  annotate(
    '/orders/attempt',
    'get',
    200,
    {
      type: 'object',
      required: ['order'],
      properties: { order: { ...order, nullable: true } }
    },
    'Return the receipt for a saved checkout attempt',
    {
      400: 'Invalid attempt credentials',
      403: 'Attempt access denied',
      429: 'Try again after Retry-After'
    },
    { parameters: checkoutHeaders, security: [{}, { customerCookie: [] }, { bearer: [] }] }
  );
  annotate(
    '/orders/me/page',
    'get',
    200,
    orderPage,
    'List the current customer’s orders',
    { 400: 'Invalid cursor', 401: 'Customer session required' },
    { security: [{ customerCookie: [] }, { bearer: [] }], parameters: pageQuery }
  );
  annotate(
    '/admin/orders/page',
    'get',
    200,
    orderPage,
    'List orders with orders.read permission',
    { 400: 'Invalid cursor or filter', 401: 'Staff session required', 403: 'Missing orders.read' },
    {
      security: [{ staffCookie: [] }, { bearer: [] }],
      parameters: [
        ...pageQuery,
        { name: 'orderNumber', in: 'query', schema: text },
        { name: 'status', in: 'query', schema: text }
      ]
    }
  );
  const statusPath = '/admin/orders/{id}/status';
  annotate(
    statusPath,
    'patch',
    200,
    order,
    'Update an order status with orders.write permission',
    {
      400: 'Invalid status or version',
      401: 'Staff session required',
      403: 'Missing orders.write',
      404: 'Order not found',
      409: 'ORDER_VERSION_CONFLICT. Details include currentVersion and currentStatus.'
    },
    { security: [{ staffCookie: [] }, { bearer: [] }] }
  );
  const bulk = annotate(
    '/admin/catalog/jobs',
    'post',
    201,
    {
      type: 'object',
      required: ['id', 'status'],
      properties: { id: uuid, status: text }
    },
    'Create a durable job with a result for each item',
    { 403: 'Missing catalog.write', 409: 'Request conflict' },
    { security: [{ staffCookie: [] }, { bearer: [] }] }
  );
  Object.assign(bulk.responses[201]!, {
    headers: {
      Location: {
        schema: text,
        description: 'Job status URL. POST to its cancel subresource to cancel pending work.'
      }
    }
  });
  annotate(
    '/sync/push',
    'post',
    201,
    {
      type: 'object',
      required: ['results', 'transactionSemantics'],
      properties: { results: { type: 'array', items: record }, transactionSemantics: text }
    },
    'Apply ordered sync events and report duplicates or conflicts',
    {
      400: 'Invalid batch',
      401: 'Native session required',
      403: 'Missing sync.write or scoped permission'
    },
    { security: [{ bearer: [] }] }
  );
  for (const path of ['/sync/pull', '/sync/bootstrap', '/sync/mobile/catalog']) {
    annotate(
      path,
      'get',
      200,
      record,
      'Read scoped sync revisions or a catalog snapshot',
      { 400: 'Invalid cursor or limit', 401: 'Native session required', 403: 'Missing sync.read' },
      { security: [{ bearer: [] }] }
    );
  }
  annotate(
    '/offline-inventory/mobile-reserve/batch',
    'post',
    201,
    {
      type: 'object',
      required: ['permit', 'locations'],
      properties: {
        permit: { ...record, nullable: true },
        locations: { type: 'array', items: record }
      }
    },
    'Issue signed mobile offline permits and baselines',
    { 403: 'Missing device or location access' },
    { security: [{ bearer: [] }] }
  );
  annotate(
    '/offline-inventory/counts/upload',
    'post',
    201,
    {
      type: 'object',
      required: ['countSessionId', 'status', 'safeEpcs', 'concurrent', 'serverRevision'],
      properties: {
        countSessionId: uuid,
        status: { type: 'string', enum: ['RECONCILED', 'NEEDS_REVIEW', 'PARTIALLY_RECONCILED'] },
        safeEpcs: { type: 'array', items: text },
        concurrent: { type: 'array', items: record },
        serverRevision: revision
      }
    },
    'Record or recover evidence for a standalone RFID count',
    { 403: 'Package or scope unavailable', 409: 'OFFLINE_COUNT_EVIDENCE_CONFLICT' },
    { security: [{ bearer: [] }] }
  );
  return document;
}
