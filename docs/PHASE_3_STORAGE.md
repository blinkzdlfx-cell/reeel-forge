# Phase 3 — Private media storage

## Current design

- Neon Object Storage bucket: `reelforge-media`, private access.
- Postgres `assets` rows store object keys and metadata; object bytes never pass through the Worker.
- Browser uploads directly to a short-lived presigned S3 PUT URL.
- Worker verifies completed uploads with `HeadObject`, and issues five-minute presigned downloads only for the authenticated owner.
- The Worker uses path-style S3 addressing against the existing Frankfurt Neon storage endpoint.
- A scheduled cleanup removes abandoned uploads older than 24 hours.
- Asset deletion removes the object and marks the metadata row deleted.

## Worker secrets required

Configure these secret bindings on the production `reelforge` Worker. Never place their values in GitHub or frontend code:

- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_ENDPOINT_URL_S3`
- `AWS_REGION`

The S3 credential must be scoped to the ReelForge Neon main branch with `storage:read` and `storage:write` only. Rotate it if it is exposed. The endpoint and region are branch-specific; do not reuse credentials from another Neon branch.

## Limits and cost guardrails

- Neon Free includes 5 GB Object Storage per project.
- Public network transfer is shared by Postgres, Object Storage, and Functions; the Free allowance is 5 GB per project per month.
- This initial API supports a single presigned PUT up to 5 GB. Multipart uploads (up to the provider's documented 10 GiB object limit) are a follow-up within Phase 3.
- No public bucket, public object URLs, Worker-proxied media bytes, or user-facing storage credentials.

## Migration

Apply `db/migrations/0005_private_media_assets.sql` to the ReelForge main branch before deploying the Worker changes. The migration is additive and preserves existing asset rows.
