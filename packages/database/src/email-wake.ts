import { EventEmitter } from 'node:events';
import pg from 'pg';
import type { Logger } from '@daja/observability';
import { databaseConnectionOptions } from './pool.js';

// The API also runs a sender. A committed login code can wake it even during a LISTEN outage.
export const localEmailQueue = new EventEmitter<{ ready: [] }>();

export function listenForEmail(
  url: string,
  logger: Logger,
  wake: () => void,
  onConnectionChange: (ready: boolean) => void
) {
  let stopped = false;
  let session: pg.Client | undefined;
  let retry: NodeJS.Timeout | undefined;
  const connect = async () => {
    const client = new pg.Client({
      ...databaseConnectionOptions(url),
      application_name: 'daja-email-listener',
      keepAlive: true,
      connectionTimeoutMillis: 5000
    });
    session = client;
    const disconnected = (error?: unknown) => {
      if (stopped || session !== client) return;
      session = undefined;
      onConnectionChange(false);
      if (error) logger.warn({ err: error }, 'Email queue notifications unavailable');
      void client.end().catch(() => {});
      retry = setTimeout(() => void connect(), 5000).unref();
    };
    client.on('error', disconnected);
    client.on('end', disconnected);
    client.on('notification', ({ channel }) => {
      if (!stopped && channel === 'daja_email_ready') wake();
    });
    try {
      await client.connect();
      await client.query('LISTEN daja_email_ready');
      // LISTEN succeeds even before the trigger migration has been applied.
      const trigger = await client.query(`SELECT 1 FROM pg_trigger
        WHERE tgrelid='public.email_deliveries'::regclass AND tgname='email_queue_wakeup'
          AND tgenabled IN ('O','A')`);
      if (stopped || session !== client) return;
      if (!trigger.rowCount) return disconnected();
      onConnectionChange(true);
    } catch (error) {
      disconnected(error);
    }
  };
  localEmailQueue.on('ready', wake);
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    localEmailQueue.off('ready', wake);
    return session?.end().catch(() => {});
  };
}
