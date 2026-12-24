import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server.ts";

const OWNER_PW = "test-owner-password-123";
const CALLBACK_SECRET = "test-callback-secret-0123456789abcdef";

let server: Server;
let baseUrl = "";
let sessionCookie = "";

function signedHeaders(rawBody: string, eventId = crypto.randomUUID()) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac("sha256", CALLBACK_SECRET)
    .update(`${timestamp}.${eventId}.${rawBody}`)
    .digest("base64url");
  return {
    "content-type": "application/json",
    "x-rf-timestamp": timestamp,
    "x-rf-event-id": eventId,
    "x-rf-signature": signature,
  };
}

beforeAll(async () => {
  const app = createApp({
    forceMemory: true,
    ownerPassword: OWNER_PW,
    sessionSecret: "test-session-secret-0123456789abcdef",
    callbackSecret: CALLBACK_SECRET,
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("ReelForge L2 API integration", () => {
  it("protects /api/* routes with 401 when unauthenticated", async () => {
    const res = await fetch(`${baseUrl}/api/jobs`);
    expect(res.status).toBe(401);
    const usage = await fetch(`${baseUrl}/api/usage`);
    expect(usage.status).toBe(401);
  });

  it("rejects cross-origin login attempts", async () => {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://attacker.example" },
      body: JSON.stringify({ password: OWNER_PW }),
    });
    expect(res.status).toBe(403);
  });

  it("rate-limits login after 5 failed attempts and returns 429 on 6th", async () => {
    const ip = "203.0.113.55";
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${baseUrl}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ password: "wrong" }),
      });
      expect(res.status).toBe(401);
    }
    const blocked = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
  });

  it("signs in with valid owner password and sets HttpOnly cookie", async () => {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
      body: JSON.stringify({ password: OWNER_PW }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") || "";
    expect(setCookie).toContain("HttpOnly");
    sessionCookie = setCookie.split(";")[0];
    expect(sessionCookie.startsWith("rf_session=")).toBe(true);
  });

  it("rejects cross-site mutating requests with Sec-Fetch-Site", async () => {
    const res = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: sessionCookie,
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ product: "WATCH", title: "CSRF test" }),
    });
    expect(res.status).toBe(403);
  });

  it("supports idempotent jobs, max_attempts field, and signed callback replay rejection", async () => {
    const key = crypto.randomUUID();
    const first = await fetch(`${baseUrl}/api/jobs/test`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ mode: "automatic", idempotency_key: key }),
    });
    expect(first.status).toBe(202);
    const firstBody = await first.json();
    const jobId = firstBody.job.id;

    const dup = await fetch(`${baseUrl}/api/jobs/test`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ mode: "automatic", idempotency_key: key }),
    });
    const dupBody = await dup.json();
    expect(dupBody.reused).toBe(true);
    expect(dupBody.job.id).toBe(jobId);

    const listRes = await fetch(`${baseUrl}/api/jobs`, { headers: { cookie: sessionCookie } });
    const listBody = await listRes.json();
    expect(listBody.jobs[0].max_attempts).toBe(3);

    // Signed claim, context, heartbeat + replay
    const claimRaw = JSON.stringify({ job_id: jobId });
    const claimRes = await fetch(`${baseUrl}/api/internal/jobs/claim`, {
      method: "POST",
      headers: signedHeaders(claimRaw),
      body: claimRaw,
    });
    expect(claimRes.status).toBe(200);

    const ctxRaw = JSON.stringify({ job_id: jobId });
    const ctxRes = await fetch(`${baseUrl}/api/internal/jobs/context`, {
      method: "POST",
      headers: signedHeaders(ctxRaw),
      body: ctxRaw,
    });
    expect(ctxRes.status).toBe(200);

    const hbEventId = crypto.randomUUID();
    const hbRaw = JSON.stringify({ job_id: jobId, stage: "preparing", progress: 25 });
    const hbRes = await fetch(`${baseUrl}/api/internal/jobs/heartbeat`, {
      method: "POST",
      headers: signedHeaders(hbRaw, hbEventId),
      body: hbRaw,
    });
    expect(hbRes.status).toBe(200);

    const replayRes = await fetch(`${baseUrl}/api/internal/jobs/heartbeat`, {
      method: "POST",
      headers: signedHeaders(hbRaw, hbEventId),
      body: hbRaw,
    });
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).duplicate).toBe(true);

    const finRaw = JSON.stringify({ job_id: jobId, status: "succeeded", stage: "complete" });
    const finRes = await fetch(`${baseUrl}/api/internal/jobs/finish`, {
      method: "POST",
      headers: signedHeaders(finRaw),
      body: finRaw,
    });
    expect(finRes.status).toBe(200);
  });

  it("handles multipart upload, inline/attachment URLs, Range streaming, WATCH, EDIT, CREATE, and usage", async () => {
    const projectRes = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ product: "WATCH", title: "Sample Clip" }),
    });
    expect(projectRes.status).toBe(201);
    const projectId = (await projectRes.json()).project.id;

    const data = Buffer.from("0123456789abcdef");
    const initRes = await fetch(`${baseUrl}/api/assets/upload-url`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ project_id: projectId, filename: "sample.mp4", content_type: "video/mp4", byte_size: data.length }),
    });
    expect(initRes.status).toBe(201);
    const initBody = await initRes.json();
    const assetId = initBody.asset.id;
    const uploadId = initBody.upload.upload_id;

    const partUrlRes = await fetch(`${baseUrl}/api/assets/${assetId}/part-url`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ upload_id: uploadId, part_number: 1 }),
    });
    const partUrl = (await partUrlRes.json()).url;

    const putRes = await fetch(partUrl, { method: "PUT", headers: { cookie: sessionCookie }, body: data });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get("etag")!;
    expect(etag).toBeTruthy();

    const completeRes = await fetch(`${baseUrl}/api/assets/${assetId}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ upload_id: uploadId, parts: [{ PartNumber: 1, ETag: etag }] }),
    });
    expect(completeRes.status).toBe(200);

    const inlineUrlRes = await fetch(`${baseUrl}/api/assets/${assetId}/download-url?disposition=inline`, {
      headers: { cookie: sessionCookie },
    });
    const inlineBody = await inlineUrlRes.json();
    expect(inlineBody.download.disposition).toBe("inline");

    const rangeRes = await fetch(inlineBody.download.url, {
      headers: { cookie: sessionCookie, range: "bytes=0-3" },
    });
    expect(rangeRes.status).toBe(206);
    expect(await rangeRes.text()).toBe("0123");

    // WATCH analyze
    const watchRes = await fetch(`${baseUrl}/api/watch/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ asset_id: assetId, mode: "automatic", gemini_consent_accepted: false }),
    });
    expect(watchRes.status).toBe(202);
    const analysisId = (await watchRes.json()).analysis.id;

    // Save owner transcript edit and ask grounded question
    const patchT = await fetch(`${baseUrl}/api/watch/analyses/${analysisId}/transcript`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ segments: [{ start_ms: 0, end_ms: 5000, text: "Alpha launch demo begins." }] }),
    });
    expect(patchT.status).toBe(200);

    const askRes = await fetch(`${baseUrl}/api/watch/analyses/${analysisId}/ask`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ question: "When does the launch demo begin?" }),
    });
    expect(askRes.status).toBe(201);
    expect((await askRes.json()).entry.citations.length).toBeGreaterThan(0);

    // EDIT generate plan + reject unsafe + approve
    const genPlan = await fetch(`${baseUrl}/api/edit/plans/generate`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ source_asset_id: assetId, instruction: "Add captions", aspect_ratio: "9:16" }),
    });
    expect(genPlan.status).toBe(201);
    const planId = (await genPlan.json()).plan.id;

    const badPlan = await fetch(`${baseUrl}/api/edit/plans`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({
        project_id: projectId,
        source_asset_id: assetId,
        plan_json: {
          version: 2,
          source_asset_id: assetId,
          output: { aspect_ratio: "9:16", crop_mode: "center", fps: 30 },
          operations: [{ type: "captions", source: "active", granularity: "word_level", style: {} }],
        },
      }),
    });
    expect(badPlan.status).toBe(400);

    const approveRes = await fetch(`${baseUrl}/api/edit/plans/${planId}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
    });
    expect(approveRes.status).toBe(202);

    // CREATE project + reject unsafe HTML + render
    const createRes = await fetch(`${baseUrl}/api/create/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ brief: "Launch ReelForge. Fast, private, durable.", aspect_ratio: "9:16", target_duration_seconds: 20 }),
    });
    expect(createRes.status).toBe(201);
    const versionId = (await createRes.json()).version.id;

    const badCreate = await fetch(`${baseUrl}/api/create/versions/${versionId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ scenes_json: [{ html: "<script>fetch('https://evil.test')</script>" }] }),
    });
    expect(badCreate.status).toBe(400);

    const renderRes = await fetch(`${baseUrl}/api/create/versions/${versionId}/render`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie },
    });
    expect(renderRes.status).toBe(202);

    // Usage check
    const usageRes = await fetch(`${baseUrl}/api/usage`, { headers: { cookie: sessionCookie } });
    expect(usageRes.status).toBe(200);
    const usageBody = await usageRes.json();
    expect(usageBody.storage.used_bytes).toBe(data.length);
  });

  it("fails closed in NODE_ENV=production when required secrets are missing", () => {
    const prevEnv = process.env.NODE_ENV;
    const prevDb = process.env.DATABASE_URL;
    const prevPw = process.env.OWNER_PASSWORD;
    const prevSec = process.env.SESSION_SECRET;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.DATABASE_URL;
      delete process.env.OWNER_PASSWORD;
      delete process.env.SESSION_SECRET;
      expect(() => createApp()).toThrow(/missing required configuration/i);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
      if (prevPw !== undefined) process.env.OWNER_PASSWORD = prevPw;
      if (prevSec !== undefined) process.env.SESSION_SECRET = prevSec;
    }
  });
});
