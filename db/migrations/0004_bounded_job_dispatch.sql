ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS dispatch_attempts integer NOT NULL DEFAULT 0 CHECK (dispatch_attempts BETWEEN 0 AND 10);

CREATE INDEX IF NOT EXISTS jobs_dispatch_recovery_idx
  ON jobs(status, updated_at, dispatch_attempts)
  WHERE status = 'queued';

INSERT INTO schema_migrations(version)
VALUES ('0004_bounded_job_dispatch')
ON CONFLICT DO NOTHING;
