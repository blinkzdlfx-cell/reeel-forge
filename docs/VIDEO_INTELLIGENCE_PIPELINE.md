# ReelForge Video Intelligence Pipeline

## Product rule: understand before editing

ReelForge must not begin broad frame-by-frame visual analysis or make edit decisions immediately after upload. It first builds a timestamped understanding of the spoken content, then uses that understanding to target visual analysis.

The transcript is the first semantic map of the video, not the only source of truth. Silent scenes, important visual actions, title cards, B-roll, and other non-verbal events can matter even when nobody speaks. A low-cost visual coverage pass and scene-change detection must therefore remain as a safety net.

## Processing sequence

1. **Register and validate the source**
   - Create a video record with duration, dimensions, frame rate, audio presence, source object key, checksum and upload metadata.
   - Preserve the original file. Never overwrite it during analysis.
   - Reject unsupported or oversized inputs with a clear explanation.

2. **Prepare audio**
   - Extract or obtain the audio track through a media-processing adapter.
   - Normalize audio into supported chunks with overlap so long recordings can be transcribed reliably.
   - Retain the mapping from every audio chunk back to the original video's millisecond timeline.
   - If no audio track exists, mark transcription as skipped and proceed with visual-only analysis.

3. **Transcribe before targeted frame analysis**
   - Produce a timestamped transcript, language, confidence where available, and speaker labels only when the provider supports them.
   - Normalize provider output into ReelForge's internal segment format.
   - Preserve uncertainty; never invent words or timestamps to fill gaps.
   - Make the transcript visible and editable before using it to drive downstream analysis.

4. **Understand and segment the transcript**
   - Group utterances into topic/meaning segments with start and end times.
   - Detect hooks, questions, key claims, calls to action, repeated ideas, pauses and likely removable filler.
   - Keep both raw transcript segments and higher-level semantic segments.
   - Store a reason and confidence for each selected segment.

5. **Select visual evidence**
   - Prioritize frames around transcript segment boundaries, key phrases, topic changes and candidate edit points.
   - Add frames around detected scene changes and a sparse, evenly spaced coverage sample across the full video.
   - Expand the sampling window when the speech and visible action appear out of sync.
   - Avoid repeatedly analysing near-identical frames. Store timestamps and selection reasons for auditability.

6. **Align audio and visual evidence**
   - Match visual samples to transcript segments using timestamps, with configurable lead/lag windows.
   - Detect when the visual evidence contradicts, adds context to, or does not clearly relate to the spoken content.
   - Keep uncertainty explicit. Do not infer that a frame depicts a spoken claim without evidence.

7. **Generate an edit proposal**
   - Combine transcript and visual evidence into a structured edit plan: candidate ranges, reasons, captions, B-roll suggestions, scene references and confidence.
   - Keep the original video untouched.
   - Require owner approval before applying destructive edits or exporting a final cut.
   - Allow the owner to adjust ranges and regenerate only the affected analysis.

## Architecture

- **Cloudflare Worker:** authenticated API, upload authorization, job creation and status endpoints.
- **Cloudflare Workflows:** durable orchestration of multi-step work, retries, checkpointed progress and waiting for approval. Each step must be idempotent.
- **Object storage adapter:** stores original videos, extracted audio, frame thumbnails and derived artifacts. R2 is a candidate; do not create or enable a paid resource without checking the account and plan first.
- **Speech-to-text adapter:** provider-neutral interface. Cloudflare Workers AI exposes `@cf/openai/whisper-large-v3-turbo`; its published unit price is $0.000513 per audio minute. Do not invoke it or enable billing without explicit cost approval. Keep provider/model names in configuration, not scattered through application code.
- **Neon Postgres:** source metadata, job state, transcript versions and segments, selected visual samples, scene records and edit proposals.
- **Visual analysis adapter:** receives only selected frames and the relevant transcript context, not the full video as an unbounded frame dump.

Cloudflare Workflows is a suitable orchestrator because it persists multi-step execution, retries failed steps and can wait for external events or approval. A normal Worker request should only start a job and return its ID; it should not hold a video-processing request open.

## Job stages and user-visible progress

`uploaded → validating → audio_preparation → transcribing → transcript_review → semantic_segmentation → visual_sampling → visual_analysis → alignment → edit_plan_ready → awaiting_approval → completed`

Terminal states: `failed`, `cancelled`.

The UI must show the current stage, percentage only when it can be measured honestly, last successful checkpoint, and a useful retry action. Do not show fake progress.

## Important edge cases

- No audio / music-only / silence: skip transcript-first targeting gracefully; use scene and sparse visual coverage.
- Poor audio or overlapping speakers: flag low-confidence regions and allow transcript correction.
- Mixed languages and Nigerian English/Pidgin: preserve original wording; do not silently translate.
- Long videos: chunk audio and visual sampling; persist checkpoints to avoid restarting the whole job.
- Speech over B-roll: use a wider visual time window and keep audio/visual alignment separate.
- Fast cuts: scene-change sampling may add frames even if the transcript has no topic change.
- Transcript edits: invalidate only dependent semantic segments, frame selections and edit proposals, not the original upload.
- Provider failure or rate limit: retry the failed step with backoff; never lose completed transcript work.

## Acceptance criteria

- A video with speech gets a timestamped transcript before targeted frame analysis begins.
- Visual analysis records which transcript segment or scene event caused each frame to be selected.
- A sparse visual coverage pass can still find relevant silent moments.
- The owner can inspect and correct the transcript before approving the edit plan.
- Failed steps resume from the last durable checkpoint.
- No edit is applied to the source video without owner approval.
- Costs and provider use are visible before a job starts when a paid provider is selected.

## Implementation note

This document defines the product behavior and data model. The current Phase 1 repository does not yet contain a deployed video-processing workflow, upload bucket, transcription provider binding, or configured AI billing. Those integrations must be implemented and tested in their respective phases; the presence of this specification is not a claim that video processing is already active.
