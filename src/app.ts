// HTTP routes. Everything except the login page, its script and the stylesheet
// needs the auth cookie (or a Bearer token for scripts).

import { readFileSync } from "node:fs";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import path from "node:path";
import { clientIp, FailureLimiter, isAuthorized, loginCookie, logoutCookie, safeEqual } from "./auth.ts";
import type { Config } from "./config.ts";
import { toPublic, type TurnManager } from "./turns.ts";

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};

// Served without auth. Nothing in them is secret.
// The manifest is public because browsers fetch it without cookies.
const PUBLIC_FILES = new Set(["/login.js", "/style.css", "/icon.svg", "/manifest.webmanifest"]);
const PRIVATE_FILES = new Set(["/app.js"]);

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob: data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export interface AppDeps {
  config: Config;
  turns: TurnManager;
  limiter?: FailureLimiter;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function loadStatic(dir: string): Map<string, { body: Buffer; type: string }> {
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const name of ["index.html", "login.html", "app.js", "login.js", "style.css", "icon.svg", "manifest.webmanifest"]) {
    const body = readFileSync(path.join(dir, name));
    files.set(`/${name}`, { body, type: STATIC_TYPES[path.extname(name)] ?? "application/octet-stream" });
  }
  return files;
}

export function createHandler(deps: AppDeps): RequestListener {
  const { config, turns } = deps;
  const limiter = deps.limiter ?? new FailureLimiter();
  const files = loadStatic(config.publicDir);

  const send = (res: ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(body), ...extra });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, data: unknown, extra: Record<string, string> = {}) =>
    send(res, status, JSON.stringify(data), "application/json; charset=utf-8", { "Cache-Control": "no-store", ...extra });
  const file = (res: ServerResponse, name: string) => {
    const f = files.get(name)!;
    send(res, 200, f.body, f.type, { "Cache-Control": "no-cache" });
  };

  return async (req, res) => {
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");

    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const p = url.pathname;
      const method = req.method ?? "GET";
      const authed = isAuthorized(req, config.accessToken);

      if (p === "/healthz") return send(res, 200, "ok", "text/plain");

      if (method === "GET" && PUBLIC_FILES.has(p)) return file(res, p);

      if (p === "/" || p === "/index.html") {
        if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed");
        return file(res, authed ? "/index.html" : "/login.html");
      }

      if (p === "/api/login" && method === "POST") {
        const ip = clientIp(req, config.trustProxy);
        if (limiter.blocked(ip)) return json(res, 429, { error: "Too many wrong keys. Wait 15 minutes." });
        requireClientHeader(req);
        const body = await readBody(req, 4096);
        let key = "";
        try {
          key = String((JSON.parse(body.toString("utf8")) as { key?: unknown }).key ?? "");
        } catch {
          throw new HttpError(400, "Send JSON like {\"key\": \"...\"}");
        }
        if (!safeEqual(key.trim(), config.accessToken)) {
          limiter.fail(ip);
          return json(res, 401, { error: "Wrong key" });
        }
        limiter.reset(ip);
        return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie(config.accessToken, config.cookieSecure) });
      }

      if (p === "/api/logout" && method === "POST") {
        return json(res, 200, { ok: true }, { "Set-Cookie": logoutCookie(config.cookieSecure) });
      }

      if (!authed) {
        if (p.startsWith("/api/")) return json(res, 401, { error: "Not signed in. Open your bookmarked link again." });
        return send(res, 404, "Not found", "text/plain");
      }

      if (method === "GET" && PRIVATE_FILES.has(p)) return file(res, p);

      if (p === "/api/config" && method === "GET") {
        return json(res, 200, {
          maxRecordSeconds: config.maxRecordSeconds,
          tts: config.tts.provider !== "none",
          language: config.stt.language,
        });
      }

      if (p === "/api/history" && method === "GET") return json(res, 200, { history: turns.history() });

      if (p === "/api/turn" && method === "POST") {
        requireClientHeader(req);
        const type = String(req.headers["content-type"] ?? "");
        const body = await readBody(req, config.maxUploadBytes);
        if (type.startsWith("application/json")) {
          let text = "";
          try {
            text = String((JSON.parse(body.toString("utf8")) as { text?: unknown }).text ?? "").trim();
          } catch {
            throw new HttpError(400, "Bad JSON");
          }
          if (!text) throw new HttpError(400, "Empty text");
          return json(res, 202, toPublic(turns.startFromText(text.slice(0, 8000))));
        }
        if (!body.length) throw new HttpError(400, "No audio received");
        return json(res, 202, toPublic(turns.startFromAudio(body, type)));
      }

      const m = p.match(/^\/api\/turn\/([0-9a-f-]{36})(\/audio)?$/);
      if (m && method === "GET") {
        const turn = turns.get(m[1]);
        if (!turn) return json(res, 404, { error: "Turn not found or expired" });
        if (!m[2]) return json(res, 200, toPublic(turn));
        if (!turn.speech) return json(res, 404, { error: "No audio for this turn" });
        return send(res, 200, turn.speech.audio, turn.speech.mime, { "Cache-Control": "private, max-age=600" });
      }

      throw new HttpError(404, "Not found");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const msg = e instanceof HttpError ? e.message : "Server error";
      if (status === 500) console.error(e);
      if (!res.headersSent) json(res, status, { error: msg });
      else res.end();
    }
  };
}

// A custom header cannot be sent cross-site without a CORS preflight, which we
// never answer. Together with SameSite=Lax this blocks cross-site form posts.
function requireClientHeader(req: IncomingMessage): void {
  if (req.headers["x-ptt"] !== "1") throw new HttpError(403, "Missing X-PTT header");
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) {
      req.resume();
      return reject(new HttpError(413, "Upload too large"));
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        reject(new HttpError(413, "Upload too large"));
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
