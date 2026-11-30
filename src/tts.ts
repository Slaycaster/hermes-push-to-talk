// Text to speech. Adapters:
//   say:    macOS built-in, zero install. The floor.
//   piper:  local neural voices, `pip install piper-tts`.
//   openai: any OpenAI-compatible /audio/speech endpoint. Use it for Kokoro-FastAPI
//           (local, sounds best) or for a cloud voice.
//   none:   text only.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AudioTools } from "./audio.ts";
import type { Config } from "./config.ts";
import type { Runner } from "./exec.ts";

export interface Speech {
  audio: Buffer;
  mime: string;
}

export interface Tts {
  synthesize(text: string): Promise<Speech | null>;
}

type Fetch = typeof fetch;

export class TtsError extends Error {}

const MIME = { mp3: "audio/mpeg", wav: "audio/wav" } as const;

/** Turn a chat reply into something worth hearing: no markdown, no URLs, not too long. */
export function speakableText(text: string, maxChars: number): string {
  let t = text
    .replace(/```[\s\S]*?```/g, " There is a code block on screen. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " a link ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, " ")
    .replace(/\|/g, ", ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/\n{2,}/g, ". ")
    .replace(/\s+/g, " ")
    .replace(/(\.\s*){2,}/g, ". ")
    .trim();

  if (maxChars > 0 && t.length > maxChars) {
    const cut = t.slice(0, maxChars);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
    t = (end > maxChars * 0.5 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "") + ".") + " The rest is on screen.";
  }
  return t;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "hermes-ptt-tts-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export class SayTts implements Tts {
  cfg: Config["tts"];
  run: Runner;
  audio: AudioTools;
  constructor(cfg: Config["tts"], run: Runner, audio: AudioTools) {
    this.cfg = cfg;
    this.run = run;
    this.audio = audio;
  }
  async synthesize(text: string): Promise<Speech | null> {
    return withTempDir(async (dir) => {
      const textPath = path.join(dir, "reply.txt");
      const outPath = path.join(dir, "reply.aiff");
      await writeFile(textPath, text, "utf8");
      const args = ["-o", outPath, "-f", textPath];
      if (this.cfg.sayVoice) args.unshift("-v", this.cfg.sayVoice);
      if (this.cfg.sayRate) args.unshift("-r", this.cfg.sayRate);
      await this.run(this.cfg.sayBin, args, { timeoutMs: this.cfg.timeoutMs });
      const raw = await readFile(outPath);
      const audio = await this.audio.encodeSpeech(raw, "aiff", this.cfg.format);
      return { audio, mime: MIME[this.cfg.format] };
    });
  }
}

export class PiperTts implements Tts {
  cfg: Config["tts"];
  run: Runner;
  audio: AudioTools;
  constructor(cfg: Config["tts"], run: Runner, audio: AudioTools) {
    this.cfg = cfg;
    this.run = run;
    this.audio = audio;
  }
  async synthesize(text: string): Promise<Speech | null> {
    return withTempDir(async (dir) => {
      const outPath = path.join(dir, "reply.wav");
      await this.run(this.cfg.piperBin, ["--model", this.cfg.piperModel, "--output_file", outPath], {
        input: text,
        timeoutMs: this.cfg.timeoutMs,
      });
      const raw = await readFile(outPath);
      const audio = await this.audio.encodeSpeech(raw, "wav", this.cfg.format);
      return { audio, mime: MIME[this.cfg.format] };
    });
  }
}

export class OpenAiTts implements Tts {
  cfg: Config["tts"];
  fetch: Fetch;
  constructor(cfg: Config["tts"], fetchImpl: Fetch = fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }
  async synthesize(text: string): Promise<Speech | null> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    const res = await this.fetch(`${this.cfg.url}/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.cfg.model,
        voice: this.cfg.voice,
        input: text,
        response_format: this.cfg.format,
      }),
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new TtsError(`Speech synthesis failed: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (!audio.length) throw new TtsError("Speech synthesis returned no audio");
    return { audio, mime: MIME[this.cfg.format] };
  }
}

export class NoTts implements Tts {
  async synthesize(): Promise<Speech | null> {
    return null;
  }
}

export function createTts(cfg: Config["tts"], run: Runner, audio: AudioTools, fetchImpl: Fetch = fetch): Tts {
  switch (cfg.provider) {
    case "say":
      return new SayTts(cfg, run, audio);
    case "piper":
      return new PiperTts(cfg, run, audio);
    case "openai":
      return new OpenAiTts(cfg, fetchImpl);
    default:
      return new NoTts();
  }
}
