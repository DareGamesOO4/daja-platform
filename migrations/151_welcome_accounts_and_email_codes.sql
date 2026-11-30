BEGIN;

ALTER TABLE newsletter_subscribers
  ADD COLUMN signup_first_name text,
  ADD COLUMN signup_last_name text,
  ADD COLUMN signup_customer_id uuid,
  ADD COLUMN signup_browser_hash text;

CREATE INDEX newsletter_welcome_signup_expiry_idx ON newsletter_subscribers(confirmation_expires_at)
  WHERE signup_first_name IS NOT NULL;

CREATE TABLE customer_email_login_codes (
  customer_id uuid PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  email text NOT NULL,
  verifier text NOT NULL,
  delivery_hash text NOT NULL UNIQUE,
  attempts smallint NOT NULL DEFAULT 0,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE OR REPLACE VIEW email_active_links AS
SELECT t.token_hash, 'potvrda-email-adrese'::text AS tag, t.expires_at
FROM customer_email_verification_tokens t JOIN customers c ON c.id = t.customer_id AND c.organization_id = t.organization_id
WHERE t.used_at IS NULL AND c.active AND c.deleted_at IS NULL
UNION ALL
SELECT t.token_hash, 'promena-lozinke', t.expires_at
FROM customer_password_reset_tokens t JOIN customers c ON c.id = t.customer_id AND c.organization_id = t.organization_id
WHERE t.used_at IS NULL AND c.active AND c.deleted_at IS NULL
UNION ALL
-- A live token may belong to an active coupon subscriber or a legacy pending signup.
SELECT confirmation_token_hash, 'novosti-potvrda', confirmation_expires_at
FROM newsletter_subscribers
WHERE confirmation_token_hash IS NOT NULL AND revoked_at IS NULL
UNION ALL
SELECT token_hash, 'product-alert-confirmation', expires_at FROM product_alert_confirmations WHERE used_at IS NULL
UNION ALL
SELECT t.delivery_hash, 'customer-login-code', t.expires_at
FROM customer_email_login_codes t JOIN customers c ON c.id = t.customer_id
WHERE t.attempts < 5 AND c.active AND c.deleted_at IS NULL
  AND c.email_verified AND c.normalized_email = t.email;

COMMIT;
