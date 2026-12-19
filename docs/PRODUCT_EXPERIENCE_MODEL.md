# ReelForge: Three Product Identities and Hybrid Experience

## Product rule

ReelForge is one application with three distinct creative products: WATCH, EDIT and CREATE. They share infrastructure and a consistent design language, but they must not behave like three tabs for the same generic AI action. Each has its own job, input, output, interaction model and definition of success.

The experience must feel intelligent and collaborative, not like a rigid wizard. Users can delegate, guide, interrupt, correct, or take control at any point. The system should make sensible decisions when the user gives little or no direction, while exposing meaningful controls when the user wants them.

## The hybrid interaction model

Every product supports three levels of involvement without forcing users to choose a complicated mode before they begin:

1. **Automatic / Just do it** — the default low-friction path. The user provides the required input and ReelForge makes a sensible first result using safe defaults. It should not demand that a beginner understand transcripts, frame rates, edit points, scene structure or rendering settings.
2. **Guided / Work with me** — ReelForge proposes a plan and explains important choices in plain language. The user can accept, reject or adjust selected decisions. Ask only questions that materially affect the result; do not interrupt for every minor choice.
3. **Manual / Let me control it** — expose the timeline, transcript, scene selection, detailed parameters and direct editing controls. Preserve user edits and do not silently overwrite them when AI suggestions are regenerated.

These are flexible interaction levels, not separate products or permanent user classifications. A user can start automatically and open advanced controls later, or move between levels during the same project. Remember the user's last-used level as a preference, but always allow it to be changed.

### Non-robotic behavior

- Treat the user's instruction as the primary creative brief. AI suggestions are subordinate to explicit user choices.
- Infer reasonable defaults from the input, context and selected output, but disclose consequential assumptions.
- Do not ask questions whose answers can be safely inferred or changed later.
- Ask a concise clarification only when ambiguity could materially change the result, cause a costly operation, or risk an unwanted edit.
- Show previews and explain the reason for meaningful suggestions in human language, not raw model reasoning.
- Let users say things naturally: e.g. "keep the opening", "make it faster", "don't cut the speaker", "use the second section", "make captions smaller".
- Maintain an editable project and version history. Never silently replace the source or a previously approved result.
- Provide undo, cancel, retry and regenerate-selected-part actions where appropriate.
- Be honest about uncertainty, unsupported formats, failed steps, usage limits and cost. Never fake progress or claim a render is complete before it is.
- Do not turn every workflow into a compulsory approval maze. Approval is required before consequential rendering or applying edits to source-derived outputs, but routine analysis can proceed automatically.

## Product 1: WATCH — understand and explore a video

**Identity:** A video understanding and memory workspace. Its primary promise is: "Give ReelForge a video; it will understand it, remember its contents, and help you explore it."

**Input:** An uploaded video.

**Automatic path:**
- Validate the file with ffprobe before content processing.
- Detect whether audio exists.
- If speech exists, prepare audio and transcribe it with timestamps before transcript-guided visual analysis.
- If there is no speech, do not fabricate a transcript; use scene detection, audio-event analysis where available, and sparse visual coverage.
- Build a unified timeline containing transcript, speakers where supported, sounds, scenes, visual observations and uncertainty markers.
- Save the analysis so the video is analysed once and can be queried later.
- Produce a useful summary and suggested points of interest without requiring the user to configure the analysis.

**Guided path:** Present a readable summary and important moments. Let the user ask for a deeper look at a topic, speaker, scene or timestamp. Explain why a moment was selected and offer a targeted re-check.

**Manual path:** Expose transcript corrections, timeline navigation, scene/frame evidence, timestamps and analysis controls. User corrections must be retained as a new transcript/analysis version.

**Output:** A searchable, timestamped understanding of the original video, plus chat grounded in saved evidence. WATCH does not silently edit or render a new video.

## Product 2: EDIT — transform an existing video

**Identity:** A video editing and repurposing studio. Its primary promise is: "Turn this footage into the version you need, without making you become an editing expert."

**Input:** An uploaded source video, and optionally a reference video or specific instructions.

**Automatic path:**
- Inspect the source and understand its speech and visuals.
- Infer a sensible edit objective from the user's instruction and context. If no objective is supplied, offer a safe default such as a polished version that preserves the original meaning and key moments; do not assume a specific social platform or aggressively remove content.
- Generate a complete edit proposal: candidate cuts, silence/filler handling, captions, titles, aspect ratio and possible short clips as relevant.
- Render a preview/proxy where feasible. The user should not need to manually select every cut.
- Require approval before final rendering or applying the proposed changes. Never overwrite the original.

**Guided path:** Show a visual edit plan with reasons and previews. Let the user accept all, reject all, or adjust individual cuts, captions, titles, crop, pacing and output format. Keep the explanation concise and actionable.

**Manual path:** Provide a timeline with editable in/out points, transcript-linked selection, scene/frame references, caption styling, layers and output settings. The user can select exact transcript sections or visual ranges. AI can still assist with a selected region without taking over the whole edit.

**Style reference:** Learn pacing, caption treatment, layout and broad visual language from the reference, but do not copy its footage, music or logos. Clearly distinguish style observations from assets that the user must supply or license.

**Output:** Non-destructive, versioned edit projects and approved rendered exports. A request such as "make captions bigger" creates a new version, preserving the previous one.

## Product 3: CREATE — generate a motion-graphics video from an idea

**Identity:** An idea-to-motion-graphics studio. Its primary promise is: "Start with an idea; ReelForge turns it into a designed, animated video."

**Input:** A natural-language idea, target duration, aspect ratio, style preset and optional logo/images. Do not require an uploaded video.

**Automatic path:**
- Interpret the brief and choose a suitable structure, visual style, pacing and scene count.
- Draft the script and scene plan.
- For low-risk, short requests with clear instructions, allow a one-click automatic route that proceeds using sensible defaults. Still show a preview before final export.
- Generate visuals primarily from code (text, shapes, SVG, icons and charts) as specified in the product brief.
- Optionally offer voice-over and user-provided music; do not silently add copyrighted or unlicensed media.
- Validate generated scene code in a restricted environment without secrets or write credentials, then render.
- Retry a failed scene with bounded attempts and report the actual error if it remains unsuccessful.

**Guided path:** Present the script and storyboard for approval, then allow changes to wording, scene order, visual style, duration and transitions before rendering.

**Manual path:** Expose scene-by-scene editing, timing, typography, colours, animation parameters, assets and layout controls. AI can regenerate one scene without replacing the rest of the project.

**Output:** A versioned motion-graphics project and rendered MP4, with optional voice-over and user-supplied music.

## Shared experience, separate identities

Shared services may include authentication, storage, job orchestration, AI adapters, usage accounting, project library, version history and notifications. They must not erase the distinctions between WATCH, EDIT and CREATE.

Use product-specific job types and stages, not one generic "AI video" job:
- WATCH: `watch_validate → watch_audio → watch_transcribe → watch_segment → watch_visual_sample → watch_analyse → watch_timeline_ready`
- EDIT: `edit_validate → edit_understand → edit_plan → edit_preview → edit_approval → edit_render → edit_exported`
- CREATE: `create_brief → create_script → create_storyboard → create_scene_code → create_validation → create_render → create_exported`

A user may leave the app while background jobs continue. The interface must restore the project and its exact stage on return.

## Product UX requirements

- On each product's landing screen, explain its purpose in one clear sentence and provide one obvious starting action.
- Keep advanced controls available but progressively disclosed; do not make the default interface look like a professional editing console.
- Do not force a beginner to select "automatic" explicitly. Automatic is the natural default when the user simply supplies input and says go.
- Offer a clear "take control" affordance to open guided/manual controls.
- Do not assume a user's skill level from one action or permanently lock them into a mode.
- Provide a visible activity/status area with honest stage names and meaningful errors.
- Preserve project state, user decisions and version history across sessions.
- For any paid model/service, show the estimated cost or applicable usage impact before starting the operation, and require explicit confirmation when cost is not already covered by an approved budget.
- Follow the owner's project constraint: use services and limits that do not require a Visa card; do not enable a paid service or billing plan without explicit approval.

## Acceptance criteria

1. A beginner can upload a video in WATCH and receive a useful analysis without first configuring a pipeline.
2. A beginner can provide footage to EDIT and receive an intelligent first edit proposal without manually marking every section.
3. A beginner can enter an idea in CREATE and obtain a sensible script/storyboard path without needing to know animation terminology.
4. An experienced user can inspect and edit the transcript, timeline, cuts, captions, scenes and parameters.
5. The user can move between automatic, guided and manual involvement at any point without losing work.
6. WATCH, EDIT and CREATE retain their separate workflows, outputs and identities.
7. AI suggestions never silently override explicit user edits or approved versions.
8. The original upload remains unchanged; consequential edits and final renders are versioned and approval-gated.
9. User instructions are interpreted contextually and naturally; the app does not behave like a rigid questionnaire.
10. No paid service is activated without transparent cost disclosure and the user's approval.

## Implementation boundary

This is the product behavior specification. It does not claim these workflows are already implemented. Build each phase incrementally, in the order defined by the ReelForge build brief, and stop after each phase for the owner's mobile test and approval.
