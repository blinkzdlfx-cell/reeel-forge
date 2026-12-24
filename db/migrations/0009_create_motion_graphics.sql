create table if not exists create_versions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  version integer not null,
  mode text not null,
  brief text not null,
  aspect_ratio text not null default '16:9',
  fps integer not null default 30,
  target_duration_seconds integer not null default 30,
  style_preset text not null default 'editorial-studio',
  script_json jsonb not null default '{}'::jsonb,
  scenes_json jsonb not null default '[]'::jsonb,
  status text not null default 'draft',
  render_job_id uuid references jobs(id) on delete set null,
  output_asset_id uuid references assets(id) on delete set null,
  retry_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(project_id, version)
);

insert into schema_migrations(version) values ('0009_create_motion_graphics') on conflict do nothing;
