BEGIN;

CREATE TABLE public_catalog_store (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  active uuid, building uuid, build_day date, completed_day date,
  settings bigint NOT NULL DEFAULT 0, plan_settings jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO public_catalog_store(organization_id) SELECT id FROM organizations;
CREATE FUNCTION public_catalog_org_init() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public_catalog_store(organization_id) VALUES (NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER public_catalog_org_init AFTER INSERT ON organizations
FOR EACH ROW EXECUTE FUNCTION public_catalog_org_init();

CREATE TABLE public_catalog_work (
  organization_id uuid NOT NULL REFERENCES public_catalog_store ON DELETE CASCADE,
  generation uuid NOT NULL, product_id uuid NOT NULL, due_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id,generation,product_id)
);
CREATE INDEX public_catalog_due ON public_catalog_work(organization_id,generation,due_at,product_id);
CREATE TABLE public_catalog_list_state (
  organization_id uuid NOT NULL REFERENCES public_catalog_store ON DELETE CASCADE,
  generation uuid NOT NULL, department text NOT NULL, revision bigint NOT NULL DEFAULT 1,
  dirty boolean NOT NULL DEFAULT true, stamp text, lease uuid, lease_until timestamptz,
  PRIMARY KEY (organization_id,generation,department)
);
CREATE TABLE public_catalog_lists (
  organization_id uuid NOT NULL REFERENCES public_catalog_store ON DELETE CASCADE,
  generation uuid NOT NULL, department text NOT NULL,
  params text NOT NULL, ids uuid[] NOT NULL, facets jsonb NOT NULL,
  PRIMARY KEY (organization_id,generation,department,params)
);
CREATE SEQUENCE public_catalog_plan_revision;
CREATE TABLE public_catalog_records (
  organization_id uuid NOT NULL REFERENCES public_catalog_store ON DELETE CASCADE,
  generation uuid NOT NULL, product_id uuid NOT NULL, slug text, department text,
  plan jsonb, plan_revision bigint NOT NULL, card jsonb, low_card jsonb, card_tag text,
  lookup jsonb, variant_cards jsonb, detail jsonb, details jsonb, source_key text, member_keys text[], modified timestamptz,
  PRIMARY KEY (organization_id,generation,product_id)
);
CREATE INDEX public_catalog_record_slug ON public_catalog_records(organization_id,generation,slug);
CREATE INDEX public_catalog_plan_delta ON public_catalog_records(organization_id,generation,plan_revision);
CREATE INDEX public_catalog_recent ON public_catalog_records(organization_id,generation,modified DESC,product_id DESC) WHERE plan IS NOT NULL;
CREATE INDEX public_catalog_members ON public_catalog_records USING gin(member_keys);

-- FOR SHARE orders writers against generation creation/promotion. Changes during a build
-- are recorded for BOTH copies, including deletion and slug/department moves.
CREATE FUNCTION enqueue_public_catalog(org uuid, ids uuid[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s public_catalog_store%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public_catalog_store WHERE organization_id=org FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public_catalog_work(organization_id,generation,product_id,due_at)
    SELECT org,g,id,now() FROM unnest(ARRAY[s.active,s.building]) g
    CROSS JOIN (SELECT DISTINCT id FROM unnest(ids) id WHERE id IS NOT NULL) p
    WHERE g IS NOT NULL ORDER BY g,id
    ON CONFLICT (organization_id,generation,product_id) DO UPDATE SET due_at=excluded.due_at;
END $$;

CREATE OR REPLACE FUNCTION notify_catalog_product(org uuid, dept uuid, brand uuid, product uuid, product_slug text, replan boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE payload text;
BEGIN
  PERFORM enqueue_public_catalog(org, ARRAY[product]);
  SELECT json_build_object('organizationId',org,'department',coalesce(d.slug,'satovi'),
    'productId',product,'slug',CASE WHEN octet_length(product_slug)<=512 THEN product_slug END,'replan',replan,
    'brand',CASE WHEN brand IS NULL THEN '' WHEN octet_length(b.name)<=512 THEN btrim(b.name) END)::text
    INTO payload FROM (VALUES (1)) seed(n)
    LEFT JOIN departments d ON d.organization_id=org AND d.id=dept
    LEFT JOIN brands b ON b.organization_id=org AND b.id=brand;
  PERFORM pg_notify('public_catalog_changed',payload);
END $$;

CREATE FUNCTION public_catalog_review_work() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record;
BEGIN
  FOR p IN SELECT organization_id,department_id,brand_id,id,slug FROM products
    WHERE id=ANY(ARRAY[CASE WHEN TG_OP<>'INSERT' THEN OLD.product_id END,
                       CASE WHEN TG_OP<>'DELETE' THEN NEW.product_id END]) LOOP
    PERFORM notify_catalog_product(p.organization_id,p.department_id,p.brand_id,p.id,p.slug,false);
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER public_catalog_reviews AFTER INSERT OR UPDATE OR DELETE ON product_reviews
FOR EACH ROW EXECUTE FUNCTION public_catalog_review_work();

CREATE FUNCTION public_catalog_settings_work() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org uuid; target uuid; ids uuid[]; affected text[];
BEGIN
  org := CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  IF TG_TABLE_NAME='catalog_filter_configurations' AND TG_OP='UPDATE' THEN
    IF OLD.published IS NOT DISTINCT FROM NEW.published THEN RETURN NULL; END IF;
  END IF;
  UPDATE public_catalog_store SET settings=settings+1 WHERE organization_id=org;
  IF TG_TABLE_NAME='catalog_filter_configurations' THEN
    affected := ARRAY[CASE WHEN TG_OP='DELETE' THEN OLD.department ELSE NEW.department END];
  ELSIF TG_TABLE_NAME IN ('brands','departments') THEN
    affected := ARRAY['satovi','naocare','baterije','daljinski'];
  END IF;
  IF affected IS NOT NULL THEN
    UPDATE public_catalog_store SET plan_settings=plan_settings || (
      SELECT jsonb_object_agg(d,settings::text) FROM unnest(affected) d
    ) WHERE organization_id=org;
    UPDATE public_catalog_list_state SET dirty=true,revision=revision+1
      WHERE organization_id=org AND department=ANY(affected);
  END IF;
  IF TG_TABLE_NAME IN ('brands','departments','categories') THEN
    target := CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
    IF TG_TABLE_NAME='brands' THEN SELECT array_agg(id) INTO ids FROM products WHERE organization_id=org AND brand_id=target;
    ELSIF TG_TABLE_NAME='departments' THEN SELECT array_agg(id) INTO ids FROM products WHERE organization_id=org AND department_id=target;
    ELSE SELECT array_agg(id) INTO ids FROM products WHERE organization_id=org AND primary_category_id=target;
    END IF;
    PERFORM enqueue_public_catalog(org,ids);
  END IF;
  RETURN NULL;
END $$;
DO $$ DECLARE rel text; BEGIN
  FOREACH rel IN ARRAY ARRAY['brands','departments','categories','catalog_filter_configurations','storefront_home_hero_settings'] LOOP
    EXECUTE format('CREATE TRIGGER catalog_store_settings AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION public_catalog_settings_work()', rel);
  END LOOP;
END $$;
COMMIT;
