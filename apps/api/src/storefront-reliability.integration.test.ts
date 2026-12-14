/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access */
import 'reflect-metadata';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  CatalogRepository,
  createDatabase,
  createRedisConnection,
  migrate,
  StorefrontRepository,
  SyncRepository,
  type Database
} from '@daja/database';
import { loadConfig } from '@daja/config';
import { createLogger } from '@daja/observability';
import { sha256Hex } from '@daja/security';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resetDatabase } from '../../../packages/database/test/helpers.js';
import { AppModule } from './app.module.js';
import { AuthService } from './auth.service.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { configureApiApp } from './runtime/configure-app.js';
import { CONFIG, DATABASE, REDIS } from './tokens.js';

describe('storefront and desktop write reliability', () => {
  const organizationId = '00000000-0000-4000-8000-000000000101';
  const webhookSecret = 'fixture-whatsapp-secret-for-local-test-only';
  const webhookPhoneId = '12345';
  const locationId = randomUUID();
  const sockets: Socket[] = [];
  let app: INestApplication;
  let db: Database;
  let api: ReturnType<typeof request>;
  let staff: { token: string; userId: string; deviceId: string };
  let catalogStaff: typeof staff;
  let variantId: string;
  let productId: string;
  let redis: ReturnType<typeof createRedisConnection>;

  async function employee(permissions: string[]) {
    const userId = randomUUID();
    const roleId = randomUUID();
    const deviceId = randomUUID();
    const email = `${userId}@example.test`;
    const password = 'FixturePassword8';
    const passwordHash = await app.get(AuthService).hashPassword(password);
    await db.query(
      `INSERT INTO users(id,organization_id,email,display_name,password_hash)
      VALUES($1,$2,$3,'Test employee',$4)`,
      [userId, organizationId, email, passwordHash]
    );
    await db.query(
      `INSERT INTO roles(id,organization_id,name,description) VALUES($1,$2,$3,'Test role')`,
      [roleId, organizationId, roleId]
    );
    await db.query(
      `INSERT INTO role_permissions(role_id,permission_id)
      SELECT $1,id FROM permissions WHERE id=ANY($2::text[])`,
      [roleId, permissions]
    );
    await db.query(
      `INSERT INTO user_role_assignments(organization_id,user_id,role_id,scope)
      VALUES($1,$2,$3,'all_locations')`,
      [organizationId, userId, roleId]
    );
    const login = await api
      .post('/api/v1/auth/login')
      .send({ organizationId, email, password, deviceId })
      .expect(201);
    return { userId, deviceId, token: login.body.data.accessToken as string };
  }

  beforeAll(async () => {
    const config = loadConfig({
      ...process.env,
      WHATSAPP_APP_SECRET: webhookSecret,
      WHATSAPP_PHONE_NUMBER_ID: webhookPhoneId
    });
    const logger = createLogger(config, 'storefront-reliability');
    db = createDatabase(config, logger);
    await resetDatabase(db.pool);
    await migrate(db.pool);
    await db.query(
      `INSERT INTO organizations(id,name,slug,status)
      VALUES($1,'Reliability fixture','reliability-fixture','active')`,
      [organizationId]
    );
    await db.query(
      `INSERT INTO locations(id,organization_id,code,name,type,timezone)
      VALUES($1,$2,'TEST','Test location','warehouse','Europe/Belgrade')`,
      [locationId, organizationId]
    );
    redis = createRedisConnection(config, logger);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE)
      .useValue(db)
      .overrideProvider(REDIS)
      .useValue(redis)
      .overrideProvider(CONFIG)
      .useValue(config)
      .compile();
    app = module.createNestApplication();
    configureApiApp(app, config, logger);
    await app.listen(0, '127.0.0.1');
    api = request(app.getHttpServer());
    staff = await employee([
      'realtime.read',
      'orders.read',
      'orders.write',
      'sync.write',
      'rfid_counts.sync',
      'catalog.read',
      'catalog.write',
      'promotions.write'
    ]);
    catalogStaff = await employee(['realtime.read', 'catalog.read']);
    const catalog = new CatalogRepository(db.pool);
    const context = {
      organizationId,
      userId: staff.userId,
      roles: [],
      permissions: [],
      requestId: randomUUID(),
      correlationId: randomUUID()
    };
    const department = (
      await db.query<{ id: string }>(
        `INSERT INTO departments(organization_id,name,slug) VALUES($1,'Test watches','satovi') RETURNING id`,
        [organizationId]
      )
    ).rows[0]!;
    const product = await catalog.createProduct(context, {
      name: 'Test watch',
      slug: 'test-checkout-watch',
      departmentId: department.id,
      published: true
    });
    const variant = await catalog.createVariant(context, product.id, {
      sku: 'TEST-CHECKOUT',
      currentPriceAmount: 100_00,
      currency: 'RSD',
      published: true
    });
    productId = product.id;
    variantId = variant.id;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    await app?.close();
    await redis?.close();
    await db?.close();
  });

  it('recovers a single order and email from parallel submissions and a lost response', async () => {
    // The reserved fixture domain has no public DNS records.
    const mx = vi
      .spyOn(Resolver.prototype, 'resolveMx')
      .mockResolvedValue([{ priority: 10, exchange: 'mail.example.test' }]);
    onTestFinished(() => {
      mx.mockRestore();
    });
    const headers = {
      'Idempotency-Key': randomUUID(),
      'X-Daja-Checkout-Proof': randomBytes(32).toString('hex')
    };
    const body = {
      customer: { email: 'checkout@example.test', name: 'Test buyer' },
      items: [{ productId, variantId, price: 100, qty: 1 }],
      confirmCatalogPrice: true,
      subtotal: 100,
      finalTotal: 100,
      shippingMethod: 'pickup',
      paymentMethod: 'pickup'
    };
    const submit = () => api.post('/api/v1/orders/attempt').set(headers).send(body).expect(201);
    const [first, duplicate] = await Promise.all([submit(), submit()]);
    const receipt = await api.get('/api/v1/orders/attempt').set(headers).expect(200);
    expect(first.body.data.docId).toBe(duplicate.body.data.docId);
    expect(receipt.body.data.order.docId).toBe(first.body.data.docId);
    await api
      .post('/api/v1/orders/attempt')
      .set(headers)
      .send({ ...body, customer: { ...body.customer, email: 'other@example.test' } })
      .expect(409);
    const counts = (
      await db.query(
        `SELECT
      (SELECT count(*)::int FROM orders WHERE organization_id=$1) AS orders,
      (SELECT array_agg(recipient ORDER BY recipient) FROM email_deliveries
       WHERE organization_id=$1 AND tag='order-confirmation') AS recipients`,
        [organizationId]
      )
    ).rows[0];
    expect(counts).toEqual({ orders: 1, recipients: [body.customer.email] });
  });

  it('rejects a stale admin update and paginates equal-time orders without losing records', async () => {
    const staffHeaders = { Authorization: `Bearer ${staff.token}` };
    await db.query(
      `INSERT INTO orders(organization_id,display_id,customer_payload,shipping_payload,
      items_payload,subtotal_amount,total_amount,shipping_method,payment_method,status,created_at)
      VALUES($1,'TEST-1','{"email":"status@example.test"}','{}','[]',0,0,'pickup','pickup','Na čekanju','2026-01-01T00:00:00.123456Z'),
            ($1,'TEST-2','{}','{}','[]',0,0,'pickup','pickup','Na čekanju','2026-01-01T00:00:00.123456Z')`,
      [organizationId]
    );
    const patch = (status: string) =>
      api
        .patch('/api/v1/admin/orders/TEST-1/status')
        .set(staffHeaders)
        .send({ status, expectedVersion: '1' });
    const results = await Promise.all([patch('Poslato'), patch('Otkazano')]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const rejected = results.find((result) => result.status === 409)!;
    expect(rejected.body.error).toMatchObject({
      code: 'ORDER_VERSION_CONFLICT',
      details: { currentStatus: results.find((result) => result.status === 200)!.body.data.status }
    });
    const id = results.find((result) => result.status === 200)!.body.data.docId;
    const history = await db.query('SELECT id FROM order_status_history WHERE order_id=$1', [id]);
    const emails = await db.query(
      'SELECT recipient FROM email_deliveries WHERE deduplication_key LIKE $1',
      [`order-status:${id}:%`]
    );
    expect(history.rowCount).toBe(1);
    expect(emails.rows).toEqual([{ recipient: 'status@example.test' }]);
    const first = await api
      .get('/api/v1/admin/orders/page')
      .set(staffHeaders)
      .query({ limit: 1 })
      .expect(200);
    const second = await api
      .get('/api/v1/admin/orders/page')
      .set(staffHeaders)
      .query({ limit: 1, cursor: first.body.data.nextCursor })
      .expect(200);
    const third = await api
      .get('/api/v1/admin/orders/page')
      .set(staffHeaders)
      .query({ limit: 1, cursor: second.body.data.nextCursor })
      .expect(200);
    expect(
      [second.body.data.items[0].displayId, third.body.data.items[0].displayId].sort()
    ).toEqual(['TEST-1', 'TEST-2']);
    expect(third.body.data.nextCursor).toBeNull();
    await api
      .get('/api/v1/admin/orders/page')
      .set(staffHeaders)
      .query({ status: 'Poslato', cursor: first.body.data.nextCursor })
      .expect(400);
    await api
      .get('/api/v1/admin/orders/page')
      .set('Authorization', `Bearer ${catalogStaff.token}`)
      .expect(403);
  });

  it('separates order realtime delivery from catalog invalidation', async () => {
    const connect = async (token: string) => {
      const socket = io(`${await app.getUrl()}/realtime`, {
        auth: { token },
        transports: ['websocket'],
        reconnection: false
      });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
      });
      return socket;
    };
    const [admin, catalog] = await Promise.all([connect(staff.token), connect(catalogStaff.token)]);
    const gateway = app.get(RealtimeGateway);
    const orderEvents: unknown[] = [];
    catalog.on('orders.updated', (value) => orderEvents.push(value));
    const adminOrder = new Promise((resolve) => admin.once('orders.updated', resolve));
    const catalogEvent = new Promise((resolve) => catalog.once('product.updated', resolve));
    // Wait for the authenticated gateway to join both rooms.
    await Promise.all(
      [admin, catalog].map(async (socket) => {
        for (let retry = 0; retry < 30; retry++) {
          if (gateway['server'].sockets.get(socket.id!)?.data.organizationId === organizationId)
            return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error('Realtime session did not authenticate');
      })
    );
    gateway.publish({
      organizationId,
      event: 'orders.updated',
      payload: { orderId: 'fixture', status: 'Poslato' }
    });
    gateway.publish({ organizationId, event: 'product.updated', payload: { productId } });
    await expect(adminOrder).resolves.toMatchObject({ data: { status: 'Poslato' } });
    await expect(catalogEvent).resolves.toMatchObject({ data: { productId } });
    expect(orderEvents).toEqual([]);
  });

  it('persists one offline acceptance, reconciles the latest EPC and protects replay by package', async () => {
    const packageId = randomUUID();
    await db.query(
      `INSERT INTO offline_inventory_packages(id,organization_id,location_id,baseline_server_revision,
      package,created_by,expires_at) VALUES($1,$2,$3,0,$4::jsonb,$5,now()+interval '1 hour')`,
      [
        packageId,
        organizationId,
        locationId,
        JSON.stringify({ authorizationLease: { deviceId: staff.deviceId } }),
        staff.userId
      ]
    );
    const countSessionId = randomUUID();
    const epc = '00000000AABBCCDD';
    const context = {
      organizationId,
      userId: staff.userId,
      locationId,
      requestId: randomUUID(),
      correlationId: randomUUID()
    };
    for (const state of ['old', 'latest']) {
      await new SyncRepository(db.pool).appendServerEvent(context, {
        aggregateType: 'rfid_tag',
        aggregateId: randomUUID(),
        operation: 'update',
        payload: { epc, state }
      });
    }
    const when = new Date().toISOString();
    const evidence = {
      packageId,
      countSessionId,
      idempotencyKey: `standalone-count:${countSessionId}`,
      baselineServerRevision: 0,
      observations: [
        { epc, classification: 'EXPECTED', rawReadCount: 1, firstSeenAt: when, lastSeenAt: when }
      ],
      summary: { status: 'PENDING_UPLOAD' }
    };
    const submit = (body = evidence) =>
      api
        .post('/api/v1/offline-inventory/counts/upload')
        .set('Authorization', `Bearer ${staff.token}`)
        .send(body);
    const [first, second] = await Promise.all([submit().expect(201), submit().expect(201)]);
    expect(first.body.data).toEqual(second.body.data);
    expect(first.body.data.concurrent).toMatchObject([{ currentState: { state: 'latest' } }]);
    expect(
      (
        await db.query('SELECT 1 FROM standalone_count_evidence WHERE count_session_id=$1', [
          countSessionId
        ])
      ).rowCount
    ).toBe(1);
    await submit({ ...evidence, observations: [] }).expect(409);
    await db.query(
      "UPDATE offline_inventory_packages SET expires_at=now()-interval '1 minute' WHERE id=$1",
      [packageId]
    );
    const replay = await submit({ ...evidence, summary: { status: 'NEEDS_REVIEW' } }).expect(201);
    expect(replay.body.data).toEqual(first.body.data);
    await submit({
      ...evidence,
      countSessionId: randomUUID(),
      idempotencyKey: randomUUID()
    }).expect(403);
    await db.query('UPDATE offline_inventory_packages SET revoked_at=now() WHERE id=$1', [
      packageId
    ]);
    await submit().expect(403);
  });

  it('verifies email over POST and exposes durable job status and queue counters', async () => {
    const repository = new StorefrontRepository(db.pool);
    const customer = await repository.createPasswordCustomer({
      organizationId,
      email: 'verification@example.test',
      displayName: 'Verification fixture',
      passwordHash: 'fixture'
    });
    const token = randomBytes(32).toString('hex');
    await repository.createCustomerEmailVerification({
      organizationId,
      customerId: customer.customerId,
      tokenHash: sha256Hex(token),
      expiresAt: new Date(Date.now() + 60_000)
    });
    const verified = await api
      .post('/api/v1/customer-auth/email/verify')
      .set('X-Request-Id', 'fixture-verify-id')
      .send({ token })
      .expect(201);
    expect(verified.headers['x-request-id']).toBe('fixture-verify-id');
    expect(verified.body).toMatchObject({
      data: { status: 'verified' },
      requestId: 'fixture-verify-id'
    });
    await api.get('/api/v1/customer-auth/email/verify').query({ token }).expect(200);

    const auth = { Authorization: `Bearer ${staff.token}` };
    const current = (
      await db.query<{ version: number }>('SELECT version FROM products WHERE id=$1', [productId])
    ).rows[0]!;
    const job = await api
      .post('/api/v1/admin/catalog/jobs')
      .set(auth)
      .send({
        requestId: randomUUID(),
        items: [
          {
            productId,
            expectedProductVersion: Number(current.version),
            product: { description: 'Fixture job description' }
          }
        ]
      })
      .expect(201);
    expect(job.headers.location).toBe(`/api/v1/admin/catalog/jobs/${job.body.data.id}`);
    await api.get(job.headers.location).set(auth).expect(200);
    const media = await api.get('/api/v1/admin/media-processing/summary').set(auth).expect(200);
    expect(media.body.data).toHaveProperty('requiresReview');
    const supplier = await api.get('/api/v1/supplier-links/timeline').set(auth).expect(200);
    expect(supplier.body.data).toMatchObject({ overdue: 0, oldestOverdueAt: null });
    const whatsapp = await api.get('/api/v1/admin/whatsapp').set(auth).expect(200);
    expect(whatsapp.body.data.queue).toEqual({ oldestPendingAt: null, failed: 0, unknown: 0 });
  });

  it('keeps the latest WhatsApp state after a repeated and out-of-order provider callback', async () => {
    const subscription = (
      await db.query<{ id: string }>(
        `INSERT INTO whatsapp_subscriptions
      (organization_id,phone,purpose,policy_version,source,token_hash,expires_at)
      VALUES($1,'+381640000001','newsletter','fixture','test',$2,now()+interval '1 day') RETURNING id`,
        [organizationId, randomUUID()]
      )
    ).rows[0]!;
    const providerId = randomUUID();
    await db.query(
      `INSERT INTO whatsapp_deliveries(subscription_id,dedupe_key,template_name,parameters,state,provider_id)
      VALUES($1,$2,'fixture','[]','accepted',$3)`,
      [subscription.id, randomUUID(), providerId]
    );
    for (const status of ['read', 'delivered', 'read']) {
      const json = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: 'test',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: webhookPhoneId },
                  statuses: [{ id: providerId, status }]
                }
              }
            ]
          }
        ]
      });
      const signature = 'sha256=' + createHmac('sha256', webhookSecret).update(json).digest('hex');
      await api
        .post('/api/v1/whatsapp/webhook')
        .type('application/json')
        .set('X-Hub-Signature-256', signature)
        .send(json)
        .expect(200);
    }
    expect(
      (
        await db.query(
          `SELECT d.state, s.state AS "providerState"
      FROM whatsapp_deliveries d JOIN whatsapp_delivery_statuses s USING(provider_id)
      WHERE d.provider_id=$1`,
          [providerId]
        )
      ).rows
    ).toEqual([{ state: 'read', providerState: 'read' }]);
  });
});
