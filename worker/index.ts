import { neon } from "@neondatabase/serverless";
import { reelforgeConfig } from "../reelforge.config";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  OWNER_PASSWORD?: string;
  SESSION_SECRET?: string;
  DATABASE_URL?: string;
}

const COOKIE_NAME = "__Host-rf_session";
const encoder = new TextEncoder();
const SESSION_SECONDS = reelforgeConfig.security.sessionDurationSeconds;
const LOGIN_WINDOW_MINUTES = reelforgeConfig.security.loginWindowSeconds / 60;
const LOGIN_MAX_ATTEMPTS = reelforgeConfig.security.maxLoginAttempts;
const LOGIN_BLOCK_MINUTES = reelforgeConfig.security.loginBlockSeconds / 60;

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

function getSql(env: Env) {
  if (!env.DATABASE_URL) throw new Error("DATABASE_NOT_CONFIGURED");
  return neon(env.DATABASE_URL);
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function hmac(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

async function safeEqual(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right))
  ]);
  const aa = new Uint8Array(a);
  const bb = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < aa.length; index += 1) difference |= aa[index] ^ bb[index];
  return difference === 0;
}

function cookieValue(request: Request): string | null {
  const cookieHeader = request.headers.get("Cookie") ?? "";
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE_NAME) return rest.join("=") || null;
  }
  return null;
}

async function createSession(secret: string): Promise<string> {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const nonce = base64Url(crypto.getRandomValues(new Uint8Array(24)));
  const payload = `${expiresAt}.${nonce}`;
  const signature = base64Url(await hmac(secret, payload));
  return `${payload}.${signature}`;
}

async function hasValidSession(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret) return false;
  const value = cookieValue(request);
  if (!value) return false;
  const lastDot = value.lastIndexOf(".");
  if (lastDot < 0) return false;
  const payload = value.slice(0, lastDot);
  const signature = value.slice(lastDot + 1);
  const firstDot = payload.indexOf(".");
  if (firstDot < 1 || !signature) return false;
  const expiresAt = Number(payload.slice(0, firstDot));
  if (!Number.isFinite(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(signature),
      encoder.encode(payload)
    );
  } catch {
    return false;
  }
}

function sessionCookie(value: string, maxAge = SESSION_SECONDS): string {
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

function clearSessionCookie(): string {
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

async function getClientKey(request: Request, secret: string): Promise<string> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  return base64Url(await hmac(secret, `login-ip:${ip}`));
}

async function isRateLimited(sql: ReturnType<typeof neon>, ipHash: string): Promise<boolean> {
  const rows = await sql`
    SELECT blocked_until
    FROM login_attempts
    WHERE ip_hash = ${ipHash}
    LIMIT 1
  `;
  const blockedUntil = rows[0]?.blocked_until;
  return Boolean(blockedUntil && new Date(String(blockedUntil)).getTime() > Date.now());
}

async function recordFailedLogin(sql: ReturnType<typeof neon>, ipHash: string): Promise<void> {
  await sql`
    INSERT INTO login_attempts (ip_hash, attempts, window_started_at, blocked_until, updated_at)
    VALUES (${ipHash}, 1, now(), NULL, now())
    ON CONFLICT (ip_hash) DO UPDATE SET
      attempts = CASE
        WHEN login_attempts.window_started_at < now() - (${LOGIN_WINDOW_MINUTES} * interval '1 minute')
          THEN 1
        ELSE login_attempts.attempts + 1
      END,
      window_started_at = CASE
        WHEN login_attempts.window_started_at < now() - (${LOGIN_WINDOW_MINUTES} * interval '1 minute')
          THEN now()
        ELSE login_attempts.window_started_at
      END,
      blocked_until = CASE
        WHEN (
          CASE
            WHEN login_attempts.window_started_at < now() - (${LOGIN_WINDOW_MINUTES} * interval '1 minute')
              THEN 1
            ELSE login_attempts.attempts + 1
          END
        ) >= ${LOGIN_MAX_ATTEMPTS}
          THEN now() + (${LOGIN_BLOCK_MINUTES} * interval '1 minute')
        ELSE NULL
      END,
      updated_at = now()
  `;
}

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/health" && request.method === "GET") {
    try {
      const sql = getSql(env);
      await sql`SELECT 1 AS ok`;
      return json({ ok: true, service: "reelforge" });
    } catch {
      return json({ ok: false, error: "Database is not configured or is unavailable." }, 503);
    }
  }

  if (path === "/api/auth/session" && request.method === "GET") {
    return json({ authenticated: await hasValidSession(request, env.SESSION_SECRET) });
  }

  if (path === "/api/auth/login" && request.method === "POST") {
    if (!sameOrigin(request)) return json({ error: "Request origin was rejected." }, 403);
    if (!env.OWNER_PASSWORD || !env.SESSION_SECRET || !env.DATABASE_URL) {
      return json({ error: "Owner login is not configured yet. Complete the deployment setup." }, 503);
    }

    let body: { password?: unknown };
    try {
      const raw = await request.text();
      if (raw.length > 4096) return json({ error: "Request is too large." }, 413);
      body = JSON.parse(raw) as { password?: unknown };
    } catch {
      return json({ error: "Enter your owner password." }, 400);
    }

    if (typeof body.password !== "string" || body.password.length < 1 || body.password.length > 1024) {
      return json({ error: "Enter your owner password." }, 400);
    }

    try {
      const sql = getSql(env);
      const ipHash = await getClientKey(request, env.SESSION_SECRET);
      if (await isRateLimited(sql, ipHash)) {
        return json({ error: "Too many attempts. Wait 15 minutes before trying again." }, 429);
      }

      const passwordMatches = await safeEqual(body.password, env.OWNER_PASSWORD);
      if (!passwordMatches) {
        await recordFailedLogin(sql, ipHash);
        return json({ error: "That password did not match. Try again." }, 401);
      }

      await sql`DELETE FROM login_attempts WHERE ip_hash = ${ipHash}`;
      const token = await createSession(env.SESSION_SECRET);
      return json(
        { authenticated: true },
        200,
        { "Set-Cookie": sessionCookie(token) }
      );
    } catch {
      return json(
        { error: "The login service is unavailable. Check the database migration and connection." },
        503
      );
    }
  }

  if (path === "/api/auth/logout" && request.method === "POST") {
    if (!sameOrigin(request)) return json({ error: "Request origin was rejected." }, 403);
    return json({ authenticated: false }, 200, { "Set-Cookie": clearSessionCookie() });
  }

  if (!path.startsWith("/api/")) {
    return env.ASSETS.fetch(request);
  }

  if (!(await hasValidSession(request, env.SESSION_SECRET))) {
    return json({ error: "Authentication required." }, 401);
  }

  if (path === "/api/owner/status" && request.method === "GET") {
    return json({ authenticated: true, app: "ReelForge" });
  }

  return json({ error: "API route not found." }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api") || url.pathname === "/api") {
      return handleApi(request, env);
    }
    return env.ASSETS.fetch(request);
  }
};
