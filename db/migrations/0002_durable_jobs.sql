ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS jobs_heartbeat_idx
  ON jobs(status, heartbeat_at)
  WHERE status IN ('queued','running');

CREATE INDEX IF NOT EXISTS job_events_job_created_idx
  ON job_events(job_id, created_at DESC);

INSERT INTO schema_migrations(version)
VALUES ('0002_durable_jobs')
ON CONFLICT DO NOTHING;
