BEGIN;

-- Migration 159 supplied an audit label to sync UUID fields. Keep the queue
-- and its idempotency history intact; resume each outstanding delivery.
UPDATE catalog_deliveries
SET context = context || jsonb_build_object(
      'requestId', id, 'correlationId', 'e8213016-234e-4aae-882a-e41c498fab64'::uuid,
      'migrationSource', 'unpublish-eyewear-159'),
    available_at = now()
WHERE completed_at IS NULL AND projected_at IS NULL
  AND context->>'requestId' = 'unpublish-eyewear-159'
  AND context->>'correlationId' = 'unpublish-eyewear-159';

-- Match the employee and local-day bounds before sorting audit actions.
CREATE INDEX audit_events_workforce_actor_time ON audit_events
  (organization_id, actor_user_id, occurred_at DESC)
  WHERE aggregate_type IN ('product','variant','inventory_balance');

CREATE INDEX catalog_work_sessions_worker_event_time ON catalog_work_sessions
  (organization_id, user_id, (coalesce(finished_at,started_at)));

COMMIT;
