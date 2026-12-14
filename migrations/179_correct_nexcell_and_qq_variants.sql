BEGIN;

-- Match the reviewed variant and its current product. Leave later editor corrections intact.
WITH targets (variant_id, slug, voltage_prefix) AS (
  VALUES
    ('46baf333-e0e6-4f3e-be1f-51267e91f2f8'::uuid, 'nextcell-baterija-zinc-air-pr41', '4 V, 180 mAh.'),
    ('f052ae88-2ae7-41e5-8a32-9574349659c4'::uuid, 'nextcell-baterija-zinc-air-pr44', '4 V, 630 mAh.'),
    ('eeafb55a-4918-48f8-b2c2-bf1782d0e766'::uuid, 'c36a-003py', NULL),
    ('4dcc38fe-e85c-41a6-be40-5dc70b917a1a'::uuid, 'c36a-004py', NULL),
    ('3f48319c-1787-40ec-b447-a5e8c84d6b41'::uuid, 'c36a-007py', NULL),
    ('c8c224b2-0b63-4cce-b411-f4504b5c9858'::uuid, 'c36a-008py', NULL),
    ('1b3bee84-f582-493c-8fd4-5ae5cf95b682'::uuid, 'c36a-015py', NULL)
), reviewed AS (
  SELECT v.id, v.attributes, p.slug, t.voltage_prefix
  FROM targets t
  JOIN product_variants v ON v.id = t.variant_id
  JOIN products p ON p.id = v.product_id AND p.organization_id = v.organization_id AND p.slug = t.slug
  WHERE v.organization_id = '00000000-0000-4000-8000-000000000101'
    AND v.deleted_at IS NULL AND p.deleted_at IS NULL
    AND (
      (t.voltage_prefix IS NOT NULL AND starts_with(v.attributes #>> '{_translations,en,description}', t.voltage_prefix))
      OR (t.voltage_prefix IS NULL AND v.attributes @>
          '{"mehanizam":"Miyota Cal.2035","tip_mehanizma":"Automatski","rezerva_snage":"40 sati"}'::jsonb)
    )
  FOR UPDATE OF v
), corrected AS (
  UPDATE product_variants v
  SET attributes = CASE WHEN r.voltage_prefix IS NOT NULL THEN
        jsonb_set(v.attributes, '{_translations,en,description}',
          to_jsonb(regexp_replace(v.attributes #>> '{_translations,en,description}', '^4 V', '1.4 V')), false)
      ELSE
        jsonb_set(v.attributes - 'rezerva_snage', '{tip_mehanizma}', '"Kvarc"'::jsonb, false)
      END,
      version = v.version + 1, updated_at = now()
  FROM reviewed r
  WHERE v.id = r.id
  RETURNING v.organization_id, v.product_id, v.id, r.slug,
    r.attributes AS previous_attributes, v.attributes
), audited AS (
  INSERT INTO audit_events (organization_id, aggregate_type, aggregate_id, operation,
    before_payload, after_payload, reason, correlation_id, request_id)
  SELECT organization_id, 'variant', id, 'update',
    jsonb_build_object('attributes', previous_attributes), jsonb_build_object('attributes', attributes),
    'Correct NEXcell English voltage or Q&Q Miyota 2035 specifications',
    'nexcell-qq-179', 'nexcell-qq-179'
  FROM corrected
)
INSERT INTO catalog_deliveries (organization_id, product_id, context, slugs)
SELECT organization_id, product_id,
  jsonb_build_object('organizationId', organization_id, 'userId', NULL, 'roles', '[]'::jsonb,
    'permissions', '[]'::jsonb, 'correlationId', 'nexcell-qq-179', 'requestId', 'nexcell-qq-179'),
  jsonb_build_array(slug)
FROM corrected;

COMMIT;
