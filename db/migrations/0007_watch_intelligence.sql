create table if not exists video_metadata (
  asset_id uuid primary key references assets(id) on delete cascade,
  duration_seconds numeric(12,3),
  byte_size bigint,
  container_format text,
  video_codec text,
  audio_codec text,
  width integer,
  height integer,
  rotation integer default 0,
  fps numeric(8,3),
  has_audio boolean not null default false,
  sha256 text,
  raw_ffprobe jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists watch_analyses (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  asset_id uuid not null references assets(id) on delete cascade,
  latest_job_id uuid references jobs(id) on delete set null,
  status text not null default 'pending',
  summary text,
  important_moments jsonb not null default '[]'::jsonb,
  unified_timeline jsonb not null default '[]'::jsonb,
  uncertainty_notes jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(project_id, asset_id)
);

create table if not exists transcripts (
  id uuid primary key default gen_random_uuid(),
  analysis_id uuid not null references watch_analyses(id) on delete cascade,
  version integer not null default 1,
  language text,
  provider text not null,
  is_active boolean not null default true,
  source_kind text not null default 'asr',
  created_at timestamptz not null default now(),
  unique(analysis_id, version)
);

create table if not exists transcript_segments (
  id uuid primary key default gen_random_uuid(),
  transcript_id uuid not null references transcripts(id) on delete cascade,
  segment_index integer not null,
  start_ms integer not null,
  end_ms integer not null,
  text text not null,
  confidence numeric(5,4),
  speaker_label text,
  uncertainty_flag boolean not null default false,
  edited_by_owner boolean not null default false,
  unique(transcript_id, segment_index)
);

create index if not exists idx_transcript_segments_time on transcript_segments(transcript_id, start_ms);

create table if not exists semantic_segments (
  id uuid primary key default gen_random_uuid(),
  analysis_id uuid not null references watch_analyses(id) on delete cascade,
  transcript_version integer not null,
  kind text not null,
  title text not null,
  summary text,
  start_ms integer not null,
  end_ms integer not null,
  evidence_segment_ids jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists video_scenes (
  id uuid primary key default gen_random_uuid(),
  analysis_id uuid not null references watch_analyses(id) on delete cascade,
  scene_index integer not null,
  start_ms integer not null,
  end_ms integer not null,
  thumbnail_asset_id uuid references assets(id) on delete set null,
  unique(analysis_id, scene_index)
);

create table if not exists visual_observations (
  id uuid primary key default gen_random_uuid(),
  analysis_id uuid not null references watch_analyses(id) on delete cascade,
  timestamp_ms integer not null,
  selection_reason text not null,
  frame_asset_id uuid references assets(id) on delete set null,
  observation text,
  confidence numeric(5,4),
  uncertainty_flag boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists watch_qa (
  id uuid primary key default gen_random_uuid(),
  analysis_id uuid not null references watch_analyses(id) on delete cascade,
  question text not null,
  answer text not null,
  citations jsonb not null default '[]'::jsonb,
  provider text not null,
  created_at timestamptz not null default now()
);

insert into schema_migrations(version) values ('0007_watch_intelligence') on conflict do nothing;
