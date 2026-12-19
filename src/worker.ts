import { neon } from "@neondatabase/serverless";

interface Env {
  DATABASE_URL: string;
  OWNER_PASSWORD: string;
  SESSION_SECRET: string;
  GITHUB_DISPATCH_TOKEN?: string;
  JOB_CALLBACK_SECRET?: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

const COOKIE = "rf_session";
const SESSION_SECONDS = 604800;
const GITHUB_REPOSITORY = "blinkzdlfx-cell/reeel-forge";

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

async function healthResponse(method: string, env: Env) {
  let status = 200;
  let payload: { ok: boolean; service: string; database: string };
  try {
    await neon(env.DATABASE_URL)`select 1 as ok`;
    payload = { ok: true, service: "reelforge", database: "connected" };
  } catch {
    status = 503;
    payload = { ok: false, service: "reelforge", database: "unavailable" };
  }
  const response = json(payload, status);
  return method === "HEAD" ? new Response(null, { status, headers: response.headers }) : response;
}

function b64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function unb64(value: string) {
  const s = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
async function sign(secret: string, value: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}
async function sessionToken(secret: string) {
  const p = b64url(new TextEncoder().encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS, v: 1 })));
  return p + "." + b64url(await sign(secret, p));
}
async function valid(request: Request, secret: string) {
  const raw = request.headers.get("cookie") || "";
  const part = raw.split(";").map(x => x.trim()).find(x => x.startsWith(COOKIE + "="));
  if (!part || !secret) return false;
  const [p, s, ...rest] = decodeURIComponent(part.slice(COOKIE.length + 1)).split(".");
  if (!p || !s || rest.length) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify("HMAC", key, unb64(s), new TextEncoder().encode(p))) return false;
  try { return JSON.parse(new TextDecoder().decode(unb64(p))).exp > Math.floor(Date.now() / 1000); } catch { return false; }
}
function setCookie(value: string, age: number) {
  return COOKIE + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + age;
}
async function verifyInternal(request: Request, raw: string, secret: string) {
  if (!secret) return false;
  const timestamp = request.headers.get("x-rf-timestamp") || "";
  const signature = request.headers.get("x-rf-signature") || "";
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  try {\n    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);\n    return await crypto.subtle.verify("HMAC", key, unb64(signature), new TextEncoder().encode(timestamp + "." + raw));\n  } catch { return false; }
}
async function dispatchTestJob(jobId: string, token: string) {
  return fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/test-job.yml/dispatches`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "ReelForge",
    },
    body: JSON.stringify({ ref: "main", inputs: { job_id: jobId } }),
  });
}
async function route(request: Request, env: Env) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  if ((pathname === "/api/health" || pathname === "/health") && (request.method === "GET" || request.method === "HEAD")) {
    return healthResponse(request.method, env);
  }
  if (pathname === "/api/login" && request.method === "POST") {
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return json({ error: "Invalid request origin." }, 403);
    let body: { password?: string };
    try { body = await request.json() as { password?: string }; } catch { return json({ error: "Invalid request." }, 400); }
    if (!env.OWNER_PASSWORD || !env.SESSION_SECRET) return json({ error: "Owner sign-in has not been configured yet." }, 503);
    const encoder = new TextEncoder();
    const supplied = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body.password || "")));
    const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(env.OWNER_PASSWORD)));
    let mismatch = 0;
    for (let i = 0; i < supplied.length; i++) mismatch |= supplied[i] ^ expected[i];
    if (mismatch !== 0) return json({ error: "Incorrect password." }, 401);
    return json({ authenticated: true }, 200, { "set-cookie": setCookie(await sessionToken(env.SESSION_SECRET), SESSION_SECONDS) });
  }
  if (pathname === "/api/logout" && request.method === "POST") return json({ authenticated: false }, 200, { "set-cookie": setCookie("", 0) });
  if (pathname === "/api/session" && request.method === "GET") return json({ authenticated: await valid(request, env.SESSION_SECRET || "") });

  // Signed, short-lived callbacks are reserved for the GitHub Actions runner.
  if (pathname === "/api/internal/jobs/claim" && request.method === "POST") {
    const raw = await request.text();
    if (!await verifyInternal(request, raw, env.JOB_CALLBACK_SECRET || "")) return json({ error: "Invalid callback signature." }, 401);
    let body: { job_id?: string };
    try { body = JSON.parse(raw) as { job_id?: string }; } catch { return json({ error: "Invalid request." }, 400); }
    if (!body.job_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.job_id)) return json({ error: "Invalid job ID." }, 400);
    const sql = neon(env.DATABASE_URL);
    const rows = await sql`update jobs set status='running', attempt=attempt+1, stage='claimed', claimed_at=now(), heartbeat_at=now(), updated_at=now() where id=${body.job_id}::uuid and status='queued' returning id, product, job_type, mode, payload, attempt`;
    if (!rows.length) return json({ error: "Job is not queued or has already been claimed." }, 409);
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${body.job_id}::uuid,'claimed','claimed',jsonb_build_object('attempt',${rows[0].attempt}))`;
    return json({ job: rows[0] });
  }
  if (pathname === "/api/internal/jobs/progress" && request.method === "POST") {
    const raw = await request.text();
    if (!await verifyInternal(request, raw, env.JOB_CALLBACK_SECRET || "")) return json({ error: "Invalid callback signature." }, 401);
    let body: { job_id?: string; status?: string; stage?: string; progress?: number; error_code?: string };
    try { body = JSON.parse(raw) as typeof body; } catch { return json({ error: "Invalid request." }, 400); }
    if (!body.job_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.job_id) || !["running","succeeded","failed"].includes(body.status || "") ||
        !Number.isInteger(body.progress) || (body.progress as number) < 0 || (body.progress as number) > 100 ||
        typeof body.stage !== "string" || body.stage.length > 80) return json({ error: "Invalid job update." }, 400);
    const sql = neon(env.DATABASE_URL);
    const rows = await sql`update jobs set status=${body.status}, stage=${body.stage}, progress=${body.progress}, error_code=${body.status === "failed" ? (body.error_code || "processing_failed") : null}, heartbeat_at=now(), completed_at=case when ${body.status} in ('succeeded','failed') then now() else completed_at end, updated_at=now() where id=${body.job_id}::uuid and status='running' returning id`;
    if (!rows.length) return json({ error: "Job is not running." }, 409);
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${body.job_id}::uuid,${body.status},${body.stage},jsonb_build_object('progress',${body.progress}))`;
    return json({ updated: true });
  }

  if (pathname.startsWith("/api/")) {
    if (!await valid(request, env.SESSION_SECRET || "")) return json({ error: "Authentication required." }, 401);
    if (pathname === "/api/jobs/test" && request.method === "POST") {
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return json({ error: "Invalid request origin." }, 403);
      if (!env.GITHUB_DISPATCH_TOKEN) return json({ error: "Job dispatch is not configured yet." }, 503);
      let body: { mode?: string; idempotency_key?: string };
      try { body = await request.json() as typeof body; } catch { return json({ error: "Invalid request." }, 400); }
      if (!body || typeof body !== "object") return json({ error: "Invalid request." }, 400);
      const mode = body.mode || "automatic";
      if (body.idempotency_key !== undefined && (typeof body.idempotency_key !== "string" || body.idempotency_key.length < 1 || body.idempotency_key.length > 128)) return json({ error: "Invalid idempotency key." }, 400);
      const key = body.idempotency_key || crypto.randomUUID();
      if (!["automatic","guided","manual"].includes(mode)) return json({ error: "Invalid job options." }, 400);
      const sql = neon(env.DATABASE_URL);
      const rows = await sql`insert into jobs(product,job_type,status,mode,idempotency_key,payload) values('CREATE','foundation_test','queued',${mode},${key},jsonb_build_object('kind','foundation_test')) on conflict(idempotency_key) do nothing returning id,product,job_type,status,mode,progress,stage,created_at`;
      let job = rows[0];
      if (!job) {
        const existing = await sql`select id,product,job_type,status,mode,progress,stage,created_at from jobs where idempotency_key=${key} limit 1`;
        job = existing[0];
        if (!job) return json({ error: "Unable to create job." }, 500);
        return json({ job, reused: true });
      }
      await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,'created','queued',jsonb_build_object('source','owner_dashboard'))`;
      let dispatched: Response;
      try { dispatched = await dispatchTestJob(String(job.id), env.GITHUB_DISPATCH_TOKEN); }
      catch { dispatched = new Response(null, { status: 503 }); }
      if (!dispatched.ok) {
        await sql`update jobs set status='failed',error_code='dispatch_failed',stage='dispatch_failed',completed_at=now(),updated_at=now() where id=${job.id}::uuid and status='queued'`;
        await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,'failed','dispatch_failed',jsonb_build_object('reason','github_dispatch_rejected','http_status',${dispatched.status}))`;
        return json({ error: "GitHub Actions could not be started. Check the dispatch token permissions and repository workflow." }, 502);
      }
      return json({ job }, 202);
    }
    const jobMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/i);
    if (jobMatch && request.method === "GET") {
      const rows = await neon(env.DATABASE_URL)`select id,product,job_type,status,mode,stage,progress,attempt,error_code,created_at,updated_at,completed_at from jobs where id=${jobMatch[1]}::uuid limit 1`;
      return rows.length ? json({ job: rows[0] }) : json({ error: "Job not found." }, 404);
    }
    return json({ error: "Not found." }, 404);
  }
  return env.ASSETS.fetch(request);
}
export default {
  async fetch(request: Request, env: Env) {
    try { return await route(request, env); } catch { return json({ error: "Internal service error." }, 500); }
  },
};
