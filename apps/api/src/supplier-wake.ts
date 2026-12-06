import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { databaseConnectionOptions } from '@daja/database';
import type { Logger } from '@daja/observability';
import type { Response } from 'express';

type Wake = (provider: string, released: boolean) => void;
const listeners = new Set<Wake>();
let connectionId = randomUUID();
const readVersions = new Map<string, number>();
// Versions describe this uninterrupted LISTEN session. A different process or a
// reconnect forces clients to reconcile their visible data once.
export function supplierPanelVersions(org: string) {
  if (!listening) return null;
  const stamp = (...keys: string[]) =>
    connectionId + ':' + keys.map((key) => readVersions.get(key) ?? 0).join('.');
  return {
    providers: stamp('queue', org + ':supplier', 'stats'),
    links: stamp('queue', org + ':supplier', org + ':catalog'),
    inbox: stamp(org + ':stock-changes', org + ':catalog'),
    statistics: stamp('stats') + ':' + Math.floor(Date.now() / 3_600_000),
    timeline:
      stamp('queue', org + ':supplier', org + ':catalog') + ':' + Math.floor(Date.now() / 60_000)
  };
}
export function adminMediaRevision(org: string) {
  return listening ? connectionId + ':' + (readVersions.get(org + ':media') ?? 0) : null;
}
export function adminCatalogRevision(org: string) {
  return listening ? connectionId + ':' + (readVersions.get(org + ':catalog') ?? 0) : null;
}
export function orderListVersion(org: string, includeSupplierQueue: boolean) {
  if (!listening) return null;
  return [
    connectionId,
    readVersions.get(org + ':orders') ?? 0,
    includeSupplierQueue ? (readVersions.get('queue') ?? 0) : 0
  ].join(':');
}
const markRead = (key: string) => readVersions.set(key, (readVersions.get(key) ?? 0) + 1);
const versions = new Map<string, number>();
let sequence = 0;
let listening = false;
export const hasSupplierListener = () => listening;
let waitingForCapacity = false;
let releases = 0;
export const capacityVersion = () => releases;
export function wakeStiliusOnCapacity(version: number) {
  if (version !== releases) notify('qandq');
  else waitingForCapacity = true;
}
// A Studio may renew its HTTP connection before the next deadline. Reuse the
// empty result only while the database notification stream is continuous.
type IdleSupplier = { version: number; until: number; state?: string; nextAt?: Date | null };
const idle = new Map<string, IdleSupplier>();
export function idleSupplier(provider: string, org: string) {
  const cached = idle.get(provider + org);
  return listening && cached?.version === wakeVersion(provider) && cached.until > Date.now()
    ? cached
    : undefined;
}
export function rememberIdleSupplier(
  provider: string,
  org: string,
  version: number,
  until: number,
  status?: { state: string; next_at: Date | null }
) {
  if (listening && version === wakeVersion(provider))
    idle.set(provider + org, {
      version,
      until,
      ...(status && { state: status.state, nextAt: status.next_at })
    });
}
export const wakeVersion = (provider: string) =>
  Math.max(versions.get(provider) ?? 0, versions.get('*') ?? 0);
export function onSupplierWake(listener: Wake) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function notify(provider: string, released = false) {
  versions.set(provider, ++sequence);
  for (const listener of listeners) listener(provider, released);
}

export function waitForSupplier(provider: string, version: number, ms: number, response: Response) {
  response.setHeader('X-Daja-Supplier-Waited', '1');
  if (wakeVersion(provider) !== version || response.destroyed) return;
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      stop();
      response.off('close', finish);
      resolve();
    };
    const stop = onSupplierWake((code) => {
      if (code === provider || code === '*') finish();
    });
    const timeout = setTimeout(finish, Math.min(30_000, Math.max(250, ms)));
    response.once('close', finish);
  });
}

export function listenSupplierChanges(
  url: string,
  logger: Logger,
  onRevision: (
    org: string,
    event:
      | 'supplier.state.updated'
      | 'supplier.queue.updated'
      | 'admin.catalog.updated'
      | 'orders.details.updated'
      | 'orders.list.updated'
      | 'admin.lookup.updated'
      | 'admin.media.updated',
    collection?: string
  ) => void,
  onCatalogBulkWake: () => void
) {
  let stopped = false;
  let client: pg.Client | undefined;
  let retry: NodeJS.Timeout | undefined;
  const connect = async () => {
    const connection = new pg.Client({
      ...databaseConnectionOptions(url),
      application_name: 'daja-supplier-listener',
      keepAlive: true,
      connectionTimeoutMillis: 5000
    });
    client = connection;
    const disconnected = (error?: unknown) => {
      if (stopped || client !== connection) return;
      client = undefined;
      listening = false;
      idle.clear();
      notify('*');
      if (error) logger.warn({ err: error }, 'Supplier notifications disconnected');
      void connection.end().catch(() => {});
      retry = setTimeout(() => void connect(), 5000);
    };
    connection.on('error', disconnected);
    connection.on('end', disconnected);
    connection.on('notification', ({ channel, payload }) => {
      if (channel === 'daja_catalog_bulk_wake') return onCatalogBulkWake();
      if (!payload) return;
      if (channel === 'daja_admin_media') {
        markRead(payload + ':media');
        onRevision(payload, 'admin.media.updated');
      }
      if (channel === 'daja_supplier_revision') {
        markRead(payload + ':supplier');
        onRevision(payload, 'supplier.state.updated');
      }
      if (channel === 'daja_supplier_stock_inbox') {
        markRead(payload + ':stock-changes');
        onRevision(payload, 'supplier.state.updated');
      }
      if (channel === 'daja_supplier_stats') {
        markRead('stats');
        onRevision('*', 'supplier.queue.updated');
      }
      if (channel === 'daja_lookup_changed') {
        const [org, collection] = payload.split(':');
        if (org && collection) {
          markRead(org + ':catalog');
          onRevision(org, 'admin.lookup.updated', collection);
        }
      }
      if (channel === 'daja_admin_orders' || channel === 'daja_order_details')
        markRead(payload + ':orders');
      if (channel === 'daja_admin_catalog') markRead(payload + ':catalog');
      if (channel === 'daja_admin_orders') onRevision(payload, 'orders.list.updated');
      if (channel === 'daja_order_details') onRevision(payload, 'orders.details.updated');
      if (channel === 'daja_admin_catalog') onRevision(payload, 'admin.catalog.updated');
      if (channel === 'daja_supplier_wake') {
        markRead('queue');
        onRevision('*', 'supplier.queue.updated');
        if (payload.startsWith('leased:')) {
          // The dispatcher already knows about its own leases. Local workers may go offline.
          if (/^leased:(linkel|qandq):\d+$/.test(payload)) {
            for (const listener of listeners) listener(payload, false);
          }
          return;
        }
        const released = payload.startsWith('released:');
        if (released) releases++;
        if (released && waitingForCapacity) {
          waitingForCapacity = false;
          notify('qandq');
        }
        notify(released ? payload.slice(9) : payload, released);
      }
    });
    try {
      await connection.connect();
      await connection.query(
        'LISTEN daja_supplier_wake; LISTEN daja_supplier_revision; LISTEN daja_supplier_stock_inbox; LISTEN daja_admin_catalog; LISTEN daja_admin_orders; LISTEN daja_order_details; LISTEN daja_lookup_changed; LISTEN daja_supplier_stats; LISTEN daja_admin_media; LISTEN daja_catalog_bulk_wake'
      );
      if (!stopped && client === connection) {
        connectionId = randomUUID();
        readVersions.clear();
        listening = true;
        onCatalogBulkWake();
        notify('*');
        onRevision('*', 'supplier.state.updated');
        onRevision('*', 'admin.catalog.updated');
        onRevision('*', 'orders.list.updated');
        onRevision('*', 'admin.lookup.updated');
        onRevision('*', 'admin.media.updated');
      }
    } catch (error) {
      disconnected(error);
    }
  };
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    void client?.end().catch(() => {});
    notify('*');
  };
}
