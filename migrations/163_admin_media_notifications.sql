BEGIN;

-- Identical notifications within one transaction are delivered once, after commit.
CREATE FUNCTION notify_admin_media_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_notify('daja_admin_media', OLD.organization_id::text);
  ELSE
    PERFORM pg_notify('daja_admin_media', NEW.organization_id::text);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER admin_media_jobs AFTER INSERT OR UPDATE OR DELETE ON media_derivative_jobs
  FOR EACH ROW EXECUTE FUNCTION notify_admin_media_change();
CREATE TRIGGER admin_media_alerts AFTER INSERT OR UPDATE OR DELETE ON media_processing_alerts
  FOR EACH ROW EXECUTE FUNCTION notify_admin_media_change();

CREATE FUNCTION notify_admin_media_read() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.seen_event_key IS NOT DISTINCT FROM OLD.seen_event_key THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN target := OLD.alert_id; ELSE target := NEW.alert_id; END IF;
  PERFORM pg_notify('daja_admin_media', organization_id::text)
    FROM media_processing_alerts WHERE id = target;
  RETURN NULL;
END;
$$;
CREATE TRIGGER admin_media_reads AFTER INSERT OR UPDATE OR DELETE ON media_processing_alert_reads
  FOR EACH ROW EXECUTE FUNCTION notify_admin_media_read();

CREATE TRIGGER admin_media_worker_created AFTER INSERT OR DELETE ON media_worker_settings
  FOR EACH ROW EXECUTE FUNCTION notify_admin_media_change();
-- Ordinary heartbeats just extend the same lease of life. The existing Studio health
-- monitor signals expiration, including when the worker disappears without a final write.
CREATE TRIGGER admin_media_worker_changed AFTER UPDATE ON media_worker_settings
  FOR EACH ROW WHEN (
    (NEW.profile, NEW.studio_image_error, NEW.studio_linkel_error, NEW.render_completed_at, NEW.render_error_at)
    IS DISTINCT FROM
    (OLD.profile, OLD.studio_image_error, OLD.studio_linkel_error, OLD.render_completed_at, OLD.render_error_at)
    OR (NEW.studio_seen_at IS DISTINCT FROM OLD.studio_seen_at AND
        (OLD.studio_seen_at IS NULL OR OLD.studio_seen_at < now() - interval '3 minutes'))
    OR (NEW.pc_seen_at IS DISTINCT FROM OLD.pc_seen_at AND
        (OLD.pc_seen_at IS NULL OR OLD.pc_seen_at <= now() - interval '45 seconds'))
    OR (NEW.render_seen_at IS DISTINCT FROM OLD.render_seen_at AND
        (OLD.render_seen_at IS NULL OR OLD.render_seen_at <= now() - interval '6 minutes'))
  ) EXECUTE FUNCTION notify_admin_media_change();

CREATE FUNCTION notify_admin_media_preview() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM media_processing_alerts WHERE organization_id=NEW.organization_id AND media_asset_id=NEW.id)
     OR EXISTS (SELECT 1 FROM media_derivative_jobs WHERE organization_id=NEW.organization_id AND media_asset_id=NEW.id) THEN
    PERFORM pg_notify('daja_admin_media', NEW.organization_id::text);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER admin_media_preview AFTER UPDATE OF metadata, public_url, status, deleted_at ON media_assets
  FOR EACH ROW WHEN ((NEW.metadata, NEW.public_url, NEW.status, NEW.deleted_at)
    IS DISTINCT FROM (OLD.metadata, OLD.public_url, OLD.status, OLD.deleted_at))
  EXECUTE FUNCTION notify_admin_media_preview();

COMMIT;
