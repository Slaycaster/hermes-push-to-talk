// Works out what a browser uploaded and turns it into 16 kHz mono WAV for Whisper.
//
// Chromium (the Tesla browser, Android Chrome, desktop Chrome) records
// audio/webm;codecs=opus. iOS Safari and every iOS browser record audio/mp4 (AAC).
// Newer Safari can also do webm. We trust the file's magic bytes over the
// Content-Type header, because some browsers label webm audio as video/webm.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Runner } from "./exec.ts";

export type AudioKind = "webm" | "mp4" | "ogg" | "wav" | "mp3" | "aac" | "flac" | "aiff";

export class UnsupportedAudioError extends Error {}

export function sniffAudio(buf: Uint8Array): AudioKind | null {
  if (buf.length < 12) return null;
  const ascii = (start: number, end: number) => String.fromCharCode(...buf.subarray(start, end));
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "webm";
  if (["ftyp", "styp", "moov", "moof"].includes(ascii(4, 8))) return "mp4";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "wav";
  if (ascii(0, 4) === "FORM" && ["AIFF", "AIFC"].includes(ascii(8, 12))) return "aiff";
  if (ascii(0, 4) === "fLaC") return "flac";
  if (ascii(0, 3) === "ID3") return "mp3";
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    // Frame sync. Layer bits 00 means ADTS AAC, anything else is MPEG audio.
    return (buf[1] & 0x06) === 0 ? "aac" : "mp3";
  }
  return null;
}

export function kindFromMime(mime: string | undefined): AudioKind | null {
  const base = (mime ?? "").split(";")[0].trim().toLowerCase();
  switch (base) {
    case "audio/webm":
    case "video/webm":
      return "webm";
    case "audio/mp4":
    case "video/mp4":
    case "audio/x-m4a":
    case "audio/m4a":
      return "mp4";
    case "audio/aac":
    case "audio/x-aac":
      return "aac";
    case "audio/ogg":
    case "audio/opus":
      return "ogg";
    case "audio/wav":
    case "audio/wave":
    case "audio/x-wav":
      return "wav";
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/flac":
      return "flac";
    case "audio/aiff":
    case "audio/x-aiff":
      return "aiff";
    default:
      return null;
  }
}

/** Magic bytes win; the Content-Type header is the fallback. */
export function detectAudio(buf: Uint8Array, mime?: string): AudioKind {
  const kind = sniffAudio(buf) ?? kindFromMime(mime);
  if (!kind) {
    throw new UnsupportedAudioError(`Unsupported audio upload (Content-Type "${mime ?? "none"}")`);
  }
  return kind;
}

export const EXTENSIONS: Record<AudioKind, string> = {
  webm: "webm",
  mp4: "m4a",
  ogg: "ogg",
  wav: "wav",
  mp3: "mp3",
  aac: "aac",
  flac: "flac",
  aiff: "aiff",
};

/** Seconds of audio in a 16-bit PCM WAV, read from its header. */
export function wavDurationSeconds(wav: Buffer): number {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF") return 0;
  // Walk chunks to find fmt and data; ffmpeg may add a LIST chunk.
  let offset = 12;
  let byteRate = 0;
  let dataBytes = 0;
  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4);
    let size = wav.readUInt32LE(offset + 4);
    if (id === "fmt ") byteRate = wav.readUInt32LE(offset + 16);
    if (id === "data") {
      // ffmpeg writes 0xFFFFFFFF when piping; fall back to what is actually there.
      if (size === 0xffffffff || offset + 8 + size > wav.length) size = wav.length - offset - 8;
      dataBytes = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  return byteRate ? dataBytes / byteRate : 0;
}

export interface ConvertedAudio {
  kind: AudioKind;
  wav: Buffer;
  seconds: number;
}

/** Wraps ffmpeg. Temp files rather than pipes: MP4 input may need seeking. */
export class AudioTools {
  ffmpeg: string;
  run: Runner;
  constructor(ffmpeg: string, run: Runner) {
    this.ffmpeg = ffmpeg;
    this.run = run;
  }

  async toWhisperWav(input: Buffer, mime?: string): Promise<ConvertedAudio> {
    const kind = detectAudio(input, mime);
    const wav = await this.transcode(input, EXTENSIONS[kind], "wav", [
      "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
    ]);
    return { kind, wav, seconds: wavDurationSeconds(wav) };
  }

  /** Re-encode speech for playback. MP3 plays in Chromium builds without AAC and in Safari. */
  async encodeSpeech(input: Buffer, inputExt: string, format: "mp3" | "wav"): Promise<Buffer> {
    if (format === "wav") return this.transcode(input, inputExt, "wav", ["-ac", "1", "-c:a", "pcm_s16le"]);
    return this.transcode(input, inputExt, "mp3", ["-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k"]);
  }

  async transcode(input: Buffer, inExt: string, outExt: string, codecArgs: string[]): Promise<Buffer> {
    const dir = await mkdtemp(path.join(tmpdir(), "hermes-ptt-"));
    try {
      const inPath = path.join(dir, `in.${inExt}`);
      const outPath = path.join(dir, `out.${outExt}`);
      await writeFile(inPath, input);
      await this.run(
        this.ffmpeg,
        ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", inPath, "-vn", ...codecArgs, outPath],
        { timeoutMs: 60_000 },
      );
      return await readFile(outPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
