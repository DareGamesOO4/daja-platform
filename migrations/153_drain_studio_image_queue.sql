BEGIN;
ALTER TABLE media_worker_settings ADD COLUMN drain_image_queue boolean NOT NULL DEFAULT false;
INSERT INTO media_worker_settings (organization_id,drain_image_queue)
SELECT id,true FROM organizations WHERE id='00000000-0000-4000-8000-000000000101'
ON CONFLICT (organization_id) DO UPDATE SET drain_image_queue=true;
COMMIT;
