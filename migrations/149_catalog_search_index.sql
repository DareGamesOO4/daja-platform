BEGIN;

CREATE TABLE catalog_search_state (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id),
  revision bigint NOT NULL DEFAULT 0,
  settings_revision bigint NOT NULL DEFAULT 0,
  ready boolean NOT NULL DEFAULT false
);
-- A finished row is also the change journal. Its revision survives product deletion.
CREATE TABLE catalog_search_work (
  organization_id uuid NOT NULL,
  product_id uuid NOT NULL,
  due_at timestamptz,
  revision bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, product_id)
);
CREATE INDEX catalog_search_due ON catalog_search_work (due_at, organization_id) WHERE due_at IS NOT NULL;
CREATE INDEX catalog_search_next_due ON catalog_search_work (organization_id, due_at) WHERE due_at IS NOT NULL;
CREATE INDEX catalog_search_delta ON catalog_search_work (organization_id, revision);
CREATE TABLE catalog_search_documents (
  organization_id uuid NOT NULL,
  product_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  document jsonb NOT NULL,
  search_text text NOT NULL,
  sku text NOT NULL,
  mpn text NOT NULL,
  model text NOT NULL,
  PRIMARY KEY (organization_id, variant_id)
);
CREATE INDEX catalog_search_documents_product ON catalog_search_documents (organization_id, product_id);
CREATE INDEX catalog_search_sku ON catalog_search_documents (organization_id, sku text_pattern_ops);
CREATE INDEX catalog_search_mpn ON catalog_search_documents (organization_id, mpn text_pattern_ops);
CREATE INDEX catalog_search_model ON catalog_search_documents (organization_id, model text_pattern_ops);
CREATE INDEX catalog_search_text ON catalog_search_documents USING gin (search_text gin_trgm_ops);

CREATE FUNCTION enqueue_catalog_search(org uuid, product uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO catalog_search_work(organization_id, product_id, due_at) VALUES (org, product, now())
  ON CONFLICT (organization_id, product_id) DO UPDATE SET due_at=least(catalog_search_work.due_at, excluded.due_at)
$$;
CREATE FUNCTION catalog_search_admin_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM enqueue_catalog_search(NEW.organization_id, NEW.product_id);
  RETURN NULL;
END $$;
CREATE TRIGGER catalog_search_admin_change AFTER INSERT OR UPDATE ON admin_catalog_changes
FOR EACH ROW EXECUTE FUNCTION catalog_search_admin_change();

-- A reassigned variant invalidates its previous product as well.
CREATE FUNCTION catalog_search_variant_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM enqueue_catalog_search(OLD.organization_id, OLD.product_id);
  RETURN NULL;
END $$;
CREATE TRIGGER catalog_search_variant_moved AFTER UPDATE OF product_id ON product_variants
FOR EACH ROW WHEN (OLD.product_id IS DISTINCT FROM NEW.product_id)
EXECUTE FUNCTION catalog_search_variant_moved();

CREATE FUNCTION catalog_search_price_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE product uuid;
BEGIN
  SELECT product_id INTO product FROM product_variants WHERE id=NEW.variant_id AND organization_id=NEW.organization_id;
  IF product IS NOT NULL THEN PERFORM enqueue_catalog_search(NEW.organization_id, product); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER catalog_search_price_change AFTER INSERT OR UPDATE ON variant_prices
FOR EACH ROW WHEN (NEW.price_type='sale') EXECUTE FUNCTION catalog_search_price_change();

CREATE FUNCTION catalog_search_taxonomy_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO catalog_search_work(organization_id, product_id, due_at)
  SELECT p.organization_id, p.id, now() FROM products p WHERE p.organization_id=NEW.organization_id
    AND CASE TG_TABLE_NAME WHEN 'departments' THEN p.department_id=NEW.id
      WHEN 'brands' THEN p.brand_id=NEW.id ELSE p.primary_category_id=NEW.id END
  ORDER BY p.id ON CONFLICT (organization_id,product_id) DO UPDATE SET due_at=least(catalog_search_work.due_at, excluded.due_at);
  RETURN NULL;
END $$;
CREATE TRIGGER catalog_search_department_visibility AFTER UPDATE OF deleted_at ON departments
FOR EACH ROW EXECUTE FUNCTION catalog_search_taxonomy_visibility();
CREATE TRIGGER catalog_search_brand_visibility AFTER UPDATE OF deleted_at ON brands
FOR EACH ROW EXECUTE FUNCTION catalog_search_taxonomy_visibility();
CREATE TRIGGER catalog_search_category_visibility AFTER UPDATE OF deleted_at ON categories
FOR EACH ROW EXECUTE FUNCTION catalog_search_taxonomy_visibility();

CREATE FUNCTION catalog_search_settings_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org uuid;
BEGIN
  org := CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  INSERT INTO catalog_search_state(organization_id,settings_revision) VALUES(org,1)
  ON CONFLICT (organization_id) DO UPDATE SET settings_revision=catalog_search_state.settings_revision+1;
  RETURN NULL;
END $$;
CREATE TRIGGER catalog_search_synonyms_changed AFTER INSERT OR UPDATE OR DELETE ON catalog_search_settings
FOR EACH ROW EXECUTE FUNCTION catalog_search_settings_changed();
CREATE TRIGGER catalog_search_filters_changed AFTER INSERT OR UPDATE OF published OR DELETE ON catalog_filter_configurations
FOR EACH ROW EXECUTE FUNCTION catalog_search_settings_changed();
CREATE TRIGGER catalog_search_groups_changed AFTER INSERT OR UPDATE OR DELETE ON catalog_variant_group_versions
FOR EACH ROW EXECUTE FUNCTION catalog_search_settings_changed();

INSERT INTO catalog_search_state(organization_id) SELECT id FROM organizations;
INSERT INTO catalog_search_work(organization_id, product_id, due_at)
SELECT organization_id, id, now() FROM products WHERE deleted_at IS NULL
ON CONFLICT DO NOTHING;
UPDATE catalog_search_state s SET ready=true WHERE NOT EXISTS (
  SELECT 1 FROM catalog_search_work w WHERE w.organization_id=s.organization_id
);
COMMIT;
