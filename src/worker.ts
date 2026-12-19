import { neon } from "@neondatabase/serverless";

interface Env {
  DATABASE_URL: string;
  OWNER_PASSWORD: string;
  SESSION_SECRET: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

const COOKIE = "rf_session";
const SESSION_SECONDS = 604800;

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
  if (method === "HEAD") {
    return new Response(null, { status, headers: response.headers });
  }
  return response;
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
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

async function sessionToken(secret: string) {
  const p = b64url(new TextEncoder().encode(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
    v: 1,
  })));
  return p + "." + b64url(await sign(secret, p));
}

async function valid(request: Request, secret: string) {
  const raw = request.headers.get("cookie") || "";
  const part = raw.split(";").map(x => x.trim()).find(x => x.startsWith(COOKIE + "="));
  if (!part || !secret) return false;

  const [p, s, ...rest] = decodeURIComponent(part.slice(COOKIE.length + 1)).split(".");
  if (!p || !s || rest.length) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  if (!await crypto.subtle.verify("HMAC", key, unb64(s), new TextEncoder().encode(p))) return false;

  try {
    return JSON.parse(new TextDecoder().decode(unb64(p))).exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function setCookie(value: string, age: number) {
  return COOKIE + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + age;
}

async function route(request: Request, env: Env) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  // Health checks are deliberately handled before session checks and static assets.
  if ((pathname === "/api/health" || pathname === "/health") &&
      (request.method === "GET" || request.method === "HEAD")) {
    return healthResponse(request.method, env);
  }

  if (pathname === "/api/login" && request.method === "POST") {
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return json({ error: "Invalid request origin." }, 403);

    let body: { password?: string };
    try {
      body = await request.json() as { password?: string };
    } catch {
      return json({ error: "Invalid request." }, 400);
    }

    if (!env.OWNER_PASSWORD || !env.SESSION_SECRET) {
      return json({ error: "Owner sign-in has not been configured yet." }, 503);
    }

    const encoder = new TextEncoder();
    const supplied = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body.password || "")));
    const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(env.OWNER_PASSWORD)));
    let mismatch = 0;
    for (let i = 0; i < supplied.length; i++) mismatch |= supplied[i] ^ expected[i];
    if (mismatch !== 0) return json({ error: "Incorrect password." }, 401);

    return json(
      { authenticated: true },
      200,
      { "set-cookie": setCookie(await sessionToken(env.SESSION_SECRET), SESSION_SECONDS) },
    );
  }

  if (pathname === "/api/logout" && request.method === "POST") {
    return json({ authenticated: false }, 200, { "set-cookie": setCookie("", 0) });
  }

  if (pathname === "/api/session" && request.method === "GET") {
    return json({ authenticated: await valid(request, env.SESSION_SECRET || "") });
  }

  if (pathname.startsWith("/api/")) {
    if (!await valid(request, env.SESSION_SECRET || "")) {
      return json({ error: "Authentication required." }, 401);
    }
    return json({ error: "Not found." }, 404);
  }

  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: Env) {
    try {
      return await route(request, env);
    } catch {
      return json({ error: "Internal service error." }, 500);
    }
  },
};
