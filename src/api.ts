import type { AspectRatio, EditAspectRatio, Mode, Product, StylePreset } from "./config.ts";
import type { CreateScene, EditPlan, WatchCitation } from "./validators.ts";

export type Job = {
  id: string;
  product: string;
  job_type: string;
  status: string;
  mode: string;
  stage: string | null;
  progress: number;
  attempt: number;
  max_attempts?: number;
  error_code?: string | null;
  created_at: string;
  cancel_requested_at?: string | null;
  last_checkpoint?: Record<string, unknown>;
};

export type JobEvent = {
  id: number;
  event_type: string;
  stage: string | null;
  safe_details: Record<string, unknown>;
  created_at: string;
};

export type Asset = {
  id: string;
  project_id: string;
  kind: string;
  original_filename: string | null;
  mime_type: string | null;
  byte_size: number;
  upload_status: string;
  created_at: string;
};

export type UsageSummary = {
  storage: { used_bytes: number; limit_bytes: number; ratio: number; warning: boolean };
  workers_ai: { period_key: string; used_neurons: number; limit_neurons: number; ratio: number; warning: boolean };
  transfer: { limit_bytes_monthly: number; warning: boolean };
};

export type WatchAnalysisSummary = {
  id: string;
  project_id: string;
  asset_id: string;
  latest_job_id: string | null;
  status: string;
  transcription_status?: string;
  summary: string | null;
  original_filename?: string | null;
  byte_size?: number;
  updated_at: string;
};

export type WatchDetail = {
  analysis: WatchAnalysisSummary & {
    important_moments?: Array<{ label: string; start_ms: number; end_ms: number }>;
    unified_timeline?: Array<{ timestamp_ms: number; kind: string; label: string; detail: string }>;
    uncertainty_notes?: string[];
  };
  metadata: {
    duration_seconds: number;
    width: number;
    height: number;
    fps: number;
    container_format: string;
    video_codec: string | null;
    audio_codec: string | null;
    has_audio: boolean;
  } | null;
  transcript: { id: string; version: number; provider: string; source_kind: string } | null;
  transcript_segments: Array<{
    id: string;
    segment_index: number;
    start_ms: number;
    end_ms: number;
    text: string;
    confidence: number | null;
    speaker_label: string | null;
    uncertainty_flag: boolean;
    edited_by_owner: boolean;
  }>;
  semantic_segments: Array<{
    id: string;
    kind: string;
    title: string;
    summary: string | null;
    start_ms: number;
    end_ms: number;
  }>;
  video_scenes: Array<{
    id: string;
    scene_index: number;
    start_ms: number;
    end_ms: number;
  }>;
  visual_observations: Array<{
    id: string;
    timestamp_ms: number;
    selection_reason: string;
    observation: string | null;
    uncertainty_flag: boolean;
  }>;
  qa: Array<{
    id: string;
    question: string;
    answer: string;
    citations: WatchCitation[];
    provider: string;
    created_at: string;
  }>;
};

export type EditPlanRecord = {
  id: string;
  project_id: string;
  source_asset_id: string;
  version: number;
  mode: string;
  instruction: string | null;
  plan_json: EditPlan;
  validation_status: string;
  approval_status: string;
  approved_at: string | null;
  created_at: string;
};

export type EditVersionRecord = {
  id: string;
  project_id: string;
  edit_plan_id: string;
  render_job_id: string | null;
  output_asset_id: string | null;
  status: string;
  duration_seconds: number | null;
  created_at: string;
};

export type CreateVersionRecord = {
  id: string;
  project_id: string;
  version: number;
  mode: string;
  brief: string;
  aspect_ratio: AspectRatio;
  fps: number;
  target_duration_seconds: number;
  style_preset: StylePreset;
  script_json: { hook?: string; beats?: string[]; cta?: string };
  scenes_json: CreateScene[];
  status: string;
  render_job_id: string | null;
  output_asset_id: string | null;
  created_at: string;
  updated_at: string;
};

export class ApiError extends Error {
  requestId?: string;
  status: number;
  constructor(message: string, status: number, requestId?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.requestId = requestId;
  }
}

export async function api(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
    credentials: "same-origin",
  });
  const body = await response.json().catch(() => ({}));
  const requestId = response.headers.get("x-reelforge-request-id") || (typeof body.request_id === "string" ? body.request_id : undefined);
  if (!response.ok) {
    throw new ApiError(typeof body.error === "string" ? body.error : `HTTP ${response.status} ${response.statusText}`, response.status, requestId);
  }
  return body;
}

export function errorMessage(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : fallback;
  return error instanceof ApiError && error.requestId ? `${message} · Request ID: ${error.requestId}` : message;
}

export function readable(value: string) {
  return value.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export const domainApi = {
  usage: () => api("/api/usage") as Promise<UsageSummary>,
  assetUrl: (id: string, disposition: "inline" | "attachment" = "attachment") =>
    api(`/api/assets/${id}/download-url?disposition=${disposition}`) as Promise<{ download: { url: string; expires_in: number; disposition: string } }>,
  createProject: (product: Product, title: string) =>
    api("/api/projects", { method: "POST", body: JSON.stringify({ product, title }) }),
  watchAnalyze: (assetId: string, mode: Mode, geminiConsent: boolean) =>
    api("/api/watch/analyze", { method: "POST", body: JSON.stringify({ asset_id: assetId, mode, gemini_consent_accepted: geminiConsent }) }),
  watchList: () => api("/api/watch/analyses") as Promise<{ analyses: WatchAnalysisSummary[] }>,
  watchDetail: (id: string) => api(`/api/watch/analyses/${id}`) as Promise<WatchDetail>,
  watchSaveTranscript: (id: string, segments: Array<{ start_ms: number; end_ms: number; text: string }>) =>
    api(`/api/watch/analyses/${id}/transcript`, { method: "PATCH", body: JSON.stringify({ segments }) }),
  watchAsk: (id: string, question: string) =>
    api(`/api/watch/analyses/${id}/ask`, { method: "POST", body: JSON.stringify({ question }) }),
  editProjects: () => api("/api/edit/projects") as Promise<{ projects: Array<{ id: string; title: string }>; plans: EditPlanRecord[]; versions: EditVersionRecord[] }>,
  editGeneratePlan: (payload: { source_asset_id: string; instruction?: string; mode: Mode; aspect_ratio: EditAspectRatio }) =>
    api("/api/edit/plans/generate", { method: "POST", body: JSON.stringify(payload) }) as Promise<{ plan: EditPlanRecord }>,
  editSavePlan: (payload: { project_id: string; source_asset_id: string; mode: Mode; instruction?: string; plan_json: EditPlan }) =>
    api("/api/edit/plans", { method: "POST", body: JSON.stringify(payload) }) as Promise<{ plan: EditPlanRecord }>,
  editApprovePlan: (id: string) =>
    api(`/api/edit/plans/${id}/approve`, { method: "POST" }),
  createProjects: () => api("/api/create/projects") as Promise<{ projects: Array<{ id: string; title: string }>; versions: CreateVersionRecord[] }>,
  createNew: (payload: { title?: string; brief: string; mode: Mode; aspect_ratio: AspectRatio; fps: number; target_duration_seconds: number; style_preset: StylePreset }) =>
    api("/api/create/projects", { method: "POST", body: JSON.stringify(payload) }) as Promise<{ project: { id: string; title: string }; version: CreateVersionRecord }>,
  createUpdateVersion: (id: string, payload: { script_json?: Record<string, unknown>; scenes_json?: CreateScene[] }) =>
    api(`/api/create/versions/${id}`, { method: "PATCH", body: JSON.stringify(payload) }) as Promise<{ version: CreateVersionRecord }>,
  createRenderVersion: (id: string) =>
    api(`/api/create/versions/${id}/render`, { method: "POST" }),
};
