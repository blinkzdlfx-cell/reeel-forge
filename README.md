# ReelForge

ReelForge is a private, owner-operated web application with three distinct video products:

- **WATCH** — understand a video, save its timestamped timeline, and ask questions later.
- **EDIT** — transform existing footage through AI-assisted, non-destructive editing.
- **CREATE** — generate motion-graphics videos from an idea without requiring a video upload.

## Canonical documentation

The single source of truth for product behavior, architecture, free-tier constraints, security, and build phases is:

**[ReelForge Master Specification](docs/MASTER_SPEC.md)**

Read that document before changing the architecture or implementing a feature. Older notes are superseded by it.

## Current status

The project is being rebuilt phase by phase. Do not assume that a feature is implemented because it appears in the specification. The master specification records the repository audit and the actual implementation gates.

## Core architecture

- Cloudflare Workers + Static Assets — frontend hosting and lightweight API.
- Neon Postgres — durable application and job state.
- Neon Object Storage — private source and output media.
- GitHub Actions — FFmpeg, ffprobe, AI calls, and HyperFrames processing.
- Cloudflare Workers AI — transcription within the free daily quota.
- Gemini API Free — only when its Free-tier data-use terms are explicitly accepted.

No paid plan or service may be enabled without explicit owner approval.
