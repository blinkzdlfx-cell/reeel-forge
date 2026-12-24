create table if not exists edit_plans (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  source_asset_id uuid not null references assets(id) on delete cascade,
  style_reference_asset_id uuid references assets(id) on delete set null,
  version integer not null,
  mode text not null,
  instruction text,
  plan_json jsonb not null,
  validation_status text not null default 'valid',
  approval_status text not null default 'pending_review',
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  unique(project_id, version)
);

create table if not exists edit_versions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  edit_plan_id uuid not null references edit_plans(id) on delete cascade,
  render_job_id uuid references jobs(id) on delete set null,
  output_asset_id uuid references assets(id) on delete set null,
  preview_asset_id uuid references assets(id) on delete set null,
  status text not null default 'draft',
  duration_seconds numeric(12,3),
  created_at timestamptz not null default now()
);

insert into schema_migrations(version) values ('0008_edit_projects_and_plans') on conflict do nothing;
