import { describe, expect, it } from 'vitest';
import { batteries, remotes } from './linkel-import-data.js';

const item = {
  externalId: 'LINKEL-1200',
  supplierSku: 'BAT-1200',
  mediaRefs: ['front'],
  normalizedRow: { name: 'Baterija', priceMinor: 19000 },
  source: {
    id: 1200,
    categorySlug: 'alkalne',
    url: 'https://www.linkel.rs/sr/',
    imageUrl: 'https://www.linkel.rs/image.jpg',
    sourceNote: 'Original supplier note'
  },
  translations: { en: { name: 'Battery', metaTitle: 'Original translated title' } }
};
const manifest = {
  schemaVersion: 'daja.catalog-package.v1',
  products: [item],
  media: []
};

describe('Linkel import manifests', () => {
  it('preserves source and translated metadata used for a battery import', () => {
    expect(batteries.parse(manifest).products[0]).toEqual(item);
  });

  it.each([undefined, null, -1, '19000'])(
    'reports the exact product and field for an invalid price',
    (priceMinor) => {
      const bad = { ...item, normalizedRow: { ...item.normalizedRow, priceMinor } };
      const result = batteries.safeParse({ ...manifest, products: [item, bad] });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual([
          'products',
          1,
          'normalizedRow',
          'priceMinor'
        ]);
      }
    }
  );

  it('accepts a remote without an optional price override or translation', () => {
    const remote = {
      externalId: 'LINKEL-1201',
      supplierSku: 'REMOTE-1201',
      mediaRefs: ['front'],
      sku: 'REMOTE-1201',
      stockQuantity: 1,
      brandSlug: 'example',
      categorySlug: 'tv',
      normalizedRow: { name: 'Daljinski', slug: 'daljinski', category: 'TV', priceMinor: 90000 },
      source: {
        source_id: '1201',
        source_url: 'https://www.linkel.rs/sr/',
        availability: 'available'
      }
    };
    const result = remotes.parse({
      ...manifest,
      products: [remote],
      defaults: { imageQuality: 60 },
      taxonomy: { brands: [], categories: [], brandCategoryBindings: [] }
    });
    expect(result.products[0]).toEqual(remote);
  });
});
