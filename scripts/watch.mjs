import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const WORKER_URL = (process.env.REELFORGE_WORKER_URL || "").replace(/\/+$/, "");
const CALLBACK_SECRET = process.env.REELFORGE_CALLBACK_SECRET || "";
const JOB_ID = process.env.JOB_ID || "";
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || "";
const CF_AI_TOKEN = process.env.CLOUDFLARE_WORKERS_AI_TOKEN || "";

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

async function run() {
  if (!WORKER_URL || !CALLBACK_SECRET || !/^[0-9a-f-]{36}$/i.test(JOB_ID)) {
    throw new Error("Missing or invalid WORKER_URL, CALLBACK_SECRET, or JOB_ID.");
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-watch-"));
  try {
    await postSigned("/api/internal/jobs/claim", { job_id: JOB_ID });
    const ctx = await postSigned("/api/internal/jobs/context", { job_id: JOB_ID });
    const sourceUrl = ctx.inputs?.source_url;
    if (!sourceUrl) throw new Error("Missing source_url in job context.");

    await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "downloading_media", progress: 15 });
    const videoPath = path.join(tmpDir, "source.mp4");
    const dl = await fetch(sourceUrl);
    if (!dl.ok) throw new Error(`Download failed with HTTP ${dl.status}`);
    const videoBuf = Buffer.from(await dl.arrayBuffer());
    fs.writeFileSync(videoPath, videoBuf);
    const sha256 = crypto.createHash("sha256").update(videoBuf).digest("hex");

    await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "probing_metadata", progress: 30 });
    const probeRaw = execFileSync(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", videoPath],
      { encoding: "utf8" }
    );
    const probe = JSON.parse(probeRaw);
    const vStream = (probe.streams || []).find((s) => s.codec_type === "video") || {};
    const aStream = (probe.streams || []).find((s) => s.codec_type === "audio") || null;
    const durationSeconds = Number(probe.format?.duration || 0);
    const fpsParts = String(vStream.r_frame_rate || "0/1").split("/");
    const fps = Number(fpsParts[1]) > 0 ? Number(fpsParts[0]) / Number(fpsParts[1]) : 0;

    const transcriptSegments = [];
    let neuronsUsed = 0;
    if (aStream && CF_ACCOUNT_ID && CF_AI_TOKEN) {
      await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "transcribing_audio", progress: 55 });
      const wavPath = path.join(tmpDir, "audio.wav");
      execFileSync("ffmpeg", ["-y", "-i", videoPath, "-vn", "-ac", "1", "-ar", "16000", wavPath]);
      const chunkSec = 300;
      const overlapSec = 10;
      let offsetSec = 0;
      let idx = 0;
      while (offsetSec < Math.max(1, durationSeconds)) {
        const chunkPath = path.join(tmpDir, `chunk-${idx}.wav`);
        execFileSync("ffmpeg", [
          "-y",
          "-ss",
          String(offsetSec),
          "-t",
          String(chunkSec),
          "-i",
          wavPath,
          "-c",
          "copy",
          chunkPath,
        ]);
        const audioData = fs.readFileSync(chunkPath);
        const aiRes = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/@cf/openai/whisper-large-v3-turbo`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${CF_AI_TOKEN}`,
              "content-type": "application/octet-stream",
            },
            body: audioData,
          }
        );
        if (aiRes.ok) {
          const json = await aiRes.json();
          const result = json.result || {};
          const segs = Array.isArray(result.segments) ? result.segments : [];
          if (segs.length > 0) {
            for (const s of segs) {
              transcriptSegments.push({
                start_ms: Math.round((offsetSec + Number(s.start || 0)) * 1000),
                end_ms: Math.round((offsetSec + Number(s.end || s.start || 1)) * 1000),
                text: String(s.text || "").trim(),
                confidence: typeof s.avg_logprob === "number" ? Math.max(0, Math.min(1, Math.exp(s.avg_logprob))) : null,
              });
            }
          } else if (typeof result.text === "string" && result.text.trim()) {
            transcriptSegments.push({
              start_ms: Math.round(offsetSec * 1000),
              end_ms: Math.round(Math.min(durationSeconds, offsetSec + chunkSec) * 1000),
              text: result.text.trim(),
              confidence: null,
            });
          }
          neuronsUsed += (Math.min(chunkSec, Math.max(0, durationSeconds - offsetSec)) / 60) * 46.63;
        }
        offsetSec += chunkSec - overlapSec;
        idx += 1;
      }
    }

    await postSigned("/api/internal/jobs/heartbeat", { job_id: JOB_ID, stage: "detecting_scenes", progress: 75 });
    const framesDir = path.join(tmpDir, "frames");
    fs.mkdirSync(framesDir, { recursive: true });
    execFileSync("ffmpeg", [
      "-y",
      "-i",
      videoPath,
      "-vf",
      "select='gt(scene,0.35)+isnan(prev_selected_t)+gte(t-prev_selected_t,20)'",
      "-vsync",
      "vfr",
      "-q:v",
      "4",
      path.join(framesDir, "frame-%03d.jpg"),
    ]);
    const frameFiles = fs.readdirSync(framesDir).filter((f) => f.endsWith(".jpg")).sort();
    const scenes = frameFiles.map((_, idx) => ({
      scene_index: idx,
      start_ms: Math.round((idx / Math.max(1, frameFiles.length)) * durationSeconds * 1000),
      end_ms: Math.round(((idx + 1) / Math.max(1, frameFiles.length)) * durationSeconds * 1000),
    }));

    const summary =
      transcriptSegments.length > 0
        ? transcriptSegments.slice(0, 4).map((s) => s.text).join(" ").slice(0, 500)
        : `Analyzed ${durationSeconds.toFixed(1)}s video across ${scenes.length} visual scenes.`;

    await postSigned("/api/internal/jobs/results", {
      job_id: JOB_ID,
      product: "WATCH",
      metadata: {
        duration_seconds: durationSeconds,
        byte_size: videoBuf.length,
        container_format: probe.format?.format_name || "mp4",
        video_codec: vStream.codec_name || null,
        audio_codec: aStream?.codec_name || null,
        width: Number(vStream.width || 0),
        height: Number(vStream.height || 0),
        rotation: 0,
        fps,
        has_audio: Boolean(aStream),
        sha256,
        raw_ffprobe: probe,
      },
      transcript_segments: transcriptSegments,
      scenes,
      summary,
      usage: {
        provider: "cloudflare_workers_ai",
        metric: "neurons",
        quantity: Number(neuronsUsed.toFixed(4)),
        unit: "neurons",
      },
    });

    await postSigned("/api/internal/jobs/finish", { job_id: JOB_ID, status: "succeeded", stage: "complete" });
  } catch (error) {
    console.error("[watch.mjs]", error);
    await postSigned("/api/internal/jobs/finish", {
      job_id: JOB_ID,
      status: "failed",
      stage: "watch_failed",
      error_code: "watch_processing_failed",
    }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run();
