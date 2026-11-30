BEGIN;

ALTER TABLE privacy_policy_publications
  ADD COLUMN notification_requested_at timestamptz,
  ADD COLUMN notification_requested_by uuid REFERENCES users(id) ON DELETE SET NULL;

-- Retire jobs created by the former publish-and-send flow. A later manual
-- request may reuse an address only if no provider attempt was ever made.
UPDATE policy_notification_deliveries p
SET status = 'failed', last_error = 'Owner request required'
WHERE (p.status = 'queued' OR p.status = 'sending')
  AND NOT EXISTS (
    SELECT 1 FROM email_deliveries e
    WHERE e.deduplication_key = 'privacy:' || p.id::text || ':' || p.normalized_email
      AND (e.attempts > 0 OR e.status = 'sent')
  );
UPDATE email_deliveries SET status = 'expired', retryable = false,
  last_error = 'Owner request required', payload = '{}'::jsonb
WHERE tag = 'privacy-policy-change' AND status IN ('pending', 'sending', 'failed');

-- Reject legacy inserts from overlapping older workers during a rolling release.
ALTER TABLE email_deliveries ADD CONSTRAINT policy_email_requires_manual_request
  CHECK (tag IS DISTINCT FROM 'privacy-policy-change' OR status NOT IN ('pending','sending')
         OR (payload->>'policySendMode' IS NOT DISTINCT FROM 'manual'));

-- Previously queued confirmations already contain rendered HTML and plain text.
UPDATE email_deliveries
SET payload = payload || jsonb_build_object(
  'html', regexp_replace(payload->>'html',
    '<hr><p>Ova poruka potvrđuje prijem zahteva\. O prihvatanju i slanju obavestićemo vas zasebno\.</p>.*(<p style="margin:28px 0 0;color:#71717a;font-size:13px;line-height:1\.6">Sačuvajte ovaj email)', '\1'),
  'text', regexp_replace(payload->>'text',
    '(.*Ova poruka potvrđuje prijem zahteva\. O prihvatanju i slanju porudžbine obavestićemo vas zasebno\.)\n\n.*(\nDajaShop)$', '\1\2')
)
WHERE tag = 'order-confirmation' AND status IN ('pending','sending','failed')
  AND payload->>'html' LIKE '%<hr><p>Ova poruka potvrđuje prijem zahteva.%'
  AND payload->>'text' IS NOT NULL;

COMMIT;
