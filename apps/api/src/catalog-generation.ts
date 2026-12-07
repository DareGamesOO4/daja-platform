import { AsyncLocalStorage } from 'node:async_hooks';
import type { RedisConnection } from '@daja/database';
export interface CatalogGeneration {
  org: string;
  id: string;
  settings: string;
  planSettings: Record<string, string>;
  redis: RedisConnection;
  // Live requests keep this cache scope alive while a new generation takes over.
  listCacheScope?: { readonly id: string } | undefined;
}
export const catalogGeneration = new AsyncLocalStorage<CatalogGeneration>();
