export type Product = "WATCH" | "EDIT" | "CREATE";
export type Mode = "automatic" | "guided" | "manual";
export type AspectRatio = "9:16" | "16:9" | "1:1";
export type EditAspectRatio = "source" | AspectRatio;
export type CropMode = "center" | "fit_pad" | "custom";
export type StylePreset = "editorial-studio" | "minimal-light" | "signal-grid" | "kinetic-dark";

export const CONFIG = {
  app: {
    name: "ReelForge",
    ownerId: "00000000-0000-4000-8000-000000000001",
    githubRepository: "blinkzdlfx-cell/reeel-forge",
    githubRef: "main",
    sessionSeconds: 604800,
    loginRateLimit: {
      maxAttempts: 5,
      windowSeconds: 900,
    },
  },
  storage: {
    bucketName: "reelforge-media",
    chunkSizeBytes: 8388608,
    maxUploadBytes: 524288000,
    maxVideoDurationSeconds: 1800,
    signedUploadPartExpirySeconds: 900,
    signedDownloadExpirySeconds: 300,
    signedWorkerUrlExpirySeconds: 3600,
    abandonedUploadRetentionHours: 24,
    defaultOriginalRetentionDays: 30,
  },
  jobs: {
    maxAttempts: 3,
    maxDispatchAttempts: 5,
    retryDelaySeconds: 15,
    staleLeaseSeconds: 180,
    callbackWindowSeconds: 300,
    workflows: {
      foundation_test: "test-job.yml",
      WATCH: "watch.yml",
      EDIT: "edit.yml",
      CREATE: "create.yml",
    } as Record<string, string>,
  },
  quotas: {
    neonFreeStorageBytes: 5368709120,
    neonFreeTransferBytesMonthly: 5368709120,
    workersAiDailyNeurons: 10000,
    whisperNeuronsPerMinute: 46.63,
    warningThresholdRatio: 0.8,
  },
  ai: {
    transcriptionModel: "@cf/openai/whisper-large-v3-turbo",
    audioChunkSeconds: 300,
    audioChunkOverlapSeconds: 10,
    sparseFrameIntervalSeconds: 20,
    geminiDefaultModel: "gemini-2.5-flash",
    geminiRequiresExplicitConsent: true,
  },
  create: {
    hyperframesVersion: "0.8.30",
    maxSceneRetries: 3,
    maxScenesPerProject: 12,
    maxDurationSeconds: 120,
    aspectRatios: {
      "9:16": { width: 1080, height: 1920 },
      "16:9": { width: 1920, height: 1080 },
      "1:1": { width: 1080, height: 1080 },
    } as Record<AspectRatio, { width: number; height: number }>,
    allowedFps: [24, 30] as const,
    stylePresets: [
      { id: "editorial-studio", label: "Editorial Studio", background: "#0c0d10", surface: "#171c19", text: "#f4f3ef", accent: "#b9e879" },
      { id: "minimal-light", label: "Minimal Light", background: "#f4f3ef", surface: "#e7e5dd", text: "#141816", accent: "#2d5a27" },
      { id: "signal-grid", label: "Signal Grid", background: "#091015", surface: "#101b22", text: "#eef6fa", accent: "#69d2e7" },
      { id: "kinetic-dark", label: "Kinetic Dark", background: "#121015", surface: "#1e1a24", text: "#f9f7fb", accent: "#f2a65a" },
    ] as ReadonlyArray<{ id: StylePreset; label: string; background: string; surface: string; text: string; accent: string }>,
  },
} as const;

export function workflowForJob(product: string, jobType: string): string {
  if (jobType === "foundation_test") return CONFIG.jobs.workflows.foundation_test;
  return CONFIG.jobs.workflows[product] || CONFIG.jobs.workflows.foundation_test;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTimestamp(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}
