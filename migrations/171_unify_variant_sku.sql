-- Keep established SKUs. Recover a former label-only code when it identifies
-- exactly one live variant in the organization and its SKU is still empty.
BEGIN;
LOCK TABLE product_variants IN SHARE ROW EXCLUSIVE MODE;

WITH candidates AS (
  SELECT id, organization_id, btrim(label_sku) AS code,
         count(*) OVER (PARTITION BY organization_id, upper(btrim(label_sku))) AS uses
  FROM product_variants
  WHERE deleted_at IS NULL AND nullif(btrim(label_sku), '') IS NOT NULL
)
UPDATE product_variants AS v
SET sku = c.code, version = v.version + 1, updated_at = now()
FROM candidates AS c
WHERE v.id = c.id AND nullif(btrim(v.sku), '') IS NULL AND c.uses = 1
  AND NOT EXISTS (
    SELECT 1 FROM product_variants AS other
    WHERE other.organization_id = c.organization_id AND other.deleted_at IS NULL
      AND other.normalized_sku = upper(c.code)
  );

COMMIT;
