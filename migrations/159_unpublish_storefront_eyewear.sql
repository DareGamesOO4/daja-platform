BEGIN;
SET LOCAL statement_timeout = '120s';
SELECT pg_advisory_xact_lock(hashtext('supplier-state'));

-- Use the product editor's publication flag. Inventory uses the separate active flag.
WITH hidden AS (
  UPDATE products p
  SET published = false, updated_at = now(), version = p.version + 1
  FROM departments d
  WHERE p.organization_id = '00000000-0000-4000-8000-000000000101'
    AND d.organization_id = p.organization_id AND d.id = p.department_id
    AND d.slug = 'naocare' AND d.deleted_at IS NULL
    AND p.deleted_at IS NULL AND p.published
  RETURNING p.organization_id, p.id, p.slug
), audited AS (
  INSERT INTO audit_events (
    organization_id, aggregate_type, aggregate_id, operation, before_payload, after_payload,
    reason, correlation_id, request_id
  )
  SELECT organization_id, 'product', id, 'unpublish',
    jsonb_build_object('published', true), jsonb_build_object('published', false),
    'Hide existing eyewear from storefront customers', 'unpublish-eyewear-159', 'unpublish-eyewear-159'
  FROM hidden
)
INSERT INTO catalog_deliveries (organization_id, product_id, context, slugs)
SELECT organization_id, id,
  jsonb_build_object('organizationId', organization_id, 'userId', NULL, 'roles', '[]'::jsonb,
    'permissions', '[]'::jsonb, 'correlationId', 'unpublish-eyewear-159', 'requestId', 'unpublish-eyewear-159'),
  jsonb_build_array(slug)
FROM hidden;

COMMIT;
