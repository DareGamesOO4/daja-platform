import { measureCatalogWait } from '@daja/database';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { catalogGeneration } from './catalog-generation.js';
import { publicCatalogPage, readPreparedCatalogPage } from './catalog-page.js';
import { catalogEntry } from './public-catalog-cache.js';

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
export async function versionedCatalogRead<T extends object>(
  pool: Pool,
  org: string,
  read: () => Promise<T>
) {
  const before = await catalogSnapshotRevision(pool, org, true);
  return readAtRevision(pool, org, before, read);
}

async function readAtRevision<T extends object>(
  pool: Pool,
  org: string,
  before: string | undefined,
  read: () => Promise<T>
): Promise<T & { catalogRevision?: string }> {
  const value = await read();
  if (before && before === (await catalogSnapshotRevision(pool, org, true)))
    return { ...value, catalogRevision: before };
  return value;
}

type Listing = Awaited<ReturnType<typeof publicCatalogPage>> & { catalogRevision?: string };
type RetainedListing = { page: Listing; until: number };
const retainedListings = new WeakMap<Pool, Map<string, RetainedListing>>();

export async function projectedListingEntry(
  pool: Pool,
  org: string,
  input: Parameters<typeof publicCatalogPage>[2],
  cacheable: boolean,
  refresh: boolean
) {
  let source = 'projection';
  const read = async (query: typeof input): Promise<Listing> => {
    const generation = catalogGeneration.getStore();
    const prepared =
      generation && generation.org === org
        ? await measureCatalogWait('prepared', () =>
            readPreparedCatalogPage(pool, generation, query)
          )
        : undefined;
    if (prepared) {
      source = 'projection-prepared';
      return prepared;
    }
    return publicCatalogPage(pool, org, query);
  };
  if (!cacheable) {
    const page = await versionedCatalogRead(pool, org, () => read(input));
    return { entry: catalogEntry(page, Date.now()), source };
  }

  const { configurationVersion, ...fullInput } = input;
  const key = JSON.stringify([org, fullInput]);
  let listings = retainedListings.get(pool);
  if (!listings) {
    listings = new Map<string, RetainedListing>();
    retainedListings.set(pool, listings);
  }
  // Confirm after this visitor arrives, including on replicas that haven't received a notification.
  const revision = await catalogSnapshotRevision(pool, org, true);
  const retained = listings.get(key);
  let page: Listing;
  if (
    !refresh &&
    revision &&
    retained?.page.catalogRevision === revision &&
    retained.until > Date.now()
  ) {
    page = retained.page;
    source = 'projection-memory';
  } else {
    page = await readAtRevision(pool, org, revision, () => read(fullInput));
    if (page.catalogRevision) {
      const now = Date.now();
      const until = catalogEntry(page, now, 3_600_000).freshUntil;
      if (until > now) {
        listings.delete(key);
        listings.set(key, { page, until });
        if (listings.size > 32) listings.delete(listings.keys().next().value!);
      }
    }
  }
  // Conditional filter configurations and card deltas are per caller.
  const { configuration: _configuration, ...listing } = page;
  const value = configurationVersion === page.configurationVersion ? listing : page;
  return { entry: catalogEntry(value, Date.now()), source };
}
