import { z } from 'zod';

export const importClaims = z.object({ org: z.string(), sub: z.string() });
const image = z.object({
  path: z.string(),
  mimeType: z.string(),
  sha256: z.string(),
  sizeBytes: z.number(),
  width: z.number(),
  height: z.number()
});
const media = z.object({ id: z.string(), image, thumbnail: image });
const normalizedRow = z.object({
  name: z.string(),
  description: z.string().nullish(),
  priceMinor: z.number().int().positive()
});
const product = z.object({
  externalId: z.string(),
  supplierSku: z.string(),
  mediaRefs: z.array(z.string())
});
const taxonomy = z.object({ slug: z.string(), name: z.string() });
const translation = z.looseObject({ name: z.string(), description: z.string().nullish() });
export const batteries = z.object({
  schemaVersion: z.literal('daja.catalog-package.v1'),
  products: z.array(
    product.extend({
      normalizedRow,
      translations: z.object({ en: translation }),
      source: z.looseObject({
        id: z.union([z.string(), z.number()]),
        categorySlug: z.string(),
        url: z.string(),
        imageUrl: z.string()
      })
    })
  ),
  media: z.array(media.extend({ sourceUrl: z.string().nullish() }))
});
export const remotes = z.object({
  schemaVersion: z.literal('daja.catalog-package.v1'),
  defaults: z.object({ imageQuality: z.number() }),
  taxonomy: z.object({
    brands: z.array(taxonomy),
    categories: z.array(taxonomy),
    brandCategoryBindings: z.array(z.object({ brandSlug: z.string(), categorySlug: z.string() }))
  }),
  products: z.array(
    product.extend({
      normalizedRow: normalizedRow.extend({ slug: z.string(), category: z.string() }),
      sku: z.string(),
      stockQuantity: z.number(),
      brandSlug: z.string(),
      categorySlug: z.string(),
      source: z.object({
        source_id: z.union([z.string(), z.number()]),
        source_url: z.string(),
        availability: z.unknown()
      }),
      translations: z
        .object({ en: z.object({ description: z.string().nullish() }).nullish() })
        .nullish(),
      priceOverride: z.unknown().optional(),
      replacements: z.unknown().optional()
    })
  ),
  media: z.array(media.extend({ sourceUrl: z.string() }))
});
export const entity = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  active: z.boolean(),
  departmentId: z.string().nullish(),
  brandId: z.string().nullish()
});
export const savedProduct = z.object({
  productId: z.string(),
  variantId: z.string(),
  product: z.object({ slug: z.string().optional() }).nullish()
});
export function unwrap(data: unknown) {
  return data && typeof data === 'object' && 'data' in data ? data.data : data;
}
export function rows(data: unknown) {
  if (Array.isArray(data)) return z.array(entity).parse(data);
  const list = z.record(z.string(), z.unknown()).parse(data);
  for (const key of ['data', 'items', 'departments', 'brands', 'categories', 'locations'])
    if (Array.isArray(list[key])) return z.array(entity).parse(list[key]);
  throw new Error('Unexpected catalogue list response');
}
export interface ExistingProduct {
  id: string;
  external_id: string;
  slug: string;
  variant_id: string;
  sku: string;
  attributes: Record<string, unknown> & {
    _catalog_import?: { packageHash?: string };
    _translations?: { en?: { description?: string } };
  };
  media_package_hash: string | null;
}
export interface VerifiedProduct {
  external_id: string;
  quantity: number;
  published: boolean;
  active: boolean;
  variant_published: boolean;
  images: number;
  current_price_amount: string;
}
