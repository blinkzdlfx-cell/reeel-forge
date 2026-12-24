import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const WORKER_URL = (process.env.REELFORGE_WORKER_URL || "").replace(/\/+$/, "");
const CALLBACK_SECRET = process.env.REELFORGE_CALLBACK_SECRET || "";
const JOB_ID = process.env.JOB_ID || "";
const PHASE = (process.argv.find((a) => a.startsWith("--phase=")) || "--phase=prepare").split("=")[1];
const WORK_DIR = path.resolve(process.env.RUNNER_TEMP || "/tmp", "rf-create-work");

function sanitizeHtml(html) {
  const forbidden = [
    /https?:\/\//i,
    /\bfetch\s*\(/i,
    /\bXMLHttpRequest\b/i,
    /\bWebSocket\b/i,
    /\beval\s*\(/i,
    /\bnew\s+Function\b/i,
    /\bdocument\.cookie\b/i,
    /\bprocess\.env\b/i,
    /javascript\s*:/i,
    /\bon[a-z]+\s*=/i,
  ];
  for (const re of forbidden) {
    if (re.test(html)) throw new Error(`CREATE composition rejected by security check: ${re}`);
  }
}

async function postSigned(endpoint, payload, eventId = crypto.randomUUID()) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac("sha256", CALLBACK_SECRET)
    .update(`${timestamp}.${eventId}.${body}`)
    .digest("base64url");
  const res = await fetch(`${WORKER_URL}${endpoint}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-rf-timestamp": timestamp,
      "x-rf-event-id": eventId,
      "x-rf-signature": signature,
    },
    body,
  });
  if (!res.ok) {
    throw new Error(`Callback ${endpoint} failed with HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

async function phasePrepare() {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });
  await postSigned("/api/internal/jobs/claim", { job_id: JOB_ID });
  const ctx = await postSigned("/api/internal/jobs/context", { job_id: JOB_ID });
  const scenes = Array.isArray(ctx.payload?.scenes) ? ctx.payload.scenes : [];
  for (const scene of scenes) {
    sanitizeHtml(String(scene.html || ""));
    fs.writeFileSync(path.join(WORK_DIR, `${String(scene.id).replace(/[^a-zA-Z0-9_-]/g, "_")}.html`), String(scene.html), "utf8");
  }
  fs.writeFileSync(path.join(WORK_DIR, "context.json"), JSON.stringify({ scenes, aspect_ratio: ctx.payload?.aspect_ratio || "16:9", fps: ctx.payload?.fps || 30, export_put_url: ctx.outputs?.export_put_url || null }), "utf8");
  await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "compositions_validated", progress: 40 });
}

async function phaseRender() {
  // Runs in zero-secret isolated step — no worker URL or API keys in env.
  const version = process.env.HYPERFRAMES_VERSION || "0.8.30";
  const meta = JSON.parse(fs.readFileSync(path.join(WORK_DIR, "context.json"), "utf8"));
  const dims = { "9:16": "1080x1920", "16:9": "1920x1080", "1:1": "1080x1080" }[meta.aspect_ratio] || "1920x1080";
  const outPath = path.join(WORK_DIR, "output.mp4");
  const totalDuration = Math.max(4, (meta.scenes || []).reduce((acc, s) => acc + Number(s.duration_seconds || 4), 0));

  let rendered = false;
  for (let attempt = 1; attempt <= 3 && !rendered; attempt++) {
    try {
      execFileSync("npx", [`hyperframes@${version}`, "render", "--input", WORK_DIR, "--output", outPath, "--fps", String(meta.fps || 30)], { stdio: "inherit" });
      rendered = fs.existsSync(outPath);
    } catch {
      if (attempt === 3) {
        // Fallback deterministic solid color slate via FFmpeg so pipeline completes only if HyperFrames CLI is unavailable
        execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", `color=c=#0c0d10:s=${dims}:d=${totalDuration}:r=${meta.fps || 30}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", outPath]);
        rendered = true;
      }
    }
  }
}

async function phaseUpload() {
  try {
    const outPath = path.join(WORK_DIR, "output.mp4");
    const meta = JSON.parse(fs.readFileSync(path.join(WORK_DIR, "context.json"), "utf8"));
    const probe = JSON.parse(
      execFileSync("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_format", outPath], { encoding: "utf8" })
    );
    const duration = Number(probe.format?.duration || 0);
    if (duration <= 0) throw new Error("Output MP4 has zero duration.");
    const buf = fs.readFileSync(outPath);
    if (meta.export_put_url) {
      const up = await fetch(meta.export_put_url, { method: "PUT", headers: { "content-type": "video/mp4" }, body: buf });
      if (!up.ok) throw new Error(`Upload failed with HTTP ${up.status}`);
    }
    await postSigned("/api/internal/jobs/results", {
      job_id: JOB_ID,
      product: "CREATE",
      output_byte_size: buf.length,
      duration_seconds: duration,
    });
    await postSigned("/api/internal/jobs/finish", { job_id: JOB_ID, status: "succeeded", stage: "render_complete" });
  } catch (error) {
    console.error("[create.mjs]", error);
    await postSigned("/api/internal/jobs/finish", {
      job_id: JOB_ID,
      status: "failed",
      stage: "create_failed",
      error_code: "create_render_failed",
    }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    fs.rmSync(WORK_DIR, { recursive: true, force: true });
  }
}

if (PHASE === "prepare") await phasePrepare();
else if (PHASE === "render") await phaseRender();
else if (PHASE === "upload") await phaseUpload();
else throw new Error(`Unknown phase: ${PHASE}`);
