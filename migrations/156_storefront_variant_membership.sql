BEGIN;
SET LOCAL statement_timeout = '120s';

-- Install all writers before backfilling, in the same transaction.
LOCK TABLE products, brands, departments, catalog_variant_groups, catalog_variant_group_products
  IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE storefront_variant_memberships (
  product_id uuid PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  source_key text NOT NULL,
  member_keys text[] NOT NULL
);
CREATE INDEX storefront_variant_member_keys ON storefront_variant_memberships USING gin (member_keys);

-- A hard purge also releases an explicit or frozen membership. Ordinary
-- soft deletion retains that policy so restoring the product restores it.
ALTER TABLE catalog_variant_group_products
  DROP CONSTRAINT catalog_variant_group_products_product_id_fkey,
  ADD FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE;

-- A legacy prefix is directional: AB-1 can select AB-10-X even if the
-- latter opens a narrower family. Save its eligible keys at write time.
CREATE FUNCTION storefront_auto_member_keys(model text, special_key text, orient boolean)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT 'auto:' || prefix
    FROM (SELECT left(model, n) AS prefix
          FROM generate_series(0, CASE WHEN orient THEN -1 ELSE length(model) END) n) prefixes
    WHERE NOT starts_with(prefix, 'naocare:') AND NOT starts_with(prefix, 'orient-star:')
    UNION ALL SELECT 'auto:' || special_key WHERE special_key IS NOT NULL
  )
$$;

CREATE FUNCTION refresh_storefront_variant_memberships(org uuid, ids uuid[] DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- The admin editor takes the same transaction lock. Concurrent imports,
  -- taxonomy renames and group edits always derive from committed inputs.
  PERFORM pg_advisory_xact_lock(hashtextextended('variant-groups:' || org::text, 0));
  WITH products_to_group AS (
    SELECT p.id, p.name, d.slug='naocare' AS eyewear,
      coalesce(upper(btrim(b.name))='ORIENT STAR', false) AS orient,
      CASE WHEN d.slug='naocare' THEN catalog_eyewear_group_key(p.name,d.slug,p.brand_id::text)
        WHEN upper(btrim(b.name))='ORIENT STAR' THEN 'orient-star:' ||
          substring(upper(btrim(p.name)) FROM '^(RE-[A-Z]{2}[0-9][0-9A-Z])[0-9]{2}[A-Z](?:[0-9]{2}[A-Z])?$')
      END AS special_key
    FROM unnest(coalesce(ids, ARRAY(SELECT id FROM products WHERE organization_id=org AND deleted_at IS NULL))) input(product_id)
    JOIN products p ON p.id=input.product_id
    LEFT JOIN brands b ON b.organization_id=p.organization_id AND b.id=p.brand_id
    LEFT JOIN departments d ON d.organization_id=p.organization_id AND d.id=p.department_id
    WHERE p.organization_id=org AND p.deleted_at IS NULL
  ), automatic AS MATERIALIZED (
    SELECT p.id, storefront_auto_member_keys(p.name,p.special_key,p.orient) AS keys,
      CASE WHEN p.eyewear OR p.orient THEN p.special_key WHEN strpos(p.name,'-')>0
        THEN regexp_replace(p.name,'-[^-]*$','') END AS base
    FROM products_to_group p
  ), resolved AS (
    SELECT a.*, (m.product_id IS NOT NULL OR g.id IS NOT NULL) AS assigned,
      CASE WHEN m.product_id IS NOT NULL THEN m.group_id WHEN g.follow_auto THEN g.id END AS owner
    FROM automatic a
    LEFT JOIN catalog_variant_group_products m ON m.organization_id=org AND m.product_id=a.id
    LEFT JOIN LATERAL (
      SELECT r.id,r.follow_auto FROM catalog_variant_groups r
      WHERE m.product_id IS NULL AND r.organization_id=org AND r.kind='automatic' AND r.customized
        AND ('auto:' || r.source_prefix)=ANY(a.keys)
      ORDER BY length(r.source_prefix) DESC, r.id LIMIT 1
    ) g ON true
  ), membership AS (
    SELECT r.*, coalesce('group:' || r.owner::text,
      CASE WHEN NOT r.assigned THEN 'auto:' || r.base END, 'product:' || r.id::text) AS source_key
    FROM resolved r
  )
  INSERT INTO storefront_variant_memberships AS stored (product_id,organization_id,source_key,member_keys)
  SELECT id, org, source_key, CASE WHEN assigned THEN ARRAY[source_key] ELSE keys END FROM membership
  ON CONFLICT (product_id) DO UPDATE SET organization_id=excluded.organization_id,
    source_key=excluded.source_key, member_keys=excluded.member_keys
  WHERE (stored.organization_id,stored.source_key,stored.member_keys) IS DISTINCT FROM
    (excluded.organization_id,excluded.source_key,excluded.member_keys);
END;
$$;

CREATE FUNCTION storefront_group_product_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('variant-groups:' || NEW.organization_id::text, 0));
    DELETE FROM storefront_variant_memberships WHERE product_id=NEW.id;
  ELSE
    PERFORM refresh_storefront_variant_memberships(NEW.organization_id, ARRAY[NEW.id]);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER storefront_group_product_insert AFTER INSERT ON products
  FOR EACH ROW EXECUTE FUNCTION storefront_group_product_changed();
CREATE TRIGGER storefront_group_product_update AFTER UPDATE OF organization_id,name,brand_id,department_id,deleted_at ON products
  FOR EACH ROW WHEN ((OLD.organization_id,OLD.name,OLD.brand_id,OLD.department_id,OLD.deleted_at)
    IS DISTINCT FROM (NEW.organization_id,NEW.name,NEW.brand_id,NEW.department_id,NEW.deleted_at))
  EXECUTE FUNCTION storefront_group_product_changed();

CREATE FUNCTION storefront_group_policy_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN
    PERFORM refresh_storefront_variant_memberships(OLD.organization_id, ARRAY[OLD.product_id]);
  END IF;
  IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND (OLD.organization_id,OLD.product_id)
       IS DISTINCT FROM (NEW.organization_id,NEW.product_id)) THEN
    PERFORM refresh_storefront_variant_memberships(NEW.organization_id, ARRAY[NEW.product_id]);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER storefront_group_policy_write AFTER INSERT OR UPDATE OR DELETE ON catalog_variant_group_products
  FOR EACH ROW EXECUTE FUNCTION storefront_group_policy_changed();

CREATE FUNCTION storefront_group_rule_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' AND OLD.kind='automatic' AND OLD.customized THEN
    PERFORM refresh_storefront_variant_memberships(OLD.organization_id);
  ELSIF TG_OP<>'DELETE' AND NEW.kind='automatic' AND NEW.customized THEN
    PERFORM refresh_storefront_variant_memberships(NEW.organization_id);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER storefront_group_rule_insert_delete AFTER INSERT OR DELETE ON catalog_variant_groups
  FOR EACH ROW EXECUTE FUNCTION storefront_group_rule_changed();
CREATE TRIGGER storefront_group_rule_update AFTER UPDATE ON catalog_variant_groups
  FOR EACH ROW WHEN ((OLD.source_prefix,OLD.kind,OLD.follow_auto,OLD.customized) IS DISTINCT FROM
    (NEW.source_prefix,NEW.kind,NEW.follow_auto,NEW.customized))
  EXECUTE FUNCTION storefront_group_rule_changed();

CREATE FUNCTION storefront_group_taxonomy_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected uuid[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('variant-groups:' || NEW.organization_id::text, 0));
  IF TG_TABLE_NAME='brands' THEN
    SELECT array_agg(id) INTO affected FROM products WHERE organization_id=NEW.organization_id AND brand_id=NEW.id AND deleted_at IS NULL;
  ELSE
    SELECT array_agg(id) INTO affected FROM products WHERE organization_id=NEW.organization_id AND department_id=NEW.id AND deleted_at IS NULL;
  END IF;
  IF affected IS NOT NULL THEN PERFORM refresh_storefront_variant_memberships(NEW.organization_id, affected); END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER storefront_group_brand_update AFTER UPDATE OF name ON brands
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name) EXECUTE FUNCTION storefront_group_taxonomy_changed();
CREATE TRIGGER storefront_group_department_update AFTER UPDATE OF slug ON departments
  FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug) EXECUTE FUNCTION storefront_group_taxonomy_changed();

SELECT refresh_storefront_variant_memberships(id) FROM organizations;
ANALYZE storefront_variant_memberships;

-- An addition has no previous card for open sibling pages to match. Notify
-- after commit, including for RFID/import SQL and individual SKU visibility.
-- PostgreSQL collapses identical notifications within a transaction.
CREATE FUNCTION notify_storefront_variant_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('storefront_variant_membership_changed',
    CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END::text);
  RETURN NULL;
END;
$$;
CREATE TRIGGER storefront_group_members_changed AFTER INSERT OR UPDATE OR DELETE ON storefront_variant_memberships
  FOR EACH ROW EXECUTE FUNCTION notify_storefront_variant_membership();
CREATE TRIGGER storefront_group_product_visibility AFTER UPDATE OF active,published,slug ON products
  FOR EACH ROW WHEN ((OLD.active,OLD.published,OLD.slug) IS DISTINCT FROM (NEW.active,NEW.published,NEW.slug))
  EXECUTE FUNCTION notify_storefront_variant_membership();
CREATE TRIGGER storefront_group_variant_insert AFTER INSERT ON product_variants
  FOR EACH ROW WHEN (NEW.active AND NEW.published AND NEW.deleted_at IS NULL) EXECUTE FUNCTION notify_storefront_variant_membership();
CREATE TRIGGER storefront_group_variant_delete AFTER DELETE ON product_variants
  FOR EACH ROW WHEN (OLD.active AND OLD.published AND OLD.deleted_at IS NULL) EXECUTE FUNCTION notify_storefront_variant_membership();
CREATE TRIGGER storefront_group_variant_update AFTER UPDATE OF active,published,deleted_at,product_id ON product_variants
  FOR EACH ROW WHEN ((OLD.active,OLD.published,OLD.deleted_at,OLD.product_id) IS DISTINCT FROM
    (NEW.active,NEW.published,NEW.deleted_at,NEW.product_id)) EXECUTE FUNCTION notify_storefront_variant_membership();
COMMIT;
