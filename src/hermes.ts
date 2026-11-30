// Client for the Hermes Agent API server (OpenAI-compatible, `hermes gateway` with API_SERVER_ENABLED=true).
//
// Each turn sends only the new user message with a fixed X-Hermes-Session-Id, so
// Hermes keeps the conversation history server-side. We stream the reply because
// an agent turn with tool calls can take minutes; Hermes sends a keepalive every
// 10 seconds, which keeps Node's fetch from timing out on a quiet socket.

import type { Config } from "./config.ts";

type Fetch = typeof fetch;

// Some models (OpenAI ones with web search, for example) put source markers in
// the reply text, wrapped in private-use characters:
//   \uE200cite\uE202turn0search2\uE201            (a citation: drop it)
//   \uE200entity\uE202["place","Manila"]\uE201    (a named thing: keep the name)
// They show up as boxes plus "citeturn0search2" on screen and get read aloud,
// so remove them before the reply goes anywhere.
export function cleanReply(text: string): string {
  return text
    .replace(/\uE200([^\uE201]*)\uE201/g, (_m, inner: string) => entityName(inner))
    .replace(/[\uE000-\uF8FF]/g, "")
    // The same markers after something dropped the private-use characters.
    .replace(/\b(?:cite|navlist)(?:turn\d+[a-z_]+\d+)+/gi, "")
    // Assistants-style file citations: 【4:0†source】
    .replace(/【[^】\n]*†[^】\n]*】/g, "")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "");
}

function entityName(inner: string): string {
  const parts = inner.split("\uE202");
  if (parts[0] !== "entity" || parts.length < 2) return "";
  try {
    const value: unknown = JSON.parse(parts[1]);
    return Array.isArray(value) && typeof value[1] === "string" ? value[1] : "";
  } catch {
    return "";
  }
}

export class HermesError extends Error {
  status: number | null;
  code: string | null;
  constructor(message: string, status: number | null = null, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface SseEvent {
  event: string;
  data: string;
}

/** Minimal SSE parser: handles `event:`/`data:` lines, multi-line data and `:` comments. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  const flush = (): SseEvent | null => {
    if (!data.length) {
      event = "message";
      return null;
    }
    const out = { event, data: data.join("\n") };
    event = "message";
    data = [];
    return out;
  };
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.search(/\r?\n/)) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + (buffer[nl] === "\r" ? 2 : 1));
      if (line === "") {
        const ev = flush();
        if (ev) yield ev;
      } else if (line.startsWith(":")) {
        continue; // keepalive comment
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split(/\r?\n/)) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) event = line.slice(6).trim();
    }
  }
  const last = flush();
  if (last) yield last;
}

export interface HermesReply {
  text: string;
  finishReason: string;
  sessionId: string;
}

export interface AskOptions {
  idempotencyKey?: string;
  onTool?: (label: string) => void;
}

export function localDate(now: Date): string {
  // en-CA formats as YYYY-MM-DD, in the process time zone (TZ).
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export class HermesClient {
  cfg: Config["hermes"];
  fetch: Fetch;
  now: () => Date;
  constructor(cfg: Config["hermes"], fetchImpl: Fetch = fetch, now: () => Date = () => new Date()) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.now = now;
  }

  sessionId(): string {
    return this.cfg.sessionRotate === "daily" ? `${this.cfg.sessionId}-${localDate(this.now())}` : this.cfg.sessionId;
  }

  async ask(text: string, opts: AskOptions = {}): Promise<HermesReply> {
    const sessionId = this.sessionId();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "X-Hermes-Session-Id": sessionId,
    };
    if (this.cfg.sessionKey) headers["X-Hermes-Session-Key"] = this.cfg.sessionKey;
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

    const messages: { role: string; content: string }[] = [];
    if (this.cfg.systemPrompt) messages.push({ role: "system", content: this.cfg.systemPrompt });
    messages.push({ role: "user", content: text });

    let res: Response;
    try {
      res = await this.fetch(`${this.cfg.url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: this.cfg.model, messages, stream: true }),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new HermesError(`Could not reach Hermes at ${this.cfg.url}: ${msg}`);
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let message = body.slice(0, 300);
      let code: string | null = null;
      try {
        const j = JSON.parse(body) as { error?: { message?: string; code?: string } | string };
        if (typeof j.error === "string") message = j.error;
        else if (j.error) {
          message = j.error.message ?? message;
          code = j.error.code ?? null;
        }
      } catch {
        /* not JSON */
      }
      if (res.status === 401) message = "Hermes rejected the API key. Check HERMES_API_KEY against API_SERVER_KEY.";
      if (res.status === 409 && code === "permission_denied") {
        message = "Hermes refused the session id because another surface owns it. Pick a different HERMES_SESSION_ID.";
      }
      throw new HermesError(`Hermes error ${res.status}: ${message}`, res.status, code);
    }

    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("text/event-stream")) {
      // Some proxies or older versions answer with plain JSON even when asked to stream.
      const j = (await res.json()) as ChatCompletion;
      const choice = j.choices?.[0];
      return this.finish(choice?.message?.content ?? "", choice?.finish_reason ?? "stop", j.error, sessionId);
    }
    if (!res.body) throw new HermesError("Hermes sent an empty stream");

    let textOut = "";
    let finishReason = "";
    let streamError: ChatCompletion["error"];
    for await (const ev of parseSse(res.body)) {
      if (ev.data === "[DONE]") break;
      let payload: ChatCompletion & { tool?: string; label?: string; status?: string };
      try {
        payload = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (ev.event === "hermes.tool.progress") {
        if (payload.status === "running") opts.onTool?.(payload.label || payload.tool || "a tool");
        continue;
      }
      if (payload.error) streamError = payload.error;
      const choice = payload.choices?.[0];
      if (choice?.delta?.content) textOut += choice.delta.content;
      if (choice?.finish_reason) finishReason = choice.finish_reason;
    }
    return this.finish(textOut, finishReason || "stop", streamError, sessionId);
  }

  finish(text: string, finishReason: string, error: ChatCompletion["error"], sessionId: string): HermesReply {
    if (finishReason === "error" || (error && !text.trim())) {
      const msg = typeof error === "string" ? error : error?.message ?? "unknown error";
      throw new HermesError(`Hermes could not finish: ${msg}`, null, typeof error === "object" ? error?.code ?? null : null);
    }
    if (finishReason === "cancelled") throw new HermesError("Hermes cancelled the turn");
    const reply = cleanReply(text).trim();
    if (!reply) throw new HermesError("Hermes returned an empty reply");
    // finish_reason "length" still carries a usable wrap-up answer.
    return { text: reply, finishReason, sessionId };
  }
}

interface ChatCompletion {
  choices?: {
    delta?: { content?: string };
    message?: { content?: string };
    finish_reason?: string | null;
  }[];
  error?: { message?: string; code?: string } | string;
}
