# Worker API

The Worker owns authentication and private API routing. Static site files are served through the configured Workers Static Assets binding.

Runtime secrets (never commit values):

- `OWNER_PASSWORD`
- `SESSION_SECRET`
- `DATABASE_URL`

The Worker uses the Neon serverless HTTP driver. Apply the SQL migration in `db/migrations` before enabling owner login.
