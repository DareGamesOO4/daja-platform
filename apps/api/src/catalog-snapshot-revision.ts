import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { catalogGeneration } from './catalog-generation.js';

export async function catalogSnapshotRevision(pool: Pool, org: string, currentRead = false) {
  const generation = currentRead ? catalogGeneration.getStore() : undefined;
  if (currentRead && !generation) return undefined;
  try {
    const { rows } = await pool.query<{
      active: string;
      settings: string;
      plan_settings: Record<string, string>;
      revision: string;
    }>(
      `SELECT s.active,s.settings,s.plan_settings,coalesce(r.revision,0)::text AS revision
       FROM public_catalog_store s LEFT JOIN public_catalog_snapshot_revisions r
       ON r.organization_id=s.organization_id
       WHERE s.organization_id=$1 AND s.active IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public_catalog_work w WHERE w.organization_id=s.organization_id
         AND w.generation=s.active AND w.due_at<=now())`,
      [org]
    );
    const state = rows[0];
    if (
      !state ||
      (generation &&
        (generation.id !== state.active ||
          generation.settings !== state.settings ||
          JSON.stringify(generation.planSettings) !== JSON.stringify(state.plan_settings)))
    )
      return undefined;
    return createHash('sha256').update(JSON.stringify(state)).digest('base64url');
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return undefined;
    throw error;
  }
}

// Publish a token only when every read contributing to this result was bracketed
// by the same committed projection and there was no overdue price or product work.
export async function versionedCatalogRead<T>(pool: Pool, org: string, read: () => Promise<T>) {
  const before = await catalogSnapshotRevision(pool, org, true);
  const value = await read();
  if (before && before === (await catalogSnapshotRevision(pool, org, true)))
    return { ...value, catalogRevision: before };
  return value;
}
