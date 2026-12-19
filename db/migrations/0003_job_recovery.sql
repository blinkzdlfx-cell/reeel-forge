ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10);

ALTER TABLE job_events
  ADD COLUMN IF NOT EXISTS callback_id text;

CREATE UNIQUE INDEX IF NOT EXISTS job_events_callback_id_uidx
  ON job_events(callback_id) WHERE callback_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS jobs_recovery_idx
  ON jobs(status, heartbeat_at, updated_at)
  WHERE status IN ('queued','running');

INSERT INTO schema_migrations(version)
VALUES ('0003_job_recovery_and_callback_deduplication')
ON CONFLICT DO NOTHING;
