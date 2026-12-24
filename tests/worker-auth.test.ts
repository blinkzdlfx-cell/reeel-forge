import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  neon: vi.fn(),
  schemaRow: null as Record<string, unknown> | null,
}));

vi.mock("@neondatabase/serverless", () => ({ neon: mockState.neon }));

const currentSchema = () => ({
  schema_version: 9,
  versions: [
    "0006_security_usage_and_consent",
    "0007_watch_intelligence",
    "0008_edit_projects_and_plans",
    "0009_create_motion_graphics",
  ],
  usage_records: true,
  login_attempts: true,
  video_metadata: true,
  watch_analyses: true,
  edit_plans: true,
  edit_versions: true,
  create_versions: true,
  retention_expires_at: true,
});

function configureDatabase(schema = currentSchema()) {
  mockState.schemaRow = schema;
  mockState.neon.mockImplementation(() => async (strings: TemplateStringsArray) => {
    const query = strings.join(" ").toLowerCase();
    if (query.includes("from schema_migrations")) return [mockState.schemaRow];
    if (query.includes("select failed_count")) return [];
    return [];
  });
}

const env = {
  DATABASE_URL: "postgres://test.invalid/reelforge",
  OWNER_PASSWORD: "test-owner-password-123",
  SESSION_SECRET: "test-session-secret-0123456789abcdef",
  ASSETS: { fetch: async () => new Response("asset") },
};

describe("Cloudflare Worker authentication and schema protection", () => {
  beforeEach(() => {
    vi.resetModules();
    mockState.neon.mockReset();
    configureDatabase();
  });

  it("authenticates the owner and issues a session cookie", async () => {
    const worker = (await import("../src/worker.ts")).default;
    const response = await worker.fetch(
      new Request("https://reelforge.test/api/login", {
        method: "POST",
        headers: { origin: "https://reelforge.test", "content-type": "application/json" },
        body: JSON.stringify({ password: env.OWNER_PASSWORD }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ authenticated: true });
    expect(response.headers.get("set-cookie")).toContain("rf_session=");
  });

  it("rejects an incorrect owner password", async () => {
    const worker = (await import("../src/worker.ts")).default;
    const response = await worker.fetch(
      new Request("https://reelforge.test/api/login", {
        method: "POST",
        headers: { origin: "https://reelforge.test", "content-type": "application/json" },
        body: JSON.stringify({ password: "incorrect-password" }),
      }),
      env,
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "Incorrect password." });
  });

  it("blocks login with a clear 503 when the database schema is behind", async () => {
    configureDatabase({ ...currentSchema(), schema_version: 8, versions: ["0006_security_usage_and_consent", "0007_watch_intelligence", "0008_edit_projects_and_plans"], create_versions: false });
    const worker = (await import("../src/worker.ts")).default;
    const response = await worker.fetch(
      new Request("https://reelforge.test/api/login", {
        method: "POST",
        headers: { origin: "https://reelforge.test", "content-type": "application/json" },
        body: JSON.stringify({ password: env.OWNER_PASSWORD }),
      }),
      env,
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "SCHEMA_VERSION_MISMATCH", required_schema_version: 9, current_schema_version: 8 });
  });
});
