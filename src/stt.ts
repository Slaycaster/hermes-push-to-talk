// Speech to text. Two adapters:
//   whispercpp: the whisper.cpp `whisper-server` /inference endpoint (default, local, Metal on Apple Silicon)
//   openai:     any OpenAI-compatible /audio/transcriptions endpoint (OpenAI, Groq, a local mlx or speaches server)

import type { Config } from "./config.ts";

export interface Stt {
  transcribe(wav: Buffer): Promise<string>;
}

type Fetch = typeof fetch;

export class SttError extends Error {}

function wavBlob(wav: Buffer): Blob {
  return new Blob([new Uint8Array(wav)], { type: "audio/wav" });
}

async function readText(res: Response): Promise<string> {
  const body = await res.text();
  if (!res.ok) throw new SttError(`Transcription failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  try {
    const json = JSON.parse(body) as { text?: unknown; error?: unknown };
    if (typeof json.text === "string") return json.text;
    throw new SttError(`Transcription reply had no text: ${body.slice(0, 200)}`);
  } catch (e) {
    if (e instanceof SttError) throw e;
    return body; // response_format=text
  }
}

export class WhisperCppStt implements Stt {
  cfg: Config["stt"];
  fetch: Fetch;
  constructor(cfg: Config["stt"], fetchImpl: Fetch = fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }
  async transcribe(wav: Buffer): Promise<string> {
    const form = new FormData();
    form.append("file", wavBlob(wav), "speech.wav");
    form.append("response_format", "json");
    form.append("temperature", "0.0");
    form.append("language", this.cfg.language || "auto");
    if (this.cfg.prompt) form.append("prompt", this.cfg.prompt);
    const res = await this.fetch(this.cfg.url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    return cleanTranscript(await readText(res));
  }
}

export class OpenAiStt implements Stt {
  cfg: Config["stt"];
  fetch: Fetch;
  constructor(cfg: Config["stt"], fetchImpl: Fetch = fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }
  async transcribe(wav: Buffer): Promise<string> {
    const form = new FormData();
    form.append("file", wavBlob(wav), "speech.wav");
    form.append("model", this.cfg.model);
    form.append("response_format", "json");
    if (this.cfg.language && this.cfg.language !== "auto") form.append("language", this.cfg.language);
    if (this.cfg.prompt) form.append("prompt", this.cfg.prompt);
    const headers: Record<string, string> = {};
    if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    const res = await this.fetch(`${this.cfg.url}/audio/transcriptions`, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    return cleanTranscript(await readText(res));
  }
}

export function createStt(cfg: Config["stt"], fetchImpl: Fetch = fetch): Stt {
  return cfg.provider === "openai" ? new OpenAiStt(cfg, fetchImpl) : new WhisperCppStt(cfg, fetchImpl);
}

// Whisper writes these for silence or noise. A transcript made only of them is empty.
const NOISE_ONLY = /^(\s*(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+))+\s*$/;
const SILENCE_PHRASES = new Set([
  "thanks for watching!",
  "thank you for watching!",
  "thank you for watching.",
  "subtitles by the amara.org community",
]);

export function cleanTranscript(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t || NOISE_ONLY.test(t)) return "";
  if (SILENCE_PHRASES.has(t.toLowerCase())) return "";
  return t;
}
