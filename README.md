# ReelForge

ReelForge is a private, owner-operated web application with three distinct video products:

- **WATCH** — understand a video, save its timestamped timeline, and ask questions later.
- **EDIT** — transform existing footage through AI-assisted, non-destructive editing.
- **CREATE** — generate motion-graphics videos from an idea without requiring a video upload.

## Canonical documentation

The single source of truth for product behavior, architecture, free-tier constraints, security, and build phases is [docs/MASTER_SPEC.md](docs/MASTER_SPEC.md).

## Current status

Phase 1 foundation is under implementation on the phase-1-foundation branch. The dashboard, owner-session API, Worker configuration, database migration, and CI workflow have been added. A temporary setup page is live at https://reelforge.blinkzdlfx.workers.dev while the production build connection and Worker secrets are configured. The app is not yet ready for sign-in or video work.

## Core architecture

- Cloudflare Workers + Static Assets — frontend hosting and lightweight API.
- Neon Postgres — durable application and job state.
- Neon Object Storage — private source and output media.
- GitHub Actions — FFmpeg, ffprobe, AI calls, and HyperFrames processing.
- Cloudflare Workers AI — transcription within the free daily quota.
- Gemini API Free — only when its Free-tier data-use terms are explicitly accepted.

No paid plan or service may be enabled without explicit owner approval.

## Safe deployment

Deploy with `npm run deploy`. Its `predeploy` hook verifies the live Neon schema before Wrangler can publish a Worker version. Set `DATABASE_URL` (or `NEON_DATABASE_URL`) to the direct Neon connection string and configure Wrangler authentication first. Do not bypass this check with a direct `wrangler deploy`. The Worker also blocks API and scheduled work with a clear schema-mismatch response if the live database is behind.
