BEGIN;

ALTER TABLE product_regular_price_alert_events ADD COLUMN whatsapp_coupon_checked_at timestamptz;

-- Leave the existing delivery queue intact and start with new price changes.
UPDATE product_regular_price_alert_events SET whatsapp_coupon_checked_at=now()
WHERE created_at>now()-interval '6 hours' AND previous_price_amount>0
  AND current_price_amount>previous_price_amount AND superseded_at IS NULL;

CREATE INDEX product_regular_price_alert_events_coupon_due_idx
  ON product_regular_price_alert_events(organization_id, available_at, id)
  WHERE whatsapp_coupon_checked_at IS NULL AND superseded_at IS NULL
    AND previous_price_amount > 0 AND current_price_amount > previous_price_amount;

CREATE OR REPLACE FUNCTION queue_product_regular_price_alert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.current_price_amount IS DISTINCT FROM NEW.current_price_amount THEN
    -- A consumed coupon event must retain its ID and amounts even if the
    -- separate email scheduler has not yet consumed it.
    UPDATE product_regular_price_alert_events SET superseded_at = now()
    WHERE organization_id = NEW.organization_id AND variant_id = NEW.id
      AND sent_at IS NULL AND superseded_at IS NULL AND whatsapp_coupon_checked_at IS NOT NULL;

    INSERT INTO product_regular_price_alert_events (
      organization_id, variant_id, previous_price_amount, current_price_amount, available_at
    ) VALUES (
      NEW.organization_id, NEW.id, OLD.current_price_amount, NEW.current_price_amount, now() + interval '10 minutes'
    )
    ON CONFLICT (organization_id, variant_id)
      WHERE sent_at IS NULL AND superseded_at IS NULL
    DO UPDATE SET
      current_price_amount = EXCLUDED.current_price_amount,
      available_at = EXCLUDED.available_at,
      created_at = now();
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
