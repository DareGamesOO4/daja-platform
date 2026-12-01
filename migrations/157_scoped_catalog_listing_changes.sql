BEGIN;

-- Multiple rows for a single brand in one transaction produce one notification at commit.
CREATE FUNCTION notify_catalog_brand(org uuid, dept uuid, brand uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE payload text;
BEGIN
  SELECT json_build_object('organizationId', org, 'department', coalesce(d.slug, 'satovi'),
    'brand', CASE WHEN brand IS NULL THEN '' WHEN octet_length(b.name) <= 512 THEN btrim(b.name) END)::text
    INTO payload
    FROM (VALUES (1)) seed(n)
    LEFT JOIN departments d ON d.organization_id = org AND d.id = dept
    LEFT JOIN brands b ON b.organization_id = org AND b.id = brand;
  PERFORM pg_notify('public_catalog_changed', payload);
END $$;

CREATE OR REPLACE FUNCTION notify_public_catalog_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ids uuid[]; product_ids uuid[]; affected record;
BEGIN
  IF TG_TABLE_NAME = 'products' THEN
    IF TG_OP <> 'INSERT' THEN
      PERFORM notify_catalog_brand(OLD.organization_id, OLD.department_id, OLD.brand_id);
    END IF;
    IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND
      (OLD.organization_id, OLD.department_id, OLD.brand_id) IS DISTINCT FROM
      (NEW.organization_id, NEW.department_id, NEW.brand_id)) THEN
      PERFORM notify_catalog_brand(NEW.organization_id, NEW.department_id, NEW.brand_id);
    END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME IN ('product_variants', 'product_media', 'storefront_variant_memberships') THEN
    product_ids := ARRAY[CASE WHEN TG_OP <> 'INSERT' THEN OLD.product_id END,
                         CASE WHEN TG_OP <> 'DELETE' THEN NEW.product_id END];
  ELSIF TG_TABLE_NAME IN ('variant_prices', 'inventory_balances') THEN
    ids := ARRAY[CASE WHEN TG_OP <> 'INSERT' THEN OLD.variant_id END,
                 CASE WHEN TG_OP <> 'DELETE' THEN NEW.variant_id END];
    SELECT array_agg(product_id) INTO product_ids FROM product_variants WHERE id = ANY(ids);
  ELSIF TG_TABLE_NAME IN ('media_assets', 'media_derivatives') THEN
    IF TG_TABLE_NAME = 'media_assets' THEN
      ids := ARRAY[CASE WHEN TG_OP <> 'INSERT' THEN OLD.id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.id END];
    ELSE
      ids := ARRAY[CASE WHEN TG_OP <> 'INSERT' THEN OLD.media_asset_id END,
                   CASE WHEN TG_OP <> 'DELETE' THEN NEW.media_asset_id END];
    END IF;
    SELECT array_agg(DISTINCT product_id) INTO product_ids FROM product_media WHERE media_asset_id = ANY(ids);
  ELSE
    -- Taxonomy and published filter rules can redefine routes across the catalog.
    IF TG_OP <> 'INSERT' THEN PERFORM pg_notify('public_catalog_changed', OLD.organization_id::text); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM pg_notify('public_catalog_changed', NEW.organization_id::text); END IF;
    RETURN NULL;
  END IF;
  FOR affected IN SELECT DISTINCT organization_id, department_id, brand_id FROM products WHERE id = ANY(product_ids) LOOP
    PERFORM notify_catalog_brand(affected.organization_id, affected.department_id, affected.brand_id);
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER notify_public_catalog_membership
AFTER INSERT OR UPDATE OR DELETE ON storefront_variant_memberships
FOR EACH ROW EXECUTE FUNCTION notify_public_catalog_change();

COMMIT;
