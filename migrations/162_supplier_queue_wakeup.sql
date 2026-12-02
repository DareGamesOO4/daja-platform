ALTER TABLE supplier_provider_checks ADD COLUMN dispatcher_expected_at timestamptz;

CREATE FUNCTION notify_supplier_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'supplier_check_leases' AND TG_OP = 'INSERT' THEN
    PERFORM pg_notify('daja_supplier_wake', 'leased:' || NEW.provider_code || ':' || (extract(epoch FROM NEW.expires_at) * 1000)::bigint::text);
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM pg_notify('daja_supplier_wake', 'released:' || OLD.provider_code);
  ELSE
    PERFORM pg_notify('daja_supplier_wake', NEW.provider_code);
  END IF;
  IF TG_TABLE_NAME = 'supplier_provider_checks' THEN
    IF OLD.manual_pause_until IS DISTINCT FROM NEW.manual_pause_until THEN
      PERFORM pg_notify('daja_supplier_wake', 'control:' || NEW.provider_code);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION wake_restored_supplier_links() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('daja_supplier_wake', provider_code)
    FROM (SELECT DISTINCT provider_code FROM supplier_product_links WHERE product_id=NEW.id AND checks_enabled AND NOT removed) providers;
  RETURN NULL;
END;
$$;
CREATE TRIGGER supplier_product_restored AFTER UPDATE OF deleted_at ON products
  FOR EACH ROW WHEN (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL)
  EXECUTE FUNCTION wake_restored_supplier_links();

CREATE TRIGGER supplier_link_added AFTER INSERT ON supplier_product_links
  FOR EACH ROW EXECUTE FUNCTION notify_supplier_wake();
CREATE TRIGGER supplier_link_rescheduled AFTER UPDATE ON supplier_product_links
  FOR EACH ROW WHEN ((OLD.initial_requested_at, OLD.manual_requested_at, OLD.bulk_requested_at, OLD.confirmation_due_at, OLD.next_regular_at, OLD.next_check_at, OLD.first_problem_at, OLD.checks_enabled, OLD.removed, OLD.url, OLD.generation, OLD.queue_position)
    IS DISTINCT FROM (NEW.initial_requested_at, NEW.manual_requested_at, NEW.bulk_requested_at, NEW.confirmation_due_at, NEW.next_regular_at, NEW.next_check_at, NEW.first_problem_at, NEW.checks_enabled, NEW.removed, NEW.url, NEW.generation, NEW.queue_position))
  EXECUTE FUNCTION notify_supplier_wake();
CREATE TRIGGER supplier_provider_rescheduled AFTER UPDATE ON supplier_provider_checks
  FOR EACH ROW WHEN ((OLD.next_request_at, OLD.next_bulk_request_at, OLD.probe_requested_at, OLD.paused_until, OLD.manual_pause_mode, OLD.manual_pause_until, OLD.interval_seconds, OLD.cycle_epoch)
    IS DISTINCT FROM (NEW.next_request_at, NEW.next_bulk_request_at, NEW.probe_requested_at, NEW.paused_until, NEW.manual_pause_mode, NEW.manual_pause_until, NEW.interval_seconds, NEW.cycle_epoch))
  EXECUTE FUNCTION notify_supplier_wake();
CREATE TRIGGER supplier_order_requested AFTER INSERT ON order_supplier_checks
  FOR EACH ROW EXECUTE FUNCTION notify_supplier_wake();
CREATE TRIGGER supplier_lease_started AFTER INSERT ON supplier_check_leases
  FOR EACH ROW EXECUTE FUNCTION notify_supplier_wake();
CREATE TRIGGER supplier_capacity_available AFTER DELETE ON supplier_check_leases
  FOR EACH ROW EXECUTE FUNCTION notify_supplier_wake();

CREATE FUNCTION notify_supplier_stats() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('daja_supplier_stats', NEW.provider_code);
  RETURN NULL;
END;
$$;
CREATE TRIGGER supplier_stats_recorded AFTER INSERT OR UPDATE ON supplier_hourly_statistics
  FOR EACH ROW EXECUTE FUNCTION notify_supplier_stats();

CREATE FUNCTION notify_admin_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    PERFORM pg_notify(TG_ARGV[0], OLD.organization_id::text);
  ELSIF NEW.organization_id IS NOT NULL THEN
    PERFORM pg_notify(TG_ARGV[0], NEW.organization_id::text);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER supplier_revision_changed AFTER INSERT OR UPDATE ON supplier_state_revisions
  FOR EACH ROW EXECUTE FUNCTION notify_admin_revision('daja_supplier_revision');
CREATE TRIGGER staff_catalog_changed AFTER INSERT ON admin_catalog_changes
  FOR EACH ROW EXECUTE FUNCTION notify_admin_revision('daja_admin_catalog');

-- The four lookup lists are shared by admin screens. Versions let a returning
-- tab validate them in one small read, including physical deletions.
CREATE TABLE staff_catalog_lookup_versions (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  collection text NOT NULL,
  revision bigint NOT NULL,
  PRIMARY KEY(organization_id,collection)
);
CREATE FUNCTION mark_staff_lookup_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org uuid;
BEGIN
  org := CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  INSERT INTO staff_catalog_lookup_versions
    SELECT id,TG_TABLE_NAME,1 FROM organizations WHERE id=org
    ON CONFLICT (organization_id,collection) DO UPDATE SET revision=staff_catalog_lookup_versions.revision+1;
  PERFORM pg_notify('daja_lookup_changed',org::text || ':' || TG_TABLE_NAME);
  RETURN NULL;
END;
$$;
CREATE TRIGGER staff_lookup_changed AFTER INSERT OR UPDATE OR DELETE ON brands FOR EACH ROW EXECUTE FUNCTION mark_staff_lookup_changed();
CREATE TRIGGER staff_lookup_changed AFTER INSERT OR UPDATE OR DELETE ON departments FOR EACH ROW EXECUTE FUNCTION mark_staff_lookup_changed();
CREATE TRIGGER staff_lookup_changed AFTER INSERT OR UPDATE OR DELETE ON categories FOR EACH ROW EXECUTE FUNCTION mark_staff_lookup_changed();
CREATE TRIGGER staff_lookup_changed AFTER INSERT OR UPDATE OR DELETE ON spec_keys FOR EACH ROW EXECUTE FUNCTION mark_staff_lookup_changed();

-- Order delivery and supplier results are written by background workers too.
CREATE TRIGGER order_details_changed AFTER INSERT OR UPDATE OR DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION notify_admin_revision('daja_admin_orders');
CREATE TRIGGER order_email_changed AFTER INSERT OR UPDATE ON email_deliveries
  FOR EACH ROW WHEN (NEW.tag IN ('order-confirmation','new-order-notification'))
  EXECUTE FUNCTION notify_admin_revision('daja_order_details');
CREATE FUNCTION notify_order_supplier_result() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org uuid;
BEGIN
  SELECT organization_id INTO org FROM orders WHERE id=NEW.order_id;
  IF org IS NOT NULL THEN PERFORM pg_notify('daja_order_details', org::text); END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER order_supplier_result AFTER INSERT OR UPDATE ON order_supplier_checks
  FOR EACH ROW EXECUTE FUNCTION notify_order_supplier_result();
