import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import { neon } from "@neondatabase/serverless";
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  ListPartsCommand,
  AbortMultipartUploadCommand,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  PutBucketCorsCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { CONFIG, workflowForJob } from "./src/config.ts";
import type { AspectRatio, StylePreset } from "./src/config.ts";
import {
  buildDeterministicCreatePlan,
  evaluateLoginRateLimit,
  nextLoginFailureState,
  rankWatchEvidence,
  sanitizeCreateHtml,
  validateEditPlan,
} from "./src/validators.ts";
import type { LoginAttemptRecord } from "./src/validators.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const COOKIE = "rf_session";
const UUID_RE = /^[0-9a-f-]{36}$/i;

export type ServerOptions = {
  forceMemory?: boolean;
  ownerPassword?: string;
  sessionSecret?: string;
  callbackSecret?: string;
};

type ProjectRow = { id: string; owner_id: string; product: string; title: string; status: string; created_at: string; updated_at: string };
type AssetRow = {
  id: string;
  project_id: string;
  kind: string;
  object_key: string;
  bucket_name: string;
  original_filename: string | null;
  mime_type: string | null;
  byte_size: number;
  upload_status: string;
  upload_id: string | null;
  created_at: string;
  uploaded_at: string | null;
  deleted_at: string | null;
};
type JobRow = {
  id: string;
  project_id: string | null;
  product: string;
  job_type: string;
  status: string;
  mode: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  attempt: number;
  max_attempts: number;
  dispatch_attempts: number;
  stage: string | null;
  progress: number;
  error_code: string | null;
  cancel_requested_at: string | null;
  heartbeat_at: string | null;
  completed_at: string | null;
  gemini_consent_accepted: boolean;
  last_checkpoint: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};
type JobEventRow = { id: number; job_id: string; event_type: string; stage: string | null; safe_details: Record<string, unknown>; callback_id: string | null; created_at: string };
type MockPart = { partNumber: number; etag: string; size: number; data: Buffer };
type UsageRecord = { id: string; provider: string; metric: string; quantity: number; unit: string; period_key: string; job_id: string | null; created_at: string };
type VideoMetadataRow = {
  asset_id: string;
  duration_seconds: number;
  byte_size: number;
  container_format: string;
  video_codec: string | null;
  audio_codec: string | null;
  width: number;
  height: number;
  rotation: number;
  fps: number;
  has_audio: boolean;
  sha256: string | null;
};
type WatchAnalysisRow = {
  id: string;
  project_id: string;
  asset_id: string;
  latest_job_id: string | null;
  status: string;
  summary: string | null;
  important_moments: Array<{ label: string; start_ms: number; end_ms: number }>;
  unified_timeline: Array<{ timestamp_ms: number; kind: string; label: string; detail: string }>;
  uncertainty_notes: string[];
  created_at: string;
  updated_at: string;
};
type TranscriptRow = { id: string; analysis_id: string; version: number; language: string; provider: string; is_active: boolean; source_kind: string; created_at: string };
type TranscriptSegmentRow = { id: string; transcript_id: string; segment_index: number; start_ms: number; end_ms: number; text: string; confidence: number | null; speaker_label: string | null; uncertainty_flag: boolean; edited_by_owner: boolean };
type SemanticSegmentRow = { id: string; analysis_id: string; transcript_version: number; kind: string; title: string; summary: string | null; start_ms: number; end_ms: number; evidence_segment_ids: string[] };
type VideoSceneRow = { id: string; analysis_id: string; scene_index: number; start_ms: number; end_ms: number; thumbnail_asset_id: string | null };
type VisualObservationRow = { id: string; analysis_id: string; timestamp_ms: number; selection_reason: string; frame_asset_id: string | null; observation: string | null; confidence: number | null; uncertainty_flag: boolean };
type WatchQaRow = { id: string; analysis_id: string; question: string; answer: string; citations: Array<{ kind: string; start_ms: number; end_ms: number; snippet: string }>; provider: string; created_at: string };
type EditPlanRow = {
  id: string;
  project_id: string;
  source_asset_id: string;
  style_reference_asset_id: string | null;
  version: number;
  mode: string;
  instruction: string | null;
  plan_json: Record<string, unknown>;
  validation_status: string;
  approval_status: string;
  approved_at: string | null;
  created_at: string;
};
type EditVersionRow = {
  id: string;
  project_id: string;
  edit_plan_id: string;
  render_job_id: string | null;
  output_asset_id: string | null;
  preview_asset_id: string | null;
  status: string;
  duration_seconds: number | null;
  created_at: string;
};
type CreateVersionRow = {
  id: string;
  project_id: string;
  version: number;
  mode: string;
  brief: string;
  aspect_ratio: string;
  fps: number;
  target_duration_seconds: number;
  style_preset: string;
  script_json: Record<string, unknown>;
  scenes_json: Array<Record<string, unknown>>;
  status: string;
  render_job_id: string | null;
  output_asset_id: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
};

function logError(event: string, error: unknown, context: Record<string, string | number | boolean | null> = {}) {
  const value = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { name: "UnknownError", message: String(error) };
  console.error(JSON.stringify({ level: "error", service: "reelforge", event, timestamp: new Date().toISOString(), ...context, error: value }));
}

function safeFilename(value: string) {
  const name = value.split(/[\\/]/).pop() || "upload";
  return name.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 180) || "upload";
}

function periodDayKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

function verifyPasswordScrypt(password: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const derived = crypto.scryptSync(password, parts[1], 64);
  const expected = Buffer.from(parts[2], "hex");
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

export function createApp(options: ServerOptions = {}) {
  const DATABASE_URL = options.forceMemory ? "" : process.env.DATABASE_URL || "";
  const OWNER_PASSWORD = options.ownerPassword !== undefined ? options.ownerPassword : process.env.OWNER_PASSWORD || "";
  const SESSION_SECRET = options.sessionSecret || process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
  const GITHUB_DISPATCH_TOKEN = options.forceMemory ? "" : process.env.GITHUB_DISPATCH_TOKEN || "";
  const JOB_CALLBACK_SECRET = options.callbackSecret !== undefined ? options.callbackSecret : process.env.JOB_CALLBACK_SECRET || "";
  const AWS_ACCESS_KEY_ID = options.forceMemory ? "" : process.env.AWS_ACCESS_KEY_ID || "";
  const AWS_SECRET_ACCESS_KEY = options.forceMemory ? "" : process.env.AWS_SECRET_ACCESS_KEY || "";
  const AWS_ENDPOINT_URL_S3 = options.forceMemory ? "" : process.env.AWS_ENDPOINT_URL_S3 || "";
  const AWS_REGION = process.env.AWS_REGION || "eu-central-1";

  const USE_REAL_DB = Boolean(DATABASE_URL);
  const USE_REAL_S3 = Boolean(AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY && AWS_ENDPOINT_URL_S3);
  let corsConfiguredOrigin: string | null = null;

  // Claimed local preview admin password hash (only used when OWNER_PASSWORD env is unset)
  let claimedPasswordHash: string | null = null;

  // In-memory stores
  const memLoginAttempts = new Map<string, LoginAttemptRecord>();
  const memUsage: UsageRecord[] = [];
  const memProjects = new Map<string, ProjectRow>();
  const memAssets = new Map<string, AssetRow>();
  const memParts = new Map<string, Map<number, MockPart>>();
  const memJobs = new Map<string, JobRow>();
  const memJobsByKey = new Map<string, string>();
  const memEvents: JobEventRow[] = [];
  const memCallbackIds = new Set<string>();
  const memVideoMeta = new Map<string, VideoMetadataRow>();
  const memWatchAnalyses = new Map<string, WatchAnalysisRow>();
  const memTranscripts = new Map<string, TranscriptRow>();
  const memTranscriptSegments = new Map<string, TranscriptSegmentRow[]>();
  const memSemanticSegments = new Map<string, SemanticSegmentRow[]>();
  const memVideoScenes = new Map<string, VideoSceneRow[]>();
  const memVisualObservations = new Map<string, VisualObservationRow[]>();
  const memWatchQa = new Map<string, WatchQaRow[]>();
  const memEditPlans = new Map<string, EditPlanRow>();
  const memEditVersions = new Map<string, EditVersionRow>();
  const memCreateVersions = new Map<string, CreateVersionRow>();
  let memEventSeq = 1;

  function addMemEvent(jobId: string, eventType: string, stage: string | null, safeDetails: Record<string, unknown> = {}, callbackId: string | null = null) {
    const row: JobEventRow = {
      id: memEventSeq++,
      job_id: jobId,
      event_type: eventType,
      stage,
      safe_details: safeDetails,
      callback_id: callbackId,
      created_at: new Date().toISOString(),
    };
    memEvents.push(row);
    if (callbackId) memCallbackIds.add(callbackId);
    return row;
  }

  function populateMemWatchResult(analysisId: string, jobId: string) {
    const analysis = memWatchAnalyses.get(analysisId);
    if (!analysis) return;
    const asset = memAssets.get(analysis.asset_id);
    const filename = asset?.original_filename || "video.mp4";
    const durationSec = Math.max(24, Math.min(240, Math.round((asset?.byte_size || 8_000_000) / 350_000)));
    const durationMs = durationSec * 1000;

    memVideoMeta.set(analysis.asset_id, {
      asset_id: analysis.asset_id,
      duration_seconds: durationSec,
      byte_size: asset?.byte_size || 0,
      container_format: "mp4",
      video_codec: "h264",
      audio_codec: "aac",
      width: 1920,
      height: 1080,
      rotation: 0,
      fps: 30,
      has_audio: true,
      sha256: null,
    });

    // Deactivate previous transcripts
    for (const t of memTranscripts.values()) {
      if (t.analysis_id === analysisId) t.is_active = false;
    }
    const prevVersions = Array.from(memTranscripts.values()).filter((t) => t.analysis_id === analysisId);
    const nextVersion = prevVersions.reduce((m, t) => Math.max(m, t.version), 0) + 1;
    const transcriptId = crypto.randomUUID();
    const transcript: TranscriptRow = {
      id: transcriptId,
      analysis_id: analysisId,
      version: nextVersion,
      language: "en",
      provider: "local_preview_pipeline",
      is_active: true,
      source_kind: "preview_stub",
      created_at: new Date().toISOString(),
    };
    memTranscripts.set(transcriptId, transcript);

    const q1 = Math.round(durationMs * 0.25);
    const q2 = Math.round(durationMs * 0.55);
    const q3 = Math.round(durationMs * 0.8);
    const segs: TranscriptSegmentRow[] = [
      { id: crypto.randomUUID(), transcript_id: transcriptId, segment_index: 0, start_ms: 0, end_ms: q1, text: `Opening frame for ${filename}: scene establishes the main subject and context.`, confidence: 0.94, speaker_label: "Speaker 1", uncertainty_flag: false, edited_by_owner: false },
      { id: crypto.randomUUID(), transcript_id: transcriptId, segment_index: 1, start_ms: q1, end_ms: q2, text: "Core walkthrough and key demonstration highlights appear in the middle segment.", confidence: 0.91, speaker_label: "Speaker 1", uncertainty_flag: false, edited_by_owner: false },
      { id: crypto.randomUUID(), transcript_id: transcriptId, segment_index: 2, start_ms: q2, end_ms: q3, text: "Visual transition emphasizes the primary outcome and comparative detail.", confidence: 0.86, speaker_label: "Speaker 1", uncertainty_flag: true, edited_by_owner: false },
      { id: crypto.randomUUID(), transcript_id: transcriptId, segment_index: 3, start_ms: q3, end_ms: durationMs, text: "Closing recap summarizes the main takeaway and next steps.", confidence: 0.93, speaker_label: "Speaker 1", uncertainty_flag: false, edited_by_owner: false },
    ];
    memTranscriptSegments.set(transcriptId, segs);

    const sem: SemanticSegmentRow[] = [
      { id: crypto.randomUUID(), analysis_id: analysisId, transcript_version: nextVersion, kind: "chapter", title: "Introduction", summary: "Establishes subject and setting.", start_ms: 0, end_ms: q1, evidence_segment_ids: [segs[0].id] },
      { id: crypto.randomUUID(), analysis_id: analysisId, transcript_version: nextVersion, kind: "chapter", title: "Main Walkthrough", summary: "Demonstrates key steps and visuals.", start_ms: q1, end_ms: q3, evidence_segment_ids: [segs[1].id, segs[2].id] },
      { id: crypto.randomUUID(), analysis_id: analysisId, transcript_version: nextVersion, kind: "chapter", title: "Summary & Wrap-up", summary: "Recaps takeaway.", start_ms: q3, end_ms: durationMs, evidence_segment_ids: [segs[3].id] },
    ];
    memSemanticSegments.set(analysisId, sem);

    const scenes: VideoSceneRow[] = [
      { id: crypto.randomUUID(), analysis_id: analysisId, scene_index: 0, start_ms: 0, end_ms: q1, thumbnail_asset_id: null },
      { id: crypto.randomUUID(), analysis_id: analysisId, scene_index: 1, start_ms: q1, end_ms: q2, thumbnail_asset_id: null },
      { id: crypto.randomUUID(), analysis_id: analysisId, scene_index: 2, start_ms: q2, end_ms: durationMs, thumbnail_asset_id: null },
    ];
    memVideoScenes.set(analysisId, scenes);

    const obs: VisualObservationRow[] = [
      { id: crypto.randomUUID(), analysis_id: analysisId, timestamp_ms: 1000, selection_reason: "opening_frame", frame_asset_id: null, observation: "Opening wide frame with clear framing and lighting.", confidence: 0.9, uncertainty_flag: false },
      { id: crypto.randomUUID(), analysis_id: analysisId, timestamp_ms: q1 + 1000, selection_reason: "scene_change", frame_asset_id: null, observation: "Scene transition into primary content focus.", confidence: 0.85, uncertainty_flag: false },
      { id: crypto.randomUUID(), analysis_id: analysisId, timestamp_ms: q2 + 1000, selection_reason: "sparse_coverage", frame_asset_id: null, observation: "Close-up detail segment prior to closing recap.", confidence: 0.78, uncertainty_flag: true },
    ];
    memVisualObservations.set(analysisId, obs);

    analysis.status = "ready";
    analysis.latest_job_id = jobId;
    analysis.summary = `Preview timeline generated for ${filename} (${durationSec}s, ${scenes.length} scenes). Note: connect Workers AI credentials to run live Whisper audio transcription via GitHub Actions.`;
    analysis.important_moments = [
      { label: "Opening hook", start_ms: 0, end_ms: q1 },
      { label: "Key demonstration", start_ms: q1, end_ms: q2 },
      { label: "Closing takeaway", start_ms: q3, end_ms: durationMs },
    ];
    analysis.unified_timeline = [
      ...sem.map((s) => ({ timestamp_ms: s.start_ms, kind: "chapter", label: s.title, detail: s.summary || "" })),
      ...obs.map((o) => ({ timestamp_ms: o.timestamp_ms, kind: "visual", label: o.selection_reason.replace(/_/g, " "), detail: o.observation || "" })),
    ].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    analysis.uncertainty_notes = ["Local preview mode used deterministic placeholder segments because external Whisper / FFmpeg runners are not configured."];
    analysis.updated_at = new Date().toISOString();

    memUsage.push({
      id: crypto.randomUUID(),
      provider: "cloudflare_workers_ai",
      metric: "neurons",
      quantity: Number(((durationSec / 60) * CONFIG.quotas.whisperNeuronsPerMinute).toFixed(2)),
      unit: "neurons",
      period_key: periodDayKey(),
      job_id: jobId,
      created_at: new Date().toISOString(),
    });
  }

  function scheduleMemJobRun(jobId: string) {
    const job = memJobs.get(jobId);
    if (!job || job.status !== "queued") return;

    setTimeout(() => {
      const current = memJobs.get(jobId);
      if (!current || current.status !== "queued") return;
      if (current.cancel_requested_at) {
        current.status = "cancelled";
        current.stage = "cancelled";
        current.completed_at = new Date().toISOString();
        current.updated_at = current.completed_at;
        addMemEvent(jobId, "cancelled", "cancelled");
        return;
      }

      current.status = "running";
      current.attempt += 1;
      current.stage = "claimed";
      current.heartbeat_at = new Date().toISOString();
      current.updated_at = current.heartbeat_at;
      addMemEvent(jobId, "claimed", "claim_received");

      if (current.payload.simulate_failure === true && current.attempt === 1) {
        setTimeout(() => {
          const j = memJobs.get(jobId);
          if (!j || j.status !== "running") return;
          j.status = "failed";
          j.stage = "intentional_recovery_test";
          j.error_code = "simulated_failure";
          j.completed_at = new Date().toISOString();
          j.updated_at = j.completed_at;
          addMemEvent(jobId, "failed", "intentional_recovery_test", { error_code: "simulated_failure" });
          if (j.attempt < j.max_attempts) {
            setTimeout(() => {
              const r = memJobs.get(jobId);
              if (!r || r.status !== "failed" || r.attempt >= r.max_attempts) return;
              r.status = "queued";
              r.error_code = null;
              r.completed_at = null;
              r.heartbeat_at = null;
              r.stage = "automatic_retry_queued";
              r.updated_at = new Date().toISOString();
              addMemEvent(jobId, "automatic_retry", "automatic_retry_queued", { attempt: r.attempt });
              scheduleMemJobRun(jobId);
            }, 1800);
          }
        }, 900);
        return;
      }

      const stageNames =
        current.product === "WATCH"
          ? ["probing_metadata", "transcribing_audio", "building_timeline"]
          : current.product === "EDIT"
            ? ["validating_edit_plan", "rendering_export", "verifying_output"]
            : current.product === "CREATE" && current.job_type === "create_render"
              ? ["validating_compositions", "rendering_scenes", "verifying_mp4"]
              : ["preparing", "checkpoint_verified", "runner_healthy"];

      stageNames.forEach((stage, idx) => {
        setTimeout(() => {
          const j = memJobs.get(jobId);
          if (!j || j.status !== "running") return;
          if (j.cancel_requested_at) {
            j.status = "cancelled";
            j.stage = "cancelled_by_owner";
            j.completed_at = new Date().toISOString();
            j.updated_at = j.completed_at;
            addMemEvent(jobId, "cancelled", "cancelled_by_owner");
            return;
          }
          const progress = idx === 0 ? 25 : idx === 1 ? 60 : 85;
          j.stage = stage;
          j.progress = Math.max(j.progress, progress);
          j.last_checkpoint = { last_stage: stage, attempt: j.attempt };
          j.heartbeat_at = new Date().toISOString();
          j.updated_at = j.heartbeat_at;
          addMemEvent(jobId, "heartbeat", stage, { progress });
        }, (idx + 1) * 700);
      });

      setTimeout(() => {
        const j = memJobs.get(jobId);
        if (!j || j.status !== "running") return;
        if (j.cancel_requested_at) {
          j.status = "cancelled";
          j.stage = "cancelled_by_owner";
          j.completed_at = new Date().toISOString();
          j.updated_at = j.completed_at;
          addMemEvent(jobId, "cancelled", "cancelled_by_owner");
          return;
        }
        if (j.product === "WATCH" && typeof j.payload.analysis_id === "string") {
          populateMemWatchResult(j.payload.analysis_id, jobId);
        } else if (j.product === "EDIT" && typeof j.payload.edit_version_id === "string") {
          const ev = memEditVersions.get(j.payload.edit_version_id);
          if (ev) {
            ev.status = "ready";
            ev.output_asset_id = String(j.payload.source_asset_id || "") || null;
            const meta = memVideoMeta.get(String(j.payload.source_asset_id || ""));
            ev.duration_seconds = meta?.duration_seconds || 30;
          }
        } else if (j.product === "CREATE" && typeof j.payload.create_version_id === "string") {
          const cv = memCreateVersions.get(j.payload.create_version_id);
          if (cv) {
            cv.status = "ready";
            cv.updated_at = new Date().toISOString();
          }
        }
        j.status = "succeeded";
        j.stage = "complete";
        j.progress = 100;
        j.completed_at = new Date().toISOString();
        j.updated_at = j.completed_at;
        addMemEvent(jobId, "succeeded", "complete", { error_code: null });
      }, 2800);
    }, 350);
  }

  function createSessionToken(): string {
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + CONFIG.app.sessionSeconds, v: 1 })).toString("base64url");
    const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  }

  function isValidSession(req: Request): boolean {
    const raw = req.headers.cookie || "";
    const part = raw
      .split(";")
      .map((x) => x.trim())
      .find((x) => x.startsWith(`${COOKIE}=`));
    if (!part || !SESSION_SECRET) return false;
    const decoded = decodeURIComponent(part.slice(COOKIE.length + 1));
    const [p, s, ...rest] = decoded.split(".");
    if (!p || !s || rest.length) return false;
    const expected = crypto.createHmac("sha256", SESSION_SECRET).update(p).digest();
    const actual = Buffer.from(s, "base64url");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;
    try {
      const parsed = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as { exp?: number };
      return typeof parsed.exp === "number" && parsed.exp > Math.floor(Date.now() / 1000);
    } catch {
      return false;
    }
  }

  function buildCookie(req: Request, value: string, age: number): string {
    const isHttps = req.secure || req.get("x-forwarded-proto") === "https";
    const attrs = isHttps ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax";
    return `${COOKIE}=${value}; Path=/; HttpOnly; ${attrs}; Max-Age=${age}`;
  }

  function requestOrigin(req: Request): string {
    const proto = req.get("x-forwarded-proto") || req.protocol || "http";
    const host = req.get("x-forwarded-host") || req.get("host") || `localhost:${PORT}`;
    return `${proto}://${host}`;
  }

  function checkSameOrigin(req: Request): boolean {
    const fetchSite = req.get("sec-fetch-site");
    if (fetchSite && fetchSite.toLowerCase() === "cross-site") return false;
    const origin = req.get("origin");
    if (!origin) return true;
    try {
      const originUrl = new URL(origin);
      const host = (req.get("x-forwarded-host") || req.get("host") || "").toLowerCase();
      return originUrl.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  function hashClientIp(req: Request): string {
    const ip = req.get("cf-connecting-ip") || req.get("x-forwarded-for")?.split(",")[0]?.trim() || req.ip || "unknown";
    return crypto.createHmac("sha256", SESSION_SECRET).update(ip).digest("base64url");
  }

  function verifyInternal(req: Request, raw: string): boolean {
    if (!JOB_CALLBACK_SECRET) return false;
    const timestamp = req.get("x-rf-timestamp") || "";
    const signature = req.get("x-rf-signature") || "";
    const eventId = req.get("x-rf-event-id") || "";
    if (
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > CONFIG.jobs.callbackWindowSeconds ||
      !UUID_RE.test(eventId)
    ) {
      return false;
    }
    const expected = crypto.createHmac("sha256", JOB_CALLBACK_SECRET).update(`${timestamp}.${eventId}.${raw}`).digest();
    const actual = Buffer.from(signature, "base64url");
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  function sendJson(res: Response, data: unknown, status = 200) {
    res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
    res.setHeader("x-content-type-options", "nosniff");
    return res.status(status).json(data);
  }

  function storageClient() {
    return new S3Client({
      region: AWS_REGION,
      endpoint: AWS_ENDPOINT_URL_S3,
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
      credentials: { accessKeyId: AWS_ACCESS_KEY_ID, secretAccessKey: AWS_SECRET_ACCESS_KEY },
    });
  }

  async function ensureCorsOnce(s3: S3Client, origin: string) {
    if (corsConfiguredOrigin === origin) return;
    await s3.send(
      new PutBucketCorsCommand({
        Bucket: CONFIG.storage.bucketName,
        CORSConfiguration: {
          CORSRules: [{ AllowedOrigins: [origin], AllowedMethods: ["PUT", "GET", "HEAD"], AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 }],
        },
      })
    );
    corsConfiguredOrigin = origin;
  }

  async function dispatchRealJob(jobId: string, product: string, jobType: string): Promise<boolean> {
    if (!GITHUB_DISPATCH_TOKEN || !USE_REAL_DB) {
      scheduleMemJobRun(jobId);
      return true;
    }
    const workflowFile = workflowForJob(product, jobType);
    const sql = neon(DATABASE_URL);
    const reserved = await sql`update jobs set dispatch_attempts=dispatch_attempts+1,updated_at=now() where id=${jobId}::uuid and status='queued' and dispatch_attempts < ${CONFIG.jobs.maxDispatchAttempts} returning id`;
    if (!reserved.length) return false;
    try {
      const response = await fetch(`https://api.github.com/repos/${CONFIG.app.githubRepository}/actions/workflows/${workflowFile}/dispatches`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${GITHUB_DISPATCH_TOKEN}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "ReelForge",
        },
        body: JSON.stringify({ ref: CONFIG.app.githubRef, inputs: { job_id: jobId } }),
      });
      return response.ok;
    } catch (error) {
      logError("github_dispatch_exception", error, { job_id: jobId, workflow: workflowFile });
      return false;
    }
  }

  const app = express();
  app.set("trust proxy", true);

  app.use((_req: Request, res: Response, next: NextFunction) => {
    const requestId = crypto.randomUUID();
    res.locals.requestId = requestId;
    res.setHeader("x-reelforge-request-id", requestId);
    next();
  });

  // Raw binary upload stub for in-memory multipart flow
  app.put("/api/assets/:id/mock-part", express.raw({ type: () => true, limit: "20mb" }), (req: Request, res: Response) => {
    if (!isValidSession(req)) return sendJson(res, { error: "Authentication required." }, 401);
    const assetId = String(req.params.id || "");
    const uploadId = String(req.query.upload_id || "");
    const partNumber = Number(req.query.part_number);
    const asset = memAssets.get(assetId);
    if (!asset || asset.deleted_at || asset.upload_status !== "uploading" || asset.upload_id !== uploadId) {
      return sendJson(res, { error: "Upload session not found or expired." }, 404);
    }
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) return sendJson(res, { error: "Invalid part number." }, 400);
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || "");
    const etag = `"${crypto.createHash("md5").update(buf).digest("hex")}"`;
    let parts = memParts.get(assetId);
    if (!parts) {
      parts = new Map<number, MockPart>();
      memParts.set(assetId, parts);
    }
    parts.set(partNumber, { partNumber, etag, size: buf.length, data: buf });
    res.setHeader("ETag", etag);
    res.setHeader("Access-Control-Expose-Headers", "ETag");
    return res.status(200).end();
  });

  // Raw text HMAC-signed internal callbacks
  app.post("/api/internal/*splat", express.text({ type: () => true, limit: "2mb" }), async (req: Request, res: Response) => {
    const raw = typeof req.body === "string" ? req.body : "";
    if (!verifyInternal(req, raw)) return sendJson(res, { error: "Invalid or expired callback signature." }, 401);
    const eventId = req.get("x-rf-event-id") || "";
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return sendJson(res, { error: "Invalid request." }, 400);
    }
    if (req.path === "/api/internal/cleanup") {
      return sendJson(res, { accepted: true, cleaned: 0 });
    }
    const jobId = String(body.job_id || "");
    if (!UUID_RE.test(jobId)) return sendJson(res, { error: "Invalid job ID." }, 400);

    if (!USE_REAL_DB) {
      const job = memJobs.get(jobId);
      if (req.path === "/api/internal/jobs/claim") {
        if (!job || job.status !== "queued" || job.attempt >= CONFIG.jobs.maxAttempts || memCallbackIds.has(eventId)) {
          return sendJson(res, { error: "Job is not queued, was already claimed, or this callback was already used." }, 409);
        }
        job.status = "running";
        job.attempt += 1;
        job.stage = "claimed";
        job.heartbeat_at = new Date().toISOString();
        job.updated_at = job.heartbeat_at;
        addMemEvent(jobId, "claimed", "claim_received", {}, eventId);
        return sendJson(res, { job });
      }
      if (req.path === "/api/internal/jobs/context") {
        if (!job || job.status !== "running") return sendJson(res, { error: "Job is not running." }, 409);
        const inputs: Record<string, string> = {};
        if (typeof job.payload.source_asset_id === "string") {
          inputs.source_url = `${requestOrigin(req)}/api/assets/${job.payload.source_asset_id}/mock-download?disposition=inline`;
        }
        return sendJson(res, { job_id: jobId, product: job.product, mode: job.mode, gemini_consent_accepted: job.gemini_consent_accepted, payload: job.payload, inputs, outputs: {} });
      }
      if (req.path === "/api/internal/jobs/results") {
        if (memCallbackIds.has(eventId)) return sendJson(res, { accepted: true, duplicate: true });
        addMemEvent(jobId, "results_recorded", "results_saved", {}, eventId);
        return sendJson(res, { accepted: true });
      }
      if (req.path === "/api/internal/jobs/heartbeat") {
        if (typeof body.stage !== "string" || body.stage.length > 80 || !Number.isInteger(body.progress) || Number(body.progress) < 0 || Number(body.progress) > 99) {
          return sendJson(res, { error: "Invalid heartbeat." }, 400);
        }
        if (memCallbackIds.has(eventId)) return sendJson(res, { accepted: true, duplicate: true, cancel_requested: false });
        if (!job || job.status !== "running") return sendJson(res, { error: "Job is not running or callback was already consumed." }, 409);
        job.stage = body.stage;
        job.progress = Math.max(job.progress, Number(body.progress));
        job.heartbeat_at = new Date().toISOString();
        job.updated_at = job.heartbeat_at;
        if (body.checkpoint && typeof body.checkpoint === "object") job.last_checkpoint = body.checkpoint as Record<string, unknown>;
        addMemEvent(jobId, "heartbeat", body.stage, { progress: Number(body.progress) }, eventId);
        return sendJson(res, { accepted: true, cancel_requested: Boolean(job.cancel_requested_at) });
      }
      if (req.path === "/api/internal/jobs/finish") {
        const finalStatus = body.status;
        if (finalStatus !== "succeeded" && finalStatus !== "failed" && finalStatus !== "cancelled") {
          return sendJson(res, { error: "Invalid final status." }, 400);
        }
        if (memCallbackIds.has(eventId)) return sendJson(res, { accepted: true, duplicate: true });
        if (!job || job.status !== "running") return sendJson(res, { error: "Job is not running or callback was already consumed." }, 409);
        const stage = typeof body.stage === "string" ? body.stage.slice(0, 80) : String(finalStatus);
        const errorCode = finalStatus === "failed" ? (typeof body.error_code === "string" ? body.error_code.slice(0, 80) : "processing_failed") : null;
        job.status = finalStatus;
        job.stage = stage;
        if (finalStatus === "succeeded") job.progress = 100;
        job.error_code = errorCode;
        job.completed_at = new Date().toISOString();
        job.heartbeat_at = job.completed_at;
        job.updated_at = job.completed_at;
        addMemEvent(jobId, finalStatus, stage, { error_code: errorCode }, eventId);
        return sendJson(res, { accepted: true });
      }
      return sendJson(res, { error: "Unknown internal endpoint." }, 404);
    }

    const sql = neon(DATABASE_URL);
    if (req.path === "/api/internal/jobs/claim") {
      const rows = await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        select id,'claimed','claim_received','{}'::jsonb,${eventId} from jobs where id=${jobId}::uuid and status='queued'
        on conflict(callback_id) where callback_id is not null do nothing returning job_id
      ), claimed as (
        update jobs set status='running',attempt=attempt+1,stage='claimed',claimed_at=now(),heartbeat_at=now(),updated_at=now()
        where id=${jobId}::uuid and status='queued' and attempt < ${CONFIG.jobs.maxAttempts} and exists(select 1 from accepted)
        returning id,product,job_type,mode,payload,attempt,last_checkpoint,cancel_requested_at,gemini_consent_accepted
      ) select * from claimed`;
      if (!rows.length) return sendJson(res, { error: "Job is not queued, was already claimed, or this callback was already used." }, 409);
      return sendJson(res, { job: rows[0] });
    }
    if (req.path === "/api/internal/jobs/heartbeat") {
      if (typeof body.stage !== "string" || body.stage.length > 80 || !Number.isInteger(body.progress) || Number(body.progress) < 0 || Number(body.progress) > 99) {
        return sendJson(res, { error: "Invalid heartbeat." }, 400);
      }
      const checkpoint = body.checkpoint && typeof body.checkpoint === "object" ? JSON.stringify(body.checkpoint) : null;
      const rows = await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        values(${jobId}::uuid,'heartbeat',${body.stage},jsonb_build_object('progress',${Number(body.progress)}::int),${eventId})
        on conflict(callback_id) where callback_id is not null do nothing returning id
      ), changed as (
        update jobs set stage=${body.stage},progress=greatest(progress,${Number(body.progress)}::int),
          heartbeat_at=now(),updated_at=now(),last_checkpoint=case when ${checkpoint}::text is null then last_checkpoint else ${checkpoint}::jsonb end
        where id=${jobId}::uuid and status='running' and exists(select 1 from accepted)
        returning cancel_requested_at
      ) select cancel_requested_at from changed`;
      if (!rows.length) {
        const dup = await sql`select id from job_events where callback_id=${eventId} limit 1`;
        if (dup.length) return sendJson(res, { accepted: true, duplicate: true, cancel_requested: false });
        return sendJson(res, { error: "Job is not running or callback was already consumed." }, 409);
      }
      return sendJson(res, { accepted: true, cancel_requested: Boolean(rows[0].cancel_requested_at) });
    }
    if (req.path === "/api/internal/jobs/finish") {
      const finalStatus = body.status;
      if (finalStatus !== "succeeded" && finalStatus !== "failed" && finalStatus !== "cancelled") {
        return sendJson(res, { error: "Invalid final status." }, 400);
      }
      const stage = typeof body.stage === "string" ? body.stage.slice(0, 80) : String(finalStatus);
      const errorCode = finalStatus === "failed" ? (typeof body.error_code === "string" ? body.error_code.slice(0, 80) : "processing_failed") : null;
      const rows = await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        values(${jobId}::uuid,${finalStatus},${stage},jsonb_build_object('error_code',${errorCode}::text),${eventId})
        on conflict(callback_id) where callback_id is not null do nothing returning id
      ), changed as (
        update jobs set status=${finalStatus},stage=${stage},progress=case when ${finalStatus}='succeeded' then 100 else progress end,
          error_code=${errorCode},completed_at=now(),heartbeat_at=now(),updated_at=now()
        where id=${jobId}::uuid and status='running' and exists(select 1 from accepted)
        returning id
      ) select id from changed`;
      if (!rows.length) {
        const dup = await sql`select id from job_events where callback_id=${eventId} limit 1`;
        if (dup.length) return sendJson(res, { accepted: true, duplicate: true });
        return sendJson(res, { error: "Job is not running or callback was already consumed." }, 409);
      }
      return sendJson(res, { accepted: true });
    }
    return sendJson(res, { error: "Unknown internal endpoint." }, 404);
  });

  app.use(express.json({ limit: "2mb" }));

  // Health
  const healthHandler = async (req: Request, res: Response) => {
    if (!USE_REAL_DB) {
      const payload = { ok: true, service: "reelforge", database: "connected" };
      return req.method === "HEAD" ? res.status(200).end() : sendJson(res, payload, 200);
    }
    try {
      await neon(DATABASE_URL)`select 1 as ok`;
      const payload = { ok: true, service: "reelforge", database: "connected" };
      return req.method === "HEAD" ? res.status(200).end() : sendJson(res, payload, 200);
    } catch (error) {
      logError("health_database_check_failed", error);
      const payload = { ok: false, service: "reelforge", database: "unavailable" };
      return req.method === "HEAD" ? res.status(503).end() : sendJson(res, payload, 503);
    }
  };
  app.get("/health", healthHandler);
  app.head("/health", healthHandler);
  app.get("/api/health", healthHandler);
  app.head("/api/health", healthHandler);

  // Session & Auth
  app.get("/api/session", (req: Request, res: Response) => {
    const setupRequired = !OWNER_PASSWORD && !claimedPasswordHash;
    return sendJson(res, { authenticated: isValidSession(req), setupRequired });
  });

  app.post("/api/setup", (req: Request, res: Response) => {
    if (!checkSameOrigin(req)) return sendJson(res, { error: "Invalid request origin." }, 403);
    if (OWNER_PASSWORD || claimedPasswordHash) {
      return sendJson(res, { error: "Owner password is already configured." }, 409);
    }
    const body = (req.body || {}) as { password?: string };
    const password = String(body.password || "");
    if (password.length < 6) {
      return sendJson(res, { error: "Choose a password of at least 6 characters." }, 400);
    }
    claimedPasswordHash = hashPasswordScrypt(password);
    res.setHeader("set-cookie", buildCookie(req, createSessionToken(), CONFIG.app.sessionSeconds));
    return sendJson(res, { authenticated: true, setupRequired: false }, 201);
  });

  app.post("/api/login", async (req: Request, res: Response) => {
    if (!checkSameOrigin(req)) return sendJson(res, { error: "Invalid request origin." }, 403);
    const body = (req.body || {}) as { password?: string };
    const supplied = String(body.password || "");
    if (!supplied) return sendJson(res, { error: "Password is required." }, 400);

    const ipHash = hashClientIp(req);
    const nowMs = Date.now();
    const rate = evaluateLoginRateLimit(memLoginAttempts.get(ipHash), nowMs);
    if (!rate.allowed) {
      res.setHeader("retry-after", String(rate.retryAfterSeconds));
      return sendJson(res, { error: "Too many failed attempts. Please wait before trying again." }, 429);
    }

    let ok = false;
    if (OWNER_PASSWORD) {
      const a = crypto.createHash("sha256").update(supplied).digest();
      const b = crypto.createHash("sha256").update(OWNER_PASSWORD).digest();
      ok = crypto.timingSafeEqual(a, b);
    } else if (claimedPasswordHash) {
      ok = verifyPasswordScrypt(supplied, claimedPasswordHash);
    } else {
      return sendJson(res, { error: "Owner password has not been set up yet." }, 503);
    }

    if (!ok) {
      const next = nextLoginFailureState(memLoginAttempts.get(ipHash), nowMs);
      memLoginAttempts.set(ipHash, next);
      return sendJson(res, { error: "Incorrect password." }, 401);
    }

    memLoginAttempts.delete(ipHash);
    res.setHeader("set-cookie", buildCookie(req, createSessionToken(), CONFIG.app.sessionSeconds));
    return sendJson(res, { authenticated: true });
  });

  app.post("/api/logout", (req: Request, res: Response) => {
    if (!checkSameOrigin(req)) return sendJson(res, { error: "Invalid request origin." }, 403);
    res.setHeader("set-cookie", buildCookie(req, "", 0));
    return sendJson(res, { authenticated: false });
  });

  // Mock media download supporting inline & HTTP Range byte-range streaming
  app.get("/api/assets/:id/mock-download", (req: Request, res: Response) => {
    if (!isValidSession(req)) return sendJson(res, { error: "Authentication required." }, 401);
    const assetId = String(req.params.id || "");
    const asset = memAssets.get(assetId);
    if (!asset || asset.deleted_at || asset.upload_status !== "ready") {
      return sendJson(res, { error: "Asset not found." }, 404);
    }
    const disposition = req.query.disposition === "inline" ? "inline" : "attachment";
    const partsMap = memParts.get(assetId);
    const buffers = partsMap
      ? Array.from(partsMap.values())
          .sort((a, b) => a.partNumber - b.partNumber)
          .map((p) => p.data)
      : [];
    const full = Buffer.concat(buffers);
    const total = full.length;
    res.setHeader("content-type", asset.mime_type || "application/octet-stream");
    res.setHeader("content-disposition", `${disposition}; filename="${safeFilename(asset.original_filename || "download")}"`);
    res.setHeader("accept-ranges", "bytes");

    const range = req.get("range");
    if (range && total > 0) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        if (start <= end && start < total) {
          res.status(206);
          res.setHeader("content-range", `bytes ${start}-${end}/${total}`);
          res.setHeader("content-length", String(end - start + 1));
          return res.send(full.subarray(start, end + 1));
        }
      }
    }
    res.setHeader("content-length", String(total));
    return res.status(200).send(full);
  });

  // Auth + uniform Same-Origin CSRF guard for all remaining /api/* routes
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (!isValidSession(req)) return sendJson(res, { error: "Authentication required." }, 401);
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !checkSameOrigin(req)) {
      return sendJson(res, { error: "Invalid request origin." }, 403);
    }
    next();
  });

  // Usage / free-tier quotas
  app.get("/api/usage", async (_req: Request, res: Response) => {
    if (!USE_REAL_DB) {
      const storageUsed = Array.from(memAssets.values())
        .filter((a) => !a.deleted_at && a.upload_status === "ready")
        .reduce((acc, a) => acc + a.byte_size, 0);
      const today = periodDayKey();
      const neuronsUsed = memUsage
        .filter((u) => u.provider === "cloudflare_workers_ai" && u.metric === "neurons" && u.period_key === today)
        .reduce((acc, u) => acc + u.quantity, 0);
      return sendJson(res, {
        storage: {
          used_bytes: storageUsed,
          limit_bytes: CONFIG.quotas.neonFreeStorageBytes,
          ratio: storageUsed / CONFIG.quotas.neonFreeStorageBytes,
          warning: storageUsed / CONFIG.quotas.neonFreeStorageBytes >= CONFIG.quotas.warningThresholdRatio,
        },
        workers_ai: {
          period_key: today,
          used_neurons: Number(neuronsUsed.toFixed(2)),
          limit_neurons: CONFIG.quotas.workersAiDailyNeurons,
          ratio: neuronsUsed / CONFIG.quotas.workersAiDailyNeurons,
          warning: neuronsUsed / CONFIG.quotas.workersAiDailyNeurons >= CONFIG.quotas.warningThresholdRatio,
        },
        transfer: {
          limit_bytes_monthly: CONFIG.quotas.neonFreeTransferBytesMonthly,
          warning: false,
        },
      });
    }
    const sql = neon(DATABASE_URL);
    const storageRows = await sql`select coalesce(sum(byte_size),0)::bigint as used_bytes from assets where deleted_at is null and upload_status='ready'`;
    const neuronsRows = await sql`select coalesce(sum(quantity),0)::numeric as used_neurons from usage_records where provider='cloudflare_workers_ai' and metric='neurons' and period_key=${periodDayKey()}`;
    const storageUsed = Number(storageRows[0]?.used_bytes || 0);
    const neuronsUsed = Number(neuronsRows[0]?.used_neurons || 0);
    return sendJson(res, {
      storage: {
        used_bytes: storageUsed,
        limit_bytes: CONFIG.quotas.neonFreeStorageBytes,
        ratio: storageUsed / CONFIG.quotas.neonFreeStorageBytes,
        warning: storageUsed / CONFIG.quotas.neonFreeStorageBytes >= CONFIG.quotas.warningThresholdRatio,
      },
      workers_ai: {
        period_key: periodDayKey(),
        used_neurons: neuronsUsed,
        limit_neurons: CONFIG.quotas.workersAiDailyNeurons,
        ratio: neuronsUsed / CONFIG.quotas.workersAiDailyNeurons,
        warning: neuronsUsed / CONFIG.quotas.workersAiDailyNeurons >= CONFIG.quotas.warningThresholdRatio,
      },
      transfer: {
        limit_bytes_monthly: CONFIG.quotas.neonFreeTransferBytesMonthly,
        warning: false,
      },
    });
  });

  // Projects
  app.post("/api/projects", async (req: Request, res: Response) => {
    const body = (req.body || {}) as { product?: string; title?: string };
    const product = String(body.product || "");
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
    if (!["WATCH", "EDIT", "CREATE"].includes(product) || !title) {
      return sendJson(res, { error: "A product and project title are required." }, 400);
    }
    if (!USE_REAL_DB) {
      const now = new Date().toISOString();
      const project: ProjectRow = { id: crypto.randomUUID(), owner_id: CONFIG.app.ownerId, product, title, status: "active", created_at: now, updated_at: now };
      memProjects.set(project.id, project);
      return sendJson(res, { project }, 201);
    }
    const sql = neon(DATABASE_URL);
    await sql`insert into app_owner(id) values(${CONFIG.app.ownerId}::uuid) on conflict(id) do nothing`;
    const rows = await sql`insert into projects(owner_id,product,title) values(${CONFIG.app.ownerId}::uuid,${product},${title}) returning id,product,title,status,created_at`;
    return sendJson(res, { project: rows[0] }, 201);
  });

  // Assets: multipart upload
  app.post("/api/assets/upload-url", async (req: Request, res: Response) => {
    const body = (req.body || {}) as { project_id?: string; filename?: string; content_type?: string; byte_size?: number };
    const projectId = String(body.project_id || "");
    const filename = safeFilename(String(body.filename || ""));
    const contentType = String(body.content_type || "").toLowerCase();
    const size = Number(body.byte_size);
    if (!UUID_RE.test(projectId) || !filename || !Number.isSafeInteger(size) || size < 1 || size > CONFIG.storage.maxUploadBytes) {
      return sendJson(res, { error: "Invalid upload details or file exceeds the 500 MB limit." }, 400);
    }
    if (!(contentType.startsWith("video/") || contentType.startsWith("audio/") || contentType.startsWith("image/"))) {
      return sendJson(res, { error: "Only video, audio, and image files are supported." }, 415);
    }
    const assetId = crypto.randomUUID();
    const ext = (filename.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "bin";
    const objectKey = `projects/${projectId}/originals/${assetId}.${ext}`;
    if (!USE_REAL_DB) {
      const project = memProjects.get(projectId);
      if (!project || project.status !== "active") return sendJson(res, { error: "Project not found." }, 404);
      const uploadId = crypto.randomUUID();
      memAssets.set(assetId, {
        id: assetId,
        project_id: projectId,
        kind: "original",
        object_key: objectKey,
        bucket_name: CONFIG.storage.bucketName,
        original_filename: filename,
        mime_type: contentType,
        byte_size: size,
        upload_status: "uploading",
        upload_id: uploadId,
        created_at: new Date().toISOString(),
        uploaded_at: null,
        deleted_at: null,
      });
      return sendJson(res, { asset: { id: assetId, project_id: projectId, filename, content_type: contentType, byte_size: size, status: "uploading" }, upload: { upload_id: uploadId, chunk_size: CONFIG.storage.chunkSizeBytes } }, 201);
    }
    const sql = neon(DATABASE_URL);
    await sql`insert into app_owner(id) values(${CONFIG.app.ownerId}::uuid) on conflict(id) do nothing`;
    const project = await sql`select id from projects where id=${projectId}::uuid and owner_id=${CONFIG.app.ownerId}::uuid and status='active' limit 1`;
    if (!project.length) return sendJson(res, { error: "Project not found." }, 404);
    await sql`insert into assets(id,project_id,kind,object_key,bucket_name,original_filename,mime_type,byte_size,upload_status) values(${assetId}::uuid,${projectId}::uuid,'original',${objectKey},${CONFIG.storage.bucketName},${filename},${contentType},${size},'uploading')`;
    if (!USE_REAL_S3) {
      const uploadId = crypto.randomUUID();
      await sql`update assets set upload_id=${uploadId} where id=${assetId}::uuid`;
      return sendJson(res, { asset: { id: assetId, project_id: projectId, filename, content_type: contentType, byte_size: size, status: "uploading" }, upload: { upload_id: uploadId, chunk_size: CONFIG.storage.chunkSizeBytes } }, 201);
    }
    const s3 = storageClient();
    await ensureCorsOnce(s3, requestOrigin(req));
    const started = await s3.send(new CreateMultipartUploadCommand({ Bucket: CONFIG.storage.bucketName, Key: objectKey, ContentType: contentType }));
    if (!started.UploadId) throw new Error("Storage did not return a multipart upload ID.");
    await sql`update assets set upload_id=${started.UploadId} where id=${assetId}::uuid`;
    return sendJson(res, { asset: { id: assetId, project_id: projectId, filename, content_type: contentType, byte_size: size, status: "uploading" }, upload: { upload_id: started.UploadId, chunk_size: CONFIG.storage.chunkSizeBytes } }, 201);
  });

  app.post("/api/assets/:id/part-url", async (req: Request, res: Response) => {
    const assetId = String(req.params.id || "");
    const body = (req.body || {}) as { part_number?: number; upload_id?: string };
    const n = Number(body.part_number);
    const uploadId = String(body.upload_id || "");
    if (!UUID_RE.test(assetId) || !Number.isInteger(n) || n < 1 || n > 10000) return sendJson(res, { error: "Invalid request." }, 400);
    if (!USE_REAL_DB || !USE_REAL_S3) {
      if (!USE_REAL_DB) {
        const asset = memAssets.get(assetId);
        if (!asset || asset.deleted_at || asset.upload_status !== "uploading" || asset.upload_id !== uploadId) return sendJson(res, { error: "Upload session not found or expired." }, 404);
      }
      return sendJson(res, { url: `${requestOrigin(req)}/api/assets/${assetId}/mock-part?upload_id=${encodeURIComponent(uploadId)}&part_number=${n}` });
    }
    const rows = await neon(DATABASE_URL)`select a.object_key,a.bucket_name,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='uploading' and a.deleted_at is null limit 1`;
    if (!rows.length || rows[0].upload_id !== uploadId) return sendJson(res, { error: "Upload session not found or expired." }, 404);
    const signed = await getSignedUrl(storageClient(), new UploadPartCommand({ Bucket: String(rows[0].bucket_name), Key: String(rows[0].object_key), UploadId: uploadId, PartNumber: n }), { expiresIn: CONFIG.storage.signedUploadPartExpirySeconds });
    return sendJson(res, { url: signed });
  });

  app.get("/api/assets/:id/parts", async (req: Request, res: Response) => {
    const assetId = String(req.params.id || "");
    const uploadId = String(req.query.upload_id || "");
    if (!UUID_RE.test(assetId) || !uploadId) return sendJson(res, { error: "Invalid request." }, 400);
    if (!USE_REAL_DB) {
      const asset = memAssets.get(assetId);
      if (!asset || asset.deleted_at) return sendJson(res, { error: "Upload session not found or expired." }, 404);
      if (asset.upload_status === "ready") return sendJson(res, { completed: true, parts: [] });
      if (asset.upload_status !== "uploading" || asset.upload_id !== uploadId) return sendJson(res, { error: "Upload session not found or expired." }, 404);
      const partsMap = memParts.get(assetId);
      const parts = partsMap ? Array.from(partsMap.values()).sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ part_number: p.partNumber, etag: p.etag, size: p.size })) : [];
      return sendJson(res, { parts });
    }
    const rows = await neon(DATABASE_URL)`select a.object_key,a.bucket_name,a.upload_id,a.upload_status from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null limit 1`;
    if (!rows.length) return sendJson(res, { error: "Upload session not found." }, 404);
    if (rows[0].upload_status === "ready") return sendJson(res, { completed: true, parts: [] });
    if (!USE_REAL_S3) return sendJson(res, { parts: [] });
    const result = await storageClient().send(new ListPartsCommand({ Bucket: String(rows[0].bucket_name), Key: String(rows[0].object_key), UploadId: uploadId }));
    return sendJson(res, { parts: (result.Parts || []).filter((p) => p.PartNumber && p.ETag).map((p) => ({ part_number: p.PartNumber, etag: p.ETag, size: Number(p.Size || 0) })) });
  });

  app.delete("/api/assets/:id/upload", async (req: Request, res: Response) => {
    const assetId = String(req.params.id || "");
    if (!USE_REAL_DB) {
      const asset = memAssets.get(assetId);
      if (!asset || asset.deleted_at || asset.upload_status !== "uploading") return sendJson(res, { error: "Unfinished upload not found." }, 404);
      asset.upload_status = "failed";
      asset.upload_id = null;
      memParts.delete(assetId);
      return sendJson(res, { discarded: true });
    }
    const sql = neon(DATABASE_URL);
    const rows = await sql`select a.id,a.object_key,a.bucket_name,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='uploading' and a.deleted_at is null limit 1`;
    if (!rows.length) return sendJson(res, { error: "Unfinished upload not found." }, 404);
    if (USE_REAL_S3 && rows[0].upload_id) {
      await storageClient().send(new AbortMultipartUploadCommand({ Bucket: String(rows[0].bucket_name), Key: String(rows[0].object_key), UploadId: String(rows[0].upload_id) }));
    }
    await sql`update assets set upload_status='failed',upload_id=null where id=${assetId}::uuid`;
    return sendJson(res, { discarded: true });
  });

  app.post("/api/assets/:id/complete", async (req: Request, res: Response) => {
    const assetId = String(req.params.id || "");
    const body = (req.body || {}) as { upload_id?: string; parts?: Array<{ PartNumber: number; ETag: string }> };
    if (!UUID_RE.test(assetId) || !Array.isArray(body.parts) || !body.parts.length) return sendJson(res, { error: "Invalid completion data." }, 400);
    if (!USE_REAL_DB) {
      const asset = memAssets.get(assetId);
      if (!asset || asset.deleted_at) return sendJson(res, { error: "Asset not found." }, 404);
      if (asset.upload_status === "ready") return sendJson(res, { asset: { id: asset.id, status: "ready", byte_size: asset.byte_size } });
      if (asset.upload_status !== "uploading" || asset.upload_id !== body.upload_id) return sendJson(res, { error: "Upload session is not active." }, 409);
      const partsMap = memParts.get(assetId);
      const totalUploaded = partsMap ? Array.from(partsMap.values()).reduce((acc, p) => acc + p.size, 0) : 0;
      if (totalUploaded !== asset.byte_size) return sendJson(res, { error: "Uploaded file size does not match the selected file." }, 409);
      asset.upload_status = "ready";
      asset.uploaded_at = new Date().toISOString();
      asset.upload_id = null;
      return sendJson(res, { asset: { id: asset.id, project_id: asset.project_id, original_filename: asset.original_filename, mime_type: asset.mime_type, byte_size: asset.byte_size, created_at: asset.created_at, uploaded_at: asset.uploaded_at, status: "ready" } });
    }
    const sql = neon(DATABASE_URL);
    const rows = await sql`select a.id,a.object_key,a.bucket_name,a.byte_size,a.upload_status,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null limit 1`;
    if (!rows.length) return sendJson(res, { error: "Asset not found." }, 404);
    const asset = rows[0];
    if (USE_REAL_S3) {
      const s3 = storageClient();
      const sorted = body.parts.sort((a, b) => a.PartNumber - b.PartNumber).map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag }));
      await s3.send(new CompleteMultipartUploadCommand({ Bucket: String(asset.bucket_name), Key: String(asset.object_key), UploadId: String(asset.upload_id), MultipartUpload: { Parts: sorted } }));
      const head = await s3.send(new HeadObjectCommand({ Bucket: String(asset.bucket_name), Key: String(asset.object_key) }));
      if (Number(head.ContentLength) !== Number(asset.byte_size)) return sendJson(res, { error: "Uploaded file size mismatch." }, 409);
    }
    const updated = await sql`update assets set upload_status='ready',uploaded_at=now(),upload_id=null where id=${asset.id}::uuid returning id,project_id,original_filename,mime_type,byte_size,created_at,uploaded_at`;
    return sendJson(res, { asset: { ...updated[0], status: "ready" } });
  });

  app.get("/api/assets", async (_req: Request, res: Response) => {
    if (!USE_REAL_DB) {
      const assets = Array.from(memAssets.values()).filter((a) => !a.deleted_at).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 100);
      return sendJson(res, { assets });
    }
    const rows = await neon(DATABASE_URL)`select a.id,a.project_id,a.kind,a.original_filename,a.mime_type,a.byte_size,a.upload_status,a.created_at,a.uploaded_at from assets a join projects p on p.id=a.project_id where p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null order by a.created_at desc limit 100`;
    return sendJson(res, { assets: rows });
  });

  app.get("/api/assets/:id/download-url", async (req: Request, res: Response) => {
    const assetId = String(req.params.id || "");
    const disposition = req.query.disposition === "inline" ? "inline" : "attachment";
    if (!UUID_RE.test(assetId)) return sendJson(res, { error: "Invalid asset ID." }, 400);
    if (!USE_REAL_DB || !USE_REAL_S3) {
      if (!USE_REAL_DB) {
        const asset = memAssets.get(assetId);
        if (!asset || asset.deleted_at || asset.upload_status !== "ready") return sendJson(res, { error: "Asset not found." }, 404);
      }
      return sendJson(res, { download: { url: `${requestOrigin(req)}/api/assets/${assetId}/mock-download?disposition=${disposition}`, expires_in: CONFIG.storage.signedDownloadExpirySeconds, disposition } });
    }
    const rows = await neon(DATABASE_URL)`select a.object_key,a.bucket_name,a.mime_type,a.original_filename from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='ready' and a.deleted_at is null limit 1`;
    if (!rows.length) return sendJson(res, { error: "Asset not found." }, 404);
    const asset = rows[0];
    const signed = await getSignedUrl(
      storageClient(),
      new GetObjectCommand({ Bucket: String(asset.bucket_name), Key: String(asset.object_key), ResponseContentType: String(asset.mime_type || "application/octet-stream"), ResponseContentDisposition: `${disposition}; filename="${safeFilename(String(asset.original_filename || "download"))}"` }),
      { expiresIn: CONFIG.storage.signedDownloadExpirySeconds }
    );
    return sendJson(res, { download: { url: signed, expires_in: CONFIG.storage.signedDownloadExpirySeconds, disposition } });
  });

  app.delete("/api/assets/:id", async (req: Request, res: Response) => {
    const assetId = String(req.params.id || "");
    if (!UUID_RE.test(assetId)) return sendJson(res, { error: "Invalid asset ID." }, 400);
    if (!USE_REAL_DB) {
      const asset = memAssets.get(assetId);
      if (!asset || asset.deleted_at) return sendJson(res, { error: "Asset not found." }, 404);
      asset.upload_status = "deleted";
      asset.deleted_at = new Date().toISOString();
      asset.upload_id = null;
      memParts.delete(assetId);
      return sendJson(res, { deleted: true });
    }
    const sql = neon(DATABASE_URL);
    const rows = await sql`select a.id,a.object_key,a.bucket_name from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null limit 1`;
    if (!rows.length) return sendJson(res, { error: "Asset not found." }, 404);
    if (USE_REAL_S3) {
      const delUrl = await getSignedUrl(storageClient(), new DeleteObjectCommand({ Bucket: String(rows[0].bucket_name), Key: String(rows[0].object_key) }), { expiresIn: 60 });
      await fetch(delUrl, { method: "DELETE" });
    }
    await sql`update assets set upload_status='deleted',deleted_at=now(),upload_id=null where id=${assetId}::uuid`;
    return sendJson(res, { deleted: true });
  });

  // WATCH routes
  app.post("/api/watch/analyze", async (req: Request, res: Response) => {
    const body = (req.body || {}) as { asset_id?: string; mode?: string; gemini_consent_accepted?: boolean };
    const assetId = String(body.asset_id || "");
    const mode = ["automatic", "guided", "manual"].includes(String(body.mode)) ? String(body.mode) : "automatic";
    if (!UUID_RE.test(assetId)) return sendJson(res, { error: "A valid asset_id is required." }, 400);
    const consent = body.gemini_consent_accepted === true;

    if (!USE_REAL_DB) {
      const asset = memAssets.get(assetId);
      if (!asset || asset.deleted_at || asset.upload_status !== "ready") return sendJson(res, { error: "Ready media asset not found." }, 404);
      let analysis = Array.from(memWatchAnalyses.values()).find((w) => w.asset_id === assetId);
      const now = new Date().toISOString();
      if (!analysis) {
        analysis = {
          id: crypto.randomUUID(),
          project_id: asset.project_id,
          asset_id: assetId,
          latest_job_id: null,
          status: "queued",
          summary: null,
          important_moments: [],
          unified_timeline: [],
          uncertainty_notes: [],
          created_at: now,
          updated_at: now,
        };
        memWatchAnalyses.set(analysis.id, analysis);
      } else {
        analysis.status = "queued";
        analysis.updated_at = now;
      }
      const job: JobRow = {
        id: crypto.randomUUID(),
        project_id: asset.project_id,
        product: "WATCH",
        job_type: "watch_analyze",
        status: "queued",
        mode,
        idempotency_key: crypto.randomUUID(),
        payload: { source_asset_id: assetId, analysis_id: analysis.id },
        attempt: 0,
        max_attempts: CONFIG.jobs.maxAttempts,
        dispatch_attempts: 0,
        stage: "queued",
        progress: 0,
        error_code: null,
        cancel_requested_at: null,
        heartbeat_at: null,
        completed_at: null,
        gemini_consent_accepted: consent,
        last_checkpoint: {},
        created_at: now,
        updated_at: now,
      };
      memJobs.set(job.id, job);
      memJobsByKey.set(job.idempotency_key, job.id);
      analysis.latest_job_id = job.id;
      addMemEvent(job.id, "created", "queued", { source: "watch_workspace", gemini_consent_accepted: consent });
      scheduleMemJobRun(job.id);
      return sendJson(res, { analysis, job }, 202);
    }

    const sql = neon(DATABASE_URL);
    const assets = await sql`select a.id,a.project_id from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='ready' and a.deleted_at is null limit 1`;
    if (!assets.length) return sendJson(res, { error: "Ready media asset not found." }, 404);
    const projectId = String(assets[0].project_id);
    const jobRows = await sql`insert into jobs(project_id,product,job_type,status,mode,payload,max_attempts,gemini_consent_accepted,gemini_consent_recorded_at)
      values(${projectId}::uuid,'WATCH','watch_analyze','queued',${mode},jsonb_build_object('source_asset_id',${assetId}::text),${CONFIG.jobs.maxAttempts},${consent},${consent ? new Date().toISOString() : null}) returning id,status,stage,progress`;
    const jobId = String(jobRows[0].id);
    const analysisRows = await sql`insert into watch_analyses(project_id,asset_id,latest_job_id,status) values(${projectId}::uuid,${assetId}::uuid,${jobId}::uuid,'queued') on conflict(project_id,asset_id) do update set latest_job_id=${jobId}::uuid,status='queued',updated_at=now() returning *`;
    await dispatchRealJob(jobId, "WATCH", "watch_analyze");
    return sendJson(res, { analysis: analysisRows[0], job: jobRows[0] }, 202);
  });

  app.get("/api/watch/analyses", async (_req: Request, res: Response) => {
    if (!USE_REAL_DB) {
      const analyses = Array.from(memWatchAnalyses.values())
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .map((w) => {
          const asset = memAssets.get(w.asset_id);
          return { ...w, original_filename: asset?.original_filename || "Media file", byte_size: asset?.byte_size || 0 };
        });
      return sendJson(res, { analyses });
    }
    const rows = await neon(DATABASE_URL)`select w.id,w.project_id,w.asset_id,w.latest_job_id,w.status,w.summary,w.created_at,w.updated_at,a.original_filename,a.byte_size from watch_analyses w join assets a on a.id=w.asset_id join projects p on p.id=w.project_id where p.owner_id=${CONFIG.app.ownerId}::uuid order by w.updated_at desc limit 50`;
    return sendJson(res, { analyses: rows });
  });

  app.get("/api/watch/analyses/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return sendJson(res, { error: "Invalid analysis ID." }, 400);
    if (!USE_REAL_DB) {
      const analysis = memWatchAnalyses.get(id);
      if (!analysis) return sendJson(res, { error: "Analysis not found." }, 404);
      const metadata = memVideoMeta.get(analysis.asset_id) || null;
      const transcript = Array.from(memTranscripts.values()).find((t) => t.analysis_id === id && t.is_active) || null;
      const transcript_segments = transcript ? memTranscriptSegments.get(transcript.id) || [] : [];
      const semantic_segments = memSemanticSegments.get(id) || [];
      const video_scenes = memVideoScenes.get(id) || [];
      const visual_observations = memVisualObservations.get(id) || [];
      const qa = (memWatchQa.get(id) || []).slice().reverse();
      return sendJson(res, { analysis, metadata, transcript, transcript_segments, semantic_segments, video_scenes, visual_observations, qa });
    }
    const sql = neon(DATABASE_URL);
    const rows = await sql`select w.* from watch_analyses w join projects p on p.id=w.project_id where w.id=${id}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid limit 1`;
    if (!rows.length) return sendJson(res, { error: "Analysis not found." }, 404);
    const analysis = rows[0];
    const meta = await sql`select * from video_metadata where asset_id=${String(analysis.asset_id)}::uuid limit 1`;
    const activeT = await sql`select * from transcripts where analysis_id=${id}::uuid and is_active=true order by version desc limit 1`;
    const segments = activeT.length ? await sql`select * from transcript_segments where transcript_id=${String(activeT[0].id)}::uuid order by segment_index asc` : [];
    const semantic = await sql`select * from semantic_segments where analysis_id=${id}::uuid order by start_ms asc`;
    const scenes = await sql`select * from video_scenes where analysis_id=${id}::uuid order by scene_index asc`;
    const observations = await sql`select * from visual_observations where analysis_id=${id}::uuid order by timestamp_ms asc`;
    const qa = await sql`select * from watch_qa where analysis_id=${id}::uuid order by created_at desc limit 50`;
    return sendJson(res, { analysis, metadata: meta[0] || null, transcript: activeT[0] || null, transcript_segments: segments, semantic_segments: semantic, video_scenes: scenes, visual_observations: observations, qa });
  });

  app.patch("/api/watch/analyses/:id/transcript", async (req: Request, res: Response) => {
    const id = String(req.params.id || "");
    const body = (req.body || {}) as { segments?: Array<{ start_ms: number; end_ms: number; text: string }> };
    if (!UUID_RE.test(id) || !Array.isArray(body.segments) || !body.segments.length) return sendJson(res, { error: "segments array is required." }, 400);
    if (!USE_REAL_DB) {
      const analysis = memWatchAnalyses.get(id);
      if (!analysis) return sendJson(res, { error: "Analysis not found." }, 404);
      for (const t of memTranscripts.values()) if (t.analysis_id === id) t.is_active = false;
      const version = Array.from(memTranscripts.values()).filter((t) => t.analysis_id === id).reduce((m, t) => Math.max(m, t.version), 0) + 1;
      const tid = crypto.randomUUID();
      memTranscripts.set(tid, { id: tid, analysis_id: id, version, language: "en", provider: "owner_edit", is_active: true, source_kind: "manual_correction", created_at: new Date().toISOString() });
      const segRows: TranscriptSegmentRow[] = body.segments.map((s, i) => ({
        id: crypto.randomUUID(),
        transcript_id: tid,
        segment_index: i,
        start_ms: Math.max(0, Number(s.start_ms || 0)),
        end_ms: Math.max(1, Number(s.end_ms || 0)),
        text: String(s.text || "").slice(0, 2000),
        confidence: null,
        speaker_label: null,
        uncertainty_flag: false,
        edited_by_owner: true,
      }));
      memTranscriptSegments.set(tid, segRows);
      analysis.updated_at = new Date().toISOString();
      return sendJson(res, { transcript_id: tid, version });
    }
    const sql = neon(DATABASE_URL);
    await sql`update transcripts set is_active=false where analysis_id=${id}::uuid`;
    const tRows = await sql`insert into transcripts(analysis_id,version,language,provider,is_active,source_kind) values(${id}::uuid,(select coalesce(max(version),0)+1 from transcripts where analysis_id=${id}::uuid),'en','owner_edit',true,'manual_correction') returning id,version`;
    const tid = String(tRows[0].id);
    for (let i = 0; i < body.segments.length; i++) {
      const s = body.segments[i];
      await sql`insert into transcript_segments(transcript_id,segment_index,start_ms,end_ms,text,edited_by_owner) values(${tid}::uuid,${i},${Math.max(0, Number(s.start_ms || 0))},${Math.max(1, Number(s.end_ms || 0))},${String(s.text || "").slice(0, 2000)},true)`;
    }
    return sendJson(res, { transcript_id: tid, version: tRows[0].version });
  });

  app.post("/api/watch/analyses/:id/ask", async (req: Request, res: Response) => {
    const id = String(req.params.id || "");
    const body = (req.body || {}) as { question?: string };
    const question = String(body.question || "").trim();
    if (!UUID_RE.test(id) || !question) return sendJson(res, { error: "Question is required." }, 400);
    if (!USE_REAL_DB) {
      if (!memWatchAnalyses.get(id)) return sendJson(res, { error: "Analysis not found." }, 404);
      const transcript = Array.from(memTranscripts.values()).find((t) => t.analysis_id === id && t.is_active);
      const segments = transcript ? memTranscriptSegments.get(transcript.id) || [] : [];
      const semantic = memSemanticSegments.get(id) || [];
      const obs = memVisualObservations.get(id) || [];
      const ranked = rankWatchEvidence(question, segments, semantic, obs);
      const entry: WatchQaRow = { id: crypto.randomUUID(), analysis_id: id, question, answer: ranked.answer, citations: ranked.citations, provider: "local_evidence_ranker", created_at: new Date().toISOString() };
      const list = memWatchQa.get(id) || [];
      list.push(entry);
      memWatchQa.set(id, list);
      return sendJson(res, { entry }, 201);
    }
    const sql = neon(DATABASE_URL);
    const activeT = await sql`select id from transcripts where analysis_id=${id}::uuid and is_active=true limit 1`;
    const segments = activeT.length ? await sql`select start_ms,end_ms,text from transcript_segments where transcript_id=${String(activeT[0].id)}::uuid order by segment_index asc` : [];
    const semantic = await sql`select start_ms,end_ms,title,summary from semantic_segments where analysis_id=${id}::uuid order by start_ms asc`;
    const obs = await sql`select timestamp_ms,observation,selection_reason from visual_observations where analysis_id=${id}::uuid order by timestamp_ms asc`;
    const ranked = rankWatchEvidence(
      question,
      segments as Array<{ start_ms: number; end_ms: number; text: string }>,
      semantic as Array<{ start_ms: number; end_ms: number; title: string; summary?: string | null }>,
      obs as Array<{ timestamp_ms: number; observation?: string | null; selection_reason: string }>
    );
    const saved = await sql`insert into watch_qa(analysis_id,question,answer,citations,provider) values(${id}::uuid,${question},${ranked.answer},${JSON.stringify(ranked.citations)}::jsonb,'local_evidence_ranker') returning *`;
    return sendJson(res, { entry: saved[0] }, 201);
  });

  // EDIT routes
  app.get("/api/edit/projects", async (_req: Request, res: Response) => {
    if (!USE_REAL_DB) {
      const projects = Array.from(memProjects.values()).filter((p) => p.product === "EDIT").sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const plans = Array.from(memEditPlans.values()).sort((a, b) => b.created_at.localeCompare(a.created_at));
      const versions = Array.from(memEditVersions.values()).sort((a, b) => b.created_at.localeCompare(a.created_at));
      return sendJson(res, { projects, plans, versions });
    }
    const sql = neon(DATABASE_URL);
    const projects = await sql`select id,title,status,created_at,updated_at from projects where owner_id=${CONFIG.app.ownerId}::uuid and product='EDIT' order by updated_at desc limit 50`;
    const plans = await sql`select * from edit_plans order by version desc limit 100`;
    const versions = await sql`select * from edit_versions order by created_at desc limit 100`;
    return sendJson(res, { projects, plans, versions });
  });

  app.post("/api/edit/plans/generate", async (req: Request, res: Response) => {
    const body = (req.body || {}) as { source_asset_id?: string; instruction?: string; mode?: string; aspect_ratio?: string };
    const sourceAssetId = String(body.source_asset_id || "");
    if (!UUID_RE.test(sourceAssetId)) return sendJson(res, { error: "A valid source_asset_id is required." }, 400);
    const aspect = ["source", "9:16", "16:9", "1:1"].includes(String(body.aspect_ratio)) ? String(body.aspect_ratio) : "source";
    const instruction = body.instruction ? String(body.instruction).trim().slice(0, 500) : null;
    const ops: Array<Record<string, unknown>> = [
      { type: "remove_silence", threshold_db: -30, min_silence_ms: 700, accepted: true },
      { type: "audio_volume", gain_db: 0, normalize_lufs: -16, accepted: true },
    ];
    if (instruction && /caption|subtitle/i.test(instruction)) {
      ops.push({ type: "captions", source: "active_transcript", granularity: "segment", style: { position: "bottom" }, accepted: true });
    }
    if (instruction && /title|headline|hook/i.test(instruction)) {
      ops.push({ type: "title_overlay", text: instruction.slice(0, 48), start_ms: 0, end_ms: 3500, position: "top", accepted: true });
    }

    if (!USE_REAL_DB) {
      const asset = memAssets.get(sourceAssetId);
      if (!asset || asset.deleted_at || asset.upload_status !== "ready") return sendJson(res, { error: "Ready source asset not found." }, 404);
      const existingPlans = Array.from(memEditPlans.values()).filter((p) => p.project_id === asset.project_id);
      const version = existingPlans.reduce((m, p) => Math.max(m, p.version), 0) + 1;
      const planJson = { version, source_asset_id: sourceAssetId, output: { aspect_ratio: aspect, crop_mode: "center", fps: null }, operations: ops };
      const check = validateEditPlan(planJson);
      if (!check.valid) return sendJson(res, { error: check.errors.join(" ") }, 400);
      const plan: EditPlanRow = {
        id: crypto.randomUUID(),
        project_id: asset.project_id,
        source_asset_id: sourceAssetId,
        style_reference_asset_id: null,
        version,
        mode: String(body.mode || "guided"),
        instruction,
        plan_json: planJson,
        validation_status: "valid",
        approval_status: "pending_review",
        approved_at: null,
        created_at: new Date().toISOString(),
      };
      memEditPlans.set(plan.id, plan);
      return sendJson(res, { plan }, 201);
    }

    const sql = neon(DATABASE_URL);
    const assets = await sql`select a.id,a.project_id from assets a join projects p on p.id=a.project_id where a.id=${sourceAssetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='ready' and a.deleted_at is null limit 1`;
    if (!assets.length) return sendJson(res, { error: "Ready source asset not found." }, 404);
    const projectId = String(assets[0].project_id);
    const planJson = { version: 1, source_asset_id: sourceAssetId, output: { aspect_ratio: aspect, crop_mode: "center", fps: null }, operations: ops };
    const check = validateEditPlan(planJson);
    if (!check.valid) return sendJson(res, { error: check.errors.join(" ") }, 400);
    const saved = await sql`insert into edit_plans(project_id,source_asset_id,version,mode,instruction,plan_json,validation_status,approval_status)
      values(${projectId}::uuid,${sourceAssetId}::uuid,(select coalesce(max(version),0)+1 from edit_plans where project_id=${projectId}::uuid),${String(body.mode || "guided")},${instruction},${JSON.stringify(planJson)}::jsonb,'valid','pending_review') returning *`;
    return sendJson(res, { plan: saved[0] }, 201);
  });

  app.post("/api/edit/plans", async (req: Request, res: Response) => {
    const body = (req.body || {}) as { project_id?: string; source_asset_id?: string; mode?: string; instruction?: string; plan_json?: unknown };
    const check = validateEditPlan(body.plan_json);
    if (!check.valid) return sendJson(res, { error: check.errors.join(" "), validation_errors: check.errors }, 400);
    const projectId = String(body.project_id || "");
    const sourceAssetId = String(body.source_asset_id || "");
    if (!UUID_RE.test(projectId) || !UUID_RE.test(sourceAssetId)) return sendJson(res, { error: "project_id and source_asset_id must be valid UUIDs." }, 400);
    if (!USE_REAL_DB) {
      const existingPlans = Array.from(memEditPlans.values()).filter((p) => p.project_id === projectId);
      const version = existingPlans.reduce((m, p) => Math.max(m, p.version), 0) + 1;
      const plan: EditPlanRow = {
        id: crypto.randomUUID(),
        project_id: projectId,
        source_asset_id: sourceAssetId,
        style_reference_asset_id: null,
        version,
        mode: String(body.mode || "manual"),
        instruction: body.instruction ? String(body.instruction).slice(0, 500) : null,
        plan_json: body.plan_json as Record<string, unknown>,
        validation_status: "valid",
        approval_status: "pending_review",
        approved_at: null,
        created_at: new Date().toISOString(),
      };
      memEditPlans.set(plan.id, plan);
      return sendJson(res, { plan }, 201);
    }
    const saved = await neon(DATABASE_URL)`insert into edit_plans(project_id,source_asset_id,version,mode,instruction,plan_json,validation_status,approval_status)
      values(${projectId}::uuid,${sourceAssetId}::uuid,(select coalesce(max(version),0)+1 from edit_plans where project_id=${projectId}::uuid),${String(body.mode || "manual")},${body.instruction ? String(body.instruction).slice(0, 500) : null},${JSON.stringify(body.plan_json)}::jsonb,'valid','pending_review') returning *`;
    return sendJson(res, { plan: saved[0] }, 201);
  });

  app.post("/api/edit/plans/:id/approve", async (req: Request, res: Response) => {
    const planId = String(req.params.id || "");
    if (!UUID_RE.test(planId)) return sendJson(res, { error: "Invalid plan ID." }, 400);
    if (!USE_REAL_DB) {
      const plan = memEditPlans.get(planId);
      if (!plan) return sendJson(res, { error: "Edit plan not found." }, 404);
      const check = validateEditPlan(plan.plan_json);
      if (!check.valid) return sendJson(res, { error: check.errors.join(" ") }, 400);
      const now = new Date().toISOString();
      plan.approval_status = "approved";
      plan.approved_at = now;
      const version: EditVersionRow = {
        id: crypto.randomUUID(),
        project_id: plan.project_id,
        edit_plan_id: plan.id,
        render_job_id: null,
        output_asset_id: null,
        preview_asset_id: null,
        status: "rendering",
        duration_seconds: null,
        created_at: now,
      };
      const job: JobRow = {
        id: crypto.randomUUID(),
        project_id: plan.project_id,
        product: "EDIT",
        job_type: "edit_render",
        status: "queued",
        mode: plan.mode,
        idempotency_key: crypto.randomUUID(),
        payload: { stage: "render", source_asset_id: plan.source_asset_id, edit_version_id: version.id, plan_json: plan.plan_json },
        attempt: 0,
        max_attempts: CONFIG.jobs.maxAttempts,
        dispatch_attempts: 0,
        stage: "queued",
        progress: 0,
        error_code: null,
        cancel_requested_at: null,
        heartbeat_at: null,
        completed_at: null,
        gemini_consent_accepted: false,
        last_checkpoint: {},
        created_at: now,
        updated_at: now,
      };
      version.render_job_id = job.id;
      memEditVersions.set(version.id, version);
      memJobs.set(job.id, job);
      memJobsByKey.set(job.idempotency_key, job.id);
      addMemEvent(job.id, "created", "queued", { source: "edit_approve" });
      scheduleMemJobRun(job.id);
      return sendJson(res, { plan, version, job }, 202);
    }
    const sql = neon(DATABASE_URL);
    const plans = await sql`update edit_plans set approval_status='approved',approved_at=now() where id=${planId}::uuid returning *`;
    if (!plans.length) return sendJson(res, { error: "Edit plan not found." }, 404);
    const plan = plans[0];
    const jobRows = await sql`insert into jobs(project_id,product,job_type,status,mode,payload,max_attempts) values(${String(plan.project_id)}::uuid,'EDIT','edit_render','queued',${String(plan.mode)},jsonb_build_object('stage','render','source_asset_id',${String(plan.source_asset_id)}::text,'plan_json',${JSON.stringify(plan.plan_json)}::jsonb),${CONFIG.jobs.maxAttempts}) returning id,status,stage,progress`;
    const jobId = String(jobRows[0].id);
    const versionRows = await sql`insert into edit_versions(project_id,edit_plan_id,render_job_id,status) values(${String(plan.project_id)}::uuid,${planId}::uuid,${jobId}::uuid,'rendering') returning *`;
    await dispatchRealJob(jobId, "EDIT", "edit_render");
    return sendJson(res, { plan, version: versionRows[0], job: jobRows[0] }, 202);
  });

  // CREATE routes
  app.get("/api/create/projects", async (_req: Request, res: Response) => {
    if (!USE_REAL_DB) {
      const projects = Array.from(memProjects.values()).filter((p) => p.product === "CREATE").sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const versions = Array.from(memCreateVersions.values()).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return sendJson(res, { projects, versions });
    }
    const sql = neon(DATABASE_URL);
    const projects = await sql`select id,title,status,created_at,updated_at from projects where owner_id=${CONFIG.app.ownerId}::uuid and product='CREATE' order by updated_at desc limit 50`;
    const versions = await sql`select * from create_versions order by version desc limit 100`;
    return sendJson(res, { projects, versions });
  });

  app.post("/api/create/projects", async (req: Request, res: Response) => {
    const body = (req.body || {}) as { title?: string; brief?: string; mode?: string; aspect_ratio?: AspectRatio; fps?: number; target_duration_seconds?: number; style_preset?: StylePreset };
    const brief = String(body.brief || "").trim();
    if (!brief) return sendJson(res, { error: "A creative brief is required." }, 400);
    const title = String(body.title || brief.slice(0, 60)).trim();
    const mode = ["automatic", "guided", "manual"].includes(String(body.mode)) ? String(body.mode) : "automatic";
    const aspectRatio: AspectRatio = body.aspect_ratio && body.aspect_ratio in CONFIG.create.aspectRatios ? body.aspect_ratio : "16:9";
    const fps = Number(body.fps) === 24 ? 24 : 30;
    const targetDuration = Math.min(CONFIG.create.maxDurationSeconds, Math.max(8, Number(body.target_duration_seconds || 30)));
    const stylePreset: StylePreset = body.style_preset || "editorial-studio";
    const generated = buildDeterministicCreatePlan(brief, { aspectRatio, targetDurationSeconds: targetDuration, stylePreset });

    if (!USE_REAL_DB) {
      const now = new Date().toISOString();
      const project: ProjectRow = { id: crypto.randomUUID(), owner_id: CONFIG.app.ownerId, product: "CREATE", title, status: "active", created_at: now, updated_at: now };
      memProjects.set(project.id, project);
      const version: CreateVersionRow = {
        id: crypto.randomUUID(),
        project_id: project.id,
        version: 1,
        mode,
        brief,
        aspect_ratio: aspectRatio,
        fps,
        target_duration_seconds: targetDuration,
        style_preset: stylePreset,
        script_json: generated.script as unknown as Record<string, unknown>,
        scenes_json: generated.scenes as unknown as Array<Record<string, unknown>>,
        status: "draft",
        render_job_id: null,
        output_asset_id: null,
        retry_count: 0,
        created_at: now,
        updated_at: now,
      };
      memCreateVersions.set(version.id, version);
      return sendJson(res, { project, version }, 201);
    }

    const sql = neon(DATABASE_URL);
    await sql`insert into app_owner(id) values(${CONFIG.app.ownerId}::uuid) on conflict(id) do nothing`;
    const pRows = await sql`insert into projects(owner_id,product,title) values(${CONFIG.app.ownerId}::uuid,'CREATE',${title}) returning id,product,title,status,created_at`;
    const projectId = String(pRows[0].id);
    const vRows = await sql`insert into create_versions(project_id,version,mode,brief,aspect_ratio,fps,target_duration_seconds,style_preset,script_json,scenes_json,status)
      values(${projectId}::uuid,1,${mode},${brief},${aspectRatio},${fps},${targetDuration},${stylePreset},${JSON.stringify(generated.script)}::jsonb,${JSON.stringify(generated.scenes)}::jsonb,'draft') returning *`;
    return sendJson(res, { project: pRows[0], version: vRows[0] }, 201);
  });

  app.patch("/api/create/versions/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id || "");
    const body = (req.body || {}) as { scenes_json?: Array<Record<string, unknown>>; script_json?: Record<string, unknown> };
    if (!UUID_RE.test(id)) return sendJson(res, { error: "Invalid version ID." }, 400);
    if (Array.isArray(body.scenes_json)) {
      for (const s of body.scenes_json) {
        if (typeof s.html === "string") {
          const check = sanitizeCreateHtml(s.html);
          if (!check.valid) return sendJson(res, { error: check.errors.join(" "), validation_errors: check.errors }, 400);
        }
      }
    }
    if (!USE_REAL_DB) {
      const version = memCreateVersions.get(id);
      if (!version) return sendJson(res, { error: "Version not found." }, 404);
      if (body.script_json) version.script_json = body.script_json;
      if (Array.isArray(body.scenes_json)) version.scenes_json = body.scenes_json;
      version.updated_at = new Date().toISOString();
      return sendJson(res, { version });
    }
    const rows = await neon(DATABASE_URL)`update create_versions set script_json=coalesce(${body.script_json ? JSON.stringify(body.script_json) : null}::jsonb,script_json),scenes_json=coalesce(${body.scenes_json ? JSON.stringify(body.scenes_json) : null}::jsonb,scenes_json),updated_at=now() where id=${id}::uuid returning *`;
    if (!rows.length) return sendJson(res, { error: "Version not found." }, 404);
    return sendJson(res, { version: rows[0] });
  });

  app.post("/api/create/versions/:id/render", async (req: Request, res: Response) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return sendJson(res, { error: "Invalid version ID." }, 400);
    if (!USE_REAL_DB) {
      const version = memCreateVersions.get(id);
      if (!version) return sendJson(res, { error: "Version not found." }, 404);
      for (const s of version.scenes_json) {
        const htmlCheck = sanitizeCreateHtml(String(s.html || ""));
        if (!htmlCheck.valid) return sendJson(res, { error: htmlCheck.errors.join(" ") }, 400);
      }
      const now = new Date().toISOString();
      const job: JobRow = {
        id: crypto.randomUUID(),
        project_id: version.project_id,
        product: "CREATE",
        job_type: "create_render",
        status: "queued",
        mode: version.mode,
        idempotency_key: crypto.randomUUID(),
        payload: { create_version_id: version.id, aspect_ratio: version.aspect_ratio, fps: version.fps, scenes: version.scenes_json },
        attempt: 0,
        max_attempts: CONFIG.jobs.maxAttempts,
        dispatch_attempts: 0,
        stage: "queued",
        progress: 0,
        error_code: null,
        cancel_requested_at: null,
        heartbeat_at: null,
        completed_at: null,
        gemini_consent_accepted: false,
        last_checkpoint: {},
        created_at: now,
        updated_at: now,
      };
      version.status = "rendering";
      version.render_job_id = job.id;
      version.updated_at = now;
      memJobs.set(job.id, job);
      memJobsByKey.set(job.idempotency_key, job.id);
      addMemEvent(job.id, "created", "queued", { source: "create_workspace" });
      scheduleMemJobRun(job.id);
      return sendJson(res, { version, job }, 202);
    }
    const sql = neon(DATABASE_URL);
    const vRows = await sql`select * from create_versions where id=${id}::uuid limit 1`;
    if (!vRows.length) return sendJson(res, { error: "Version not found." }, 404);
    const v = vRows[0];
    const scenes = Array.isArray(v.scenes_json) ? v.scenes_json : [];
    for (const s of scenes) {
      const htmlCheck = sanitizeCreateHtml(String((s as Record<string, unknown>).html || ""));
      if (!htmlCheck.valid) return sendJson(res, { error: htmlCheck.errors.join(" ") }, 400);
    }
    const jobRows = await sql`insert into jobs(project_id,product,job_type,status,mode,payload,max_attempts) values(${String(v.project_id)}::uuid,'CREATE','create_render','queued',${String(v.mode)},jsonb_build_object('aspect_ratio',${String(v.aspect_ratio)}::text,'fps',${Number(v.fps)}::int,'scenes',${JSON.stringify(scenes)}::jsonb),${CONFIG.jobs.maxAttempts}) returning id,status,stage,progress`;
    const jobId = String(jobRows[0].id);
    const updated = await sql`update create_versions set status='rendering',render_job_id=${jobId}::uuid,updated_at=now() where id=${id}::uuid returning *`;
    await dispatchRealJob(jobId, "CREATE", "create_render");
    return sendJson(res, { version: updated[0], job: jobRows[0] }, 202);
  });

  // Jobs routes (includes max_attempts per BUG-03)
  app.get("/api/jobs", async (_req: Request, res: Response) => {
    if (!USE_REAL_DB) {
      const jobs = Array.from(memJobs.values()).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 30);
      return sendJson(res, { jobs });
    }
    const rows = await neon(DATABASE_URL)`select id,product,job_type,status,mode,stage,progress,attempt,max_attempts,error_code,created_at,updated_at,completed_at,cancel_requested_at,last_checkpoint from jobs order by created_at desc limit 30`;
    return sendJson(res, { jobs: rows });
  });

  app.post("/api/jobs/test", async (req: Request, res: Response) => {
    const body = (req.body || {}) as { mode?: string; idempotency_key?: string; simulate_failure?: boolean };
    const mode = body.mode || "automatic";
    if (!["automatic", "guided", "manual"].includes(mode)) return sendJson(res, { error: "Invalid job mode." }, 400);
    if (body.idempotency_key !== undefined && (typeof body.idempotency_key !== "string" || body.idempotency_key.length < 1 || body.idempotency_key.length > 128)) {
      return sendJson(res, { error: "Invalid idempotency key." }, 400);
    }
    const key = body.idempotency_key || crypto.randomUUID();
    if (!USE_REAL_DB) {
      const existingId = memJobsByKey.get(key);
      if (existingId) {
        const existing = memJobs.get(existingId);
        if (existing) return sendJson(res, { job: existing, reused: true });
      }
      const now = new Date().toISOString();
      const job: JobRow = {
        id: crypto.randomUUID(),
        project_id: null,
        product: "CREATE",
        job_type: "foundation_test",
        status: "queued",
        mode,
        idempotency_key: key,
        payload: { kind: "foundation_test", simulate_failure: body.simulate_failure === true },
        attempt: 0,
        max_attempts: CONFIG.jobs.maxAttempts,
        dispatch_attempts: 0,
        stage: "queued",
        progress: 0,
        error_code: null,
        cancel_requested_at: null,
        heartbeat_at: null,
        completed_at: null,
        gemini_consent_accepted: false,
        last_checkpoint: {},
        created_at: now,
        updated_at: now,
      };
      memJobs.set(job.id, job);
      memJobsByKey.set(key, job.id);
      addMemEvent(job.id, "created", "queued", { source: "owner_dashboard" });
      scheduleMemJobRun(job.id);
      return sendJson(res, { job }, 202);
    }
    if (!GITHUB_DISPATCH_TOKEN) return sendJson(res, { error: "Job dispatch is not configured yet.", diagnostic_stage: "github_dispatch_configuration" }, 503);
    const sql = neon(DATABASE_URL);
    const rows = await sql`insert into jobs(product,job_type,status,mode,idempotency_key,payload,max_attempts)
      values('CREATE','foundation_test','queued',${mode},${key},jsonb_build_object('kind','foundation_test','simulate_failure',${body.simulate_failure === true}::boolean),${CONFIG.jobs.maxAttempts})
      on conflict(idempotency_key) do nothing returning id,product,job_type,status,mode,progress,stage,attempt,max_attempts,created_at`;
    let job = rows[0];
    if (!job) {
      const existing = await sql`select id,product,job_type,status,mode,progress,stage,attempt,max_attempts,created_at from jobs where idempotency_key=${key} limit 1`;
      job = existing[0];
      if (!job) return sendJson(res, { error: "Job insert failed." }, 500);
      return sendJson(res, { job, reused: true });
    }
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,'created','queued',jsonb_build_object('source','owner_dashboard'))`;
    if (!(await dispatchRealJob(String(job.id), "CREATE", "foundation_test"))) {
      return sendJson(res, { error: "GitHub Actions dispatch did not complete.", diagnostic_stage: "github_dispatch", job_id: job.id }, 502);
    }
    return sendJson(res, { job }, 202);
  });

  app.post("/api/jobs/:id/cancel", async (req: Request, res: Response) => {
    const jobId = String(req.params.id || "");
    if (!UUID_RE.test(jobId)) return sendJson(res, { error: "Invalid job ID." }, 400);
    if (!USE_REAL_DB) {
      const job = memJobs.get(jobId);
      if (!job || (job.status !== "queued" && job.status !== "running")) return sendJson(res, { error: "This job can no longer be cancelled." }, 409);
      const now = new Date().toISOString();
      job.cancel_requested_at = now;
      if (job.status === "queued") {
        job.status = "cancelled";
        job.stage = "cancelled";
        job.completed_at = now;
      } else {
        job.stage = "cancellation_requested";
      }
      job.updated_at = now;
      addMemEvent(jobId, "cancellation_requested", job.status === "cancelled" ? "cancelled" : "cancellation_requested");
      return sendJson(res, { job: { id: job.id, status: job.status } });
    }
    const sql = neon(DATABASE_URL);
    const rows = await sql`update jobs set status=case when status='queued' then 'cancelled' else status end,cancel_requested_at=now(),completed_at=case when status='queued' then now() else completed_at end,stage=case when status='queued' then 'cancelled' else 'cancellation_requested' end,updated_at=now() where id=${jobId}::uuid and status in ('queued','running') returning id,status`;
    if (!rows.length) return sendJson(res, { error: "This job can no longer be cancelled." }, 409);
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${jobId}::uuid,'cancellation_requested',${rows[0].status === "cancelled" ? "cancelled" : "cancellation_requested"},'{}'::jsonb)`;
    return sendJson(res, { job: rows[0] });
  });

  app.post("/api/jobs/:id/retry", async (req: Request, res: Response) => {
    const jobId = String(req.params.id || "");
    if (!UUID_RE.test(jobId)) return sendJson(res, { error: "Invalid job ID." }, 400);
    if (!USE_REAL_DB) {
      const job = memJobs.get(jobId);
      if (!job || job.status !== "failed" || job.attempt >= job.max_attempts) return sendJson(res, { error: "Only failed jobs with attempts remaining can be retried." }, 409);
      job.status = "queued";
      job.error_code = null;
      job.completed_at = null;
      job.cancel_requested_at = null;
      job.heartbeat_at = null;
      job.stage = "retry_queued";
      job.updated_at = new Date().toISOString();
      addMemEvent(jobId, "retry_queued", "retry_queued", { source: "owner_dashboard" });
      scheduleMemJobRun(jobId);
      return sendJson(res, { queued: true });
    }
    const sql = neon(DATABASE_URL);
    const rows = await sql`update jobs set status='queued',error_code=null,completed_at=null,cancel_requested_at=null,heartbeat_at=null,stage='retry_queued',updated_at=now() where id=${jobId}::uuid and status='failed' and attempt < max_attempts returning id,product,job_type`;
    if (!rows.length) return sendJson(res, { error: "Only failed jobs with attempts remaining can be retried." }, 409);
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${jobId}::uuid,'retry_queued','retry_queued',jsonb_build_object('source','owner_dashboard'))`;
    if (!(await dispatchRealJob(String(rows[0].id), String(rows[0].product), String(rows[0].job_type)))) return sendJson(res, { error: "Retry could not be dispatched." }, 502);
    return sendJson(res, { queued: true });
  });

  app.get("/api/jobs/:id/events", async (req: Request, res: Response) => {
    const jobId = String(req.params.id || "");
    if (!UUID_RE.test(jobId)) return sendJson(res, { error: "Invalid job ID." }, 400);
    if (!USE_REAL_DB) {
      const events = memEvents.filter((e) => e.job_id === jobId).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 100);
      return sendJson(res, { events });
    }
    const rows = await neon(DATABASE_URL)`select id,event_type,stage,safe_details,created_at from job_events where job_id=${jobId}::uuid order by created_at desc limit 100`;
    return sendJson(res, { events: rows });
  });

  app.get("/api/jobs/:id", async (req: Request, res: Response) => {
    const jobId = String(req.params.id || "");
    if (!UUID_RE.test(jobId)) return sendJson(res, { error: "Invalid job ID." }, 400);
    if (!USE_REAL_DB) {
      const job = memJobs.get(jobId);
      return job ? sendJson(res, { job }) : sendJson(res, { error: "Job not found." }, 404);
    }
    const rows = await neon(DATABASE_URL)`select id,product,job_type,status,mode,stage,progress,attempt,max_attempts,error_code,created_at,updated_at,completed_at,cancel_requested_at,last_checkpoint from jobs where id=${jobId}::uuid limit 1`;
    return rows.length ? sendJson(res, { job: rows[0] }) : sendJson(res, { error: "Job not found." }, 404);
  });

  app.use("/api", (_req: Request, res: Response) => sendJson(res, { error: "Not found." }, 404));

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = String(res.locals.requestId || crypto.randomUUID());
    logError("unhandled_request_exception", error, { request_id: requestId, method: req.method, path: req.path });
    if (res.headersSent) return;
    return sendJson(res, { error: "Internal service error.", request_id: requestId }, 500);
  });

  return app;
}

async function start() {
  const app = createApp();
  const distDir = path.join(__dirname, "dist");
  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer } = await import("vite");
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "spa" });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "GET" || req.path.startsWith("/api/")) return next();
      return res.sendFile(path.join(distDir, "index.html"));
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[ReelForge] Server listening on http://0.0.0.0:${PORT} (${isProd ? "production" : "development"})`);
  });
}

if (!process.env.VITEST && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch((error) => {
    logError("server_startup_failed", error);
    process.exit(1);
  });
}
