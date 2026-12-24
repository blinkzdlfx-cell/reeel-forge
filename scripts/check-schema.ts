import { neon } from "@neondatabase/serverless";

const databaseUrl = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
if (!databaseUrl) {
  console.error("[schema-check] DATABASE_URL / NEON_DATABASE_URL is required; refusing to continue.");
  process.exit(1);
}

const requiredVersion = 9;
const requiredMigrations = [
  "0006_security_usage_and_consent",
  "0007_watch_intelligence",
  "0008_edit_projects_and_plans",
  "0009_create_motion_graphics",
];

try {
  const sql = neon(databaseUrl);
  const rows = await sql`
    select
      coalesce(max(substring(version from '^[0-9]{4}')::int), 0) as schema_version,
      coalesce(array_agg(version), array[]::text[]) as versions,
      to_regclass('public.usage_records') is not null as usage_records,
      to_regclass('public.login_attempts') is not null as login_attempts,
      to_regclass('public.video_metadata') is not null as video_metadata,
      to_regclass('public.watch_analyses') is not null as watch_analyses,
      to_regclass('public.edit_plans') is not null as edit_plans,
      to_regclass('public.edit_versions') is not null as edit_versions,
      to_regclass('public.create_versions') is not null as create_versions,
      exists(select 1 from information_schema.columns where table_schema='public' and table_name='assets' and column_name='retention_expires_at') as retention_expires_at
    from schema_migrations
  `;
  const row = rows[0] as Record<string, unknown> | undefined;
  const versions = Array.isArray(row?.versions) ? row.versions.map(String) : [];
  const missingMigrations = requiredMigrations.filter((version) => !versions.includes(version));
  const requiredObjects = ["usage_records", "login_attempts", "video_metadata", "watch_analyses", "edit_plans", "edit_versions", "create_versions", "retention_expires_at"];
  const missingObjects = requiredObjects.filter((name) => row?.[name] !== true);
  const currentVersion = Number(row?.schema_version || 0);

  if (currentVersion < requiredVersion || missingMigrations.length || missingObjects.length) {
    console.error("[schema-check] BLOCKED: database schema is not ready.");
    console.error(JSON.stringify({ currentVersion, requiredVersion, missingMigrations, missingObjects }, null, 2));
    process.exit(1);
  }

  console.log(`[schema-check] OK: production database schema v${currentVersion} satisfies required v${requiredVersion}.`);
} catch (error) {
  console.error("[schema-check] BLOCKED: unable to verify database schema.", error);
  process.exit(1);
}
