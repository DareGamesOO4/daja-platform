-- Match the reviewed admin rows by number, buyer name, creation second and
-- status without placing customer details or order numbers in source control.
WITH reviewed(fingerprint) AS (
  VALUES ('4fc38bfb8afac7d89e09a36074c7a1cc429816dc50384dfd1c3d970bb324a64c')
), archived AS (
  UPDATE orders o
  SET deleted_at=now(), updated_at=now(), version=o.version+1
  FROM reviewed r
  WHERE o.organization_id='00000000-0000-4000-8000-000000000101' AND o.deleted_at IS NULL
    AND encode(sha256(convert_to(concat_ws('|', o.display_id,
      btrim(o.customer_payload->>'name'), btrim(o.customer_payload->>'surname'),
      to_char(o.created_at AT TIME ZONE 'Europe/Belgrade', 'YYYY-MM-DD HH24:MI:SS'),
      o.status), 'UTF8')), 'hex')=r.fingerprint
  RETURNING o.organization_id, o.id, o.deleted_at
)
INSERT INTO audit_events (
  organization_id, aggregate_type, aggregate_id, operation, before_payload, after_payload,
  reason, correlation_id, request_id
)
SELECT organization_id, 'order', id, 'order.archive', jsonb_build_object('deleted_at', NULL),
  jsonb_build_object('deleted_at', deleted_at), 'Shop owner requested archival of this order',
  'reviewed-order-148', 'reviewed-order-148'
FROM archived;
