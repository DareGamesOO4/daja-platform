import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type pg from 'pg';

const round = (n: number) => Math.round(n * 10) / 10;
export const catalogRequestTiming = new AsyncLocalStorage<CatalogRequestTiming | undefined>();

type Metric = { count: number; ms: number; maxMs: number; active: number; since: number };
type QuerySample = { fingerprint: string; relation: string; ms: number };
export class CatalogRequestTiming {
  private readonly metrics = new Map<string, Metric>();
  private readonly slowestQueries: QuerySample[] = [];
  private readonly started = performance.now();
  private readonly loop = performance.eventLoopUtilization();
  private readonly checkpointsMs: Record<string, number> = {};
  poolWaiters = 0;
  newConnections = 0;
  mark(name: string) {
    this.checkpointsMs[name] = round(performance.now() - this.started);
  }
  begin(name: string) {
    const start = performance.now();
    const metric = this.metrics.get(name) ?? { count: 0, ms: 0, maxMs: 0, active: 0, since: start };
    this.metrics.set(name, metric);
    if (!metric.active++) metric.since = start;
    metric.count++;
    return () => {
      const now = performance.now();
      const elapsed = now - start;
      if (!--metric.active) metric.ms += now - metric.since;
      metric.maxMs = Math.max(metric.maxMs, elapsed);
      return elapsed;
    };
  }
  querySample(sql: unknown, ms: number) {
    if (
      typeof sql !== 'string' ||
      (this.slowestQueries.length === 5 && ms <= this.slowestQueries[4]!.ms)
    )
      return;
    const fingerprint = createHash('sha256').update(sql).digest('hex').slice(0, 12);
    const relation =
      /\b(?:from|join|update|into)\s+(public_catalog_[a-z_]+|catalog_[a-z_]+|products|product_variants|sessions)\b/i.exec(
        sql
      )?.[1] ?? 'other';
    this.slowestQueries.push({ fingerprint, relation, ms: round(ms) });
    this.slowestQueries.sort((a, b) => b.ms - a.ms);
    this.slowestQueries.length = Math.min(5, this.slowestQueries.length);
  }
  private time(metric: Metric) {
    return round(metric.ms + (metric.active ? performance.now() - metric.since : 0));
  }
  header() {
    return [
      `cat_api;dur=${round(performance.now() - this.started)}`,
      ...Array.from(this.metrics, ([name, m]) => `cat_${name};dur=${this.time(m)}`)
    ].join(', ');
  }
  report() {
    return {
      checkpointsMs: this.checkpointsMs,
      phases: Object.fromEntries(
        Array.from(this.metrics, ([name, m]) => [
          name,
          { ms: this.time(m), count: m.count, maxMs: round(m.maxMs) }
        ])
      ),
      slowestQueries: this.slowestQueries,
      maxPoolWaitersAtAcquire: this.poolWaiters,
      newConnections: this.newConnections,
      processUptimeSec: Math.floor(process.uptime()),
      processLoopActiveMs: round(performance.eventLoopUtilization(this.loop).active)
    };
  }
}

export function measureCatalogWait<T>(name: string, work: () => Promise<T>): Promise<T> {
  const end = catalogRequestTiming.getStore()?.begin(name);
  if (!end) return work();
  try {
    return work().finally(end);
  } catch (error) {
    end();
    throw error;
  }
}

// Preserve pg's callback, promise and query-object APIs. A queued pool acquisition
// may be dispatched by an unrelated request releasing its client.
export function observeCatalogPool(pool: pg.Pool) {
  const fresh = new WeakSet<pg.ClientBase>();
  pool.on('connect', (client) => {
    fresh.add(client);
    client.query = new Proxy(client.query.bind(client), {
      apply(target, receiver, args) {
        const trace = catalogRequestTiming.getStore();
        const query: unknown = args[0];
        if (!trace || (query && typeof query === 'object' && 'submit' in query))
          return Reflect.apply(target, receiver, args) as unknown;
        const end = trace.begin('sql');
        return observe(target, receiver, args, () => {
          trace.querySample(
            query && typeof query === 'object' && 'text' in query ? query.text : query,
            end()
          );
        });
      }
    });
  });
  pool.connect = new Proxy(pool.connect.bind(pool), {
    apply(target, receiver, args) {
      const trace = catalogRequestTiming.getStore();
      const end = trace?.begin('pool');
      if (trace) trace.poolWaiters = Math.max(trace.poolWaiters, pool.waitingCount);
      return observe(
        target,
        receiver,
        args,
        (client) => {
          end?.();
          if (client && fresh.delete(client as pg.ClientBase) && trace) trace.newConnections++;
        },
        true
      );
    }
  });
}

function observe(
  target: (...args: never[]) => unknown,
  receiver: unknown,
  args: unknown[],
  finish: (value?: unknown) => void,
  bind = false
) {
  const callback = args.at(-1);
  const scope = catalogRequestTiming.getStore();
  let done = false;
  const end = (value?: unknown) => {
    if (!done) {
      done = true;
      finish(value);
    }
  };
  if (typeof callback === 'function') {
    args[args.length - 1] = function (this: unknown, ...values: unknown[]) {
      end(values[1]);
      const invoke = (): unknown => Reflect.apply(callback, this, values) as unknown;
      return bind ? catalogRequestTiming.run(scope, invoke) : invoke();
    };
  }
  try {
    const result: unknown = Reflect.apply(target, receiver, args);
    if (typeof callback === 'function') return result;
    if (result instanceof Promise) {
      return result.then(
        (value: unknown) => {
          end(value);
          return value;
        },
        (error: unknown) => {
          end();
          throw error;
        }
      );
    }
    end();
    return result;
  } catch (error) {
    end();
    throw error;
  }
}
