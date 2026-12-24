create table if not exists login_attempts (
  ip_hash text primary key,
  failed_count integer not null default 0,
  window_started_at timestamptz not null default now(),
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists usage_records (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references app_owner(id),
  job_id uuid references jobs(id) on delete set null,
  provider text not null,
  metric text not null,
  quantity numeric(14,4) not null,
  unit text not null,
  period_key text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_usage_records_period on usage_records(provider, metric, period_key);

alter table jobs add column if not exists gemini_consent_accepted boolean not null default false;
alter table jobs add column if not exists gemini_consent_recorded_at timestamptz;
alter table assets add column if not exists retention_expires_at timestamptz;

insert into schema_migrations(version) values ('0006_security_usage_and_consent') on conflict do nothing;
