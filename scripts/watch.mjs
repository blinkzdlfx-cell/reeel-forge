import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAX_UPLOAD_BYTES = 524_288_000;
const MAX_VIDEO_DURATION_SECONDS = 1800;
const CHUNK_SECONDS = 300;
const CHUNK_OVERLAP_SECONDS = 10;
const WHISPER_NEURONS_PER_MINUTE = 46.63;
const WHISPER_TIMEOUT_MS = 120_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_VIDEO_CODECS = new Set([
  "h264", "hevc", "h265", "vp8", "vp9", "av1", "mpeg4", "mpeg2video", "prores", "theora", "ffv1",
]);

export function redactUrl(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.origin}${u.pathname}`;
  } catch {
    return "[redacted-url]";
  }
}

export function sanitizeErrorMessage(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/https?:\/\/[^\s"'<>]+/g, (m) => redactUrl(m)).slice(0, 500);
}

export function validateProbe(probe, byteSize) {
  const errors = [];
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const vStream = streams.find((s) => s.codec_type === "video") || null;
  const aStream = streams.find((s) => s.codec_type === "audio") || null;
  const durationSeconds = Number(probe?.format?.duration ?? vStream?.duration ?? 0);
  const width = Number(vStream?.width || 0);
  const height = Number(vStream?.height || 0);
  const videoCodec = vStream?.codec_name ? String(vStream.codec_name).toLowerCase() : null;
  const audioCodec = aStream?.codec_name ? String(aStream.codec_name).toLowerCase() : null;
  const fpsParts = String(vStream?.r_frame_rate || vStream?.avg_frame_rate || "0/1").split("/");
  const fps = Number(fpsParts[1]) > 0 ? Number(fpsParts[0]) / Number(fpsParts[1]) : 0;

  if (!vStream) errors.push("Missing video stream.");
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) errors.push("Invalid or zero duration.");
  if (width <= 0 || height <= 0) errors.push("Invalid or zero video dimensions.");
  if (durationSeconds > MAX_VIDEO_DURATION_SECONDS) errors.push(`Video exceeds ${MAX_VIDEO_DURATION_SECONDS}s limit.`);
  if (Number.isFinite(byteSize) && byteSize > MAX_UPLOAD_BYTES) errors.push(`Video exceeds ${MAX_UPLOAD_BYTES} bytes limit.`);
  if (videoCodec && !SUPPORTED_VIDEO_CODECS.has(videoCodec)) errors.push(`Unsupported video codec: ${videoCodec}.`);

  return {
    valid: errors.length === 0,
    errors,
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
    width,
    height,
    fps: Number.isFinite(fps) ? fps : 0,
    videoCodec,
    audioCodec,
    hasAudio: Boolean(aStream),
  };
}

export function parseShowInfoTimestamps(stderr, durationMs) {
  const safeDuration = Math.max(0, Math.round(durationMs));
  const re = /pts_time:\s*([0-9]+(?:\.[0-9]+)?)/g;
  const seen = new Set();
  const timestamps = [];
  let match;
  while ((match = re.exec(String(stderr || ""))) !== null) {
    const sec = Number(match[1]);
    if (!Number.isFinite(sec) || sec < 0) continue;
    const ms = safeDuration > 0 ? Math.min(safeDuration, Math.round(sec * 1000)) : Math.round(sec * 1000);
    if (!seen.has(ms)) {
      seen.add(ms);
      timestamps.push(ms);
    }
  }
  timestamps.sort((a, b) => a - b);
  return timestamps;
}

export function buildScenesFromTimestamps(timestampsMs, durationMs) {
  const safeDuration = Math.max(1, Math.round(durationMs));
  const starts = timestampsMs.length > 0 ? [...timestampsMs] : [0];
  if (starts[0] > 0) starts.unshift(0);
  const scenes = [];
  for (let i = 0; i < starts.length; i++) {
    const startMs = Math.max(0, Math.min(safeDuration - 1, starts[i]));
    const nextStart = i + 1 < starts.length ? Math.min(safeDuration, starts[i + 1]) : safeDuration;
    const endMs = Math.max(startMs + 1, nextStart);
    if (startMs < safeDuration) {
      scenes.push({
        scene_index: scenes.length,
        start_ms: startMs,
        end_ms: endMs,
      });
    }
  }
  return scenes;
}

export function dedupeOverlapSegments(segments, durationMs) {
  const safeDuration = Math.max(1, Math.round(durationMs));
  const clamped = segments
    .map((s) => ({
      start_ms: Math.max(0, Math.min(safeDuration - 1, Math.round(Number(s.start_ms || 0)))),
      end_ms: Math.max(1, Math.min(safeDuration, Math.round(Number(s.end_ms || 0)))),
      text: String(s.text || "").trim(),
      confidence: typeof s.confidence === "number" && Number.isFinite(s.confidence) ? s.confidence : null,
      uncertainty_flag: typeof s.confidence === "number" && s.confidence < 0.65,
    }))
    .filter((s) => s.text.length > 0 && s.end_ms > s.start_ms)
    .sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);

  const out = [];
  for (const seg of clamped) {
    const prev = out[out.length - 1];
    if (prev) {
      const sameText = prev.text.toLowerCase() === seg.text.toLowerCase();
      if (sameText && seg.start_ms < prev.end_ms + 500) continue;
      if (seg.start_ms < prev.end_ms && seg.end_ms <= prev.end_ms) {
        const normPrev = prev.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const normCur = seg.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (normPrev.includes(normCur)) continue;
      }
    }
    out.push(seg);
  }
  return out;
}

export function probeVideo(videoPath) {
  const raw = execFileSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", videoPath],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  return JSON.parse(raw);
}

export function detectScenesWithTimestamps(videoPath, durationMs) {
  const proc = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-i",
      videoPath,
      "-vf",
      "select='gt(scene,0.30)+isnan(prev_selected_t)+gte(t-prev_selected_t,20)',showinfo",
      "-vsync",
      "vfr",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  );
  if (proc.status !== 0) {
    throw new Error(`FFmpeg scene detection failed (exit ${proc.status}).`);
  }
  const timestamps = parseShowInfoTimestamps(proc.stderr || "", durationMs);
  return {
    timestamps,
    scenes: buildScenesFromTimestamps(timestamps, durationMs),
  };
}

export async function transcribeAudioChunks({
  videoPath,
  tmpDir,
  durationSeconds,
  cfAccountId,
  cfAiToken,
  fetchFn = fetch,
  checkCancelled = async () => false,
}) {
  const wavPath = path.join(tmpDir, "audio.wav");
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", videoPath, "-vn", "-ac", "1", "-ar", "16000", wavPath]);
  const rawSegments = [];
  let neuronsUsed = 0;
  let offsetSec = 0;
  let idx = 0;
  const totalSec = Math.max(0.1, durationSeconds);

  while (offsetSec < totalSec) {
    if (await checkCancelled()) {
      const err = new Error("Job cancelled by owner.");
      err.code = "CANCELLED";
      throw err;
    }
    const chunkPath = path.join(tmpDir, `chunk-${idx}.wav`);
    const chunkLen = Math.min(CHUNK_SECONDS, totalSec - offsetSec);
    execFileSync("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      String(offsetSec),
      "-t",
      String(CHUNK_SECONDS),
      "-i",
      wavPath,
      "-c",
      "copy",
      chunkPath,
    ]);
    const audioData = fs.readFileSync(chunkPath);
    const aiRes = await fetchFn(
      `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/ai/run/@cf/openai/whisper-large-v3-turbo`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${cfAiToken}`,
          "content-type": "application/octet-stream",
        },
        body: audioData,
        signal: AbortSignal.timeout(WHISPER_TIMEOUT_MS),
      }
    );
    if (!aiRes.ok) {
      const err = new Error(`Transcription chunk ${idx} failed with HTTP ${aiRes.status}.`);
      err.code = aiRes.status === 429 ? "transcription_rate_limited" : "transcription_provider_error";
      throw err;
    }
    let json;
    try {
      json = await aiRes.json();
    } catch {
      const err = new Error(`Transcription chunk ${idx} returned malformed JSON.`);
      err.code = "transcription_malformed_response";
      throw err;
    }
    if (!json || typeof json !== "object" || !json.result || typeof json.result !== "object") {
      const err = new Error(`Transcription chunk ${idx} returned unexpected response shape.`);
      err.code = "transcription_malformed_response";
      throw err;
    }
    const result = json.result;
    const segs = Array.isArray(result.segments) ? result.segments : [];
    if (segs.length > 0) {
      for (const s of segs) {
        const text = String(s?.text || "").trim();
        if (!text) continue;
        const startMs = Math.round((offsetSec + Number(s.start || 0)) * 1000);
        const endMs = Math.round((offsetSec + Number(s.end || Number(s.start || 0) + 1)) * 1000);
        const confidence =
          typeof s.avg_logprob === "number" && Number.isFinite(s.avg_logprob)
            ? Math.max(0, Math.min(1, Math.exp(s.avg_logprob)))
            : null;
        rawSegments.push({ start_ms: startMs, end_ms: endMs, text, confidence });
      }
    } else if (typeof result.text === "string" && result.text.trim()) {
      rawSegments.push({
        start_ms: Math.round(offsetSec * 1000),
        end_ms: Math.round(Math.min(totalSec, offsetSec + chunkLen) * 1000),
        text: result.text.trim(),
        confidence: null,
      });
    }
    neuronsUsed += (chunkLen / 60) * WHISPER_NEURONS_PER_MINUTE;
    if (offsetSec + CHUNK_SECONDS >= totalSec) break;
    offsetSec += CHUNK_SECONDS - CHUNK_OVERLAP_SECONDS;
    idx += 1;
  }

  return {
    segments: dedupeOverlapSegments(rawSegments, Math.round(totalSec * 1000)),
    neuronsUsed: Number(neuronsUsed.toFixed(4)),
  };
}

export async function analyzeLocalVideo(videoPath, opts = {}) {
  const stat = fs.statSync(videoPath);
  const probe = probeVideo(videoPath);
  const checked = validateProbe(probe, stat.size);
  if (!checked.valid) {
    const err = new Error(`Invalid input media: ${checked.errors.join(" ")}`);
    err.code = "invalid_media";
    throw err;
  }
  const durationMs = Math.round(checked.durationSeconds * 1000);
  const sceneData = detectScenesWithTimestamps(videoPath, durationMs);
  const uncertaintyNotes = [];
  let transcriptionStatus = "not_applicable";
  let transcriptSegments = [];
  let neuronsUsed = 0;

  if (!checked.hasAudio) {
    transcriptionStatus = "not_applicable";
    uncertaintyNotes.push("Source video contains no audio stream; transcription was skipped.");
  } else if (!opts.cfAccountId || !opts.cfAiToken) {
    transcriptionStatus = "unavailable";
    uncertaintyNotes.push("Audio stream detected, but Cloudflare Workers AI transcription credentials are not configured.");
  } else {
    const tr = await transcribeAudioChunks({
      videoPath,
      tmpDir: opts.tmpDir,
      durationSeconds: checked.durationSeconds,
      cfAccountId: opts.cfAccountId,
      cfAiToken: opts.cfAiToken,
      fetchFn: opts.fetchFn,
      checkCancelled: opts.checkCancelled,
    });
    transcriptSegments = tr.segments;
    neuronsUsed = tr.neuronsUsed;
    transcriptionStatus = transcriptSegments.length > 0 ? "complete" : "empty";
    if (transcriptionStatus === "empty") {
      uncertaintyNotes.push("Transcription completed with no detected speech segments.");
    }
  }

  // Honest visual observations: record real detected scene frame timestamps WITHOUT inventing descriptions or confidence scores.
  const visualObservations = sceneData.scenes.map((scene, idx) => ({
    timestamp_ms: scene.start_ms,
    selection_reason: idx === 0 ? "opening_frame" : "scene_change",
    observation: null,
    confidence: null,
    uncertainty_flag: false,
  }));
  uncertaintyNotes.push("Automated visual description model did not run; scene entries reflect real FFmpeg frame timestamps only.");

  const summary =
    transcriptSegments.length > 0
      ? transcriptSegments.slice(0, 4).map((s) => s.text).join(" ").slice(0, 500)
      : `Metadata and ${sceneData.scenes.length} FFmpeg scene timestamp(s) recorded across ${checked.durationSeconds.toFixed(1)}s. Transcription status: ${transcriptionStatus}.`;

  const unifiedTimeline = [
    ...sceneData.scenes.map((sc) => ({
      timestamp_ms: sc.start_ms,
      kind: "scene",
      label: `Scene ${sc.scene_index + 1}`,
      detail: `${(sc.start_ms / 1000).toFixed(2)}s – ${(sc.end_ms / 1000).toFixed(2)}s`,
    })),
    ...transcriptSegments.map((seg) => ({
      timestamp_ms: seg.start_ms,
      kind: "transcript",
      label: "Transcript",
      detail: seg.text,
    })),
  ].sort((a, b) => a.timestamp_ms - b.timestamp_ms);

  const importantMoments = sceneData.scenes.slice(0, 6).map((sc) => ({
    label: `Scene ${sc.scene_index + 1}`,
    start_ms: sc.start_ms,
    end_ms: sc.end_ms,
  }));

  return {
    metadata: {
      duration_seconds: checked.durationSeconds,
      byte_size: stat.size,
      container_format: probe.format?.format_name || "unknown",
      video_codec: checked.videoCodec,
      audio_codec: checked.audioCodec,
      width: checked.width,
      height: checked.height,
      rotation: 0,
      fps: checked.fps,
      has_audio: checked.hasAudio,
      raw_ffprobe: probe,
    },
    transcription_status: transcriptionStatus,
    transcript_segments: transcriptSegments,
    scenes: sceneData.scenes,
    visual_observations: visualObservations,
    semantic_segments: [],
    unified_timeline: unifiedTimeline,
    important_moments: importantMoments,
    uncertainty_notes: uncertaintyNotes,
    summary,
    neurons_used: neuronsUsed,
  };
}

async function postSigned(workerUrl, callbackSecret, endpoint, payload, eventId = crypto.randomUUID()) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac("sha256", callbackSecret)
    .update(`${timestamp}.${eventId}.${body}`)
    .digest("base64url");
  const res = await fetch(`${workerUrl}${endpoint}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-rf-timestamp": timestamp,
      "x-rf-event-id": eventId,
      "x-rf-signature": signature,
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Callback ${endpoint} failed with HTTP ${res.status}.`);
  }
  return res.json();
}

async function run() {
  const workerUrl = (process.env.REELFORGE_WORKER_URL || "").replace(/\/+$/, "");
  const callbackSecret = process.env.REELFORGE_CALLBACK_SECRET || "";
  const jobId = process.env.JOB_ID || "";
  const cfAccountId = process.env.CLOUDFLARE_ACCOUNT_ID || "";
  const cfAiToken = process.env.CLOUDFLARE_WORKERS_AI_TOKEN || "";

  if (!workerUrl || !callbackSecret || !UUID_RE.test(jobId)) {
    throw new Error("Missing or invalid REELFORGE_WORKER_URL, REELFORGE_CALLBACK_SECRET, or JOB_ID.");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-watch-"));
  let currentProgress = 0;
  const heartbeat = async (stage, progress, checkpoint) => {
    const clamped = Math.max(currentProgress, Math.min(99, Math.round(progress)));
    currentProgress = clamped;
    const hb = await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/heartbeat", {
      job_id: jobId,
      stage,
      progress: clamped,
      ...(checkpoint ? { checkpoint } : {}),
    });
    return Boolean(hb.cancel_requested);
  };
  const abortIfCancelled = async (stage, progress, checkpoint) => {
    const cancelled = await heartbeat(stage, progress, checkpoint);
    if (cancelled) {
      const err = new Error("Job cancelled by owner.");
      err.code = "CANCELLED";
      throw err;
    }
  };

  try {
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/claim", { job_id: jobId });
    const ctx = await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/context", { job_id: jobId });
    const sourceUrl = ctx.inputs?.source_url;
    if (!sourceUrl) throw new Error("Missing source_url in job context.");

    await abortIfCancelled("downloading_media", 15, { last_stage: "downloading_media" });
    const videoPath = path.join(tmpDir, "source.mp4");
    const dl = await fetch(sourceUrl, { signal: AbortSignal.timeout(120_000) });
    if (!dl.ok) throw new Error(`Source download failed with HTTP ${dl.status}.`);
    const videoBuf = Buffer.from(await dl.arrayBuffer());
    if (videoBuf.length === 0) throw new Error("Downloaded source media is empty.");
    fs.writeFileSync(videoPath, videoBuf);
    const sha256 = crypto.createHash("sha256").update(videoBuf).digest("hex");

    await abortIfCancelled("analyzing_media", 40, { last_stage: "analyzing_media" });
    const result = await analyzeLocalVideo(videoPath, {
      tmpDir,
      cfAccountId,
      cfAiToken,
      checkCancelled: () => heartbeat("transcribing_audio", 65, { last_stage: "transcribing_audio" }),
    });

    await abortIfCancelled("saving_results", 88, { last_stage: "saving_results" });
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/results", {
      job_id: jobId,
      product: "WATCH",
      metadata: { ...result.metadata, sha256 },
      transcription_status: result.transcription_status,
      transcript_segments: result.transcript_segments,
      scenes: result.scenes,
      visual_observations: result.visual_observations,
      semantic_segments: result.semantic_segments,
      unified_timeline: result.unified_timeline,
      important_moments: result.important_moments,
      uncertainty_notes: result.uncertainty_notes,
      summary: result.summary,
      usage: {
        provider: "cloudflare_workers_ai",
        metric: "neurons",
        quantity: result.neurons_used,
        unit: "neurons",
      },
    });

    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
      job_id: jobId,
      status: "succeeded",
      stage: "complete",
    });
  } catch (error) {
    if (error && error.code === "CANCELLED") {
      await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
        job_id: jobId,
        status: "cancelled",
        stage: "cancelled_by_owner",
      }).catch(() => undefined);
      return;
    }
    console.error("[watch.mjs]", sanitizeErrorMessage(error));
    const safeCode =
      error && typeof error.code === "string" && /^[a-z0-9_]{3,64}$/.test(error.code)
        ? error.code
        : "watch_processing_failed";
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
      job_id: jobId,
      status: "failed",
      stage: "watch_failed",
      error_code: safeCode,
    }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run();
}
