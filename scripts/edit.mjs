import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASPECT_TARGETS = {
  "9:16": [1080, 1920],
  "16:9": [1920, 1080],
  "1:1": [1080, 1080],
};
const ALLOWED_OPS = new Set([
  "trim",
  "cut_range",
  "remove_silence",
  "captions",
  "title_overlay",
  "audio_volume",
]);
const ALLOWED_CROP_MODES = new Set(["center", "fit_pad"]);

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

export function parseSilenceIntervals(stderr, durationMs) {
  const safeDuration = Math.max(0, Math.round(durationMs));
  const intervals = [];
  let currentStart = null;
  for (const line of String(stderr || "").split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*(-?[0-9]+(?:\.[0-9]+)?)/);
    if (startMatch) {
      const s = Math.max(0, Number(startMatch[1]));
      if (Number.isFinite(s)) currentStart = Math.round(s * 1000);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([0-9]+(?:\.[0-9]+)?)/);
    if (endMatch) {
      const e = Math.min(safeDuration, Math.round(Number(endMatch[1]) * 1000));
      const s = currentStart !== null ? currentStart : 0;
      if (Number.isFinite(e) && e > s) intervals.push({ start_ms: s, end_ms: e });
      currentStart = null;
    }
  }
  if (currentStart !== null && safeDuration > currentStart) {
    intervals.push({ start_ms: currentStart, end_ms: safeDuration });
  }
  return intervals;
}

export function computeKeptIntervals(durationMs, trimOp, cutRanges) {
  const safeDuration = Math.max(0, Math.round(durationMs));
  if (safeDuration <= 0) return [];
  const baseStart = trimOp ? Math.max(0, Math.min(safeDuration, Math.round(Number(trimOp.start_ms)))) : 0;
  const baseEnd = trimOp ? Math.max(baseStart, Math.min(safeDuration, Math.round(Number(trimOp.end_ms)))) : safeDuration;
  if (baseEnd <= baseStart) return [];

  const cuts = (cutRanges || [])
    .map((r) => ({
      start_ms: Math.max(baseStart, Math.min(baseEnd, Math.round(Number(r.start_ms)))),
      end_ms: Math.max(baseStart, Math.min(baseEnd, Math.round(Number(r.end_ms)))),
    }))
    .filter((r) => r.end_ms > r.start_ms)
    .sort((a, b) => a.start_ms - b.start_ms);

  const merged = [];
  for (const c of cuts) {
    const prev = merged[merged.length - 1];
    if (prev && c.start_ms <= prev.end_ms) {
      prev.end_ms = Math.max(prev.end_ms, c.end_ms);
    } else {
      merged.push({ ...c });
    }
  }

  const kept = [];
  let cursor = baseStart;
  for (const cut of merged) {
    if (cut.start_ms > cursor) kept.push({ start_ms: cursor, end_ms: cut.start_ms });
    cursor = Math.max(cursor, cut.end_ms);
  }
  if (cursor < baseEnd) kept.push({ start_ms: cursor, end_ms: baseEnd });
  return kept.filter((k) => k.end_ms - k.start_ms >= 50);
}

export function detectSilences(sourcePath, thresholdDb, minSilenceMs, durationMs) {
  const db = Math.max(-90, Math.min(0, Number(thresholdDb)));
  const minSec = Math.max(0.15, Math.min(30, Number(minSilenceMs) / 1000));
  const proc = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-i", sourcePath, "-af", `silencedetect=noise=${db}dB:d=${minSec.toFixed(3)}`, "-f", "null", "-"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  );
  if (proc.status !== 0) {
    throw new Error(`FFmpeg silencedetect failed (exit ${proc.status}).`);
  }
  return parseSilenceIntervals(proc.stderr || "", durationMs);
}

function formatSrtTime(ms) {
  const safe = Math.max(0, Math.round(ms));
  const hrs = Math.floor(safe / 3_600_000);
  const mins = Math.floor((safe % 3_600_000) / 60_000);
  const secs = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

export function buildSrt(segments) {
  return segments
    .map((s, idx) => {
      const clean = String(s.text || "").replace(/\r?\n/g, " ").trim();
      return `${idx + 1}\n${formatSrtTime(Number(s.start_ms))} --> ${formatSrtTime(Number(s.end_ms))}\n${clean}\n`;
    })
    .join("\n");
}

function escapeFilterPath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function aspectFilterExpr(aspectRatio, cropMode) {
  const target = ASPECT_TARGETS[aspectRatio];
  if (!target) return null;
  const [w, h] = target;
  if (cropMode === "fit_pad") {
    return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  }
  return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;
}

function probeMedia(filePath) {
  const raw = execFileSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  return JSON.parse(raw);
}

export function renderEditPlan({ sourcePath, outPath, tmpDir, plan, transcriptSegments = [] }) {
  const output = plan?.output || {};
  const aspectRatio = String(output.aspect_ratio || "source");
  const cropMode = String(output.crop_mode || "center");
  if (aspectRatio !== "source" && !ASPECT_TARGETS[aspectRatio]) {
    throw new Error(`Unsupported aspect_ratio: ${aspectRatio}`);
  }
  if (!ALLOWED_CROP_MODES.has(cropMode)) {
    throw new Error(`Unsupported crop_mode: ${cropMode}`);
  }

  const ops = Array.isArray(plan?.operations) ? plan.operations : [];
  for (const op of ops) {
    if (!op || !ALLOWED_OPS.has(String(op.type || ""))) {
      throw new Error(`Unsupported edit operation: ${String(op?.type || "unknown")}`);
    }
  }

  const srcProbe = probeMedia(sourcePath);
  const streams = Array.isArray(srcProbe.streams) ? srcProbe.streams : [];
  const vStream = streams.find((s) => s.codec_type === "video");
  const aStream = streams.find((s) => s.codec_type === "audio");
  if (!vStream) throw new Error("Source media is missing a video stream.");
  const srcDurationSec = Number(srcProbe.format?.duration ?? vStream.duration ?? 0);
  if (!Number.isFinite(srcDurationSec) || srcDurationSec <= 0) {
    throw new Error("Source media has invalid duration.");
  }
  const srcDurationMs = Math.round(srcDurationSec * 1000);
  const hasAudio = Boolean(aStream);

  const acceptedOps = ops.filter((op) => op.accepted !== false);
  const trimOp = acceptedOps.find((op) => op.type === "trim") || null;
  const cutRanges = acceptedOps
    .filter((op) => op.type === "cut_range")
    .map((op) => ({ start_ms: Number(op.start_ms), end_ms: Number(op.end_ms) }));
  const silenceOp = acceptedOps.find((op) => op.type === "remove_silence") || null;
  const captionOp = acceptedOps.find((op) => op.type === "captions") || null;
  const titleOps = acceptedOps.filter((op) => op.type === "title_overlay");
  const volOp = acceptedOps.find((op) => op.type === "audio_volume") || null;

  if (captionOp && (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0)) {
    const err = new Error("Captions operation requested, but no active transcript segments were provided.");
    err.code = "captions_transcript_missing";
    throw err;
  }

  const silenceIntervals =
    silenceOp && hasAudio
      ? detectSilences(sourcePath, silenceOp.threshold_db, silenceOp.min_silence_ms, srcDurationMs)
      : [];

  const allCuts = [...cutRanges, ...silenceIntervals];
  const kept = computeKeptIntervals(srcDurationMs, trimOp, allCuts);
  if (kept.length === 0) {
    const err = new Error("Edit operations removed the entire duration of the video.");
    err.code = "edit_empty_output";
    throw err;
  }
  const expectedDurationSec = kept.reduce((acc, k) => acc + (k.end_ms - k.start_ms) / 1000, 0);

  const filterParts = [];
  let vLabel;
  let aLabel = null;

  if (kept.length === 1 && kept[0].start_ms === 0 && kept[0].end_ms === srcDurationMs) {
    vLabel = "[0:v]";
    aLabel = hasAudio ? "[0:a]" : null;
  } else {
    const concatInputs = [];
    kept.forEach((seg, idx) => {
      const sSec = (seg.start_ms / 1000).toFixed(3);
      const eSec = (seg.end_ms / 1000).toFixed(3);
      filterParts.push(`[0:v]trim=start=${sSec}:end=${eSec},setpts=PTS-STARTPTS[v${idx}]`);
      concatInputs.push(`[v${idx}]`);
      if (hasAudio) {
        filterParts.push(`[0:a]atrim=start=${sSec}:end=${eSec},asetpts=PTS-STARTPTS[a${idx}]`);
        concatInputs.push(`[a${idx}]`);
      }
    });
    if (hasAudio) {
      filterParts.push(`${concatInputs.join("")}concat=n=${kept.length}:v=1:a=1[vcat][acat]`);
      vLabel = "[vcat]";
      aLabel = "[acat]";
    } else {
      filterParts.push(`${concatInputs.join("")}concat=n=${kept.length}:v=1:a=0[vcat]`);
      vLabel = "[vcat]";
    }
  }

  const vFilters = [];
  const scaleExpr = aspectFilterExpr(aspectRatio, cropMode);
  if (scaleExpr) vFilters.push(scaleExpr);

  if (captionOp) {
    const srtPath = path.join(tmpDir, "captions.srt");
    fs.writeFileSync(srtPath, buildSrt(transcriptSegments), "utf8");
    vFilters.push(`subtitles='${escapeFilterPath(srtPath)}'`);
  }

  titleOps.forEach((op, idx) => {
    const textPath = path.join(tmpDir, `title-${idx}.txt`);
    const safeText = String(op.text || "").replace(/\r?\n/g, " ").trim().slice(0, 160);
    if (!safeText) return;
    fs.writeFileSync(textPath, safeText, "utf8");
    const sSec = Math.max(0, Number(op.start_ms) / 1000).toFixed(3);
    const eSec = Math.max(Number(sSec) + 0.1, Number(op.end_ms) / 1000).toFixed(3);
    const yExpr = op.position === "top" ? "h*0.1" : op.position === "bottom" ? "h*0.82" : "(h-text_h)/2";
    vFilters.push(
      `drawtext=textfile='${escapeFilterPath(textPath)}':fontcolor=white:fontsize=36:box=1:boxcolor=black@0.55:boxborderw=10:x=(w-text_w)/2:y=${yExpr}:enable='between(t,${sSec},${eSec})'`
    );
  });

  if (vFilters.length > 0) {
    filterParts.push(`${vLabel}${vFilters.join(",")}[vout]`);
    vLabel = "[vout]";
  }

  if (hasAudio && aLabel) {
    const aFilters = [];
    if (volOp && Number.isFinite(Number(volOp.gain_db)) && Number(volOp.gain_db) !== 0) {
      const gain = Math.max(-40, Math.min(24, Number(volOp.gain_db)));
      aFilters.push(`volume=${gain}dB`);
    }
    if (volOp && volOp.normalize_lufs !== undefined && volOp.normalize_lufs !== null && Number.isFinite(Number(volOp.normalize_lufs))) {
      const lufs = Math.max(-40, Math.min(-6, Number(volOp.normalize_lufs)));
      aFilters.push(`loudnorm=I=${lufs}:TP=-1.5:LRA=11`);
    }
    if (aFilters.length > 0) {
      filterParts.push(`${aLabel}${aFilters.join(",")}[aout]`);
      aLabel = "[aout]";
    }
  }

  const args = ["-y", "-hide_banner", "-i", sourcePath];
  if (filterParts.length > 0) {
    args.push("-filter_complex", filterParts.join(";"), "-map", vLabel);
    if (hasAudio && aLabel) args.push("-map", aLabel);
  } else {
    args.push("-map", "0:v");
    if (hasAudio) args.push("-map", "0:a");
  }

  if (output.fps && Number.isInteger(Number(output.fps)) && Number(output.fps) >= 24 && Number(output.fps) <= 60) {
    args.push("-r", String(Number(output.fps)));
  }

  args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p");
  if (hasAudio) args.push("-c:a", "aac", "-b:a", "128k");
  else args.push("-an");
  args.push("-movflags", "+faststart", outPath);

  const proc = spawnSync("ffmpeg", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (proc.status !== 0) {
    throw new Error(`FFmpeg render failed (exit ${proc.status}): ${(proc.stderr || "").slice(-400)}`);
  }

  const outProbe = probeMedia(outPath);
  const outStreams = Array.isArray(outProbe.streams) ? outProbe.streams : [];
  const outVideo = outStreams.find((s) => s.codec_type === "video");
  if (!outVideo) throw new Error("Rendered output is missing a video stream.");
  const outDuration = Number(outProbe.format?.duration ?? outVideo.duration ?? 0);
  if (!Number.isFinite(outDuration) || outDuration <= 0) {
    throw new Error("Rendered output has zero duration.");
  }
  const tolerance = Math.max(0.5, expectedDurationSec * 0.1);
  if (Math.abs(outDuration - expectedDurationSec) > tolerance) {
    throw new Error(
      `Rendered duration (${outDuration.toFixed(2)}s) deviated from expected (${expectedDurationSec.toFixed(2)}s) beyond tolerance (${tolerance.toFixed(2)}s).`
    );
  }

  if (aspectRatio !== "source") {
    const [ew, eh] = ASPECT_TARGETS[aspectRatio];
    if (Number(outVideo.width) !== ew || Number(outVideo.height) !== eh) {
      throw new Error(`Rendered dimensions ${outVideo.width}x${outVideo.height} do not match expected ${ew}x${eh}.`);
    }
  }

  const stat = fs.statSync(outPath);
  if (stat.size <= 0) throw new Error("Rendered output file is empty.");

  return {
    durationSeconds: outDuration,
    expectedDurationSeconds: expectedDurationSec,
    byteSize: stat.size,
    width: Number(outVideo.width),
    height: Number(outVideo.height),
    hasAudio: outStreams.some((s) => s.codec_type === "audio"),
    silencesRemoved: silenceIntervals.length,
    keptSegments: kept.length,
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

  if (!workerUrl || !callbackSecret || !UUID_RE.test(jobId)) {
    throw new Error("Missing or invalid REELFORGE_WORKER_URL, REELFORGE_CALLBACK_SECRET, or JOB_ID.");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-edit-"));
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
    if (hb.cancel_requested) {
      const err = new Error("Job cancelled by owner.");
      err.code = "CANCELLED";
      throw err;
    }
  };

  try {
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/claim", { job_id: jobId });
    const ctx = await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/context", { job_id: jobId });
    const stage = ctx.payload?.stage || "render";
    const sourceUrl = ctx.inputs?.source_url;
    if (!sourceUrl) throw new Error("Missing source_url in job context.");

    await heartbeat("downloading_source", 20, { last_stage: "downloading_source" });
    const sourcePath = path.join(tmpDir, "source.mp4");
    const dl = await fetch(sourceUrl, { signal: AbortSignal.timeout(120_000) });
    if (!dl.ok) throw new Error(`Source download failed with HTTP ${dl.status}.`);
    const srcBuf = Buffer.from(await dl.arrayBuffer());
    if (srcBuf.length === 0) throw new Error("Downloaded source media is empty.");
    fs.writeFileSync(sourcePath, srcBuf);

    if (stage === "plan") {
      const probe = probeMedia(sourcePath);
      const durationSeconds = Number(probe.format?.duration || 0);
      await heartbeat("detecting_silence", 60, { last_stage: "detecting_silence" });
      await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/results", {
        job_id: jobId,
        product: "EDIT",
        edit_action: "plan",
        plan_json: {
          version: 1,
          source_asset_id: ctx.payload.source_asset_id,
          output: { aspect_ratio: ctx.payload.aspect_ratio || "source", crop_mode: "center", fps: null },
          operations: [
            { type: "remove_silence", threshold_db: -30, min_silence_ms: 700, accepted: true },
            { type: "audio_volume", gain_db: 0, normalize_lufs: -16, accepted: true },
          ],
        },
        duration_seconds: durationSeconds,
      });
      await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
        job_id: jobId,
        status: "succeeded",
        stage: "plan_ready",
      });
      return;
    }

    if (ctx.payload?.plan_approved !== true) {
      const err = new Error("Edit plan must be approved before rendering.");
      err.code = "plan_not_approved";
      throw err;
    }

    const putUrl = ctx.outputs?.export_put_url;
    if (!putUrl) {
      const err = new Error("Missing required export_put_url in job context.");
      err.code = "missing_export_upload_url";
      throw err;
    }

    await heartbeat("rendering_export", 55, { last_stage: "rendering_export" });
    const outPath = path.join(tmpDir, "export.mp4");
    const rendered = renderEditPlan({
      sourcePath,
      outPath,
      tmpDir,
      plan: ctx.payload?.plan_json || {},
      transcriptSegments: Array.isArray(ctx.inputs?.transcript_segments) ? ctx.inputs.transcript_segments : [],
    });

    await heartbeat("uploading_export", 85, { last_stage: "uploading_export" });
    const outBuf = fs.readFileSync(outPath);
    const up = await fetch(putUrl, {
      method: "PUT",
      headers: { "content-type": "video/mp4" },
      body: outBuf,
      signal: AbortSignal.timeout(120_000),
    });
    if (!up.ok) {
      const err = new Error(`Output upload failed with HTTP ${up.status}.`);
      err.code = "export_upload_failed";
      throw err;
    }

    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/results", {
      job_id: jobId,
      product: "EDIT",
      edit_action: "render",
      export_object_key: ctx.outputs?.export_object_key || null,
      output_byte_size: rendered.byteSize,
      duration_seconds: rendered.durationSeconds,
      width: rendered.width,
      height: rendered.height,
    });
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
      job_id: jobId,
      status: "succeeded",
      stage: "render_complete",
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
    console.error("[edit.mjs]", sanitizeErrorMessage(error));
    const safeCode =
      error && typeof error.code === "string" && /^[a-z0-9_]{3,64}$/.test(error.code)
        ? error.code
        : "edit_processing_failed";
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
      job_id: jobId,
      status: "failed",
      stage: "edit_failed",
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
