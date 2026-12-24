import { neon } from "@neondatabase/serverless";
import { DOMParser } from "@xmldom/xmldom";

// Cloudflare Workers do not expose the browser DOMParser used by AWS SDK XML responses.
Object.defineProperty(globalThis, "DOMParser", { value: DOMParser, configurable: true, writable: true });
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  ListPartsCommand,
  AbortMultipartUploadCommand,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  PutBucketCorsCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { CONFIG, workflowForJob } from "./config.ts";
import { isMissingMultipartUploadError, isObjectDeleteComplete } from "./storage-utils.ts";
import {
  buildDeterministicCreatePlan,
  rankWatchEvidence,
  sanitizeCreateHtml,
  validateEditPlan,
} from "./validators.ts";

interface Env {
  DATABASE_URL: string;
  OWNER_PASSWORD: string;
  SESSION_SECRET: string;
  GITHUB_DISPATCH_TOKEN?: string;
  JOB_CALLBACK_SECRET?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_ENDPOINT_URL_S3?: string;
  AWS_REGION?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_WORKERS_AI_TOKEN?: string;
  GEMINI_API_KEY?: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

const COOKIE = "rf_session";
const UUID_RE = /^[0-9a-f-]{36}$/i;
let corsConfiguredForOrigin: string | null = null;
const REQUIRED_SCHEMA_VERSION = 9;
type SchemaStatus = { ok: boolean; currentVersion: number; requiredVersion: number; missingMigrations: string[]; missingObjects: string[] };
let schemaStatusCache: { expiresAt: number; status: SchemaStatus } | null = null;

async function databaseSchemaStatus(env: Env): Promise<SchemaStatus> {
  if (schemaStatusCache && schemaStatusCache.expiresAt > Date.now()) return schemaStatusCache.status;
  const requiredMigrations = [
    "0006_security_usage_and_consent",
    "0007_watch_intelligence",
    "0008_edit_projects_and_plans",
    "0009_create_motion_graphics",
  ];
  try {
    const rows = await neon(env.DATABASE_URL)`
      select
        coalesce(max(substring(version from '^[0-9]{4}')::int), 0) as schema_version,
        coalesce(array_agg(version), array[]::text[]) as versions,
        to_regclass('public.usage_records') is not null as usage_records,
        to_regclass('public.login_attempts') is not null as login_attempts,
        to_regclass('public.video_metadata') is not null as video_metadata,
        to_regclass('public.watch_analyses') is not null as watch_analyses,
        to_regclass('public.edit_plans') is not null as edit_plans,
        to_regclass('public.edit_versions') is not null as edit_versions,
        to_regclass('public.create_versions') is not null as create_versions,
        exists(select 1 from information_schema.columns where table_schema='public' and table_name='assets' and column_name='retention_expires_at') as retention_expires_at
      from schema_migrations
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    const versions = Array.isArray(row?.versions) ? row.versions.map(String) : [];
    const missingMigrations = requiredMigrations.filter((version) => !versions.includes(version));
    const requiredObjects = ["usage_records", "login_attempts", "video_metadata", "watch_analyses", "edit_plans", "edit_versions", "create_versions", "retention_expires_at"];
    const missingObjects = requiredObjects.filter((name) => row?.[name] !== true);
    const currentVersion = Number(row?.schema_version || 0);
    const status = { ok: currentVersion >= REQUIRED_SCHEMA_VERSION && missingMigrations.length === 0 && missingObjects.length === 0, currentVersion, requiredVersion: REQUIRED_SCHEMA_VERSION, missingMigrations, missingObjects };
    schemaStatusCache = { expiresAt: Date.now() + 30_000, status };
    return status;
  } catch (error) {
    logError("database_schema_check_failed", error);
    const status = { ok: false, currentVersion: 0, requiredVersion: REQUIRED_SCHEMA_VERSION, missingMigrations: requiredMigrations, missingObjects: ["schema_migrations or required schema objects"] };
    schemaStatusCache = { expiresAt: Date.now() + 10_000, status };
    return status;
  }
}

function logError(event: string, error: unknown, context: Record<string, string | number | boolean | null> = {}) {
  const value =
    error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack }
      : { name: "UnknownError", message: String(error) };
  console.error(JSON.stringify({ level: "error", service: "reelforge", event, timestamp: new Date().toISOString(), ...context, error: value }));
}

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

function isSameOrigin(request: Request, url: URL): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite.toLowerCase() === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return false;
  return true;
}

async function healthResponse(method: string, env: Env) {
  const schema = env.DATABASE_URL
    ? await databaseSchemaStatus(env)
    : { ok: false, currentVersion: 0, requiredVersion: REQUIRED_SCHEMA_VERSION, missingMigrations: [], missingObjects: ["DATABASE_URL"] };
  const status = schema.ok ? 200 : 503;
  const payload = {
    ok: schema.ok,
    service: "reelforge",
    database: env.DATABASE_URL ? (schema.currentVersion > 0 ? "connected" : "unavailable") : "unconfigured",
    schema: { status: schema.ok ? "ready" : "outdated", currentVersion: schema.currentVersion, requiredVersion: schema.requiredVersion, missingMigrations: schema.missingMigrations, missingObjects: schema.missingObjects },
  };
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
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
async function sign(secret: string, value: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}
async function hashIp(request: Request, secret: string): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  return b64url(await sign(secret, ip));
}
async function sessionToken(secret: string) {
  const p = b64url(new TextEncoder().encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + CONFIG.app.sessionSeconds, v: 1 })));
  return p + "." + b64url(await sign(secret, p));
}
async function valid(request: Request, secret: string) {
  const raw = request.headers.get("cookie") || "";
  const part = raw
    .split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith(COOKIE + "="));
  if (!part || !secret) return false;
  const [p, s, ...rest] = decodeURIComponent(part.slice(COOKIE.length + 1)).split(".");
  if (!p || !s || rest.length) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("HMAC", key, unb64(s), new TextEncoder().encode(p)))) return false;
  try {
    return JSON.parse(new TextDecoder().decode(unb64(p))).exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}
function setCookie(value: string, age: number) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
}
async function verifyInternal(request: Request, raw: string, secret: string) {
  if (!secret) return false;
  const timestamp = request.headers.get("x-rf-timestamp") || "";
  const signature = request.headers.get("x-rf-signature") || "";
  const eventId = request.headers.get("x-rf-event-id") || "";
  if (
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > CONFIG.jobs.callbackWindowSeconds ||
    !UUID_RE.test(eventId)
  ) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("HMAC", key, unb64(signature), new TextEncoder().encode(timestamp + "." + eventId + "." + raw));
  } catch {
    return false;
  }
}

async function dispatchJob(jobId: string, token: string, workflowFile: string) {
  return fetch(`https://api.github.com/repos/${CONFIG.app.githubRepository}/actions/workflows/${workflowFile}/dispatches`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "ReelForge",
    },
    body: JSON.stringify({ ref: CONFIG.app.githubRef, inputs: { job_id: jobId } }),
  });
}

async function recordDispatchFailure(env: Env, jobId: string, status: number) {
  const sql = neon(env.DATABASE_URL);
  await sql`update jobs set status='failed',error_code='dispatch_failed',stage='dispatch_failed',completed_at=now(),updated_at=now() where id=${jobId}::uuid and status='queued'`;
  await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${jobId}::uuid,'failed','dispatch_failed',jsonb_build_object('reason','github_dispatch_rejected','http_status',${status}::int))`;
}

async function sendJob(jobId: string, env: Env, product = "CREATE", jobType = "foundation_test") {
  if (!env.GITHUB_DISPATCH_TOKEN) return false;
  const sql = neon(env.DATABASE_URL);
  const reserved = await sql`update jobs set dispatch_attempts=dispatch_attempts+1,updated_at=now() where id=${jobId}::uuid and status='queued' and dispatch_attempts < ${CONFIG.jobs.maxDispatchAttempts} returning id,product,job_type`;
  if (!reserved.length) {
    await sql`update jobs set status='failed',error_code='dispatch_attempts_exhausted',stage='dispatch_attempts_exhausted',completed_at=now(),updated_at=now() where id=${jobId}::uuid and status='queued' and dispatch_attempts >= ${CONFIG.jobs.maxDispatchAttempts}`;
    return false;
  }
  const workflowFile = workflowForJob(String(reserved[0].product || product), String(reserved[0].job_type || jobType));
  try {
    const response = await dispatchJob(jobId, env.GITHUB_DISPATCH_TOKEN, workflowFile);
    if (response.ok) return true;
    const detail = (await response.text().catch(() => "")).slice(0, 1200);
    logError("github_dispatch_rejected", new Error("GitHub Actions workflow dispatch was rejected"), {
      job_id: jobId,
      workflow: workflowFile,
      http_status: response.status,
      response_body: detail,
    });
    await recordDispatchFailure(env, jobId, response.status);
    return false;
  } catch (error) {
    logError("github_dispatch_exception", error, { job_id: jobId, workflow: workflowFile });
    await recordDispatchFailure(env, jobId, 503);
    return false;
  }
}

async function recoverJobs(env: Env) {
  if (!env.GITHUB_DISPATCH_TOKEN) return;
  const sql = neon(env.DATABASE_URL);
  const stale = await sql`update jobs set status=case when cancel_requested_at is not null then 'cancelled' when attempt < ${CONFIG.jobs.maxAttempts} then 'queued' else 'failed' end,
    error_code=case when cancel_requested_at is not null then null when attempt < ${CONFIG.jobs.maxAttempts} then null else 'attempts_exhausted' end,
    stage=case when cancel_requested_at is not null then 'cancelled_after_lease_expiry' when attempt < ${CONFIG.jobs.maxAttempts} then 'requeued_after_lease_expiry' else 'timed_out' end,
    completed_at=case when cancel_requested_at is not null or attempt >= ${CONFIG.jobs.maxAttempts} then now() else null end,
    heartbeat_at=null,updated_at=now()
    where status='running' and (heartbeat_at is null or heartbeat_at < now()-interval '3 minutes')
    returning id,product,job_type,status,attempt,last_checkpoint`;
  for (const job of stale) {
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,${job.status === "queued" ? "recovered" : job.status === "cancelled" ? "cancelled" : "timed_out"},${job.status === "queued" ? "requeued_after_lease_expiry" : job.status === "cancelled" ? "cancelled_after_lease_expiry" : "timed_out"},jsonb_build_object('attempt',${job.attempt},'checkpoint',${job.last_checkpoint}))`;
    if (job.status === "queued") await sendJob(String(job.id), env, String(job.product), String(job.job_type));
  }
  const retryable = await sql`update jobs set status='queued',error_code=null,completed_at=null,heartbeat_at=null,stage='automatic_retry_queued',updated_at=now()
    where status='failed' and error_code in ('simulated_failure','runner_timeout','lease_expired') and attempt < max_attempts and updated_at < now()-interval '15 seconds'
    returning id,product,job_type,attempt`;
  for (const job of retryable) {
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,'automatic_retry','automatic_retry_queued',jsonb_build_object('attempt',${job.attempt}))`;
    await sendJob(String(job.id), env, String(job.product), String(job.job_type));
  }
  const stranded = await sql`select id,product,job_type from jobs where status='queued' and updated_at < now()-interval '3 minutes' order by created_at limit 10`;
  for (const job of stranded) await sendJob(String(job.id), env, String(job.product), String(job.job_type));
}

function storageClient(env: Env) {
  if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !env.AWS_ENDPOINT_URL_S3) {
    throw new Error("Private media storage is not configured.");
  }
  return new S3Client({
    region: env.AWS_REGION || "eu-central-1",
    endpoint: env.AWS_ENDPOINT_URL_S3,
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY },
  });
}

async function storedObjectSize(s3: S3Client, bucket: string, key: string): Promise<number | null> {
  // Neon Object Storage can return a non-standard XML error for HEAD on a missing
  // multipart object. ListObjectsV2 provides a compatible existence/size check
  // without relying on HeadObject's error deserializer.
  const result = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }));
  const object = (result.Contents || []).find((item) => item.Key === key);
  if (!object || object.Size === undefined) return null;
  const size = Number(object.Size);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

function safeFilename(value: string) {
  const name = value.split(/[\\/]/).pop() || "upload";
  return name.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 180) || "upload";
}

async function abortMultipartIfPresent(s3: S3Client, bucket: string, key: string, uploadId: string) {
  try {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
  } catch (error) {
    if (isMissingMultipartUploadError(error)) return;
    throw error;
  }
}

async function deleteStoredObject(s3: S3Client, bucket: string, key: string) {
  const signedUrl = await getSignedUrl(s3, new DeleteObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 60 });
  const response = await fetch(signedUrl, { method: "DELETE" });
  // DELETE is idempotent: a missing object is already in the desired state.
  if (!isObjectDeleteComplete(response.status)) {
    throw new Error("Object deletion failed with HTTP " + response.status);
  }
}

async function ensureCorsOnce(s3: S3Client, origin: string) {
  if (corsConfiguredForOrigin === origin) return;
  await s3.send(
    new PutBucketCorsCommand({
      Bucket: CONFIG.storage.bucketName,
      CORSConfiguration: {
        CORSRules: [{ AllowedOrigins: [origin], AllowedMethods: ["PUT", "GET", "HEAD"], AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 }],
      },
    })
  );
  corsConfiguredForOrigin = origin;
}

async function cleanupAbandonedUploads(env: Env) {
  const sql = neon(env.DATABASE_URL);
  const rows = await sql`select id,object_key,bucket_name,upload_id from assets where (upload_status in ('pending','uploading') and created_at < now()-interval '24 hours') or (retention_expires_at is not null and retention_expires_at < now() and deleted_at is null) order by created_at limit 25`;
  if (!rows.length) return 0;
  const s3 = storageClient(env);
  let cleaned = 0;
  for (const asset of rows) {
    try {
      if (asset.upload_id) {
        await abortMultipartIfPresent(s3, String(asset.bucket_name || CONFIG.storage.bucketName), String(asset.object_key), String(asset.upload_id));
      }
      await deleteStoredObject(s3, String(asset.bucket_name || CONFIG.storage.bucketName), String(asset.object_key));
      await sql`update assets set upload_status='failed',deleted_at=now(),upload_id=null where id=${asset.id}::uuid and deleted_at is null`;
      cleaned += 1;
    } catch (error) {
      logError("asset_cleanup_failed", error, { asset_id: String(asset.id) });
    }
  }
  return cleaned;
}

function periodDayKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

async function route(request: Request, env: Env) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if ((pathname === "/api/health" || pathname === "/health") && (request.method === "GET" || request.method === "HEAD")) {
    return healthResponse(request.method, env);
  }

  if (pathname.startsWith("/api/")) {
    const schema = await databaseSchemaStatus(env);
    if (!schema.ok) {
      return json({
        error: "ReelForge is temporarily unavailable because the database schema is not up to date.",
        code: "SCHEMA_VERSION_MISMATCH",
        required_schema_version: schema.requiredVersion,
        current_schema_version: schema.currentVersion,
        missing_migrations: schema.missingMigrations,
        missing_objects: schema.missingObjects,
      }, 503, { "retry-after": "30" });
    }
  }

  if (pathname === "/api/login" && request.method === "POST") {
    if (!isSameOrigin(request, url)) return json({ error: "Invalid request origin." }, 403);
    if (!env.DATABASE_URL || !env.OWNER_PASSWORD || !env.SESSION_SECRET) {
      return json({ error: "Service configuration incomplete: authentication is unavailable." }, 503);
    }
    const sql = neon(env.DATABASE_URL);
    const ipHash = await hashIp(request, env.SESSION_SECRET);
    const existing = await sql`select failed_count,window_started_at,locked_until from login_attempts where ip_hash=${ipHash} limit 1`;
    if (existing.length && existing[0].locked_until && new Date(String(existing[0].locked_until)).getTime() > Date.now()) {
      const retryAfter = Math.max(1, Math.ceil((new Date(String(existing[0].locked_until)).getTime() - Date.now()) / 1000));
      return json({ error: "Too many failed attempts. Please wait before trying again." }, 429, { "retry-after": String(retryAfter) });
    }
    let body: { password?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "Invalid request." }, 400);
    }
    const enc = new TextEncoder();
    const supplied = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(body.password || "")));
    const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(env.OWNER_PASSWORD)));
    let mismatch = 0;
    for (let i = 0; i < supplied.length; i++) mismatch |= supplied[i] ^ expected[i];
    if (mismatch !== 0) {
      await sql`insert into login_attempts(ip_hash,failed_count,window_started_at,locked_until,updated_at)
        values(${ipHash},1,now(),null,now())
        on conflict(ip_hash) do update set
          failed_count=case when login_attempts.window_started_at < now()-interval '15 minutes' then 1 else login_attempts.failed_count+1 end,
          window_started_at=case when login_attempts.window_started_at < now()-interval '15 minutes' then now() else login_attempts.window_started_at end,
          locked_until=case when (case when login_attempts.window_started_at < now()-interval '15 minutes' then 1 else login_attempts.failed_count+1 end) >= ${CONFIG.app.loginRateLimit.maxAttempts} then now()+interval '15 minutes' else null end,
          updated_at=now()`;
      return json({ error: "Incorrect password." }, 401);
    }
    await sql`delete from login_attempts where ip_hash=${ipHash}`;
    return json({ authenticated: true }, 200, { "set-cookie": setCookie(await sessionToken(env.SESSION_SECRET), CONFIG.app.sessionSeconds) });
  }

  if (pathname === "/api/logout" && request.method === "POST") {
    if (!isSameOrigin(request, url)) return json({ error: "Invalid request origin." }, 403);
    return json({ authenticated: false }, 200, { "set-cookie": setCookie("", 0) });
  }

  if (pathname === "/api/session" && request.method === "GET") {
    return json({ authenticated: await valid(request, env.SESSION_SECRET || ""), setupRequired: false });
  }

  // Internal HMAC-signed runner callbacks
  const internal = pathname.startsWith("/api/internal/");
  if (internal && request.method === "POST") {
    const raw = await request.text();
    if (!(await verifyInternal(request, raw, env.JOB_CALLBACK_SECRET || ""))) {
      return json({ error: "Invalid or expired callback signature." }, 401);
    }
    const eventId = request.headers.get("x-rf-event-id")!;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return json({ error: "Invalid request." }, 400);
    }
    if (pathname === "/api/internal/cleanup") {
      const cleaned = await cleanupAbandonedUploads(env);
      return json({ accepted: true, cleaned });
    }
    const jobId = String(body.job_id || "");
    if (!UUID_RE.test(jobId)) return json({ error: "Invalid job ID." }, 400);
    const sql = neon(env.DATABASE_URL);

    if (pathname === "/api/internal/jobs/claim") {
      const rows = await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        select id,'claimed','claim_received','{}'::jsonb,${eventId} from jobs where id=${jobId}::uuid and status='queued'
        on conflict(callback_id) where callback_id is not null do nothing returning job_id
      ), claimed as (
        update jobs set status='running',attempt=attempt+1,stage='claimed',claimed_at=now(),heartbeat_at=now(),updated_at=now()
        where id=${jobId}::uuid and status='queued' and attempt < ${CONFIG.jobs.maxAttempts} and exists(select 1 from accepted)
        returning id,product,job_type,mode,payload,attempt,last_checkpoint,cancel_requested_at,gemini_consent_accepted
      ) select * from claimed`;
      if (!rows.length) return json({ error: "Job is not queued, was already claimed, or this callback was already used." }, 409);
      return json({ job: rows[0] });
    }

    if (pathname === "/api/internal/jobs/context") {
      const rows = await sql`select id,project_id,product,job_type,mode,payload,gemini_consent_accepted from jobs where id=${jobId}::uuid and status='running' limit 1`;
      if (!rows.length) return json({ error: "Job is not running." }, 409);
      const job = rows[0];
      const payload = (job.payload || {}) as Record<string, unknown>;
      const s3 = storageClient(env);
      const inputs: Record<string, unknown> = {};
      const outputs: Record<string, string> = {};
      if (typeof payload.source_asset_id === "string" && UUID_RE.test(payload.source_asset_id)) {
        const assetRows = await sql`select bucket_name,object_key from assets where id=${payload.source_asset_id}::uuid and upload_status='ready' and deleted_at is null limit 1`;
        if (assetRows.length) {
          inputs.source_url = await getSignedUrl(
            s3,
            new GetObjectCommand({ Bucket: String(assetRows[0].bucket_name), Key: String(assetRows[0].object_key) }),
            { expiresIn: CONFIG.storage.signedWorkerUrlExpirySeconds }
          );
        }
        if (job.product === "EDIT") {
          const activeT = await sql`select t.id from transcripts t join watch_analyses w on w.id=t.analysis_id where w.asset_id=${payload.source_asset_id}::uuid and t.is_active=true order by t.version desc limit 1`;
          if (activeT.length) {
            const segs = await sql`select start_ms,end_ms,text from transcript_segments where transcript_id=${String(activeT[0].id)}::uuid order by segment_index asc`;
            inputs.transcript_segments = segs;
          }
        }
      }
      if (job.product === "EDIT" || job.product === "CREATE") {
        const outKey = `projects/${String(job.project_id)}/exports/${jobId}.mp4`;
        outputs.export_object_key = outKey;
        outputs.export_put_url = await getSignedUrl(
          s3,
          new PutObjectCommand({ Bucket: CONFIG.storage.bucketName, Key: outKey, ContentType: "video/mp4" }),
          { expiresIn: CONFIG.storage.signedWorkerUrlExpirySeconds }
        );
      }
      return json({ job_id: jobId, product: job.product, mode: job.mode, gemini_consent_accepted: Boolean(job.gemini_consent_accepted), payload, inputs, outputs });
    }

    if (pathname === "/api/internal/jobs/results") {
      const dup = await sql`select id from job_events where callback_id=${eventId} limit 1`;
      if (dup.length) return json({ accepted: true, duplicate: true });
      const runningRows = await sql`select id,project_id,product,payload from jobs where id=${jobId}::uuid and status='running' limit 1`;
      if (!runningRows.length) return json({ error: "Job is not running." }, 409);
      const job = runningRows[0];
      const jobPayload = (job.payload || {}) as Record<string, unknown>;
      await sql`insert into job_events(job_id,event_type,stage,safe_details,callback_id) values(${jobId}::uuid,'results_recorded','results_saved','{}'::jsonb,${eventId})`;
      if (body.usage && typeof body.usage === "object") {
        const u = body.usage as Record<string, unknown>;
        await sql`insert into usage_records(owner_id,job_id,provider,metric,quantity,unit,period_key)
          values(${CONFIG.app.ownerId}::uuid,${jobId}::uuid,${String(u.provider || "cloudflare_workers_ai")},${String(u.metric || "neurons")},${Number(u.quantity || 0)},${String(u.unit || "neurons")},${periodDayKey()})`;
      }
      if (body.product === "WATCH" && body.metadata && typeof body.metadata === "object") {
        const m = body.metadata as Record<string, unknown>;
        const assetId = String(jobPayload.source_asset_id || "");
        if (UUID_RE.test(assetId)) {
          await sql`insert into video_metadata(asset_id,duration_seconds,byte_size,container_format,video_codec,audio_codec,width,height,rotation,fps,has_audio,sha256,raw_ffprobe)
            values(${assetId}::uuid,${Number(m.duration_seconds || 0)},${Number(m.byte_size || 0)},${String(m.container_format || "mp4")},${m.video_codec ? String(m.video_codec) : null},${m.audio_codec ? String(m.audio_codec) : null},${Number(m.width || 0)},${Number(m.height || 0)},${Number(m.rotation || 0)},${Number(m.fps || 0)},${Boolean(m.has_audio)},${m.sha256 ? String(m.sha256) : null},${JSON.stringify(m.raw_ffprobe || {})}::jsonb)
            on conflict(asset_id) do update set duration_seconds=excluded.duration_seconds,width=excluded.width,height=excluded.height,fps=excluded.fps,has_audio=excluded.has_audio,video_codec=excluded.video_codec,audio_codec=excluded.audio_codec,raw_ffprobe=excluded.raw_ffprobe`;
          const analyses = await sql`select id from watch_analyses where latest_job_id=${jobId}::uuid limit 1`;
          if (analyses.length) {
            const analysisId = String(analyses[0].id);
            const importantMoments = Array.isArray(body.important_moments) ? body.important_moments : [];
            const unifiedTimeline = Array.isArray(body.unified_timeline) ? body.unified_timeline : [];
            const uncertaintyNotes = Array.isArray(body.uncertainty_notes) ? body.uncertainty_notes : [];
            await sql`update watch_analyses set status='ready',summary=${String(body.summary || "")},important_moments=${JSON.stringify(importantMoments)}::jsonb,unified_timeline=${JSON.stringify(unifiedTimeline)}::jsonb,uncertainty_notes=${JSON.stringify(uncertaintyNotes)}::jsonb,updated_at=now() where id=${analysisId}::uuid`;

            const scenes = Array.isArray(body.scenes) ? body.scenes : [];
            if (scenes.length) {
              await sql`delete from video_scenes where analysis_id=${analysisId}::uuid`;
              for (let i = 0; i < scenes.length; i++) {
                const sc = scenes[i] as Record<string, unknown>;
                await sql`insert into video_scenes(analysis_id,scene_index,start_ms,end_ms) values(${analysisId}::uuid,${Number(sc.scene_index ?? i)},${Math.max(0, Number(sc.start_ms || 0))},${Math.max(1, Number(sc.end_ms || 1))})`;
              }
            }

            const observations = Array.isArray(body.visual_observations) ? body.visual_observations : [];
            if (observations.length) {
              await sql`delete from visual_observations where analysis_id=${analysisId}::uuid`;
              for (const obs of observations) {
                const o = obs as Record<string, unknown>;
                await sql`insert into visual_observations(analysis_id,timestamp_ms,selection_reason,observation,confidence,uncertainty_flag)
                  values(${analysisId}::uuid,${Math.max(0, Number(o.timestamp_ms || 0))},${String(o.selection_reason || "scene_change").slice(0, 64)},${o.observation !== undefined && o.observation !== null ? String(o.observation).slice(0, 1000) : null},${typeof o.confidence === "number" && Number.isFinite(o.confidence) ? o.confidence : null},${Boolean(o.uncertainty_flag)})`;
              }
            }

            const segs = Array.isArray(body.transcript_segments) ? body.transcript_segments : [];
            if (segs.length) {
              await sql`update transcripts set is_active=false where analysis_id=${analysisId}::uuid`;
              const tRows = await sql`insert into transcripts(analysis_id,version,language,provider,is_active,source_kind) values(${analysisId}::uuid,(select coalesce(max(version),0)+1 from transcripts where analysis_id=${analysisId}::uuid),'en',${CONFIG.ai.transcriptionModel},true,'asr') returning id`;
              const tid = String(tRows[0].id);
              for (let i = 0; i < segs.length; i++) {
                const s = segs[i] as Record<string, unknown>;
                await sql`insert into transcript_segments(transcript_id,segment_index,start_ms,end_ms,text,confidence,uncertainty_flag) values(${tid}::uuid,${i},${Math.max(0, Number(s.start_ms || 0))},${Math.max(1, Number(s.end_ms || 1))},${String(s.text || "")},${typeof s.confidence === "number" && Number.isFinite(s.confidence) ? s.confidence : null},${Boolean(s.uncertainty_flag)})`;
              }
            }
          }
        }
      } else if (body.product === "EDIT" && body.edit_action === "render" && typeof body.export_object_key === "string" && job.project_id) {
        const outKey = String(body.export_object_key);
        const outBytes = Math.max(0, Number(body.output_byte_size || 0));
        const outDuration = Number(body.duration_seconds || 0);
        const outAssetId = crypto.randomUUID();
        await sql`insert into assets(id,project_id,kind,object_key,bucket_name,original_filename,mime_type,byte_size,upload_status,uploaded_at)
          values(${outAssetId}::uuid,${String(job.project_id)}::uuid,'export',${outKey},${CONFIG.storage.bucketName},${`edit-${jobId.slice(0, 8)}.mp4`},'video/mp4',${outBytes},'ready',now())`;
        await sql`update edit_versions set status='ready',output_asset_id=${outAssetId}::uuid,duration_seconds=${outDuration} where render_job_id=${jobId}::uuid`;
      } else if (body.product === "CREATE" && typeof body.export_object_key === "string" && job.project_id) {
        const outKey = String(body.export_object_key);
        const outBytes = Math.max(0, Number(body.output_byte_size || 0));
        const outAssetId = crypto.randomUUID();
        await sql`insert into assets(id,project_id,kind,object_key,bucket_name,original_filename,mime_type,byte_size,upload_status,uploaded_at)
          values(${outAssetId}::uuid,${String(job.project_id)}::uuid,'export',${outKey},${CONFIG.storage.bucketName},${`create-${jobId.slice(0, 8)}.mp4`},'video/mp4',${outBytes},'ready',now())`;
        await sql`update create_versions set status='ready',output_asset_id=${outAssetId}::uuid,updated_at=now() where render_job_id=${jobId}::uuid`;
      }
      return json({ accepted: true });
    }

    if (pathname === "/api/internal/jobs/heartbeat") {
      if (typeof body.stage !== "string" || body.stage.length > 80 || !Number.isInteger(body.progress) || Number(body.progress) < 0 || Number(body.progress) > 99) {
        return json({ error: "Invalid heartbeat." }, 400);
      }
      const checkpoint = body.checkpoint && typeof body.checkpoint === "object" ? JSON.stringify(body.checkpoint) : null;
      const rows = await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        values(${jobId}::uuid,'heartbeat',${body.stage},jsonb_build_object('progress',${Number(body.progress)}::int),${eventId})
        on conflict(callback_id) where callback_id is not null do nothing returning id
      ), changed as (
        update jobs set stage=${body.stage},progress=greatest(progress,${Number(body.progress)}::int),
          heartbeat_at=now(),updated_at=now(),last_checkpoint=case when ${checkpoint}::text is null then last_checkpoint else ${checkpoint}::jsonb end
        where id=${jobId}::uuid and status='running' and exists(select 1 from accepted)
        returning cancel_requested_at
      ) select cancel_requested_at from changed`;
      if (!rows.length) {
        const dup = await sql`select id from job_events where callback_id=${eventId} limit 1`;
        if (dup.length) return json({ accepted: true, duplicate: true, cancel_requested: false });
        return json({ error: "Job is not running or callback was already consumed." }, 409);
      }
      return json({ accepted: true, cancel_requested: Boolean(rows[0].cancel_requested_at) });
    }

    if (pathname === "/api/internal/jobs/finish") {
      const finalStatus = body.status;
      if (finalStatus !== "succeeded" && finalStatus !== "failed" && finalStatus !== "cancelled") {
        return json({ error: "Invalid final status." }, 400);
      }
      const stage = typeof body.stage === "string" ? body.stage.slice(0, 80) : String(finalStatus);
      const errorCode = finalStatus === "failed" ? (typeof body.error_code === "string" ? body.error_code.slice(0, 80) : "processing_failed") : null;
      const rows = await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        values(${jobId}::uuid,${finalStatus},${stage},jsonb_build_object('error_code',${errorCode}::text),${eventId})
        on conflict(callback_id) where callback_id is not null do nothing returning id
      ), changed as (
        update jobs set status=${finalStatus},stage=${stage},progress=case when ${finalStatus}='succeeded' then 100 else progress end,
          error_code=${errorCode},completed_at=now(),heartbeat_at=now(),updated_at=now()
        where id=${jobId}::uuid and status='running' and exists(select 1 from accepted)
        returning id,product
      ) select id,product from changed`;
      if (!rows.length) {
        const dup = await sql`select id from job_events where callback_id=${eventId} limit 1`;
        if (dup.length) return json({ accepted: true, duplicate: true });
        return json({ error: "Job is not running or callback was already consumed." }, 409);
      }
      if (finalStatus !== "succeeded") {
        const p = String(rows[0].product || "");
        if (p === "WATCH") await sql`update watch_analyses set status=${finalStatus},updated_at=now() where latest_job_id=${jobId}::uuid`;
        if (p === "EDIT") await sql`update edit_versions set status=${finalStatus} where render_job_id=${jobId}::uuid`;
        if (p === "CREATE") await sql`update create_versions set status=${finalStatus},updated_at=now() where render_job_id=${jobId}::uuid`;
      }
      return json({ accepted: true });
    }
    return json({ error: "Unknown internal endpoint." }, 404);
  }

  // Authenticated owner API
  if (pathname.startsWith("/api/")) {
    if (!env.DATABASE_URL || !env.SESSION_SECRET) {
      return json({ error: "Service configuration incomplete." }, 503);
    }
    if (!(await valid(request, env.SESSION_SECRET))) return json({ error: "Authentication required." }, 401);
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method) && !isSameOrigin(request, url)) {
      return json({ error: "Invalid request origin." }, 403);
    }

    const sql = neon(env.DATABASE_URL);

    if (pathname === "/api/usage" && request.method === "GET") {
      const storageRows = await sql`select coalesce(sum(byte_size),0)::bigint as used_bytes from assets where deleted_at is null and upload_status='ready'`;
      const neuronsRows = await sql`select coalesce(sum(quantity),0)::numeric as used_neurons from usage_records where provider='cloudflare_workers_ai' and metric='neurons' and period_key=${periodDayKey()}`;
      const storageUsed = Number(storageRows[0]?.used_bytes || 0);
      const neuronsUsed = Number(neuronsRows[0]?.used_neurons || 0);
      return json({
        storage: {
          used_bytes: storageUsed,
          limit_bytes: CONFIG.quotas.neonFreeStorageBytes,
          ratio: storageUsed / CONFIG.quotas.neonFreeStorageBytes,
          warning: storageUsed / CONFIG.quotas.neonFreeStorageBytes >= CONFIG.quotas.warningThresholdRatio,
        },
        workers_ai: {
          period_key: periodDayKey(),
          used_neurons: neuronsUsed,
          limit_neurons: CONFIG.quotas.workersAiDailyNeurons,
          ratio: neuronsUsed / CONFIG.quotas.workersAiDailyNeurons,
          warning: neuronsUsed / CONFIG.quotas.workersAiDailyNeurons >= CONFIG.quotas.warningThresholdRatio,
        },
        transfer: {
          limit_bytes_monthly: CONFIG.quotas.neonFreeTransferBytesMonthly,
          warning: false,
        },
      });
    }

    if (pathname === "/api/projects" && request.method === "POST") {
      let body: { product?: string; title?: string };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return json({ error: "Invalid request." }, 400);
      }
      const product = body.product;
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
      if (!["WATCH", "EDIT", "CREATE"].includes(String(product)) || !title) {
        return json({ error: "A product and project title are required." }, 400);
      }
      await sql`insert into app_owner(id) values(${CONFIG.app.ownerId}::uuid) on conflict(id) do nothing`;
      const rows = await sql`insert into projects(owner_id,product,title) values(${CONFIG.app.ownerId}::uuid,${product},${title}) returning id,product,title,status,created_at`;
      return json({ project: rows[0] }, 201);
    }

    if (pathname === "/api/assets/upload-url" && request.method === "POST") {
      let body: { project_id?: string; filename?: string; content_type?: string; byte_size?: number };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return json({ error: "Invalid request." }, 400);
      }
      const projectId = String(body.project_id || "");
      const filename = safeFilename(String(body.filename || ""));
      const contentType = String(body.content_type || "").toLowerCase();
      const size = Number(body.byte_size);
      if (!UUID_RE.test(projectId) || !filename || !Number.isSafeInteger(size) || size < 1 || size > CONFIG.storage.maxUploadBytes) {
        return json({ error: "Invalid upload details or file exceeds the 500 MB limit." }, 400);
      }
      if (!(contentType.startsWith("video/") || contentType.startsWith("audio/") || contentType.startsWith("image/"))) {
        return json({ error: "Only video, audio, and image files are supported." }, 415);
      }
      await sql`insert into app_owner(id) values(${CONFIG.app.ownerId}::uuid) on conflict(id) do nothing`;
      const project = await sql`select id from projects where id=${projectId}::uuid and owner_id=${CONFIG.app.ownerId}::uuid and status='active' limit 1`;
      if (!project.length) return json({ error: "Project not found." }, 404);
      const assetId = crypto.randomUUID();
      const ext = (filename.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "bin";
      const objectKey = `projects/${projectId}/originals/${assetId}.${ext}`;
      await sql`insert into assets(id,project_id,kind,object_key,bucket_name,original_filename,mime_type,byte_size,upload_status) values(${assetId}::uuid,${projectId}::uuid,'original',${objectKey},${CONFIG.storage.bucketName},${filename},${contentType},${size},'uploading')`;
      try {
        const s3 = storageClient(env);
        await ensureCorsOnce(s3, url.origin);
        const started = await s3.send(new CreateMultipartUploadCommand({ Bucket: CONFIG.storage.bucketName, Key: objectKey, ContentType: contentType }));
        if (!started.UploadId) throw new Error("Storage did not return a multipart upload ID.");
        await sql`update assets set upload_id=${started.UploadId} where id=${assetId}::uuid`;
        return json(
          {
            asset: { id: assetId, project_id: projectId, filename, content_type: contentType, byte_size: size, status: "uploading" },
            upload: { upload_id: started.UploadId, chunk_size: CONFIG.storage.chunkSizeBytes },
          },
          201
        );
      } catch (error) {
        await sql`update assets set upload_status='failed' where id=${assetId}::uuid`;
        logError("storage_multipart_start_failed", error, { asset_id: assetId, stage: "create_multipart" });
        throw error;
      }
    }

    const partUrl = pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/part-url$/i);
    if (partUrl && request.method === "POST") {
      let body: { part_number?: number; upload_id?: string };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return json({ error: "Invalid request." }, 400);
      }
      const n = Number(body.part_number);
      if (!Number.isInteger(n) || n < 1 || n > 10000) return json({ error: "Invalid part number." }, 400);
      const rows = await sql`select a.object_key,a.bucket_name,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${partUrl[1]}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='uploading' and a.deleted_at is null limit 1`;
      if (!rows.length || !rows[0].upload_id || rows[0].upload_id !== body.upload_id) {
        return json({ error: "Upload session not found or expired." }, 404);
      }
      const signed = await getSignedUrl(
        storageClient(env),
        new UploadPartCommand({ Bucket: String(rows[0].bucket_name), Key: String(rows[0].object_key), UploadId: String(rows[0].upload_id), PartNumber: n }),
        { expiresIn: CONFIG.storage.signedUploadPartExpirySeconds }
      );
      return json({ url: signed });
    }

    const listParts = pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/parts$/i);
    if (listParts && request.method === "GET") {
      const uploadId = url.searchParams.get("upload_id") || "";
      if (!uploadId) return json({ error: "Upload session is required." }, 400);
      const rows = await sql`select a.object_key,a.bucket_name,a.upload_id,a.upload_status,a.byte_size from assets a join projects p on p.id=a.project_id where a.id=${listParts[1]}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null limit 1`;
      if (!rows.length) return json({ error: "Upload session not found or expired." }, 404);
      if (rows[0].upload_status === "ready") return json({ completed: true, parts: [] });
      if (rows[0].upload_status !== "uploading" || !rows[0].upload_id || rows[0].upload_id !== uploadId) {
        return json({ error: "Upload session not found or expired." }, 404);
      }
      const s3 = storageClient(env);
      const storedSize = await storedObjectSize(s3, String(rows[0].bucket_name), String(rows[0].object_key));
      if (storedSize !== null) {
        if (storedSize !== Number(rows[0].byte_size)) return json({ error: "Stored file size does not match the selected file." }, 409);
        await sql`update assets set upload_status='ready',uploaded_at=coalesce(uploaded_at,now()),upload_id=null where id=${listParts[1]}::uuid and upload_status='uploading'`;
        return json({ completed: true, parts: [] });
      }
      const parts: Array<{ part_number: number; etag: string; size: number }> = [];
      let marker: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await s3.send(new ListPartsCommand({ Bucket: String(rows[0].bucket_name), Key: String(rows[0].object_key), UploadId: uploadId, PartNumberMarker: marker }));
        for (const part of result.Parts || []) {
          if (part.PartNumber && part.ETag) parts.push({ part_number: part.PartNumber, etag: part.ETag, size: Number(part.Size || 0) });
        }
        if (!result.IsTruncated) break;
        marker = result.NextPartNumberMarker;
        if (!marker) throw new Error("Storage returned an incomplete multipart part listing.");
      }
      return json({ parts });
    }

    const abortUpload = pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/upload$/i);
    if (abortUpload && request.method === "DELETE") {
      const rows = await sql`select a.id,a.object_key,a.bucket_name,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${abortUpload[1]}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='uploading' and a.deleted_at is null limit 1`;
      if (!rows.length) return json({ error: "Unfinished upload not found." }, 404);
      const asset = rows[0];
      if (asset.upload_id) {
        await abortMultipartIfPresent(storageClient(env), String(asset.bucket_name), String(asset.object_key), String(asset.upload_id));
      }
      await sql`update assets set upload_status='failed',upload_id=null where id=${asset.id}::uuid`;
      return json({ discarded: true });
    }

    const completeAsset = pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/complete$/i);
    if (completeAsset && request.method === "POST") {
      let body: { upload_id?: string; parts?: Array<{ PartNumber: number; ETag: string }> };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return json({ error: "Invalid completion data." }, 400);
      }
      if (!Array.isArray(body.parts) || !body.parts.length || body.parts.length > 10000 || body.parts.some((p) => !Number.isInteger(p.PartNumber) || p.PartNumber < 1 || typeof p.ETag !== "string" || !p.ETag)) {
        return json({ error: "Invalid part list." }, 400);
      }
      const rows = await sql`select a.id,a.object_key,a.bucket_name,a.byte_size,a.upload_status,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${completeAsset[1]}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null limit 1`;
      if (!rows.length) return json({ error: "Asset not found." }, 404);
      const asset = rows[0];
      if (asset.upload_status === "ready") return json({ asset: { id: asset.id, status: "ready", byte_size: asset.byte_size } });
      if (asset.upload_status !== "uploading" || !asset.upload_id || asset.upload_id !== body.upload_id) return json({ error: "Upload session is not active." }, 409);
      const parts = body.parts.sort((a, b) => a.PartNumber - b.PartNumber).map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag }));
      const s3 = storageClient(env);
      let actual = await storedObjectSize(s3, String(asset.bucket_name), String(asset.object_key));
      if (actual === null) {
        try {
          await s3.send(new CompleteMultipartUploadCommand({ Bucket: String(asset.bucket_name), Key: String(asset.object_key), UploadId: String(asset.upload_id), MultipartUpload: { Parts: parts } }));
        } catch (error) {
          actual = await storedObjectSize(s3, String(asset.bucket_name), String(asset.object_key));
          if (actual === null) {
            logError("storage_multipart_complete_failed", error, { asset_id: String(asset.id), part_count: parts.length, stage: "complete_multipart" });
            throw error;
          }
        }
        if (actual === null) actual = await storedObjectSize(s3, String(asset.bucket_name), String(asset.object_key));
      }
      if (actual === null) throw new Error("Storage verification failed: completed object was not found.");
      if (actual !== Number(asset.byte_size)) return json({ error: "Uploaded file size does not match the selected file." }, 409);
      const updated = await sql`update assets set upload_status='ready',uploaded_at=now(),upload_id=null where id=${asset.id}::uuid returning id,project_id,original_filename,mime_type,byte_size,created_at,uploaded_at`;
      return json({ asset: { ...updated[0], status: "ready" } });
    }

    if (pathname === "/api/assets" && request.method === "GET") {
      await sql`insert into app_owner(id) values(${CONFIG.app.ownerId}::uuid) on conflict(id) do nothing`;
      const rows = await sql`select a.id,a.project_id,a.kind,a.original_filename,a.mime_type,a.byte_size,a.upload_status,a.created_at,a.uploaded_at from assets a join projects p on p.id=a.project_id where p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null order by a.created_at desc limit 100`;
      return json({ assets: rows });
    }

    const downloadAsset = pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/download-url$/i);
    if (downloadAsset && request.method === "GET") {
      const disposition = url.searchParams.get("disposition") === "inline" ? "inline" : "attachment";
      const rows = await sql`select a.object_key,a.bucket_name,a.mime_type,a.original_filename from assets a join projects p on p.id=a.project_id where a.id=${downloadAsset[1]}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='ready' and a.deleted_at is null limit 1`;
      if (!rows.length) return json({ error: "Asset not found." }, 404);
      const asset = rows[0];
      const s3 = storageClient(env);
      const urlSigned = await getSignedUrl(
        s3,
        new GetObjectCommand({
          Bucket: String(asset.bucket_name),
          Key: String(asset.object_key),
          ResponseContentType: String(asset.mime_type || "application/octet-stream"),
          ResponseContentDisposition: `${disposition}; filename="${safeFilename(String(asset.original_filename || "download"))}"`,
        }),
        { expiresIn: CONFIG.storage.signedDownloadExpirySeconds }
      );
      return json({ download: { url: urlSigned, expires_in: CONFIG.storage.signedDownloadExpirySeconds, disposition } });
    }

    const deleteAsset = pathname.match(/^\/api\/assets\/([0-9a-f-]{36})$/i);
    if (deleteAsset && request.method === "DELETE") {
      const rows = await sql`select a.id,a.object_key,a.bucket_name from assets a join projects p on p.id=a.project_id where a.id=${deleteAsset[1]}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null limit 1`;
      if (!rows.length) return json({ error: "Asset not found." }, 404);
      const asset = rows[0];
      await deleteStoredObject(storageClient(env), String(asset.bucket_name), String(asset.object_key));
      await sql`update assets set upload_status='deleted',deleted_at=now(),upload_id=null where id=${asset.id}::uuid`;
      return json({ deleted: true });
    }

    // WATCH endpoints
    if (pathname === "/api/watch/analyze" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { asset_id?: string; mode?: string; gemini_consent_accepted?: boolean };
      const assetId = String(body.asset_id || "");
      const mode = ["automatic", "guided", "manual"].includes(String(body.mode)) ? String(body.mode) : "automatic";
      if (!UUID_RE.test(assetId)) return json({ error: "A valid asset_id is required." }, 400);
      const assets = await sql`select a.id,a.project_id,a.original_filename from assets a join projects p on p.id=a.project_id where a.id=${assetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='ready' and a.deleted_at is null limit 1`;
      if (!assets.length) return json({ error: "Ready media asset not found." }, 404);
      const projectId = String(assets[0].project_id);
      const consent = body.gemini_consent_accepted === true;
      const jobRows = await sql`insert into jobs(project_id,product,job_type,status,mode,payload,max_attempts,gemini_consent_accepted,gemini_consent_recorded_at)
        values(${projectId}::uuid,'WATCH','watch_analyze','queued',${mode},jsonb_build_object('source_asset_id',${assetId}::text),${CONFIG.jobs.maxAttempts},${consent},${consent ? new Date().toISOString() : null})
        returning id,status,stage,progress`;
      const jobId = String(jobRows[0].id);
      const analysisRows = await sql`insert into watch_analyses(project_id,asset_id,latest_job_id,status)
        values(${projectId}::uuid,${assetId}::uuid,${jobId}::uuid,'queued')
        on conflict(project_id,asset_id) do update set latest_job_id=${jobId}::uuid,status='queued',updated_at=now()
        returning id,project_id,asset_id,status,created_at`;
      if (env.GITHUB_DISPATCH_TOKEN) await sendJob(jobId, env, "WATCH", "watch_analyze");
      return json({ analysis: analysisRows[0], job: jobRows[0] }, 202);
    }

    if (pathname === "/api/watch/analyses" && request.method === "GET") {
      const rows = await sql`select w.id,w.project_id,w.asset_id,w.latest_job_id,w.status,w.summary,w.created_at,w.updated_at,a.original_filename,a.byte_size from watch_analyses w join assets a on a.id=w.asset_id join projects p on p.id=w.project_id where p.owner_id=${CONFIG.app.ownerId}::uuid order by w.updated_at desc limit 50`;
      return json({ analyses: rows });
    }

    const watchDetail = pathname.match(/^\/api\/watch\/analyses\/([0-9a-f-]{36})$/i);
    if (watchDetail && request.method === "GET") {
      const id = watchDetail[1];
      const rows = await sql`select w.* from watch_analyses w join projects p on p.id=w.project_id where w.id=${id}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid limit 1`;
      if (!rows.length) return json({ error: "Analysis not found." }, 404);
      const analysis = rows[0];
      const meta = await sql`select * from video_metadata where asset_id=${String(analysis.asset_id)}::uuid limit 1`;
      const activeT = await sql`select * from transcripts where analysis_id=${id}::uuid and is_active=true order by version desc limit 1`;
      const segments = activeT.length ? await sql`select * from transcript_segments where transcript_id=${String(activeT[0].id)}::uuid order by segment_index asc` : [];
      const semantic = await sql`select * from semantic_segments where analysis_id=${id}::uuid order by start_ms asc`;
      const scenes = await sql`select * from video_scenes where analysis_id=${id}::uuid order by scene_index asc`;
      const observations = await sql`select * from visual_observations where analysis_id=${id}::uuid order by timestamp_ms asc`;
      const qa = await sql`select * from watch_qa where analysis_id=${id}::uuid order by created_at desc limit 50`;
      return json({ analysis, metadata: meta[0] || null, transcript: activeT[0] || null, transcript_segments: segments, semantic_segments: semantic, video_scenes: scenes, visual_observations: observations, qa });
    }

    const watchTranscript = pathname.match(/^\/api\/watch\/analyses\/([0-9a-f-]{36})\/transcript$/i);
    if (watchTranscript && request.method === "PATCH") {
      const id = watchTranscript[1];
      const own = await sql`select w.id from watch_analyses w join projects p on p.id=w.project_id where w.id=${id}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid limit 1`;
      if (!own.length) return json({ error: "Analysis not found." }, 404);
      const body = (await request.json().catch(() => ({}))) as { segments?: Array<{ start_ms: number; end_ms: number; text: string }> };
      if (!Array.isArray(body.segments) || !body.segments.length) return json({ error: "segments array is required." }, 400);
      await sql`update transcripts set is_active=false where analysis_id=${id}::uuid`;
      const tRows = await sql`insert into transcripts(analysis_id,version,language,provider,is_active,source_kind)
        values(${id}::uuid,(select coalesce(max(version),0)+1 from transcripts where analysis_id=${id}::uuid),'en','owner_edit',true,'manual_correction') returning id,version`;
      const tid = String(tRows[0].id);
      for (let i = 0; i < body.segments.length; i++) {
        const s = body.segments[i];
        await sql`insert into transcript_segments(transcript_id,segment_index,start_ms,end_ms,text,edited_by_owner)
          values(${tid}::uuid,${i},${Math.max(0, Number(s.start_ms || 0))},${Math.max(1, Number(s.end_ms || 0))},${String(s.text || "").slice(0, 2000)},true)`;
      }
      return json({ transcript_id: tid, version: tRows[0].version });
    }

    const watchAsk = pathname.match(/^\/api\/watch\/analyses\/([0-9a-f-]{36})\/ask$/i);
    if (watchAsk && request.method === "POST") {
      const id = watchAsk[1];
      const own = await sql`select w.id from watch_analyses w join projects p on p.id=w.project_id where w.id=${id}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid limit 1`;
      if (!own.length) return json({ error: "Analysis not found." }, 404);
      const body = (await request.json().catch(() => ({}))) as { question?: string };
      const question = String(body.question || "").trim();
      if (!question) return json({ error: "Question is required." }, 400);
      const activeT = await sql`select id from transcripts where analysis_id=${id}::uuid and is_active=true limit 1`;
      const segments = activeT.length ? await sql`select start_ms,end_ms,text from transcript_segments where transcript_id=${String(activeT[0].id)}::uuid order by segment_index asc` : [];
      const semantic = await sql`select start_ms,end_ms,title,summary from semantic_segments where analysis_id=${id}::uuid order by start_ms asc`;
      const obs = await sql`select timestamp_ms,observation,selection_reason from visual_observations where analysis_id=${id}::uuid order by timestamp_ms asc`;
      const ranked = rankWatchEvidence(
        question,
        segments as Array<{ start_ms: number; end_ms: number; text: string }>,
        semantic as Array<{ start_ms: number; end_ms: number; title: string; summary?: string | null }>,
        obs as Array<{ timestamp_ms: number; observation?: string | null; selection_reason: string }>
      );
      const saved = await sql`insert into watch_qa(analysis_id,question,answer,citations,provider) values(${id}::uuid,${question},${ranked.answer},${JSON.stringify(ranked.citations)}::jsonb,'local_evidence_ranker') returning *`;
      return json({ entry: saved[0] }, 201);
    }

    // EDIT endpoints
    if (pathname === "/api/edit/projects" && request.method === "GET") {
      const projects = await sql`select id,title,status,created_at,updated_at from projects where owner_id=${CONFIG.app.ownerId}::uuid and product='EDIT' order by updated_at desc limit 50`;
      const plans = await sql`select ep.* from edit_plans ep join projects p on p.id=ep.project_id where p.owner_id=${CONFIG.app.ownerId}::uuid order by ep.version desc limit 100`;
      const versions = await sql`select ev.* from edit_versions ev join projects p on p.id=ev.project_id where p.owner_id=${CONFIG.app.ownerId}::uuid order by ev.created_at desc limit 100`;
      return json({ projects, plans, versions });
    }

    if (pathname === "/api/edit/plans/generate" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { source_asset_id?: string; instruction?: string; mode?: string; aspect_ratio?: string };
      const sourceAssetId = String(body.source_asset_id || "");
      if (!UUID_RE.test(sourceAssetId)) return json({ error: "A valid source_asset_id is required." }, 400);
      const assets = await sql`select a.id,a.project_id from assets a join projects p on p.id=a.project_id where a.id=${sourceAssetId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.upload_status='ready' and a.deleted_at is null limit 1`;
      if (!assets.length) return json({ error: "Ready source asset not found." }, 404);
      const projectId = String(assets[0].project_id);
      const planJson = {
        version: 1,
        source_asset_id: sourceAssetId,
        output: { aspect_ratio: ["source", "9:16", "16:9", "1:1"].includes(String(body.aspect_ratio)) ? String(body.aspect_ratio) : "source", crop_mode: "center", fps: null },
        operations: [
          { type: "remove_silence", threshold_db: -30, min_silence_ms: 700, accepted: true },
          { type: "audio_volume", gain_db: 0, normalize_lufs: -16, accepted: true },
        ],
      };
      const check = validateEditPlan(planJson);
      if (!check.valid) return json({ error: check.errors.join(" ") }, 400);
      const saved = await sql`insert into edit_plans(project_id,source_asset_id,version,mode,instruction,plan_json,validation_status,approval_status)
        values(${projectId}::uuid,${sourceAssetId}::uuid,(select coalesce(max(version),0)+1 from edit_plans where project_id=${projectId}::uuid),${String(body.mode || "guided")},${body.instruction ? String(body.instruction).slice(0, 500) : null},${JSON.stringify(planJson)}::jsonb,'valid','pending_review') returning *`;
      return json({ plan: saved[0] }, 201);
    }

    if (pathname === "/api/edit/plans" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { project_id?: string; source_asset_id?: string; mode?: string; instruction?: string; plan_json?: unknown };
      const check = validateEditPlan(body.plan_json);
      if (!check.valid) return json({ error: check.errors.join(" "), validation_errors: check.errors }, 400);
      const projectId = String(body.project_id || "");
      const sourceAssetId = String(body.source_asset_id || "");
      if (!UUID_RE.test(projectId) || !UUID_RE.test(sourceAssetId)) return json({ error: "project_id and source_asset_id must be valid UUIDs." }, 400);
      const own = await sql`select a.id from assets a join projects p on p.id=a.project_id where a.id=${sourceAssetId}::uuid and p.id=${projectId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid and a.deleted_at is null limit 1`;
      if (!own.length) return json({ error: "Project or source asset not found." }, 404);
      const saved = await sql`insert into edit_plans(project_id,source_asset_id,version,mode,instruction,plan_json,validation_status,approval_status)
        values(${projectId}::uuid,${sourceAssetId}::uuid,(select coalesce(max(version),0)+1 from edit_plans where project_id=${projectId}::uuid),${String(body.mode || "manual")},${body.instruction ? String(body.instruction).slice(0, 500) : null},${JSON.stringify(body.plan_json)}::jsonb,'valid','pending_review') returning *`;
      return json({ plan: saved[0] }, 201);
    }

    const editApprove = pathname.match(/^\/api\/edit\/plans\/([0-9a-f-]{36})\/approve$/i);
    if (editApprove && request.method === "POST") {
      const planId = editApprove[1];
      const own = await sql`select ep.* from edit_plans ep join projects p on p.id=ep.project_id where ep.id=${planId}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid limit 1`;
      if (!own.length) return json({ error: "Edit plan not found." }, 404);
      const planCheck = validateEditPlan(own[0].plan_json);
      if (!planCheck.valid) return json({ error: planCheck.errors.join(" ") }, 400);
      const plans = await sql`update edit_plans set approval_status='approved',approved_at=now() where id=${planId}::uuid returning *`;
      const plan = plans[0];
      const jobRows = await sql`insert into jobs(project_id,product,job_type,status,mode,payload,max_attempts)
        values(${String(plan.project_id)}::uuid,'EDIT','edit_render','queued',${String(plan.mode)},jsonb_build_object('stage','render','plan_approved',true,'source_asset_id',${String(plan.source_asset_id)}::text,'plan_json',${JSON.stringify(plan.plan_json)}::jsonb),${CONFIG.jobs.maxAttempts}) returning id,status,stage,progress`;
      const jobId = String(jobRows[0].id);
      const versionRows = await sql`insert into edit_versions(project_id,edit_plan_id,render_job_id,status) values(${String(plan.project_id)}::uuid,${planId}::uuid,${jobId}::uuid,'rendering') returning *`;
      if (env.GITHUB_DISPATCH_TOKEN) await sendJob(jobId, env, "EDIT", "edit_render");
      return json({ plan, version: versionRows[0], job: jobRows[0] }, 202);
    }

    // CREATE endpoints
    if (pathname === "/api/create/projects" && request.method === "GET") {
      const projects = await sql`select id,title,status,created_at,updated_at from projects where owner_id=${CONFIG.app.ownerId}::uuid and product='CREATE' order by updated_at desc limit 50`;
      const versions = await sql`select cv.* from create_versions cv join projects p on p.id=cv.project_id where p.owner_id=${CONFIG.app.ownerId}::uuid order by cv.version desc limit 100`;
      return json({ projects, versions });
    }

    if (pathname === "/api/create/projects" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { title?: string; brief?: string; mode?: string; aspect_ratio?: "9:16" | "16:9" | "1:1"; fps?: number; target_duration_seconds?: number; style_preset?: "editorial-studio" | "minimal-light" | "signal-grid" | "kinetic-dark" };
      const brief = String(body.brief || "").trim();
      if (!brief) return json({ error: "A creative brief is required." }, 400);
      const title = String(body.title || brief.slice(0, 60)).trim();
      const mode = ["automatic", "guided", "manual"].includes(String(body.mode)) ? String(body.mode) : "automatic";
      const aspectRatio = body.aspect_ratio && body.aspect_ratio in CONFIG.create.aspectRatios ? body.aspect_ratio : "16:9";
      const fps = Number(body.fps) === 24 ? 24 : 30;
      const targetDuration = Math.min(CONFIG.create.maxDurationSeconds, Math.max(8, Number(body.target_duration_seconds || 30)));
      const generated = buildDeterministicCreatePlan(brief, { aspectRatio, targetDurationSeconds: targetDuration, stylePreset: body.style_preset });
      await sql`insert into app_owner(id) values(${CONFIG.app.ownerId}::uuid) on conflict(id) do nothing`;
      const pRows = await sql`insert into projects(owner_id,product,title) values(${CONFIG.app.ownerId}::uuid,'CREATE',${title}) returning id,product,title,status,created_at`;
      const projectId = String(pRows[0].id);
      const vRows = await sql`insert into create_versions(project_id,version,mode,brief,aspect_ratio,fps,target_duration_seconds,style_preset,script_json,scenes_json,status)
        values(${projectId}::uuid,1,${mode},${brief},${aspectRatio},${fps},${targetDuration},${String(body.style_preset || "editorial-studio")},${JSON.stringify(generated.script)}::jsonb,${JSON.stringify(generated.scenes)}::jsonb,'draft') returning *`;
      return json({ project: pRows[0], version: vRows[0] }, 201);
    }

    const createPatch = pathname.match(/^\/api\/create\/versions\/([0-9a-f-]{36})$/i);
    if (createPatch && request.method === "PATCH") {
      const id = createPatch[1];
      const own = await sql`select cv.id from create_versions cv join projects p on p.id=cv.project_id where cv.id=${id}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid limit 1`;
      if (!own.length) return json({ error: "Version not found." }, 404);
      const body = (await request.json().catch(() => ({}))) as { scenes_json?: Array<{ html?: string }>; script_json?: Record<string, unknown> };
      if (Array.isArray(body.scenes_json)) {
        for (const s of body.scenes_json) {
          if (typeof s.html === "string") {
            const check = sanitizeCreateHtml(s.html);
            if (!check.valid) return json({ error: check.errors.join(" ") }, 400);
          }
        }
      }
      const rows = await sql`update create_versions set
        script_json=coalesce(${body.script_json ? JSON.stringify(body.script_json) : null}::jsonb,script_json),
        scenes_json=coalesce(${body.scenes_json ? JSON.stringify(body.scenes_json) : null}::jsonb,scenes_json),
        updated_at=now() where id=${id}::uuid returning *`;
      if (!rows.length) return json({ error: "Version not found." }, 404);
      return json({ version: rows[0] });
    }

    const createRender = pathname.match(/^\/api\/create\/versions\/([0-9a-f-]{36})\/render$/i);
    if (createRender && request.method === "POST") {
      const id = createRender[1];
      const vRows = await sql`select cv.* from create_versions cv join projects p on p.id=cv.project_id where cv.id=${id}::uuid and p.owner_id=${CONFIG.app.ownerId}::uuid limit 1`;
      if (!vRows.length) return json({ error: "Version not found." }, 404);
      const v = vRows[0];
      const scenes = Array.isArray(v.scenes_json) ? v.scenes_json : [];
      for (const s of scenes) {
        const htmlCheck = sanitizeCreateHtml(String((s as Record<string, unknown>).html || ""));
        if (!htmlCheck.valid) return json({ error: htmlCheck.errors.join(" ") }, 400);
      }
      const jobRows = await sql`insert into jobs(project_id,product,job_type,status,mode,payload,max_attempts)
        values(${String(v.project_id)}::uuid,'CREATE','create_render','queued',${String(v.mode)},jsonb_build_object('aspect_ratio',${String(v.aspect_ratio)}::text,'fps',${Number(v.fps)}::int,'scenes',${JSON.stringify(scenes)}::jsonb),${CONFIG.jobs.maxAttempts}) returning id,status,stage,progress`;
      const jobId = String(jobRows[0].id);
      const updated = await sql`update create_versions set status='rendering',render_job_id=${jobId}::uuid,updated_at=now() where id=${id}::uuid returning *`;
      if (env.GITHUB_DISPATCH_TOKEN) await sendJob(jobId, env, "CREATE", "create_render");
      return json({ version: updated[0], job: jobRows[0] }, 202);
    }

    // Jobs endpoints (BUG-03 fixed: includes max_attempts)
    if (pathname === "/api/jobs" && request.method === "GET") {
      const rows = await sql`select id,product,job_type,status,mode,stage,progress,attempt,max_attempts,error_code,created_at,updated_at,completed_at,cancel_requested_at,last_checkpoint from jobs order by created_at desc limit 30`;
      return json({ jobs: rows });
    }

    if (pathname === "/api/jobs/test" && request.method === "POST") {
      if (!env.GITHUB_DISPATCH_TOKEN) return json({ error: "Job dispatch is not configured yet.", diagnostic_stage: "github_dispatch_configuration" }, 503);
      let body: { mode?: string; idempotency_key?: string; simulate_failure?: boolean };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return json({ error: "Invalid request." }, 400);
      }
      const mode = body.mode || "automatic";
      if (!["automatic", "guided", "manual"].includes(mode)) return json({ error: "Invalid job mode." }, 400);
      if (body.idempotency_key !== undefined && (typeof body.idempotency_key !== "string" || body.idempotency_key.length < 1 || body.idempotency_key.length > 128)) {
        return json({ error: "Invalid idempotency key." }, 400);
      }
      const key = body.idempotency_key || crypto.randomUUID();
      const rows = await sql`insert into jobs(product,job_type,status,mode,idempotency_key,payload,max_attempts)
        values('CREATE','foundation_test','queued',${mode},${key},jsonb_build_object('kind','foundation_test','simulate_failure',${body.simulate_failure === true}::boolean),${CONFIG.jobs.maxAttempts})
        on conflict(idempotency_key) do nothing returning id,product,job_type,status,mode,progress,stage,attempt,max_attempts,created_at`;
      let job = rows[0];
      if (!job) {
        const existing = await sql`select id,product,job_type,status,mode,progress,stage,attempt,max_attempts,created_at from jobs where idempotency_key=${key} limit 1`;
        job = existing[0];
        if (!job) throw new Error("Job insert returned no row and no existing idempotent job was found.");
        return json({ job, reused: true });
      }
      await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,'created','queued',jsonb_build_object('source','owner_dashboard'))`;
      if (!(await sendJob(String(job.id), env, "CREATE", "foundation_test"))) {
        return json({ error: "GitHub Actions dispatch did not complete.", diagnostic_stage: "github_dispatch", job_id: job.id }, 502);
      }
      return json({ job }, 202);
    }

    const cancel = pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/cancel$/i);
    if (cancel && request.method === "POST") {
      const rows = await sql`update jobs set status=case when status='queued' then 'cancelled' else status end,
        cancel_requested_at=now(),completed_at=case when status='queued' then now() else completed_at end,
        stage=case when status='queued' then 'cancelled' else 'cancellation_requested' end,updated_at=now()
        where id=${cancel[1]}::uuid and status in ('queued','running') returning id,status`;
      if (!rows.length) return json({ error: "This job can no longer be cancelled." }, 409);
      await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${cancel[1]}::uuid,'cancellation_requested',${rows[0].status === "cancelled" ? "cancelled" : "cancellation_requested"},'{}'::jsonb)`;
      return json({ job: rows[0] });
    }

    const retry = pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/retry$/i);
    if (retry && request.method === "POST") {
      const rows = await sql`update jobs set status='queued',error_code=null,completed_at=null,cancel_requested_at=null,heartbeat_at=null,stage='retry_queued',updated_at=now()
        where id=${retry[1]}::uuid and status='failed' and attempt < max_attempts returning id,product,job_type`;
      if (!rows.length) return json({ error: "Only failed jobs with attempts remaining can be retried." }, 409);
      await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${retry[1]}::uuid,'retry_queued','retry_queued',jsonb_build_object('source','owner_dashboard'))`;
      if (!(await sendJob(String(rows[0].id), env, String(rows[0].product), String(rows[0].job_type)))) {
        return json({ error: "Retry could not be dispatched." }, 502);
      }
      return json({ queued: true });
    }

    const events = pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/events$/i);
    if (events && request.method === "GET") {
      const rows = await sql`select id,event_type,stage,safe_details,created_at from job_events where job_id=${events[1]}::uuid order by created_at desc limit 100`;
      return json({ events: rows });
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/i);
    if (jobMatch && request.method === "GET") {
      const rows = await sql`select id,product,job_type,status,mode,stage,progress,attempt,max_attempts,error_code,created_at,updated_at,completed_at,cancel_requested_at,last_checkpoint from jobs where id=${jobMatch[1]}::uuid limit 1`;
      return rows.length ? json({ job: rows[0] }) : json({ error: "Job not found." }, 404);
    }

    return json({ error: "Not found." }, 404);
  }
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: Env) {
    const requestId = crypto.randomUUID();
    try {
      const response = await route(request, env);
      const headers = new Headers(response.headers);
      headers.set("x-reelforge-request-id", requestId);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch (error) {
      const url = new URL(request.url);
      logError("unhandled_request_exception", error, { request_id: requestId, method: request.method, path: url.pathname });
      return json({ error: "Internal service error.", request_id: requestId }, 500, { "x-reelforge-request-id": requestId });
    }
  },
  async scheduled(_controller: unknown, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    ctx.waitUntil((async () => {
      const schema = await databaseSchemaStatus(env);
      if (!schema.ok) {
        logError("scheduled_tasks_blocked_schema_mismatch", new Error("Database schema is below the required version."), {
          current_schema_version: schema.currentVersion,
          required_schema_version: schema.requiredVersion,
          missing_migrations: schema.missingMigrations.join(","),
          missing_objects: schema.missingObjects.join(","),
        });
        return;
      }
      await Promise.all([
        recoverJobs(env).catch((error) => { logError("scheduled_recovery_failed", error); }),
        cleanupAbandonedUploads(env).catch((error) => { logError("scheduled_asset_cleanup_failed", error); }),
      ]);
    })());
  },
};
