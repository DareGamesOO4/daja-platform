BEGIN;

-- Keep the six RA-BB02 colour variants together in the existing RA group.
-- Only move the reviewed non-BB02 members, including the hidden RA-AK0702Y.
DO $$
DECLARE
  shop CONSTANT uuid := '00000000-0000-4000-8000-000000000101';
  orient CONSTANT uuid := '916b58f7-0b40-432e-ae64-74ea22a8a906';
  plan record;
  watch record;
  ra_group uuid;
  destination uuid;
  changed boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('variant-groups:' || shop::text, 0));
  SELECT id INTO ra_group FROM catalog_variant_groups
  WHERE organization_id = shop AND kind = 'automatic' AND source_prefix = 'RA';

  FOR plan IN
    SELECT * FROM (VALUES
      ('1929f441-85c4-4780-8e4c-dd833ae4161e', 'RA-AC0023E', 'RA-AC00 2025', 'RA-AC0024L'),
      ('b94994bb-7d82-45a1-9c63-bffaca697d8d', 'RA-AC0M01S', 'RA-AC0M',      'RA-AC0M02B'),
      ('78989e7c-f747-4b9d-8e90-e4c60c0c3350', 'RA-AK0701S', 'RA-AK07',      'RA-AK0704N'),
      ('008aa348-1d3a-46e9-8248-2d6863dce0fb', 'RA-AK0702Y', 'RA-AK07',      'RA-AK0704N'),
      ('69a382f3-26f8-462e-bab2-f69967da0f14', 'RA-AK0805E', 'RA-AK08',      'RA-AK0806L'),
      ('9605cd8e-c9ac-41e1-8d9a-6e067bac12dc', 'RA-AC0J01S', NULL,           NULL)
    ) AS assignments(product_id, model, group_name, sibling)
  LOOP
    SELECT p.id, m.source_key INTO watch
    FROM products p
    JOIN storefront_variant_memberships m ON m.product_id = p.id AND m.organization_id = shop
    WHERE p.organization_id = shop AND p.brand_id = orient AND p.deleted_at IS NULL
      AND p.id = plan.product_id::uuid AND p.name = plan.model
      AND (m.source_key = 'auto:RA' OR m.source_key = 'group:' || ra_group::text);
    -- Already saved in admin, absent here, or independently regrouped.
    IF NOT FOUND THEN CONTINUE; END IF;

    destination := NULL;
    IF plan.group_name IS NOT NULL THEN
      -- Identify the existing group by both its name and a reviewed sibling.
      SELECT g.id INTO STRICT destination
      FROM products sibling
      JOIN catalog_variant_group_products member
        ON member.organization_id = shop AND member.product_id = sibling.id
      JOIN catalog_variant_groups g ON g.organization_id = shop AND g.id = member.group_id
      WHERE sibling.organization_id = shop AND sibling.brand_id = orient
        AND sibling.deleted_at IS NULL AND sibling.name = plan.sibling
        AND g.kind = 'custom' AND g.internal_name = plan.group_name;
    END IF;

    INSERT INTO catalog_variant_group_products
      (organization_id, product_id, group_id, origin_group_id, kind)
    VALUES (shop, watch.id, destination, CASE WHEN destination IS NULL THEN ra_group END,
      CASE WHEN destination IS NULL THEN 'detached' ELSE 'manual' END)
    ON CONFLICT (organization_id, product_id) DO UPDATE
      SET group_id = excluded.group_id, origin_group_id = excluded.origin_group_id, kind = excluded.kind;

    INSERT INTO audit_events (organization_id, aggregate_type, aggregate_id, operation,
      before_payload, after_payload, reason, correlation_id, request_id)
    VALUES (shop, 'product', watch.id, 'catalog.variant-group.assign',
      jsonb_build_object('sourceKey', watch.source_key),
      jsonb_build_object('groupId', destination, 'groupName', plan.group_name),
      'Regroup reviewed Orient watches by model family', 'orient-groups-176', 'orient-groups-176');
    changed := true;
  END LOOP;

  IF changed THEN
    INSERT INTO catalog_variant_group_versions (organization_id, revision) VALUES (shop, 1)
    ON CONFLICT (organization_id) DO UPDATE SET revision = catalog_variant_group_versions.revision + 1;
  END IF;
END;
$$;

COMMIT;
