BEGIN;

ALTER TABLE catalog_bulk_jobs DROP CONSTRAINT catalog_bulk_jobs_status_check;
ALTER TABLE catalog_bulk_jobs ADD CONSTRAINT catalog_bulk_jobs_status_check
  CHECK (status IN ('scheduled','queued','running','completed','completed_with_errors','cancelled'));
CREATE INDEX catalog_bulk_scheduled ON catalog_bulk_jobs(next_run_at)
  WHERE status='scheduled';

CREATE FUNCTION notify_catalog_bulk_queue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('daja_catalog_bulk_wake', 'queue');
  RETURN NULL;
END;
$$;

-- PostgreSQL delivers these after commit, when both the job and its items are visible.
CREATE TRIGGER catalog_bulk_created AFTER INSERT ON catalog_bulk_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION notify_catalog_bulk_queue();
CREATE TRIGGER catalog_bulk_deadline_changed AFTER UPDATE OF next_run_at, status ON catalog_bulk_jobs
  FOR EACH ROW WHEN (
    NEW.next_run_at < OLD.next_run_at OR
    (OLD.status IN ('scheduled','queued','running') AND NEW.status NOT IN ('scheduled','queued','running'))
  ) EXECUTE FUNCTION notify_catalog_bulk_queue();

COMMIT;
