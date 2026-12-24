import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const WORKER_URL = (process.env.REELFORGE_WORKER_URL || "").replace(/\/+$/, "");
const CALLBACK_SECRET = process.env.REELFORGE_CALLBACK_SECRET || "";
const JOB_ID = process.env.JOB_ID || "";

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

function aspectFilter(aspectRatio, cropMode) {
  const target = {
    "9:16": [1080, 1920],
    "16:9": [1920, 1080],
    "1:1": [1080, 1080],
  }[aspectRatio];
  if (!target) return null;
  const [w, h] = target;
  if (cropMode === "fit_pad") {
    return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;
  }
  return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
}

async function run() {
  if (!WORKER_URL || !CALLBACK_SECRET || !/^[0-9a-f-]{36}$/i.test(JOB_ID)) {
    throw new Error("Missing or invalid WORKER_URL, CALLBACK_SECRET, or JOB_ID.");
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-edit-"));
  try {
    await postSigned("/api/internal/jobs/claim", { job_id: JOB_ID });
    const ctx = await postSigned("/api/internal/jobs/context", { job_id: JOB_ID });
    const stage = ctx.payload?.stage || "plan";
    const sourceUrl = ctx.inputs?.source_url;
    if (!sourceUrl) throw new Error("Missing source_url in job context.");

    await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "downloading_source", progress: 20 });
    const sourcePath = path.join(tmpDir, "source.mp4");
    const dl = await fetch(sourceUrl);
    if (!dl.ok) throw new Error(`Download failed with HTTP ${dl.status}`);
    fs.writeFileSync(sourcePath, Buffer.from(await dl.arrayBuffer()));

    const probeRaw = execFileSync(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", sourcePath],
      { encoding: "utf8" }
    );
    const probe = JSON.parse(probeRaw);
    const durationSeconds = Number(probe.format?.duration || 0);

    if (stage === "plan") {
      await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "detecting_silence", progress: 60 });
      const silenceOps = [
        { type: "remove_silence", threshold_db: -30, min_silence_ms: 700, accepted: true },
        { type: "audio_volume", gain_db: 0, normalize_lufs: -16, accepted: true },
      ];
      await postSigned("/api/internal/jobs/results", {
        job_id: JOB_ID,
        product: "EDIT",
        edit_action: "plan",
        plan_json: {
          version: 1,
          source_asset_id: ctx.payload.source_asset_id,
          output: { aspect_ratio: ctx.payload.aspect_ratio || "source", crop_mode: "center", fps: null },
          operations: silenceOps,
        },
        duration_seconds: durationSeconds,
      });
      await postSigned("/api/internal/jobs/finish", { job_id: JOB_ID, status: "succeeded", stage: "plan_ready" });
      return;
    }

    await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "rendering_export", progress: 55 });
    const plan = ctx.payload?.plan_json || {};
    const outPath = path.join(tmpDir, "export.mp4");
    const args = ["-y", "-i", sourcePath];

    const trimOp = (plan.operations || []).find((op) => op.type === "trim" && op.accepted !== false);
    if (trimOp) {
      args.push("-ss", String(Math.max(0, Number(trimOp.start_ms) / 1000)));
      args.push("-to", String(Math.max(0.1, Number(trimOp.end_ms) / 1000)));
    }

    const vf = aspectFilter(plan.output?.aspect_ratio, plan.output?.crop_mode || "center");
    if (vf) args.push("-vf", vf);

    const volOp = (plan.operations || []).find((op) => op.type === "audio_volume" && op.accepted !== false);
    if (volOp && Number.isFinite(Number(volOp.gain_db))) {
      args.push("-af", `volume=${Number(volOp.gain_db)}dB`);
    }

    args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-c:a", "aac", "-movflags", "+faststart", outPath);
    execFileSync("ffmpeg", args);

    const outProbe = JSON.parse(
      execFileSync("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_format", outPath], { encoding: "utf8" })
    );
    const outDuration = Number(outProbe.format?.duration || 0);
    if (outDuration <= 0) throw new Error("Rendered output has zero duration.");

    const outBuf = fs.readFileSync(outPath);
    const putUrl = ctx.outputs?.export_put_url;
    if (putUrl) {
      const up = await fetch(putUrl, { method: "PUT", headers: { "content-type": "video/mp4" }, body: outBuf });
      if (!up.ok) throw new Error(`Output upload failed with HTTP ${up.status}`);
    }

    await postSigned("/api/internal/jobs/results", {
      job_id: JOB_ID,
      product: "EDIT",
      edit_action: "render",
      output_byte_size: outBuf.length,
      duration_seconds: outDuration,
    });
    await postSigned("/api/internal/jobs/finish", { job_id: JOB_ID, status: "succeeded", stage: "render_complete" });
  } catch (error) {
    console.error("[edit.mjs]", error);
    await postSigned("/api/internal/jobs/finish", {
      job_id: JOB_ID,
      status: "failed",
      stage: "edit_failed",
      error_code: "edit_processing_failed",
    }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run();
