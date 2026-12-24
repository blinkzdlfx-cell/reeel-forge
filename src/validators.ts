import { CONFIG } from "./config.ts";
import type { AspectRatio, CropMode, EditAspectRatio, StylePreset } from "./config.ts";

export type EditOperation =
  | { type: "trim"; start_ms: number; end_ms: number; accepted?: boolean }
  | { type: "cut_range"; start_ms: number; end_ms: number; reason: string; accepted?: boolean }
  | { type: "remove_silence"; threshold_db: number; min_silence_ms: number; accepted?: boolean }
  | { type: "captions"; source: string; granularity: "segment" | "word_level"; style: Record<string, unknown>; accepted?: boolean }
  | { type: "title_overlay"; text: string; start_ms: number; end_ms: number; position: "top" | "center" | "bottom"; style?: Record<string, unknown>; accepted?: boolean }
  | { type: "audio_volume"; gain_db: number; normalize_lufs?: number | null; accepted?: boolean }
  | { type: "extract_clip"; title: string; start_ms: number; end_ms: number; accepted?: boolean };

export type EditPlan = {
  version: number;
  source_asset_id: string;
  output: {
    aspect_ratio: EditAspectRatio;
    crop_mode: CropMode;
    fps: number | null;
  };
  operations: EditOperation[];
};

export type ValidationResult = {
  valid: boolean;
  errors: string[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHELL_META_RE = /[;&|`$<>\\]|\$\(|\r|\n\x00/;
const FFMPEG_INJECTION_RE = /\b(filter_complex|lavfi|movie=|amovie=|system\(|exec\()/i;

function hasUnsafeString(value: string): boolean {
  return SHELL_META_RE.test(value) || FFMPEG_INJECTION_RE.test(value);
}

export function validateEditPlan(
  input: unknown,
  options: { hasVerifiedWordAlignments?: boolean } = {}
): ValidationResult {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, errors: ["Edit plan must be a JSON object."] };
  }
  const plan = input as Record<string, unknown>;

  if (!Number.isInteger(plan.version) || Number(plan.version) < 1) {
    errors.push("version must be a positive integer.");
  }
  if (typeof plan.source_asset_id !== "string" || !UUID_RE.test(plan.source_asset_id)) {
    errors.push("source_asset_id must be a valid UUID.");
  }

  if (!plan.output || typeof plan.output !== "object" || Array.isArray(plan.output)) {
    errors.push("output must be an object.");
  } else {
    const out = plan.output as Record<string, unknown>;
    if (!["source", "9:16", "16:9", "1:1"].includes(String(out.aspect_ratio))) {
      errors.push("output.aspect_ratio must be one of source, 9:16, 16:9, 1:1.");
    }
    if (!["center", "fit_pad", "custom"].includes(String(out.crop_mode))) {
      errors.push("output.crop_mode must be one of center, fit_pad, custom.");
    }
    if (out.fps !== null && out.fps !== undefined) {
      if (!Number.isInteger(out.fps) || Number(out.fps) < 24 || Number(out.fps) > 60) {
        errors.push("output.fps must be null or an integer between 24 and 60.");
      }
    }
  }

  if (!Array.isArray(plan.operations)) {
    errors.push("operations must be an array.");
    return { valid: errors.length === 0, errors };
  }

  const cutRanges: Array<{ start: number; end: number }> = [];
  const allowedTypes = new Set([
    "trim",
    "cut_range",
    "remove_silence",
    "captions",
    "title_overlay",
    "audio_volume",
    "extract_clip",
  ]);

  plan.operations.forEach((rawOp, idx) => {
    const prefix = `operations[${idx}]`;
    if (!rawOp || typeof rawOp !== "object" || Array.isArray(rawOp)) {
      errors.push(`${prefix} must be an object.`);
      return;
    }
    const op = rawOp as Record<string, unknown>;
    const type = String(op.type || "");
    if (!allowedTypes.has(type)) {
      errors.push(`${prefix}.type "${type}" is not allowed.`);
      return;
    }

    if (op.accepted !== undefined && typeof op.accepted !== "boolean") {
      errors.push(`${prefix}.accepted must be boolean.`);
    }

    if ("filter" in op || "ffmpeg" in op || "raw_command" in op || "shell" in op) {
      errors.push(`${prefix} cannot include raw FFmpeg or shell properties.`);
    }

    if (type === "trim") {
      const start = Number(op.start_ms);
      const end = Number(op.end_ms);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        errors.push(`${prefix} trim requires 0 <= start_ms < end_ms.`);
      }
    } else if (type === "cut_range") {
      const start = Number(op.start_ms);
      const end = Number(op.end_ms);
      const reason = typeof op.reason === "string" ? op.reason : "";
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        errors.push(`${prefix} cut_range requires 0 <= start_ms < end_ms.`);
      } else if (op.accepted !== false) {
        cutRanges.push({ start, end });
      }
      if (!reason || reason.length > 200 || hasUnsafeString(reason)) {
        errors.push(`${prefix}.reason must be a safe non-empty string under 200 characters.`);
      }
    } else if (type === "remove_silence") {
      const threshold = Number(op.threshold_db);
      const minSilence = Number(op.min_silence_ms);
      if (!Number.isFinite(threshold) || threshold > 0 || threshold < -90) {
        errors.push(`${prefix}.threshold_db must be between -90 and 0.`);
      }
      if (!Number.isFinite(minSilence) || minSilence < 150 || minSilence > 30000) {
        errors.push(`${prefix}.min_silence_ms must be between 150 and 30000.`);
      }
    } else if (type === "captions") {
      const gran = String(op.granularity || "");
      if (gran !== "segment" && !(gran === "word_level" && options.hasVerifiedWordAlignments)) {
        errors.push(`${prefix}.granularity must be "segment" unless verified word alignments exist.`);
      }
      const source = typeof op.source === "string" ? op.source : "";
      if (!source || hasUnsafeString(source)) {
        errors.push(`${prefix}.source must be a safe string.`);
      }
    } else if (type === "title_overlay") {
      const text = typeof op.text === "string" ? op.text : "";
      const start = Number(op.start_ms);
      const end = Number(op.end_ms);
      const pos = String(op.position || "top");
      if (!text.trim() || text.length > 160 || hasUnsafeString(text)) {
        errors.push(`${prefix}.text must be a safe non-empty string under 160 characters.`);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        errors.push(`${prefix} title_overlay requires 0 <= start_ms < end_ms.`);
      }
      if (!["top", "center", "bottom"].includes(pos)) {
        errors.push(`${prefix}.position must be top, center, or bottom.`);
      }
    } else if (type === "audio_volume") {
      const gain = Number(op.gain_db);
      if (!Number.isFinite(gain) || gain < -40 || gain > 24) {
        errors.push(`${prefix}.gain_db must be between -40 and 24.`);
      }
      if (op.normalize_lufs !== undefined && op.normalize_lufs !== null) {
        const lufs = Number(op.normalize_lufs);
        if (!Number.isFinite(lufs) || lufs < -40 || lufs > -6) {
          errors.push(`${prefix}.normalize_lufs must be between -40 and -6.`);
        }
      }
    } else if (type === "extract_clip") {
      const title = typeof op.title === "string" ? op.title : "";
      const start = Number(op.start_ms);
      const end = Number(op.end_ms);
      if (!title.trim() || title.length > 120 || hasUnsafeString(title)) {
        errors.push(`${prefix}.title must be a safe non-empty string under 120 characters.`);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        errors.push(`${prefix} extract_clip requires 0 <= start_ms < end_ms.`);
      }
    }
  });

  // Check overlapping cut ranges
  cutRanges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < cutRanges.length; i++) {
    if (cutRanges[i].start < cutRanges[i - 1].end) {
      errors.push(`Overlapping cut_range intervals detected (${cutRanges[i - 1].start}-${cutRanges[i - 1].end}ms overlaps ${cutRanges[i].start}-${cutRanges[i].end}ms).`);
      break;
    }
  }

  return { valid: errors.length === 0, errors };
}

export function sanitizeCreateHtml(html: string): ValidationResult {
  const errors: string[] = [];
  if (typeof html !== "string" || !html.trim()) {
    return { valid: false, errors: ["HTML composition cannot be empty."] };
  }

  const rules: Array<{ pattern: RegExp; message: string }> = [
    { pattern: /https?:\/\//i, message: "External http/https URLs are forbidden in CREATE compositions." },
    { pattern: /\bfetch\s*\(/i, message: "fetch() calls are forbidden in CREATE compositions." },
    { pattern: /\bXMLHttpRequest\b/i, message: "XMLHttpRequest is forbidden in CREATE compositions." },
    { pattern: /\bWebSocket\b/i, message: "WebSocket connections are forbidden in CREATE compositions." },
    { pattern: /\beval\s*\(/i, message: "eval() is forbidden in CREATE compositions." },
    { pattern: /\bnew\s+Function\b/i, message: "Function constructor is forbidden in CREATE compositions." },
    { pattern: /\bdocument\.cookie\b/i, message: "Cookie access is forbidden in CREATE compositions." },
    { pattern: /\bprocess\.env\b/i, message: "Environment access is forbidden in CREATE compositions." },
    { pattern: /\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/i, message: "Browser storage access is forbidden in CREATE compositions." },
    { pattern: /javascript\s*:/i, message: "javascript: URLs are forbidden." },
    { pattern: /\bon[a-z]+\s*=/i, message: "Inline DOM event handlers are forbidden." },
  ];

  for (const rule of rules) {
    if (rule.pattern.test(html)) {
      errors.push(rule.message);
    }
  }

  return { valid: errors.length === 0, errors };
}

export type LoginAttemptRecord = {
  failed_count: number;
  window_started_at: number;
  locked_until: number | null;
};

export function evaluateLoginRateLimit(
  record: LoginAttemptRecord | undefined,
  nowMs: number,
  maxAttempts = CONFIG.app.loginRateLimit.maxAttempts,
  windowMs = CONFIG.app.loginRateLimit.windowSeconds * 1000
): { allowed: boolean; retryAfterSeconds: number } {
  if (!record) return { allowed: true, retryAfterSeconds: 0 };
  if (record.locked_until && record.locked_until > nowMs) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((record.locked_until - nowMs) / 1000)),
    };
  }
  if (nowMs - record.window_started_at > windowMs) {
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (record.failed_count >= maxAttempts) {
    const remaining = Math.max(1, Math.ceil((record.window_started_at + windowMs - nowMs) / 1000));
    return { allowed: false, retryAfterSeconds: remaining };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export function nextLoginFailureState(
  existing: LoginAttemptRecord | undefined,
  nowMs: number,
  maxAttempts = CONFIG.app.loginRateLimit.maxAttempts,
  windowMs = CONFIG.app.loginRateLimit.windowSeconds * 1000
): LoginAttemptRecord {
  if (!existing || nowMs - existing.window_started_at > windowMs) {
    return { failed_count: 1, window_started_at: nowMs, locked_until: null };
  }
  const failed = existing.failed_count + 1;
  return {
    failed_count: failed,
    window_started_at: existing.window_started_at,
    locked_until: failed >= maxAttempts ? existing.window_started_at + windowMs : null,
  };
}

export function matchesUploadCheckpoint(
  file: { name: string; size: number; lastModified: number },
  checkpoint: { filename: string; size: number; lastModified: number }
): boolean {
  return (
    file.name === checkpoint.filename &&
    file.size === checkpoint.size &&
    file.lastModified === checkpoint.lastModified
  );
}

export type WatchCitation = {
  kind: "transcript" | "semantic" | "visual";
  start_ms: number;
  end_ms: number;
  snippet: string;
};

export function rankWatchEvidence(
  question: string,
  transcriptSegments: Array<{ start_ms: number; end_ms: number; text: string }>,
  semanticSegments: Array<{ start_ms: number; end_ms: number; title: string; summary?: string | null }>,
  visualObservations: Array<{ timestamp_ms: number; observation?: string | null; selection_reason: string }>
): { answer: string; citations: WatchCitation[] } {
  const tokens = question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !["the", "and", "for", "with", "what", "when", "where", "that", "this", "does", "did", "how", "about"].includes(t));

  const candidates: Array<{ score: number; citation: WatchCitation }> = [];

  for (const seg of transcriptSegments) {
    const lower = seg.text.toLowerCase();
    const score = tokens.reduce((acc, tok) => acc + (lower.includes(tok) ? 2 : 0), 0);
    if (score > 0 || tokens.length === 0) {
      candidates.push({
        score,
        citation: { kind: "transcript", start_ms: seg.start_ms, end_ms: seg.end_ms, snippet: seg.text },
      });
    }
  }

  for (const sem of semanticSegments) {
    const text = `${sem.title} ${sem.summary || ""}`.trim();
    const lower = text.toLowerCase();
    const score = tokens.reduce((acc, tok) => acc + (lower.includes(tok) ? 2.5 : 0), 0);
    if (score > 0) {
      candidates.push({
        score,
        citation: { kind: "semantic", start_ms: sem.start_ms, end_ms: sem.end_ms, snippet: text },
      });
    }
  }

  for (const obs of visualObservations) {
    const text = obs.observation || obs.selection_reason;
    const lower = text.toLowerCase();
    const score = tokens.reduce((acc, tok) => acc + (lower.includes(tok) ? 1.5 : 0), 0);
    if (score > 0) {
      candidates.push({
        score,
        citation: { kind: "visual", start_ms: obs.timestamp_ms, end_ms: obs.timestamp_ms + 3000, snippet: text },
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.citation.start_ms - b.citation.start_ms);
  const top = candidates.slice(0, 3).map((c) => c.citation);

  if (top.length === 0) {
    return {
      answer: "No strong match was found in the saved transcript, semantic timeline, or visual observations for that question.",
      citations: [],
    };
  }

  const lines = top.map((c) => {
    const secs = Math.floor(c.start_ms / 1000);
    const ts = `${String(Math.floor(secs / 60)).padStart(2, "0")}:${String(secs % 60).padStart(2, "0")}`;
    return `[${ts}] ${c.snippet}`;
  });

  return {
    answer: `Based on the saved timeline evidence: ${lines.join(" ")}`,
    citations: top,
  };
}

export type CreateScene = {
  id: string;
  order: number;
  template: "hero" | "metric" | "steps" | "quote" | "outro";
  duration_seconds: number;
  headline: string;
  body: string;
  accent_color: string;
  background_color: string;
  text_color: string;
  html: string;
};

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeCssColor(value: string, fallback: string): string {
  return /^#[0-9a-fA-F]{3,8}$/.test(value) ? value : fallback;
}

export function renderSafeSceneHtml(scene: Omit<CreateScene, "html">, aspectRatio: AspectRatio): string {
  const dims = CONFIG.create.aspectRatios[aspectRatio] || CONFIG.create.aspectRatios["16:9"];
  const bg = safeCssColor(scene.background_color, "#0c0d10");
  const fg = safeCssColor(scene.text_color, "#f4f3ef");
  const accent = safeCssColor(scene.accent_color, "#b9e879");
  const headline = escapeHtmlText(scene.headline.slice(0, 120));
  const body = escapeHtmlText(scene.body.slice(0, 280));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><style>body{margin:0;width:${dims.width}px;height:${dims.height}px;display:flex;align-items:center;justify-content:center;background:${bg};color:${fg};font-family:system-ui,sans-serif;overflow:hidden}.frame{padding:8%;max-width:920px}.tag{font-size:20px;letter-spacing:.18em;color:${accent};text-transform:uppercase;margin-bottom:24px}.title{font-size:64px;line-height:1.05;margin:0 0 24px;font-weight:700}.copy{font-size:30px;line-height:1.45;opacity:.82;margin:0}</style></head><body><section class="frame" data-scene="${escapeHtmlText(scene.id)}" data-duration="${scene.duration_seconds}"><div class="tag">Scene ${scene.order} · ${escapeHtmlText(scene.template)}</div><h1 class="title">${headline}</h1><p class="copy">${body}</p></section></body></html>`;
}

export function buildDeterministicCreatePlan(
  brief: string,
  opts: {
    aspectRatio?: AspectRatio;
    targetDurationSeconds?: number;
    stylePreset?: StylePreset;
  } = {}
): { script: { hook: string; beats: string[]; cta: string }; scenes: CreateScene[] } {
  const cleanBrief = brief.trim() || "Motion-graphics story";
  const aspectRatio: AspectRatio = opts.aspectRatio && opts.aspectRatio in CONFIG.create.aspectRatios ? opts.aspectRatio : "16:9";
  const totalDuration = Math.min(CONFIG.create.maxDurationSeconds, Math.max(8, Number(opts.targetDurationSeconds || 30)));
  const preset = CONFIG.create.stylePresets.find((p) => p.id === opts.stylePreset) || CONFIG.create.stylePresets[0];

  const clauses = cleanBrief
    .split(/[.!?\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const hook = (clauses[0] || cleanBrief).slice(0, 90);
  const beat1 = (clauses[1] || "Turn complex ideas into crisp, paced visual scenes.").slice(0, 140);
  const beat2 = (clauses[2] || "Highlight the key takeaway with clean typography and contrast.").slice(0, 140);
  const cta = (clauses[3] || "Ready to export and share everywhere.").slice(0, 110);

  const d1 = Math.max(2, Math.round(totalDuration * 0.25));
  const d2 = Math.max(2, Math.round(totalDuration * 0.25));
  const d3 = Math.max(2, Math.round(totalDuration * 0.28));
  const d4 = Math.max(2, totalDuration - d1 - d2 - d3);

  const draftScenes: Array<Omit<CreateScene, "html">> = [
    {
      id: "scene-1",
      order: 1,
      template: "hero",
      duration_seconds: d1,
      headline: hook,
      body: "Opening title frame crafted for clear, high-contrast legibility.",
      accent_color: preset.accent,
      background_color: preset.background,
      text_color: preset.text,
    },
    {
      id: "scene-2",
      order: 2,
      template: "metric",
      duration_seconds: d2,
      headline: "Why it matters",
      body: beat1,
      accent_color: preset.accent,
      background_color: preset.surface,
      text_color: preset.text,
    },
    {
      id: "scene-3",
      order: 3,
      template: "steps",
      duration_seconds: d3,
      headline: "Key sequence",
      body: beat2,
      accent_color: preset.accent,
      background_color: preset.background,
      text_color: preset.text,
    },
    {
      id: "scene-4",
      order: 4,
      template: "outro",
      duration_seconds: d4,
      headline: "Takeaway",
      body: cta,
      accent_color: preset.accent,
      background_color: preset.surface,
      text_color: preset.text,
    },
  ];

  const scenes: CreateScene[] = draftScenes.map((s) => ({
    ...s,
    html: renderSafeSceneHtml(s, aspectRatio),
  }));

  return {
    script: { hook, beats: [beat1, beat2], cta },
    scenes,
  };
}
