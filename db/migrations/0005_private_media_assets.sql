ALTER TABLE assets
  ADD COLUMN IF NOT EXISTS bucket_name text NOT NULL DEFAULT 'reelforge-media',
  ADD COLUMN IF NOT EXISTS original_filename text,
  ADD COLUMN IF NOT EXISTS upload_status text NOT NULL DEFAULT 'ready'
    CHECK (upload_status IN ('pending','uploading','ready','failed','deleted')),
  ADD COLUMN IF NOT EXISTS uploaded_at timestamptz,
  ADD COLUMN IF NOT EXISTS upload_id text,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

CREATE INDEX IF NOT EXISTS assets_project_created_idx
  ON assets(project_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS assets_upload_cleanup_idx
  ON assets(upload_status, created_at)
  WHERE upload_status IN ('pending','uploading');

INSERT INTO schema_migrations(version)
VALUES ('0005_private_media_assets')
ON CONFLICT DO NOTHING;
