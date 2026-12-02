import { AsyncLocalStorage } from 'node:async_hooks';
import type { RedisConnection } from '@daja/database';
export interface CatalogGeneration {
  org: string;
  id: string;
  settings: string;
  planSettings: Record<string, string>;
  redis: RedisConnection;
}
export const catalogGeneration = new AsyncLocalStorage<CatalogGeneration>();
