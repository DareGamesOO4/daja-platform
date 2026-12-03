BEGIN;

ALTER TABLE email_sender_limits ADD COLUMN consecutive_logins smallint NOT NULL DEFAULT 0;
CREATE TABLE ses_feedback_webhooks (
  topic_arn text PRIMARY KEY,
  subscription_changed_at timestamptz NOT NULL,
  subscribed boolean NOT NULL,
  active_since timestamptz,
  sqs_drained_at timestamptz
);

COMMIT;
