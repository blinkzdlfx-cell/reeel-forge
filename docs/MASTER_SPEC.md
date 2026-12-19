# ReelForge — Master Product, Architecture and Build Specification

**Status:** Canonical source of truth  
**Reviewed:** 19 December 2026  
**Repository:** https://github.com/blinkzdlfx-cell/reeel-forge  
**Default branch at review:** main  
**Owner model:** One-owner private web application, with a future copyable template

This document consolidates the original ReelForge build brief, the product-experience specification, the earlier video-intelligence pipeline specification recovered from Git history, and the current official provider documentation reviewed on 19 December 2026. If an older project note conflicts with this document, this document governs unless the owner explicitly changes the decision.

---

## 1. Final decisions

1. Build one application containing three distinct products: **WATCH**, **EDIT**, and **CREATE**. They share infrastructure, but not their workflows or definitions of success.
2. Use **Cloudflare Workers with Static Assets** for the web application and lightweight API. Do not use Cloudflare Pages.
3. Use **Neon Postgres** as the durable source of truth for projects, job state, checkpoints, transcripts, timelines, edit plans, versions, and usage records.
4. Use **Neon Object Storage** for original uploads, temporary media, thumbnails, and finished exports. Keep storage behind a small adapter so it can be replaced later.
5. Use **GitHub Actions** as the initial media-processing engine. FFmpeg, ffprobe, HyperFrames, and the WATCH / EDIT / CREATE processing scripts run on GitHub-hosted runners.
6. Do **not** use Cloudflare Workflows in the initial architecture. The current Free-plan documentation shows 10 ms of CPU time per Workflow step but unlimited wall-clock duration per step; waiting on network I/O does not consume CPU. Therefore, the 10 ms limit does not make Workflows unusable for orchestration. We are not selecting them because adding a second orchestration layer alongside GitHub Actions and Neon would duplicate coordination and recovery responsibilities. GitHub Actions is already the processing engine specified in the original brief, and Neon remains the durable source of truth. Reconsider Workflows only if orchestration complexity later outgrows this design; if adopted, use them for lightweight coordination, not FFmpeg or rendering.
7. Do not treat Neon as a background execution engine. Neon stores durable job state; GitHub Actions executes jobs.
8. Use Cloudflare Workers AI Whisper large-v3-turbo only within its current free daily Neuron allowance. Do not enable a paid Workers plan.
9. Gemini API Free is technically available for limited models, but its data-use terms matter: free-tier prompts and responses may be used to improve Google products. Do not send private footage, transcripts, or confidential ideas without clear owner consent. Paid Gemini tiers are outside the no-card/free-only constraint.
10. Use HyperFrames' open-source CLI for code-generated motion graphics. Pin a tested version and use GitHub Actions for rendering. Do not use Remotion.
11. No paid plan, paid API, paid model, or paid storage is to be activated without explicit owner approval. The default is to stop when a free allowance is exhausted, not to upgrade automatically.
12. Build one phase at a time. After each phase, provide simple phone-based test steps and wait for the owner's approval before starting the next phase.

## 2. Non-negotiable working rules

- The owner works from a phone. Setup and testing instructions must be possible through a mobile browser.
- Never ask the owner to run terminal commands on a personal computer. Use GitHub Actions for tasks requiring a terminal.
- Check current official documentation before adding a package, model, API, endpoint, or provider. Pin tested dependency versions.
- Never put secrets in source code, commits, browser bundles, workflow logs, or generated HTML.
- Never represent a mock, static panel, or placeholder as a working feature.
- Preserve the original upload and all approved versions. AI suggestions must not silently overwrite user work.
- Ask only for information that materially changes the result. Natural-language instructions are the primary interface; automatic behavior is the default.
- Report real progress, uncertainty, failures, limits, and costs. Do not invent percentage progress or claim a render completed before it did.
- Keep names, colours, model IDs, limits, retention settings, and feature flags in a central configuration file.
- The repository is public. Source code and workflow logs may be visible to others. Never log media, transcripts, prompts, file names, signed URLs, or AI responses.

## 3. Product definition

ReelForge is a video understanding, editing, and motion-graphics application. It has three separate product experiences.

### WATCH — understand and remember a video

**Input:** An uploaded video.  
**Promise:** ReelForge analyses the video once, saves a timestamped understanding, and lets the owner ask questions about it later.  
**Output:** A searchable timeline, summary, important moments, and chat grounded in saved evidence. WATCH does not silently edit or render the source.

Processing sequence:

1. Register the video and run ffprobe before content analysis. Record duration, file size, container/format, video dimensions, rotation, frame rate, and audio-stream presence. Reject unreadable or unsupported inputs and inputs over configured limits.
2. Preserve the original object. Calculate a checksum where practical.
3. Extract audio. Split long audio into overlapping chunks and preserve each chunk's offset in the original timeline. Skip transcription when there is no audio.
4. Produce a timestamped transcript. Preserve original wording, language, uncertainty, and provider confidence where available. Do not invent words or timestamps.
5. Save and expose the transcript as soon as it is ready. Automatic mode may continue analysis without forcing the owner through an approval screen. Guided/manual users can review and correct it. If a correction changes meaning or timing, invalidate only dependent analysis and recompute affected stages.
6. Segment the transcript into topics, questions, hooks, claims, calls to action, pauses, and other useful semantic sections.
7. Select visual evidence around transcript boundaries, key phrases, topic changes, and likely edit points. Also detect scene changes and take sparse coverage frames across the full video (initial target: one every 15–30 seconds; short videos may use denser coverage).
8. Align visual samples to the transcript timeline. Record why each frame was selected and how confident the relationship is. Keep uncertainty explicit.
9. Save one unified timeline containing timestamps, transcript segments, speaker labels only where supported, audio observations, scenes, visual observations, and uncertainty markers.
10. Answer later questions from the saved timeline, with timestamps. Re-check frames only when useful and only while the original remains available.

Important edge cases: no audio, music-only audio, silence, poor audio, overlapping speakers, mixed languages, Nigerian English/Pidgin, speech over B-roll, fast cuts, and long recordings. A transcript is the first semantic map, not the only source of truth. Silent actions, title cards, and visual events must still be discoverable through scene detection and sparse visual coverage.

### EDIT — transform an existing video

**Input:** An uploaded source video and optional instructions or style-reference video.  
**Promise:** Turn existing footage into a requested version without requiring the owner to perform every edit manually.  
**Output:** A non-destructive, versioned edit project and approved export.

Processing and interaction:

- Run ffprobe first and understand the source audio and visuals.
- Interpret the owner's natural-language goal. If no goal is given, propose a conservative polished version that preserves meaning and key moments. Do not assume a social platform or aggressively remove content.
- Generate a structured edit plan: candidate cuts, silence/filler handling, captions, titles, crop/aspect ratio, pacing, and possible short clips.
- Validate the plan as strict JSON against an application schema. Reject malformed or unsafe instructions.
- Show the proposal and preview before final rendering. The owner can accept, reject, or adjust individual choices.
- Require explicit approval before final rendering. Never overwrite the original.
- Support manual timeline controls, transcript-linked selection, in/out points, caption styling, layers, crop, and output settings.
- A change such as “make captions bigger” creates a new version and preserves the previous approved version.
- A style reference may inform pacing, caption treatment, layout, and broad visual language. Do not copy its footage, music, logos, or other protected assets.

FFmpeg handles media probing, audio preparation, cuts, scaling, and subtitle rendering. HyperFrames may handle generated titles, graphics, and motion compositions. The two tools have distinct roles and should be combined only where useful.

**Timing accuracy requirement:** The reviewed Whisper model documentation exposes timestamped segments and WebVTT output, but does not establish a guaranteed word-level alignment contract. Do not claim word-by-word captions are accurate until a real test or a separately documented aligner proves per-word timings. Segment/phrase captions are the safe initial behavior. Do not manufacture word timings by evenly distributing words across a sentence.

### CREATE — make a motion-graphics video from an idea

**Input:** A natural-language idea, target duration, aspect ratio (9:16, 16:9, or 1:1), style preset, and optional owner-supplied logo/images. No video upload is required.  
**Promise:** Turn an idea into a designed, animated video.  
**Output:** A versioned motion-graphics project and rendered MP4.

Processing and interaction:

1. Interpret the brief and choose a sensible structure, style, pacing, and scene count.
2. Draft a script and scene plan.
3. Automatic mode may proceed with sensible defaults for clear, low-risk briefs. Guided mode offers script/storyboard review. Manual mode exposes scene order, timing, typography, colours, assets, and animation controls.
4. Generate visuals primarily with code: HTML, CSS, text, shapes, SVG, icons, and charts. Do not require stock media for the silent-motion-graphics foundation.
5. Generate one HTML composition per scene or a structured composition that can be rendered predictably.
6. Validate and lint generated scene code before rendering.
7. Render through the pinned HyperFrames CLI and FFmpeg.
8. If a scene fails, return a bounded diagnostic to the generation step and retry no more than three times. Report the actual failure if it remains unsuccessful.
9. Store the resulting MP4 and project version in Neon Object Storage. Never use GitHub artifacts or caches for user videos or rendered results.
10. Optional voice-over is a later addition and must use a verified no-card/free provider or remain disabled. Music is owner-supplied unless licensing is explicitly established.

## 4. Shared interaction model

Each product supports three flexible levels of involvement:

- **Automatic / Just do it:** The default. The owner supplies the input and instruction; ReelForge uses safe defaults and does the work.
- **Guided / Work with me:** ReelForge proposes important choices in plain language. The owner can accept, reject, or adjust them.
- **Manual / Let me control it:** Expose the transcript, timeline, scene selection, edit points, parameters, and direct controls.

These are not separate products or permanent user categories. The owner can move between them at any point without losing work. Advanced controls should be progressively disclosed, not hidden permanently. Avoid rigid questionnaires and unnecessary approval screens. Approval is required before consequential final rendering or applying source-derived edits, not before every routine analysis step.

## 5. Approved architecture

| Layer | Responsibility | Must not do |
|---|---|---|
| Cloudflare Worker | Owner login/session, API, upload authorization/signing, job creation/dispatch, status, signed callbacks | Run FFmpeg, render video, proxy large media, or perform long CPU-heavy work |
| Cloudflare Static Assets | Serve the React/Vite frontend from the Worker deployment | Become a separate Pages deployment |
| Neon Postgres | Durable source of truth for projects, assets, jobs, stages, checkpoints, transcripts, scenes, plans, versions, usage | Execute FFmpeg or act as the background runner |
| Neon Object Storage | Private originals, audio chunks, frame samples, temporary files, exports | Be treated as unlimited storage or as an event queue |
| GitHub Actions | Run FFmpeg/ffprobe, model calls, analysis scripts, HyperFrames, rendering, cleanup and migrations | Store user media in repository, artifacts, or caches |
| Cloudflare Workers AI | Whisper transcription within free daily quota | Automatically upgrade or continue paid usage |
| Gemini API Free | Optional planning/analysis/code generation when the owner has accepted its Free-tier data-use terms | Receive private content silently |
| HyperFrames CLI | HTML/CSS/JS motion-graphics rendering to MP4 | Use hosted cloud rendering or an unpinned moving CLI version |

### Job lifecycle

1. The frontend asks the Worker for an upload authorization or a new job.
2. The Worker authenticates the owner, validates the request, writes a queued job to Neon, and dispatches the matching GitHub Actions workflow with only the opaque job ID.
3. The workflow retrieves the authorized job payload and time-limited object URLs from the Worker. Credentials never go to the browser or generated scene code.
4. The workflow atomically claims the job. Duplicate dispatches must not process the same job twice.
5. The workflow executes one or more idempotent stages and saves checkpoints after completed work.
6. Progress is sent to an authenticated callback. Callbacks are signed, timestamped, idempotent, and reject replays.
7. The Worker updates Neon; the frontend reads the current job state and restores it when the owner returns.
8. Failures can be retried from the last durable checkpoint. Cancellation, timeout, and useful error states are required.

Use separate workflows: watch.yml, edit.yml, create.yml, cleanup.yml, migrate.yml, and a CI workflow. A scheduled recovery task may be included in maintenance/cleanup to redispatch stale queued jobs; it is a safety net, not the primary dispatch mechanism.

### Data model

At minimum, model these concepts in Postgres:

- owner/settings
- projects
- assets and object keys
- processing jobs and product-specific stages
- job events/checkpoints/attempts
- video metadata from ffprobe
- transcript versions and timestamped transcript segments
- semantic segments
- scenes and visual samples
- edit plans and approvals
- project/edit versions and rendered exports
- usage counters and cleanup/retention records

Use explicit product job types and stages. Do not collapse everything into a generic “AI video” job.

## 6. Storage and upload decisions

- Use a private Neon Object Storage bucket. The browser must never receive Neon access keys.
- Use a Worker signing endpoint to issue short-lived, object-scoped presigned URLs. Authorize the exact object key before signing it; never sign an arbitrary browser-supplied key.
- Use Uppy with Neon’s documented S3 multipart/signing flow for resumable browser uploads. Add recovery after page reload. Configure bucket CORS for the actual app origin and expose the headers required by the uploader.
- Neon Object Storage uses path-style S3 addressing; configure the AWS SDK with forcePathStyle enabled.
- Upload large files directly from the browser to Neon. Do not send video bytes through the Worker. Cloudflare Free Worker request bodies are limited to 100 MB; direct-to-Neon uploads avoid that Worker body limit.
- Neon documents a 5 GiB maximum single-request object and 10 GiB multipart object, but those are technical ceilings, not recommended ReelForge upload sizes. The Free bucket is only 5 GB total, and the GitHub runner has limited temporary disk. Set a conservative configurable application upload cap and duration cap, then adjust only after an end-to-end benchmark.
- Neon Object Storage has no bucket notifications and its lifecycle rules are stored but not enforced. Do not rely on S3 notifications to start jobs or on lifecycle rules to delete files. The explicit cleanup workflow must delete temporary objects and originals according to the configured retention policy.
- Neon Free public network transfer is shared by Postgres, Object Storage, and Neon Functions. Downloads from Neon to GitHub Actions and downloads of exports to the browser consume this allowance. Minimize duplicate downloads and show storage/transfer usage.
- Keep all storage operations behind a small adapter so the storage provider can be changed later without rewriting product logic.

The Neon Object Storage documentation lists Frankfurt (aws-eu-central-1) and Singapore (aws-ap-southeast-1), as well as US regions, as supported regions. If a new ReelForge project is created for this design, prefer Frankfurt if it is available during project creation. Do not reuse another project without explicit owner approval.

## 7. Free-tier operating envelope (reviewed 19 December 2026)

These are published allowances, not a promise of unlimited production capacity. Recheck official documentation before implementation and whenever a provider changes its plans.

| Service | Current relevant free allowance / constraint | ReelForge decision |
|---|---|---|
| Cloudflare Workers Free | 100,000 requests/day; 10 ms CPU per request; 128 MB memory; 50 subrequests/request | Keep Worker endpoints lightweight. Network wait time is not CPU time. |
| Cloudflare Workflows Free (not selected) | 10 ms CPU per step; unlimited wall-clock duration per step; 100,000 executions/day shared with Workers; 100 concurrent instances; 3-day state/log retention | Technically viable for lightweight orchestration, but omitted to avoid a second orchestrator. |\n| Cloudflare Worker request body | 100 MB on Free | Do not proxy video uploads through the Worker. |
| Cloudflare Workers AI | 10,000 Neurons/day shared across Workers AI models; resets daily at 00:00 UTC | Stop or defer when exhausted. |
| Whisper large-v3-turbo | 46.63 Neurons per audio minute at the published rate | Theoretical allowance is about 214 audio minutes/day if all daily Neurons are used for Whisper. Actual usable amount may be lower if other models consume Neurons. |
| Neon Free | 100 CU-hours/project/month; 1 GB Postgres storage/project; 5 GB Object Storage/project; 5 GB public network transfer/project/month; scale-to-zero after 5 minutes | Prototype and low-volume personal use only. Stop/defer when limits are reached; no paid upgrade. |
| GitHub Actions, public repository | Standard GitHub-hosted runners are free for public repositories | Suitable for the initial one-owner processing engine, subject to GitHub limits and terms. |
| GitHub-hosted runner | Up to 6 hours per job; standard Ubuntu runner currently 4 CPU, 16 GB RAM, 14 GB SSD; GitHub Free concurrency limit currently 20 jobs | Keep input/output files within temporary disk; use timeouts and job caps. |
| Gemini API Free | Limited models and project/model-specific rate limits; Free-tier content may be used to improve Google products | Require explicit owner consent before private content is sent. Never enable paid billing automatically. |
| HyperFrames CLI | Open-source CLI; current documentation requires Node.js >=22.19 and FFmpeg | Pin a tested CLI version and render on GitHub Actions. |

### Important quota behavior

- Neon Free does not silently provide unlimited overages. When compute or public network transfer is exhausted, the project can be suspended and requests can return HTTP 402 until the allowance resets or the plan changes. Storage-limit writes can fail.
- Workers AI requests fail when the daily free Neuron allocation is exhausted. Do not retry endlessly and do not change the account to a paid plan.
- Gemini Free limits vary by model and project. Check the live AI Studio rate-limit dashboard before choosing a model; do not hard-code assumed RPM/TPM/RPD values.
- GitHub Actions public runner usage is free for public repositories, but job duration, concurrency, runner disk, queueing, and product terms still apply. This is an initial prototype engine, not a guarantee of unlimited commercial processing.
- If the owner later makes a private copy of the template, GitHub Actions usage will follow the private-repository plan allowances and may no longer be free.

## 8. AI, privacy, and media correctness

- Whisper is used for transcription. Its documented output includes timestamped segments and WebVTT. Speaker diarization and precise word-level alignment are not assumed unless separately verified.
- Audio-event descriptions (music, applause, sirens, background events) require an audio-capable model or dedicated classifier. Do not infer sounds from transcript text or video frames alone.
- Visual analysis receives selected frames and relevant transcript context rather than an unbounded dump of every frame.
- Gemini Free may use prompts and responses to improve Google products. The app must clearly disclose this before sending private media-derived content. Store a per-job consent record. If consent is absent, do not send that content to Gemini Free; use an approved alternative or report that the feature is unavailable.
- Model IDs belong in configuration. Verify current model availability, input formats, limits, pricing, and data terms before enabling each adapter.
- Generated HTML/JS is untrusted. Validate it, lint it, and render it in an isolated environment with no secrets, no write credentials, and outbound network blocked. Upload the resulting MP4 in a separate, credentialed step. Never let generated scene code access the Worker token, Neon credentials, GitHub token, or storage signing credentials.
- Treat transcripts, uploaded filenames, metadata, prompts, and model output as untrusted input.
- Never put videos, extracted audio, frame images, transcripts, prompts, model replies, or finished exports in Git commits, GitHub Actions artifacts, or caches.

## 9. Security requirements

- Owner-only authentication. Store the password as a secret; use secure, HTTP-only, same-site session cookies and rate-limit login attempts. Every private API route checks the session.
- Store Cloudflare and GitHub credentials as platform secrets. Never expose them to the browser.
- The GitHub token used by the Worker should have the minimum repository permissions required to dispatch workflows. Workflow jobs should use least-privilege permissions and pinned third-party actions.
- Processing workflows that need secrets run only from workflow_dispatch or trusted schedules, never from pull requests or comments.
- Disable checkout credential persistence when not needed. Keep the generated-code render step free of secrets.
- Sign callbacks and reject stale/replayed callback requests.
- Use bounded retries, timeouts, job leases, idempotency keys, and safe cancellation.
- Enable GitHub secret scanning and push protection.
- Keep logs to job IDs, stage names, and sanitized error codes. Do not log content or signed URLs.
- Cleanup temporary media promptly. Keep original uploads only for the configured retention period; keep approved project data and transcripts according to the owner's retention setting.
- Show storage use, monthly transfer, AI quota use, and warnings before limits are reached.

## 10. Build phases and acceptance gates

The original brief's sequence is adjusted only where a technical dependency requires it: persistent output storage must exist before CREATE can deliver saved MP4 exports.

### Phase 1 — Rebuild the application foundation

The current repository does not contain the earlier app foundation, so this phase must be rebuilt rather than assumed complete.

- Restore the React + Vite + TypeScript frontend and Cloudflare Worker API.
- Configure Workers Static Assets, not Pages.
- Implement owner-only login, protected routes, health/status endpoints, and the distinct WATCH / EDIT / CREATE dashboard shell.
- Create a dedicated ReelForge Neon project and initial Postgres schema after confirming the region and free-plan settings.
- Add the central configuration file, environment/secret documentation, CI checks, and deployment configuration.
- Deploy and test login/dashboard on the owner's phone.

**Gate:** deployed site works on phone; authentication and protected routes are verified; no paid service is enabled.

### Phase 2 — Durable job system

- Worker creates a test job and dispatches the matching GitHub Actions workflow with only its job ID.
- Workflow claims the job, reports progress, and sends a signed callback.
- Implement idempotency, duplicate protection, retry, cancellation, timeout, checkpoint, and recovery behavior.
- Use a non-media test job first.

**Gate:** Worker → Actions → Neon state → signed callback works end to end and is tested on phone.

### Phase 3 — Storage foundation

- Create private Neon Object Storage bucket and verify region, credentials, CORS, presigned URLs, multipart upload, and download.
- Add the storage adapter and explicit deletion/cleanup logic.
- Implement minimal output persistence so CREATE can save MP4 exports.
- Establish conservative configurable upload-size, duration, and retention limits.

**Gate:** test object can be uploaded, read, and deleted; credentials never reach the browser; usage is visible.

### Phase 4 — CREATE

- Build idea → script → scene plan → HTML composition → validation → HyperFrames render → MP4 storage.
- Start with silent motion graphics. Add voice/music only after a no-card/free provider and its terms are verified.
- Test automatic, guided, and manual control paths; preserve versions; cap scene retries at three.

**Gate:** an actual generated MP4 is stored and playable from the deployed app. No fake render state.

### Phase 5 — WATCH

- Upload and validate source; ffprobe first.
- Extract/chunk audio; timestamped transcription; semantic segmentation; scene detection and sparse/targeted frame sampling.
- Build and save the unified timeline and summary.
- Add chat grounded in saved timeline evidence and timestamp links.
- Add transcript corrections and targeted re-analysis.

**Gate:** a real test video is analysed once, timeline is saved, and later questions return evidence-backed timestamps.

### Phase 6 — EDIT

- Add strict JSON edit plans and validation.
- Implement preview, approval, non-destructive versions, and final rendering.
- Add silence/filler proposals, captions, titles, trims, vertical crops, long-to-short clips, and style-reference analysis.
- Verify word-level timing before claiming word-by-word captions.

**Gate:** a real source video can be transformed, approved, exported, and reopened without changing the original.

### Phase 7 — Hardening and template preparation

- Cleanup workflow and retention controls.
- Usage dashboard and free-quota warnings.
- Key/configuration checker and setup documentation.
- Recovery tests, security review, CI checks, and copyable-template preparation.
- Document exactly which features are implemented, limited, or future work.

**Gate:** the owner can operate the app from a phone, inspect usage, recover failed jobs, and understand all active limits.

After each phase, stop. Give the owner simple mobile test instructions and wait for the owner to say “next”.

## 11. Repository and account audit at the time of this review

- The live repository is public: blinkzdlfx-cell/reeel-forge, default branch main.
- At the start of this review, the main-branch tree contained only docs/PRODUCT_EXPERIENCE_MODEL.md. The expected app source, Worker, setup files, database migrations, and GitHub workflows were absent.
- The latest pre-review commit was 07c79b3fdec16b0e6be2e304f8e7f3b633d23e1f. That commit removed the earlier video-intelligence pipeline document and its 0002 database migration, while adding the product-experience document.
- A dedicated Neon project named ReelForge has now been created in aws-eu-central-1 (Frankfurt), PostgreSQL 17, with a main branch and a 0.25–1 CU compute ceiling. The account did not permit setting a custom compute suspend interval; the account default was applied.
- The Phase 1 foundation is being implemented on the phase-1-foundation Git branch. React/Vite/TypeScript application files, a Cloudflare Worker API, Workers Static Assets configuration, owner-session routes, a starter Neon schema migration, and a GitHub Actions CI workflow have been added.
- The initial additive Postgres schema has been applied successfully to the new ReelForge project.
- Cloudflare account access is confirmed. A dedicated Worker named reelforge has been created and deployed with an explicit temporary setup/maintenance page; its workers.dev subdomain is enabled at https://reelforge.blinkzdlfx.workers.dev. The API health route intentionally reports deployment_pending until the real application build is deployed.
- A Cloudflare Workers Builds repository connection record for blinkzdlfx-cell/reeel-forge has been created. A build configuration is not yet connected: the current Cloudflare OAuth connection cannot access API Tokens permissions, and a dedicated build token must be configured through the Cloudflare dashboard. No existing token for another Worker will be reused.
- The Neon database connection string and owner/session secrets have not yet been installed as Worker secrets. The app is not ready for sign-in until DATABASE_URL, SESSION_SECRET, and OWNER_PASSWORD are configured.
- GitHub Actions CI has completed a successful type-check and production build. The first run exposed a Neon HTTP driver invocation error, which was corrected. Dependency auditing exposed a critical Vite advisory; Vite was upgraded from 6.4.1 to 6.4.6 and CI now blocks high/critical advisories. The audit-gated GitHub Actions run completed successfully after the Vite patch: dependency audit, TypeScript check, and production Vite build all passed.
- No production application deployment, working upload, real media-processing run, or successful end-to-end test is claimed.

Therefore, **Phase 1 remains in progress**. The next tasks are to validate the build, complete the Cloudflare Worker deployment and secure configuration, and verify owner login and the dashboard on a phone.

## 12. Official documentation reviewed

- Cloudflare Workers limits: https://developers.cloudflare.com/workers/platform/limits/\n- Cloudflare Workflows limits: https://developers.cloudflare.com/workflows/reference/limits/
- Cloudflare Workers AI pricing: https://developers.cloudflare.com/workers-ai/platform/pricing/
- Cloudflare Whisper large-v3-turbo model: https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/
- Cloudflare Workers Static Assets: https://developers.cloudflare.com/workers/static-assets/
- Neon plans: https://neon.com/docs/introduction/plans
- Neon Object Storage overview: https://neon.com/docs/storage/overview
- Neon Object Storage S3 compatibility: https://neon.com/docs/storage/s3-compatibility
- Neon resumable uploads with Uppy: https://neon.com/docs/storage/uploads/uppy-s3-multipart
- Neon object operations and presigned URLs: https://neon.com/docs/storage/objects
- GitHub Actions billing: https://docs.github.com/en/actions/concepts/billing-and-usage
- GitHub Actions limits: https://docs.github.com/en/actions/reference/limits
- GitHub-hosted runners: https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job
- Gemini API pricing: https://ai.google.dev/gemini-api/docs/pricing
- Gemini API billing and data-use tiers: https://ai.google.dev/gemini-api/docs/billing
- Gemini API rate limits: https://ai.google.dev/gemini-api/docs/rate-limits
- FFprobe: https://ffmpeg.org/ffprobe.html
- FFmpeg documentation: https://ffmpeg.org/documentation.html
- HyperFrames CLI: https://github.com/heygen-com/hyperframes/blob/main/packages/cli/README.md

Provider limits and terms can change. Recheck them before implementation and before each release.


## 13. Phase 2 implementation status — 19 December 2026

The durable job lifecycle has been implemented in the repository branch `feat/phase-2-complete-lifecycle`; it is not considered production-verified until the pull request is merged, the two new platform secrets are configured, and the owner completes the live acceptance test.

### Implemented in this branch

- Owner-authenticated job creation with a unique idempotency key and a stable job record in Postgres.
- GitHub Actions workflow dispatch using a repository-scoped token held only as a Worker secret.
- Atomic queued-job claim; a job can be claimed only once per queue attempt.
- HMAC-SHA256 callback authentication with a five-minute timestamp window and a signed unique event ID.
- Database uniqueness for callback event IDs, making callback replays idempotent and preventing duplicate state transitions.
- Heartbeats, monotonic progress, durable JSON checkpoints, and runner resume from the last recorded stage.
- Bounded attempts (three by default), manual retry, automatic recovery of stale running jobs, and automatic retry of the deliberately simulated transient test failure.
- Owner cancellation: queued jobs are cancelled immediately; running jobs stop at the next heartbeat checkpoint. Recovery will not restart a job with a pending cancellation.
- A five-minute production Worker Cron for stale leases and stranded queued-job recovery, with a hard cap of five dispatch attempts for a queued job.
- Job listing, status, progress, event history, cancel, and retry APIs.
- A phone-friendly dashboard for creating normal and recovery-test jobs, monitoring status, viewing history, and invoking cancellation or retry.
- The runner is intentionally a non-media foundation test. It does not claim to process WATCH, EDIT, or CREATE media.

### Database changes applied to ReelForge

On the dedicated ReelForge project `still-thunder-53391560`, default branch `br-dry-credit-bhu2zj6p`, database `reelforge`, migrations `0002_durable_jobs`, `0003_job_recovery_and_callback_deduplication`, and `0004_bounded_job_dispatch` were applied and verified. The new columns, indexes, and migration records are present.

### Still required before Phase 2 acceptance

1. Merge this branch after CI passes and confirm the production Worker deployment includes the Cron trigger.
2. Add Worker secrets `GITHUB_DISPATCH_TOKEN` and `JOB_CALLBACK_SECRET`.
3. Add GitHub Actions secrets `REELFORGE_WORKER_URL` and `REELFORGE_CALLBACK_SECRET`; the callback secret must exactly match the Worker secret.
4. Run a normal job to success from the phone dashboard.
5. Run the simulated-failure job and verify the scheduled recovery retries it and the next attempt succeeds.
6. Verify cancellation, manual retry, checkpoint persistence, callback replay rejection, and event history in the live database.

**Phase 2 is not complete until those live checks pass.** No media-processing workflow is included in this phase; those are later product phases.
