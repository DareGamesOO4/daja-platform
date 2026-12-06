-- Seed the last known stock without publishing historical snapshots as new changes.
LOCK TABLE supplier_product_links IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE supplier_stock_baselines (
  link_id uuid PRIMARY KEY REFERENCES supplier_product_links(id) ON DELETE CASCADE,
  stock text NOT NULL CHECK (stock IN ('in_stock','out_of_stock'))
);

INSERT INTO supplier_stock_baselines(link_id,stock)
SELECT id, state FROM (
  SELECT id, COALESCE(CASE WHEN check_status='available' AND negative_count=0 AND last_error IS NULL
                            THEN stock_status END, last_good_result->>'stockStatus') AS state
  FROM supplier_product_links WHERE NOT removed AND url IS NOT NULL
) known WHERE state IN ('in_stock','out_of_stock');

CREATE TABLE supplier_stock_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  link_id uuid NOT NULL REFERENCES supplier_product_links(id) ON DELETE CASCADE,
  stock text NOT NULL CHECK (stock IN ('in_stock','out_of_stock')),
  previous_stock text CHECK (previous_stock IN ('in_stock','out_of_stock') AND previous_stock<>stock),
  changed_at timestamptz NOT NULL
);
CREATE INDEX supplier_stock_changes_org_id ON supplier_stock_changes(organization_id,id DESC);
CREATE INDEX supplier_stock_changes_link ON supplier_stock_changes(link_id);
CREATE TABLE supplier_stock_change_reads (
  change_id bigint NOT NULL REFERENCES supplier_stock_changes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (change_id,user_id)
);

CREATE FUNCTION record_supplier_stock_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior text;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.url IS DISTINCT FROM NEW.url OR OLD.removed IS DISTINCT FROM NEW.removed THEN
      DELETE FROM supplier_stock_baselines WHERE link_id=NEW.id;
    END IF;
  END IF;
  IF NEW.removed OR NEW.url IS NULL OR NOT NEW.checks_enabled OR NEW.last_error IS NOT NULL
     OR NEW.negative_count>0 OR NEW.check_status<>'available' OR NEW.stock_status IS NULL
     OR NEW.last_checked_at IS NULL
     OR NEW.last_good_result->'stockCheckedAt' IS DISTINCT FROM to_jsonb(NEW.last_checked_at) THEN
    RETURN NULL;
  END IF;
  SELECT stock INTO prior FROM supplier_stock_baselines WHERE link_id=NEW.id;
  IF prior IS DISTINCT FROM NEW.stock_status THEN
    INSERT INTO supplier_stock_changes(organization_id,link_id,stock,previous_stock,changed_at)
      VALUES (NEW.organization_id,NEW.id,NEW.stock_status,prior,NEW.last_checked_at);
    INSERT INTO supplier_stock_baselines(link_id,stock) VALUES (NEW.id,NEW.stock_status)
      ON CONFLICT(link_id) DO UPDATE SET stock=EXCLUDED.stock;
    PERFORM pg_notify('daja_supplier_stock_inbox', NEW.organization_id::text);
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER supplier_observe_confirmed_stock AFTER INSERT OR UPDATE OF
  last_checked_at,stock_status,url,removed ON supplier_product_links
FOR EACH ROW EXECUTE FUNCTION record_supplier_stock_change();
