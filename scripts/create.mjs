import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASPECT_DIMENSIONS = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
};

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

export function sanitizeHtml(html) {
  if (typeof html !== "string" || !html.trim()) {
    throw new Error("CREATE composition cannot be empty.");
  }
  const forbidden = [
    /https?:\/\//i,
    /\bfetch\s*\(/i,
    /\bXMLHttpRequest\b/i,
    /\bWebSocket\b/i,
    /\beval\s*\(/i,
    /\bnew\s+Function\b/i,
    /\bdocument\.cookie\b/i,
    /\bprocess\.env\b/i,
    /\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/i,
    /javascript\s*:/i,
    /data\s*:/i,
    /\bon[a-z]+\s*=/i,
    /<\s*(iframe|object|embed|applet|base|form)\b/i,
    /<\s*meta[^>]*http-equiv\s*=\s*["']?refresh/i,
    /\bsrcdoc\s*=/i,
    /<\s*script[^>]*\bsrc\s*=/i,
  ];
  for (const re of forbidden) {
    if (re.test(html)) throw new Error(`CREATE composition rejected by security check: ${re}`);
  }
}

export function validateRenderedCreateMp4(outPath, { aspectRatio, expectedDurationSeconds, expectedFps }) {
  if (!fs.existsSync(outPath)) {
    const err = new Error("Rendered MP4 file does not exist.");
    err.code = "create_output_missing";
    throw err;
  }
  const stat = fs.statSync(outPath);
  if (stat.size <= 0) {
    const err = new Error("Rendered MP4 file is empty.");
    err.code = "create_output_empty";
    throw err;
  }
  const probe = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", outPath], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    })
  );
  const vStream = (probe.streams || []).find((s) => s.codec_type === "video");
  if (!vStream) {
    const err = new Error("Rendered MP4 is missing a video stream.");
    err.code = "create_missing_video_stream";
    throw err;
  }
  const duration = Number(probe.format?.duration ?? vStream.duration ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) {
    const err = new Error("Rendered MP4 has zero or invalid duration.");
    err.code = "create_invalid_duration";
    throw err;
  }
  if (expectedDurationSeconds && expectedDurationSeconds > 0) {
    const tol = Math.max(0.5, expectedDurationSeconds * 0.1);
    if (Math.abs(duration - expectedDurationSeconds) > tol) {
      const err = new Error(
        `Rendered duration ${duration.toFixed(2)}s differs from expected ${expectedDurationSeconds.toFixed(2)}s.`
      );
      err.code = "create_duration_mismatch";
      throw err;
    }
  }
  const expectedDims = ASPECT_DIMENSIONS[aspectRatio];
  if (expectedDims && (Number(vStream.width) !== expectedDims.width || Number(vStream.height) !== expectedDims.height)) {
    const err = new Error(
      `Rendered dimensions ${vStream.width}x${vStream.height} do not match expected ${expectedDims.width}x${expectedDims.height}.`
    );
    err.code = "create_dimensions_mismatch";
    throw err;
  }
  const fpsParts = String(vStream.r_frame_rate || "0/1").split("/");
  const fps = Number(fpsParts[1]) > 0 ? Number(fpsParts[0]) / Number(fpsParts[1]) : 0;
  if (expectedFps && Math.abs(fps - expectedFps) > 1.0) {
    const err = new Error(`Rendered FPS (${fps.toFixed(2)}) does not match expected ${expectedFps}.`);
    err.code = "create_fps_mismatch";
    throw err;
  }

  return { durationSeconds: duration, byteSize: stat.size, width: Number(vStream.width), height: Number(vStream.height), fps };
}

export function renderWithHyperFrames({ workDir, outPath, version, fps, runner = execFileSync }) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      runner("npx", [`--yes`, `hyperframes@${version}`, "render", "--input", workDir, "--output", outPath, "--fps", String(fps)], {
        stdio: "inherit",
      });
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        return { attempts: attempt };
      }
      lastError = new Error(`HyperFrames exited without creating a non-empty MP4 on attempt ${attempt}.`);
    } catch (error) {
      lastError = error;
    }
  }
  const err = new Error(`HyperFrames render failed after 3 attempts: ${sanitizeErrorMessage(lastError)}`);
  err.code = "create_renderer_failed";
  throw err;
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

function getEnv() {
  return {
    workerUrl: (process.env.REELFORGE_WORKER_URL || "").replace(/\/+$/, ""),
    callbackSecret: process.env.REELFORGE_CALLBACK_SECRET || "",
    jobId: process.env.JOB_ID || "",
    workDir: path.resolve(process.env.RUNNER_TEMP || "/tmp", "rf-create-work"),
  };
}

async function phasePrepare() {
  const { workerUrl, callbackSecret, jobId, workDir } = getEnv();
  if (!workerUrl || !callbackSecret || !UUID_RE.test(jobId)) {
    throw new Error("Missing or invalid REELFORGE_WORKER_URL, REELFORGE_CALLBACK_SECRET, or JOB_ID.");
  }
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  try {
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/claim", { job_id: jobId });
    const ctx = await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/context", { job_id: jobId });
    const scenes = Array.isArray(ctx.payload?.scenes) ? ctx.payload.scenes : [];
    if (scenes.length === 0) {
      const err = new Error("CREATE job contains no scenes.");
      err.code = "create_no_scenes";
      throw err;
    }
    const aspectRatio = String(ctx.payload?.aspect_ratio || "16:9");
    if (!ASPECT_DIMENSIONS[aspectRatio]) {
      const err = new Error(`Unsupported aspect_ratio: ${aspectRatio}`);
      err.code = "create_invalid_aspect_ratio";
      throw err;
    }
    const fps = Number(ctx.payload?.fps) === 24 ? 24 : 30;
    const expectedDurationSeconds = scenes.reduce((acc, s) => acc + Math.max(0, Number(s.duration_seconds || 0)), 0);
    const exportPutUrl = ctx.outputs?.export_put_url || null;
    if (!exportPutUrl) {
      const err = new Error("Missing required export_put_url in job context.");
      err.code = "missing_export_upload_url";
      throw err;
    }

    for (const scene of scenes) {
      sanitizeHtml(String(scene.html || ""));
      const safeId = String(scene.id || "scene").replace(/[^a-zA-Z0-9_-]/g, "_");
      fs.writeFileSync(path.join(workDir, `${safeId}.html`), String(scene.html), "utf8");
    }
    fs.writeFileSync(
      path.join(workDir, "context.json"),
      JSON.stringify({
        scenes,
        aspect_ratio: aspectRatio,
        fps,
        expected_duration_seconds: expectedDurationSeconds,
        export_object_key: ctx.outputs?.export_object_key || null,
        export_put_url: exportPutUrl,
      }),
      "utf8"
    );
    const hb = await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/heartbeat", {
      job_id: jobId,
      stage: "compositions_validated",
      progress: 40,
      checkpoint: { last_stage: "compositions_validated" },
    });
    if (hb.cancel_requested) {
      await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
        job_id: jobId,
        status: "cancelled",
        stage: "cancelled_by_owner",
      });
      fs.writeFileSync(path.join(workDir, "CANCELLED"), "1", "utf8");
      process.exitCode = 0;
    }
  } catch (error) {
    console.error("[create.mjs:prepare]", sanitizeErrorMessage(error));
    const safeCode =
      error && typeof error.code === "string" && /^[a-z0-9_]{3,64}$/.test(error.code)
        ? error.code
        : "create_prepare_failed";
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
      job_id: jobId,
      status: "failed",
      stage: "create_prepare_failed",
      error_code: safeCode,
    }).catch(() => undefined);
    fs.rmSync(workDir, { recursive: true, force: true });
    process.exitCode = 1;
  }
}

async function phaseRender() {
  // Runs in zero-secret isolated step — no worker URL or API keys in env.
  const { workDir } = getEnv();
  if (fs.existsSync(path.join(workDir, "CANCELLED"))) return;
  const version = process.env.HYPERFRAMES_VERSION || "0.8.30";
  const metaPath = path.join(workDir, "context.json");
  if (!fs.existsSync(metaPath)) {
    throw new Error("Missing prepared context.json; prepare step did not complete.");
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const outPath = path.join(workDir, "output.mp4");

  // NO solid-color slate fallback: if HyperFrames fails, fail the job explicitly.
  renderWithHyperFrames({ workDir, outPath, version, fps: meta.fps || 30 });
}

async function phaseUpload() {
  const { workerUrl, callbackSecret, jobId, workDir } = getEnv();
  if (fs.existsSync(path.join(workDir, "CANCELLED"))) {
    fs.rmSync(workDir, { recursive: true, force: true });
    return;
  }
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(workDir, "context.json"), "utf8"));
    if (!meta.export_put_url) {
      const err = new Error("Missing required export_put_url in render context.");
      err.code = "missing_export_upload_url";
      throw err;
    }
    const outPath = path.join(workDir, "output.mp4");
    const validated = validateRenderedCreateMp4(outPath, {
      aspectRatio: meta.aspect_ratio,
      expectedDurationSeconds: meta.expected_duration_seconds,
      expectedFps: meta.fps,
    });

    const buf = fs.readFileSync(outPath);
    const up = await fetch(meta.export_put_url, {
      method: "PUT",
      headers: { "content-type": "video/mp4" },
      body: buf,
      signal: AbortSignal.timeout(120_000),
    });
    if (!up.ok) {
      const err = new Error(`Upload failed with HTTP ${up.status}.`);
      err.code = "export_upload_failed";
      throw err;
    }
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/results", {
      job_id: jobId,
      product: "CREATE",
      export_object_key: meta.export_object_key || null,
      output_byte_size: validated.byteSize,
      duration_seconds: validated.durationSeconds,
      width: validated.width,
      height: validated.height,
    });
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
      job_id: jobId,
      status: "succeeded",
      stage: "render_complete",
    });
  } catch (error) {
    console.error("[create.mjs:upload]", sanitizeErrorMessage(error));
    const safeCode =
      error && typeof error.code === "string" && /^[a-z0-9_]{3,64}$/.test(error.code)
        ? error.code
        : "create_render_failed";
    await postSigned(workerUrl, callbackSecret, "/api/internal/jobs/finish", {
      job_id: jobId,
      status: "failed",
      stage: "create_failed",
      error_code: safeCode,
    }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const phase = (process.argv.find((a) => a.startsWith("--phase=")) || "--phase=prepare").split("=")[1];
  if (phase === "prepare") await phasePrepare();
  else if (phase === "render") await phaseRender();
  else if (phase === "upload") await phaseUpload();
  else throw new Error(`Unknown phase: ${phase}`);
}
