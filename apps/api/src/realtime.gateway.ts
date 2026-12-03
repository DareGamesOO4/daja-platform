import { catalogSnapshotRevision } from './catalog-snapshot-revision.js';
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
import { Inject } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer
} from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequestId } from '@daja/shared';
import { createLogger } from '@daja/observability';
import type { AppConfig } from '@daja/config';
import type { Database } from '@daja/database';
import { AuthService } from './auth.service.js';
import { CustomerAuthService } from './customer-auth.service.js';
import { adminCatalogRevision, adminMediaRevision } from './supplier-wake.js';
import { CONFIG, DATABASE } from './tokens.js';
import { allowedRealtimeOrigin } from './runtime/cors-policy.js';
import { invalidateCatalogSearch } from './catalog-search.js';
import { catalogListingListeners, invalidatePublicCatalogCache } from './public-catalog-cache.js';
import { invalidateCatalogPages } from './catalog-page.js';
import { invalidateSpecificationEditorCache } from './specification-editor.js';
import { AdmissionBudget } from './runtime/abuse-protection.js';
import { allowEdgeUpgrade, browserRequest } from './runtime/edge-ingress.js';
import { BROWSER_COOKIES, browserStaffToken, cookieValue } from './runtime/browser-session.js';

const transportBudget = new AdmissionBudget(1);

type RealtimeEvent =
  | 'admin.media.updated'
  | 'admin.lookup.updated'
  | 'admin.catalog.updated'
  | 'supplier.queue.updated'
  | 'supplier.state.updated'
  | 'catalog.listings.updated'
  | 'catalog.variant-groups.updated'
  | 'product.updated'
  | 'catalog.taxonomy.updated'
  | 'price.changed'
  | 'media.ready'
  | 'inventory.changed'
  | 'rfid.tag.assigned'
  | 'rfid.tag.status_changed'
  | 'reader.status'
  | 'sync.changed'
  | 'sync.conflict'
  | 'orders.list.updated'
  | 'orders.details.updated'
  | 'orders.created'
  | 'orders.updated'
  | 'customer.email_verified';

const allowedEvents: RealtimeEvent[] = [
  'admin.media.updated',
  'admin.lookup.updated',
  'admin.catalog.updated',
  'supplier.queue.updated',
  'supplier.state.updated',
  'catalog.listings.updated',
  'catalog.variant-groups.updated',
  'product.updated',
  'catalog.taxonomy.updated',
  'price.changed',
  'media.ready',
  'inventory.changed',
  'rfid.tag.assigned',
  'rfid.tag.status_changed',
  'reader.status',
  'sync.changed',
  'sync.conflict',
  'orders.list.updated',
  'orders.details.updated',
  'orders.created',
  'orders.updated',
  'customer.email_verified'
];

@WebSocketGateway({
  namespace: '/realtime',
  maxHttpBufferSize: 16 * 1024,
  connectTimeout: 10_000,
  cors: {
    origin: (origin, callback) => callback(null, allowedRealtimeOrigin(origin)),
    credentials: true
  },
  // CORS alone does not reject raw WebSocket handshakes.
  allowRequest: (request, callback) =>
    callback(
      null,
      allowEdgeUpgrade(request) &&
        allowedRealtimeOrigin(request.headers.origin) &&
        transportBudget.take('global', 600, 60_000)
    )
})
export class RealtimeGateway {
  private readonly authTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly connections = new Set<string>();
  private readonly connectionBudget = new AdmissionBudget();
  private pendingAuthentication = 0;
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(CustomerAuthService) private readonly customerAuth: CustomerAuthService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database
  ) {}

  @WebSocketServer()
  private readonly server!: Namespace;

  afterInit(namespace: Namespace): void {
    const logger = createLogger(this.config, 'realtime');
    const engine = namespace.server.engine;
    // Engine.IO handles polling outside Express, including requests with an
    // existing sid. Check the gateway proof on every transport request.
    engine.use(
      (request: IncomingMessage, _response: ServerResponse, next: (error?: Error) => void) => {
        next(allowEdgeUpgrade(request) ? undefined : new Error('Protected endpoint required'));
      }
    );
    // Log protocol diagnostics without request headers, query tokens or auth.
    engine.on(
      'connection_error',
      (error: {
        code: number;
        message: string;
        req: { method?: string; _query?: Record<string, string> };
      }) => {
        logger.warn(
          {
            code: error.code,
            message: error.message,
            method: error.req.method,
            transport: error.req._query?.transport,
            instancePid: process.pid
          },
          'Realtime transport rejected'
        );
      }
    );
    engine.on(
      'connection',
      (connection: {
        close(): void;
        on(event: 'close', listener: (reason: string) => void): void;
        transport: { name: string };
      }) => {
        // Also cover transports that never authenticate into a namespace.
        if (engine.clientsCount > 320) {
          connection.close();
          return;
        }
        connection.on('close', (reason: string) => {
          if (reason === 'ping timeout' || reason === 'transport error') {
            logger.warn(
              { reason, transport: connection.transport.name, instancePid: process.pid },
              'Realtime transport interrupted'
            );
          }
        });
      }
    );
  }

  async handleConnection(socket: Socket): Promise<void> {
    // Engine.IO is outside the HTTP guard. Bound total sockets and expensive
    // authentication, including visitors allowed into the public catalog room.
    if (
      this.connections.size >= 256 ||
      this.pendingAuthentication >= 16 ||
      !this.connectionBudget.take('global', 600, 60_000)
    ) {
      deny(socket);
      return;
    }
    this.connections.add(socket.id);
    socket.once('disconnect', () => this.connections.delete(socket.id));
    const packets = new AdmissionBudget(1);
    socket.use((_packet, next) => {
      if (packets.take('socket', 60, 60_000)) next();
      else {
        socket.disconnect(true);
        next(new Error('Rate limit exceeded'));
      }
    });
    this.pendingAuthentication++;
    try {
      await this.authenticateConnection(socket);
    } finally {
      this.pendingAuthentication--;
    }
  }

  private async authenticateConnection(socket: Socket): Promise<void> {
    // Public subscriptions stay in the storefront room even if the browser also has a session.
    if (socket.handshake.auth.publicCatalog === true) {
      const org = this.config.PUBLIC_ORGANIZATION_ID;
      if (!org) return deny(socket);
      socket.data.publicCatalog = true;
      await socket.join(publicCatalogRoom(org));
      const revision = await catalogSnapshotRevision(this.database.pool, org).catch(
        () => undefined
      );
      socket.emit('catalog.ready', { live: catalogListingListeners.has(org), revision });
      return;
    }
    const token = browserRequest(socket.request)
      ? socket.handshake.auth.sessionKind === 'staff'
        ? browserStaffToken(socket.request.headers.cookie, this.config)
        : cookieValue(socket.request.headers.cookie, BROWSER_COOKIES.customer)
      : bearerToken(socket);
    if (token) {
      try {
        const ctx = await this.authService.authenticateAccessToken(token, {
          locationId:
            stringValue(socket.handshake.auth.locationId) ??
            stringValue(socket.handshake.query.locationId)
        });
        const catalogContributor = !ctx.isOwner && ctx.roles.includes('Unosilac kataloga');
        const canReadOrders = ctx.permissions.includes('orders.read');
        if (!ctx.permissions.includes('realtime.read') && !catalogContributor && !canReadOrders) {
          deny(socket);
          return;
        }
        socket.data.organizationId = ctx.organizationId;
        socket.data.userId = ctx.userId;
        socket.data.permissions = ctx.permissions;
        socket.data.locationId = ctx.locationId;
        socket.data.deviceId = ctx.deviceId;
        socket.data.canReadOrganization =
          !catalogContributor && ctx.permissions.includes('realtime.read');
        this.monitorSession(socket, token, async () => {
          const current = await this.authService.authenticateAccessToken(token, {
            ...(ctx.locationId ? { locationId: ctx.locationId } : {})
          });
          return (
            current.policyVersion === ctx.policyVersion &&
            current.permissions.includes('orders.read') === canReadOrders
          );
        });
        // Catalog contributors need taxonomy invalidations, but must not
        // receive the organization-wide order and inventory events.
        if (
          ctx.isOwner ||
          ctx.permissions.includes('catalog.read') ||
          ctx.permissions.includes('catalog.workforce.manage')
        )
          await socket.join('staff-catalog:' + ctx.organizationId);
        if (socket.data.canReadOrganization) void socket.join(orgRoom(ctx.organizationId));
        else if (catalogContributor && ctx.permissions.includes('catalog.read')) {
          void socket.join(taxonomyRoom(ctx.organizationId));
        }
        if (ctx.locationId && socket.data.canReadOrganization) {
          void socket.join(locationRoom(ctx.organizationId, ctx.locationId));
        }
        if (canReadOrders) await socket.join(orderRoom(ctx.organizationId));
        const canReadMedia = ctx.isOwner || ctx.permissions.includes('catalog.read');
        if (canReadMedia) await socket.join('admin-media:' + ctx.organizationId);
        socket.emit(
          'staff.ready',
          canReadMedia
            ? {
                mediaRevision: adminMediaRevision(ctx.organizationId),
                catalogRevision: adminCatalogRevision(ctx.organizationId)
              }
            : {}
        );
        return;
      } catch {
        try {
          const customer = await this.customerAuth.authenticateAccessToken(token);
          socket.data.organizationId = customer.organizationId;
          socket.data.customerId = customer.customerId;
          socket.data.customer = true;
          this.monitorSession(socket, token, async () => {
            await this.customerAuth.authenticateAccessToken(token);
            return true;
          });
          void socket.join(customerRoom(customer.organizationId, customer.customerId));
          return;
        } catch {
          deny(socket);
          return;
        }
      }
    }

    if (
      !['development', 'test'].includes(this.config.NODE_ENV) ||
      process.env.TRUSTED_IDENTITY_HEADERS !== 'true'
    ) {
      deny(socket);
      return;
    }

    const organizationId =
      stringValue(socket.handshake.auth.organizationId) ??
      stringValue(socket.handshake.query.organizationId);
    const userId =
      stringValue(socket.handshake.auth.userId) ?? stringValue(socket.handshake.query.userId);
    const permissions = splitCsv(
      stringValue(socket.handshake.auth.permissions) ??
        stringValue(socket.handshake.query.permissions)
    );
    const locationId =
      stringValue(socket.handshake.auth.locationId) ??
      stringValue(socket.handshake.query.locationId);
    if (!organizationId || !userId || !permissions.includes('realtime.read')) {
      deny(socket);
      return;
    }
    socket.data.organizationId = organizationId;
    socket.data.userId = userId;
    socket.data.permissions = permissions;
    socket.data.locationId = locationId;
    socket.data.deviceId =
      stringValue(socket.handshake.auth.deviceId) ?? stringValue(socket.handshake.query.deviceId);
    socket.data.canReadOrganization = true;
    void socket.join(orgRoom(organizationId));
    if (permissions.includes('orders.read')) void socket.join(orderRoom(organizationId));
    if (locationId) {
      void socket.join(locationRoom(organizationId, locationId));
    }
  }

  handleDisconnect(socket: Socket): void {
    this.connections.delete(socket.id);
    const timer = this.authTimers.get(socket.id);
    if (timer) clearInterval(timer);
    this.authTimers.delete(socket.id);
  }

  private monitorSession(socket: Socket, token: string, validate: () => Promise<boolean>): void {
    // Token signature has already been verified by the auth service. Enforce
    // its lifetime on a persistent connection and check revocation each minute.
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as {
      exp: number;
    };
    // A transport close lets clients reconnect with renewed credentials.
    // Explicit auth rejection below still permanently disconnects the socket.
    const expiry = setTimeout(
      () => socket.conn.close(),
      Math.max(0, payload.exp * 1000 - Date.now())
    );
    expiry.unref();
    socket.once('disconnect', () => clearTimeout(expiry));
    let pending = false;
    const timer = setInterval(() => {
      if (pending) return;
      pending = true;
      void validate()
        .then((valid) => {
          if (!valid) socket.disconnect(true);
        })
        .catch(() => socket.disconnect(true))
        .finally(() => {
          pending = false;
        });
    }, 60_000);
    timer.unref();
    this.authTimers.set(socket.id, timer);
    if (!socket.connected) this.handleDisconnect(socket);
  }

  @SubscribeMessage('subscribe')
  subscribe(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: { locationId?: string | undefined } | undefined
  ) {
    if (!socket.data.organizationId) {
      socket.disconnect(true);
      return { ok: false };
    }
    if (
      socket.data.canReadOrganization &&
      body?.locationId &&
      body.locationId === socket.data.locationId
    ) {
      void socket.join(locationRoom(socket.data.organizationId, body.locationId));
    }
    return { ok: true };
  }

  publish(input: {
    organizationId: string;
    locationId?: string | null | undefined;
    event: RealtimeEvent;
    payload: Record<string, unknown>;
  }): void {
    if (!allowedEvents.includes(input.event)) {
      return;
    }
    if (
      input.event === 'catalog.taxonomy.updated' &&
      Array.isArray(input.payload.collections) &&
      input.payload.collections.some((collection) =>
        ['spec_keys', 'brands', 'departments'].includes(collection)
      )
    ) {
      invalidateSpecificationEditorCache(input.organizationId);
    }
    const listingsViaDatabase =
      catalogListingListeners.has(input.organizationId) &&
      (['product.updated', 'media.ready', 'inventory.changed', 'price.changed'].includes(
        input.event
      ) ||
        (input.event === 'catalog.variant-groups.updated' && !('revision' in input.payload)));
    if (
      [
        'product.updated',
        'catalog.taxonomy.updated',
        'catalog.variant-groups.updated',
        'price.changed',
        'media.ready',
        'inventory.changed'
      ].includes(input.event)
    ) {
      invalidateCatalogSearch(input.organizationId);
      if (listingsViaDatabase)
        invalidatePublicCatalogCache(
          input.organizationId,
          'preserve',
          stringValue(input.payload.slug)
        );
      else invalidateCatalogPages(input.organizationId);
    }
    const envelope = {
      event: input.event,
      data: sanitizePayload(
        input.event,
        listingsViaDatabase ? { ...input.payload, listingsViaDatabase: true } : input.payload
      ),
      serverTime: new Date().toISOString()
    };
    if (input.event === 'admin.media.updated') {
      envelope.data = { mediaRevision: adminMediaRevision(input.organizationId) };
      this.server.to('admin-media:' + input.organizationId).emit(input.event, envelope);
      return;
    }
    if (
      [
        'supplier.state.updated',
        'admin.catalog.updated',
        'admin.lookup.updated',
        'supplier.queue.updated'
      ].includes(input.event)
    ) {
      if (input.event === 'admin.catalog.updated') {
        envelope.data = {
          ...envelope.data,
          catalogRevision: adminCatalogRevision(input.organizationId)
        };
      }
      this.server.to('staff-catalog:' + input.organizationId).emit(input.event, envelope);
      return;
    }
    if (
      [
        'orders.created',
        'orders.updated',
        'orders.list.updated',
        'orders.details.updated'
      ].includes(input.event)
    ) {
      this.server.to(orderRoom(input.organizationId)).emit(input.event, envelope);
      return;
    }
    const target = input.locationId
      ? this.server.to(locationRoom(input.organizationId, input.locationId))
      : this.server.to(orgRoom(input.organizationId));
    if (input.event === 'catalog.taxonomy.updated' && !input.locationId) {
      target.to(taxonomyRoom(input.organizationId)).emit(input.event, envelope);
    } else {
      target.emit(input.event, envelope);
    }
    if (
      !input.payload.staffOnly &&
      ['product.updated', 'catalog.variant-groups.updated', 'catalog.listings.updated'].includes(
        input.event
      ) &&
      !input.locationId
    ) {
      this.server.to(publicCatalogRoom(input.organizationId)).emit(input.event, envelope);
    }
  }

  /** A scan room is a random, per-browser-session capability. It prevents
   * unrelated admin tabs from receiving another tab's reader result. */
  @SubscribeMessage('reader.scan.subscribe')
  async subscribeScan(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: { sessionId?: string } | undefined
  ) {
    if (!socket.data.organizationId || !body?.sessionId || !/^[0-9a-f-]{36}$/i.test(body.sessionId))
      return { ok: false };
    const allowed = await this.database.query(
      `SELECT 1 FROM rfid_reader_scan_sessions WHERE id=$1 AND organization_id=$2 AND requester_user_id=$3`,
      [body.sessionId, socket.data.organizationId, socket.data.userId]
    );
    if (!allowed.rows[0]) return { ok: false };
    await socket.join(scanRoom(socket.data.organizationId, body.sessionId));
    return { ok: true };
  }

  @SubscribeMessage('reader.find.subscribe')
  async subscribeFind(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: { sessionId?: string } | undefined
  ) {
    if (!socket.data.organizationId || !body?.sessionId || !/^[0-9a-f-]{36}$/i.test(body.sessionId))
      return { ok: false };
    const allowed = await this.database.query(
      `SELECT 1 FROM rfid_reader_find_sessions WHERE id=$1 AND organization_id=$2 AND requester_user_id=$3`,
      [body.sessionId, socket.data.organizationId, socket.data.userId]
    );
    if (!allowed.rows[0]) return { ok: false };
    await socket.join(scanRoom(socket.data.organizationId, body.sessionId));
    return { ok: true };
  }

  @SubscribeMessage('reader.station.subscribe')
  async subscribeStation(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: { stationId?: string } | undefined
  ) {
    if (!socket.data.organizationId || !body?.stationId || !/^[0-9a-f-]{36}$/i.test(body.stationId))
      return { ok: false };
    const allowed = await this.database.query(
      `SELECT 1 FROM rfid_reader_stations WHERE id=$1 AND organization_id=$2 AND device_id=$3`,
      [body.stationId, socket.data.organizationId, socket.data.deviceId]
    );
    if (!allowed.rows[0]) return { ok: false };
    void socket.join(stationRoom(socket.data.organizationId, body.stationId));
    return { ok: true };
  }

  publishCustomerEmailVerified(input: { organizationId: string; customerId: string }): void {
    this.server
      .to(customerRoom(input.organizationId, input.customerId))
      .emit('customer.email_verified', {
        event: 'customer.email_verified',
        data: { emailVerified: true },
        serverTime: new Date().toISOString()
      });
  }

  publishToStation(
    organizationId: string,
    stationId: string,
    event: string,
    data: Record<string, unknown>
  ): void {
    this.server
      .to(stationRoom(organizationId, stationId))
      .emit(event, { event, data, serverTime: new Date().toISOString() });
  }

  publishToSession(
    organizationId: string,
    sessionId: string,
    event: string,
    data: Record<string, unknown>
  ): void {
    this.server
      .to(scanRoom(organizationId, sessionId))
      .emit(event, { event, data, serverTime: new Date().toISOString() });
  }
}

function sanitizePayload(event: RealtimeEvent, payload: Record<string, unknown>) {
  if (event.startsWith('rfid.')) {
    const safe = { ...payload };
    delete safe.tid;
    delete safe.locationHistory;
    delete safe.audit;
    return safe;
  }
  return payload;
}

function orgRoom(organizationId: string): string {
  return `org:${organizationId}`;
}

function orderRoom(organizationId: string): string {
  return `org:${organizationId}:orders`;
}

function taxonomyRoom(organizationId: string): string {
  return `org:${organizationId}:catalog-taxonomy`;
}

function locationRoom(organizationId: string, locationId: string): string {
  return `org:${organizationId}:location:${locationId}`;
}

function publicCatalogRoom(organizationId: string): string {
  return `public-catalog:${organizationId}`;
}

function customerRoom(organizationId: string, customerId: string): string {
  return `customer:${organizationId}:${customerId}`;
}
function stationRoom(organizationId: string, stationId: string): string {
  return `reader-station:${organizationId}:${stationId}`;
}
function scanRoom(organizationId: string, sessionId: string): string {
  return `reader-scan:${organizationId}:${sessionId}`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function bearerToken(socket: Socket): string | undefined {
  const authorization =
    stringValue(socket.handshake.auth.token) ??
    stringValue(socket.handshake.query.token) ??
    stringValue(socket.handshake.headers.authorization);
  if (!authorization) {
    return undefined;
  }
  return authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length).trim()
    : authorization;
}

function deny(socket: Socket): void {
  socket.emit('error', {
    code: 'REALTIME_AUTH_REQUIRED',
    message: 'Realtime authentication requires a valid token with realtime.read permission',
    requestId: createRequestId()
  });
  socket.disconnect(true);
}

function splitCsv(value: string | undefined): string[] {
  return value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}
