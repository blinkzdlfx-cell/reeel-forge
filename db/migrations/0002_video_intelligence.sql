-- ReelForge Phase 2 foundation: transcript-first video intelligence records.
-- Apply with the Neon migration workflow after confirming the correct ReelForge project.
-- This migration is additive and idempotent.

CREATE TABLE IF NOT EXISTS videos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  source_object_key text NOT NULL,
  original_filename text,
  mime_type text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes > 0),
  duration_ms bigint CHECK (duration_ms IS NULL OR duration_ms >= 0),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  frame_rate numeric(8,3) CHECK (frame_rate IS NULL OR frame_rate > 0),
  has_audio boolean,
  checksum_sha256 text,
  status text NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('uploaded', 'processing', 'ready', 'failed', 'archived')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS videos_status_created_idx
  ON videos (status, created_at DESC);

CREATE TABLE IF NOT EXISTS video_processing_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id uuid NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  workflow_instance_id text UNIQUE,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'awaiting_approval', 'completed', 'failed', 'cancelled')),
  current_stage text NOT NULL DEFAULT 'validating'
    CHECK (current_stage IN (
      'validating', 'audio_preparation', 'transcribing', 'transcript_review',
      'semantic_segmentation', 'visual_sampling', 'visual_analysis',
      'alignment', 'edit_plan_ready', 'awaiting_approval', 'completed'
    )),
  progress_percent smallint CHECK (progress_percent IS NULL OR progress_percent BETWEEN 0 AND 100),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code text,
  error_message text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS video_processing_jobs_video_created_idx
  ON video_processing_jobs (video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS video_processing_jobs_status_updated_idx
  ON video_processing_jobs (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS video_transcripts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id uuid NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  job_id uuid REFERENCES video_processing_jobs(id) ON DELETE SET NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  provider text NOT NULL,
  model text,
  language_code text,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'ready', 'needs_review', 'failed')),
  full_text text NOT NULL DEFAULT '',
  provider_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (video_id, version)
);

CREATE INDEX IF NOT EXISTS video_transcripts_video_current_idx
  ON video_transcripts (video_id, is_current);

CREATE TABLE IF NOT EXISTS video_transcript_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transcript_id uuid NOT NULL REFERENCES video_transcripts(id) ON DELETE CASCADE,
  segment_index integer NOT NULL CHECK (segment_index >= 0),
  start_ms bigint NOT NULL CHECK (start_ms >= 0),
  end_ms bigint NOT NULL CHECK (end_ms >= start_ms),
  text text NOT NULL,
  speaker_label text,
  confidence numeric(5,4) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  segment_kind text NOT NULL DEFAULT 'speech'
    CHECK (segment_kind IN ('speech', 'non_speech', 'music', 'unknown')),
  edited_by_owner boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (transcript_id, segment_index)
);

CREATE INDEX IF NOT EXISTS video_transcript_segments_time_idx
  ON video_transcript_segments (transcript_id, start_ms, end_ms);

CREATE TABLE IF NOT EXISTS video_semantic_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transcript_id uuid NOT NULL REFERENCES video_transcripts(id) ON DELETE CASCADE,
  segment_index integer NOT NULL CHECK (segment_index >= 0),
  start_ms bigint NOT NULL CHECK (start_ms >= 0),
  end_ms bigint NOT NULL CHECK (end_ms >= start_ms),
  label text NOT NULL,
  summary text NOT NULL,
  importance_score numeric(5,4) CHECK (importance_score IS NULL OR importance_score BETWEEN 0 AND 1),
  selection_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  source_segment_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (transcript_id, segment_index)
);

CREATE INDEX IF NOT EXISTS video_semantic_segments_time_idx
  ON video_semantic_segments (transcript_id, start_ms, end_ms);

CREATE TABLE IF NOT EXISTS video_scenes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id uuid NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  job_id uuid REFERENCES video_processing_jobs(id) ON DELETE SET NULL,
  scene_index integer NOT NULL CHECK (scene_index >= 0),
  start_ms bigint NOT NULL CHECK (start_ms >= 0),
  end_ms bigint NOT NULL CHECK (end_ms >= start_ms),
  detection_method text NOT NULL,
  confidence numeric(5,4) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (video_id, job_id, scene_index)
);

CREATE INDEX IF NOT EXISTS video_scenes_video_time_idx
  ON video_scenes (video_id, start_ms, end_ms);

CREATE TABLE IF NOT EXISTS video_visual_samples (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id uuid NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  job_id uuid REFERENCES video_processing_jobs(id) ON DELETE SET NULL,
  semantic_segment_id uuid REFERENCES video_semantic_segments(id) ON DELETE SET NULL,
  scene_id uuid REFERENCES video_scenes(id) ON DELETE SET NULL,
  timestamp_ms bigint NOT NULL CHECK (timestamp_ms >= 0),
  image_object_key text NOT NULL,
  selection_reason text NOT NULL,
  sample_kind text NOT NULL
    CHECK (sample_kind IN ('transcript_targeted', 'scene_change', 'coverage', 'manual')),
  visual_summary text,
  confidence numeric(5,4) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS video_visual_samples_video_time_idx
  ON video_visual_samples (video_id, timestamp_ms);

CREATE TABLE IF NOT EXISTS video_edit_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id uuid NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  job_id uuid REFERENCES video_processing_jobs(id) ON DELETE SET NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'awaiting_approval', 'approved', 'rejected', 'applied')),
  plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  rationale text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (video_id, version)
);

CREATE INDEX IF NOT EXISTS video_edit_plans_video_created_idx
  ON video_edit_plans (video_id, created_at DESC);
