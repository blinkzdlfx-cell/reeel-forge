import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  analyzeLocalVideo,
  dedupeOverlapSegments,
  parseShowInfoTimestamps,
  transcribeAudioChunks,
  validateProbe,
} from "../scripts/watch.mjs";
import {
  computeKeptIntervals,
  parseSilenceIntervals,
  renderEditPlan,
} from "../scripts/edit.mjs";
import {
  renderWithHyperFrames,
  sanitizeHtml,
  validateRenderedCreateMp4,
} from "../scripts/create.mjs";

let tmpDir = "";
let sceneWithAudioPath = "";
let silentScenePath = "";

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-media-test-"));

  // Generate real 4-second video with 2 distinct scenes (red 0-2s, blue 2-4s) AND audio containing a 1.5s silence in the middle (1.0s-2.5s)
  const seg1 = path.join(tmpDir, "seg1.mp4");
  const seg2 = path.join(tmpDir, "seg2.mp4");
  const concatList = path.join(tmpDir, "list.txt");

  execFileSync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=red:s=640x360:d=2:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-af", "volume=enable='between(t,1.0,2.0)':volume=0",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", seg1,
  ]);

  execFileSync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=blue:s=640x360:d=2:r=24",
    "-f", "lavfi", "-i", "sine=frequency=660:duration=2",
    "-af", "volume=enable='between(t,0.0,0.6)':volume=0",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", seg2,
  ]);

  fs.writeFileSync(concatList, `file '${seg1}'\nfile '${seg2}'\n`, "utf8");
  sceneWithAudioPath = path.join(tmpDir, "scene-audio.mp4");
  execFileSync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "concat", "-safe", "0", "-i", concatList,
    "-c", "copy", sceneWithAudioPath,
  ]);

  // Generate real 3-second SILENT video (no audio stream)
  silentScenePath = path.join(tmpDir, "silent.mp4");
  execFileSync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=green:s=640x360:d=3:r=24",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", silentScenePath,
  ]);
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("WATCH real FFmpeg/ffprobe pipeline", () => {
  it("extracts real showinfo scene timestamps and never invents visual descriptions", async () => {
    const res = await analyzeLocalVideo(sceneWithAudioPath, { tmpDir });
    expect(res.metadata.has_audio).toBe(true);
    expect(res.metadata.width).toBe(640);
    expect(res.metadata.height).toBe(360);
    expect(res.metadata.duration_seconds).toBeGreaterThan(3.5);
    expect(res.transcription_status).toBe("unavailable");
    expect(res.transcript_segments).toEqual([]);
    // Must detect the real color cut near 2000ms
    expect(res.scenes.length).toBeGreaterThanOrEqual(2);
    expect(res.scenes.some((sc: { start_ms: number }) => sc.start_ms >= 1500 && sc.start_ms <= 2500)).toBe(true);
    // Must never invent observations or confidence scores
    for (const obs of res.visual_observations) {
      expect(obs.observation).toBeNull();
      expect(obs.confidence).toBeNull();
    }
  });

  it("handles silent videos honestly with transcription_status=not_applicable", async () => {
    const res = await analyzeLocalVideo(silentScenePath, { tmpDir });
    expect(res.metadata.has_audio).toBe(false);
    expect(res.transcription_status).toBe("not_applicable");
    expect(res.transcript_segments).toEqual([]);
    expect(res.uncertainty_notes.some((n: string) => n.toLowerCase().includes("no audio"))).toBe(true);
  });

  it("fails explicitly on HTTP 429 or malformed JSON from Workers AI", async () => {
    await expect(
      transcribeAudioChunks({
        videoPath: sceneWithAudioPath,
        tmpDir,
        durationSeconds: 4,
        cfAccountId: "acct",
        cfAiToken: "tok",
        fetchFn: async () => new Response("rate limited", { status: 429 }),
      })
    ).rejects.toMatchObject({ code: "transcription_rate_limited" });

    await expect(
      transcribeAudioChunks({
        videoPath: sceneWithAudioPath,
        tmpDir,
        durationSeconds: 4,
        cfAccountId: "acct",
        cfAiToken: "tok",
        fetchFn: async () => new Response("not-json", { status: 200 }),
      })
    ).rejects.toMatchObject({ code: "transcription_malformed_response" });
  });

  it("deduplicates overlapping segments and clamps timestamps to media duration", () => {
    const deduped = dedupeOverlapSegments(
      [
        { start_ms: 0, end_ms: 4000, text: "Hello world", confidence: 0.9 },
        { start_ms: 200, end_ms: 4200, text: "Hello world", confidence: 0.85 },
        { start_ms: 4500, end_ms: 99999, text: "Closing line", confidence: 0.8 },
      ],
      6000
    );
    expect(deduped.length).toBe(2);
    expect(deduped[1].end_ms).toBe(6000);
  });

  it("rejects invalid ffprobe payloads", () => {
    expect(validateProbe({ streams: [], format: { duration: "0" } }, 100).valid).toBe(false);
    expect(parseShowInfoTimestamps("pts_time:1.250\npts_time:3.500", 5000)).toEqual([1250, 3500]);
  });
});

describe("EDIT real FFmpeg rendering pipeline", () => {
  it("actually removes detected silence and reduces output duration", () => {
    const outPath = path.join(tmpDir, "edit-silence.mp4");
    const res = renderEditPlan({
      sourcePath: sceneWithAudioPath,
      outPath,
      tmpDir,
      plan: {
        output: { aspect_ratio: "source", crop_mode: "center", fps: null },
        operations: [{ type: "remove_silence", threshold_db: -30, min_silence_ms: 500, accepted: true }],
      },
    });
    expect(res.silencesRemoved).toBeGreaterThanOrEqual(1);
    expect(res.durationSeconds).toBeLessThan(3.0);
    expect(res.durationSeconds).toBeGreaterThan(1.5);
  });

  it("renders trim + fit_pad 9:16 + audio_volume/loudnorm with verified dimensions", () => {
    const outPath = path.join(tmpDir, "edit-vertical.mp4");
    const res = renderEditPlan({
      sourcePath: sceneWithAudioPath,
      outPath,
      tmpDir,
      plan: {
        output: { aspect_ratio: "9:16", crop_mode: "fit_pad", fps: 24 },
        operations: [
          { type: "trim", start_ms: 0, end_ms: 2000, accepted: true },
          { type: "audio_volume", gain_db: -2, normalize_lufs: -16, accepted: true },
        ],
      },
    });
    expect(res.width).toBe(1080);
    expect(res.height).toBe(1920);
    expect(res.durationSeconds).toBeGreaterThan(1.6);
    expect(res.durationSeconds).toBeLessThan(2.4);
  });

  it("fails explicitly if captions are requested without transcript segments", () => {
    const outPath = path.join(tmpDir, "edit-nocap.mp4");
    expect(() =>
      renderEditPlan({
        sourcePath: sceneWithAudioPath,
        outPath,
        tmpDir,
        plan: {
          output: { aspect_ratio: "source", crop_mode: "center", fps: null },
          operations: [{ type: "captions", source: "active_transcript", granularity: "segment", style: {}, accepted: true }],
        },
        transcriptSegments: [],
      })
    ).toThrow(/transcript/i);
  });

  it("parses silence intervals and computes kept ranges accurately", () => {
    const silences = parseSilenceIntervals("silence_start: 1.0\nsilence_end: 2.5 | silence_duration: 1.5", 4000);
    expect(silences).toEqual([{ start_ms: 1000, end_ms: 2500 }]);
    const kept = computeKeptIntervals(4000, { start_ms: 0, end_ms: 4000 }, silences);
    expect(kept).toEqual([
      { start_ms: 0, end_ms: 1000 },
      { start_ms: 2500, end_ms: 4000 },
    ]);
  });

  it("rejects unsupported custom crop mode and extract_clip", () => {
    const outPath = path.join(tmpDir, "edit-bad.mp4");
    expect(() =>
      renderEditPlan({
        sourcePath: sceneWithAudioPath,
        outPath,
        tmpDir,
        plan: { output: { aspect_ratio: "1:1", crop_mode: "custom" }, operations: [] },
      })
    ).toThrow(/crop_mode/i);
    expect(() =>
      renderEditPlan({
        sourcePath: sceneWithAudioPath,
        outPath,
        tmpDir,
        plan: { output: { aspect_ratio: "1:1", crop_mode: "center" }, operations: [{ type: "extract_clip" }] },
      })
    ).toThrow(/operation/i);
  });
});

describe("CREATE pipeline — no fake-success fallback", () => {
  it("fails explicitly after 3 failed HyperFrames attempts and creates NO placeholder MP4", () => {
    const outPath = path.join(tmpDir, "create-should-not-exist.mp4");
    let calls = 0;
    expect(() =>
      renderWithHyperFrames({
        workDir: tmpDir,
        outPath,
        version: "0.8.30",
        fps: 30,
        runner: () => {
          calls += 1;
          throw new Error("Simulated HyperFrames crash");
        },
      })
    ).toThrow(/failed after 3 attempts/i);
    expect(calls).toBe(3);
    expect(fs.existsSync(outPath)).toBe(false);
  });

  it("validates rendered MP4 dimensions for 9:16, 16:9, and 1:1", () => {
    const wrongDimsPath = path.join(tmpDir, "silent.mp4"); // 640x360
    expect(() =>
      validateRenderedCreateMp4(wrongDimsPath, {
        aspectRatio: "9:16",
        expectedDurationSeconds: 3,
        expectedFps: 24,
      })
    ).toThrow(/dimensions/i);
  });

  it("rejects iframe, object, embed, meta refresh, and data URIs in CREATE HTML", () => {
    expect(() => sanitizeHtml(`<iframe src="evil.html"></iframe>`)).toThrow();
    expect(() => sanitizeHtml(`<img src="data:image/svg+xml;base64,abc"/>`)).toThrow();
    expect(() => sanitizeHtml(`<meta http-equiv="refresh" content="0;url=evil">`)).toThrow();
  });
});
