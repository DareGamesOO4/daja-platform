BEGIN;

CREATE FUNCTION wake_email_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A single wake per committed transaction, including bulk inserts and manual retries.
  PERFORM pg_notify('daja_email_ready', '');
  RETURN NULL;
END;
$$;

CREATE TRIGGER email_queue_wakeup
  AFTER INSERT OR UPDATE OF status, available_at ON email_deliveries
  FOR EACH ROW WHEN (NEW.status = 'pending')
  EXECUTE FUNCTION wake_email_dispatch();

COMMIT;
