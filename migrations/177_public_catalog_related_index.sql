BEGIN;
SET LOCAL statement_timeout = '120s';

-- Match the public product's attributes and effective price before loading full cards.
CREATE INDEX IF NOT EXISTS public_catalog_related_price
  ON public_catalog_records (
    organization_id, generation,
    (coalesce(lookup->>'departmentId', '')),
    (coalesce(low_card->>'brandId', '')),
    (coalesce(low_card->>'gender', '')),
    (low_card->>'currency'),
    ((coalesce(low_card->>'salePrice', low_card->>'price'))::bigint)
  )
  WHERE low_card IS NOT NULL;

COMMIT;
