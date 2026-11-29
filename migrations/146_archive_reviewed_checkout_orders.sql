-- Match the reviewed admin rows by number, buyer name, creation second and
-- status without placing customer details or order numbers in source control.
WITH reviewed(fingerprint) AS (
  VALUES
    ('bce01065a9ce2bcbfad173f59b68c0f7b91a97461f91b38cdc1c09daba9dda6c'),
    ('057c8c19b86e7aa1b564df1460fcec7b1a5d670653aa462c944f190913f5de1f'),
    ('d53e603d9344bedf469dd02696bf012fa3337f6799ea09ee66012bc07174498e'),
    ('8251f290eeb171cdd81204e2c5b46edbfb2097857cc75abbdd5410c5496c917f'),
    ('5ce4b2908c227e2fd89d8695bb6d9f8757ebad4ad1c3b68b3ca51ce01340cf63')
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
  jsonb_build_object('deleted_at', deleted_at), 'Owner identified this checkout as a test',
  'reviewed-test-orders-146', 'reviewed-test-orders-146'
FROM archived;
