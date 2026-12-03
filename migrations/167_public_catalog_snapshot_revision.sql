BEGIN;
CREATE TABLE public_catalog_snapshot_revisions (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  revision bigint NOT NULL,
  writer xid8 NOT NULL,
  PRIMARY KEY (organization_id)
);
CREATE FUNCTION bump_public_catalog_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org uuid; gen uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN org := OLD.organization_id; gen := OLD.generation;
  ELSE org := NEW.organization_id; gen := NEW.generation; END IF;
  IF NOT EXISTS (SELECT 1 FROM public_catalog_store WHERE organization_id=org AND active=gen) THEN RETURN NULL; END IF;
  INSERT INTO public_catalog_snapshot_revisions AS r VALUES (org,1,pg_current_xact_id())
    ON CONFLICT (organization_id) DO UPDATE
    SET revision=r.revision+1,writer=excluded.writer WHERE r.writer<>excluded.writer;
  RETURN NULL;
END $$;
CREATE TRIGGER public_catalog_snapshot_change AFTER INSERT OR UPDATE OR DELETE ON public_catalog_records
FOR EACH ROW EXECUTE FUNCTION bump_public_catalog_snapshot();
COMMIT;
