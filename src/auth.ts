// Shared-secret auth.
//
// You bookmark https://your-host/#key=<ACCESS_TOKEN>. The fragment never leaves
// the browser in a request line, so the token stays out of proxy and access
// logs. The login page posts it once to /api/login and gets an HttpOnly cookie.
// The cookie holds an HMAC of the token, not the token, and changing
// ACCESS_TOKEN signs every device out.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const COOKIE_NAME = "ptt_auth";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export function generateToken(bytes = 36): string {
  return randomBytes(bytes).toString("base64url");
}

/** Compare two strings in constant time, whatever their lengths. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

export function cookieValue(token: string): string {
  return createHmac("sha256", token).update("hermes-push-to-talk/cookie/v1").digest("base64url");
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !(name in out)) {
      try {
        out[name] = decodeURIComponent(value);
      } catch {
        out[name] = value;
      }
    }
  }
  return out;
}

export function loginCookie(token: string, secure: boolean): string {
  const attrs = [`${COOKIE_NAME}=${cookieValue(token)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${COOKIE_MAX_AGE}`];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function logoutCookie(secure: boolean): string {
  const attrs = [`${COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

/** True when the request carries a valid cookie or `Authorization: Bearer <ACCESS_TOKEN>`. */
export function isAuthorized(req: IncomingMessage, token: string): boolean {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ") && safeEqual(auth.slice(7).trim(), token)) return true;
  const cookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
  return Boolean(cookie) && safeEqual(cookie, cookieValue(token));
}

export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf) return cf.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

/** Slows down guessing: after `max` bad keys from one address in `windowMs`, refuse for the rest of the window. */
export class FailureLimiter {
  max: number;
  windowMs: number;
  now: () => number;
  hits = new Map<string, { count: number; first: number }>();
  constructor(max = 10, windowMs = 15 * 60_000, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }
  blocked(ip: string): boolean {
    const h = this.hits.get(ip);
    if (!h) return false;
    if (this.now() - h.first > this.windowMs) {
      this.hits.delete(ip);
      return false;
    }
    return h.count >= this.max;
  }
  fail(ip: string): void {
    const t = this.now();
    const h = this.hits.get(ip);
    if (!h || t - h.first > this.windowMs) this.hits.set(ip, { count: 1, first: t });
    else h.count++;
    if (this.hits.size > 10_000) this.hits.clear();
  }
  reset(ip: string): void {
    this.hits.delete(ip);
  }
}
