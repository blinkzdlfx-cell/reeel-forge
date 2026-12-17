/**
 * Central configuration for ReelForge.
 * Keep reusable branding, limits and future model identifiers here.
 * Model identifiers remain unset until their official APIs are verified
 * in the phase where they are introduced.
 */
export const reelforgeConfig = {
  app: {
    name: "ReelForge",
    company: "Brilina Dev",
    tagline: "Turn raw footage into finished stories.",
    ownerOnly: true
  },
  brand: {
    accent: "#9b8cff",
    accentStrong: "#7663f4",
    background: "#090a10"
  },
  navigation: [
    { id: "watch", label: "Watch", description: "Understand every moment." },
    { id: "edit", label: "Edit", description: "Shape the story." },
    { id: "create", label: "Create", description: "Build motion from an idea." }
  ],
  security: {
    sessionDurationSeconds: 12 * 60 * 60,
    loginWindowSeconds: 15 * 60,
    maxLoginAttempts: 5,
    loginBlockSeconds: 15 * 60
  },
  limits: {
    maxUploadBytes: 250 * 1024 * 1024,
    maxVideoDurationSeconds: 60 * 60
  },
  models: {
    gemini: null as string | null,
    whisper: null as string | null
  }
} as const;
