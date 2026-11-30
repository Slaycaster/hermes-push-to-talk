// Reads settings from the environment (.env is loaded by server.ts) and refuses
// to start with a missing or weak access token.

import path from "node:path";

export type SttProvider = "whispercpp" | "openai";
export type TtsProvider = "say" | "piper" | "openai" | "none";

export interface Config {
  host: string;
  port: number;
  accessToken: string;
  cookieSecure: boolean;
  trustProxy: boolean;
  publicDir: string;
  ffmpegBin: string;
  maxUploadBytes: number;
  maxRecordSeconds: number;
  historySize: number;
  hermes: {
    url: string;
    apiKey: string;
    model: string;
    sessionId: string;
    sessionRotate: "never" | "daily";
    sessionKey: string;
    systemPrompt: string;
    timeoutMs: number;
  };
  stt: {
    provider: SttProvider;
    url: string;
    apiKey: string;
    model: string;
    language: string;
    prompt: string;
    timeoutMs: number;
  };
  tts: {
    provider: TtsProvider;
    format: "mp3" | "wav";
    maxChars: number;
    sayBin: string;
    sayVoice: string;
    sayRate: string;
    piperBin: string;
    piperModel: string;
    url: string;
    apiKey: string;
    model: string;
    voice: string;
    timeoutMs: number;
  };
  telegram: {
    enabled: boolean;
    botToken: string;
    chatId: string;
    apiUrl: string;
    label: string;
  };
}

export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join("\n  - ")}`);
    this.problems = problems;
  }
}

export const MIN_TOKEN_LENGTH = 32;

const DEFAULT_SYSTEM_PROMPT =
  "This message comes from a push-to-talk voice page, often used while driving. " +
  "Your reply will be read aloud. Answer in short spoken sentences. " +
  "No markdown, no tables, no lists, no URLs, no citations or source markers. Ask before doing anything that sends, deletes or pays.";

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env, rootDir: string = process.cwd()): Config {
  const problems: string[] = [];
  const str = (name: string, fallback = ""): string => (env[name] ?? fallback).trim();
  const int = (name: string, fallback: number): number => {
    const raw = str(name);
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
      problems.push(`${name} must be a whole number, got "${raw}"`);
      return fallback;
    }
    return n;
  };
  const bool = (name: string, fallback: boolean): boolean => {
    const raw = str(name).toLowerCase();
    if (!raw) return fallback;
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
    problems.push(`${name} must be true or false, got "${raw}"`);
    return fallback;
  };
  const oneOf = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const raw = str(name, fallback).toLowerCase();
    if ((allowed as readonly string[]).includes(raw)) return raw as T;
    problems.push(`${name} must be one of ${allowed.join(", ")}, got "${raw}"`);
    return fallback;
  };
  const trimSlash = (s: string) => s.replace(/\/+$/, "");

  const accessToken = str("ACCESS_TOKEN");
  if (!accessToken) {
    problems.push("ACCESS_TOKEN is required. Run `npm run token` to make one.");
  } else if (accessToken.length < MIN_TOKEN_LENGTH) {
    problems.push(`ACCESS_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters. Run \`npm run token\`.`);
  } else if (/changeme|example|replace/i.test(accessToken)) {
    problems.push("ACCESS_TOKEN still holds the placeholder from .env.example. Run `npm run token`.");
  }

  const hermesKey = str("HERMES_API_KEY");
  if (!hermesKey) problems.push("HERMES_API_KEY is required (the API_SERVER_KEY you set in ~/.hermes/.env).");

  const sttProvider = oneOf<SttProvider>("STT_PROVIDER", ["whispercpp", "openai"], "whispercpp");
  const ttsProvider = oneOf<TtsProvider>("TTS_PROVIDER", ["say", "piper", "openai", "none"], "say");

  const sttUrl = trimSlash(
    str("STT_URL", sttProvider === "whispercpp" ? "http://127.0.0.1:8178/inference" : ""),
  );
  if (sttProvider === "openai" && !sttUrl) {
    problems.push("STT_URL is required when STT_PROVIDER=openai (for example https://api.openai.com/v1).");
  }

  const ttsUrl = trimSlash(str("TTS_URL"));
  if (ttsProvider === "openai" && !ttsUrl) {
    problems.push("TTS_URL is required when TTS_PROVIDER=openai (for example http://127.0.0.1:8880/v1 for Kokoro).");
  }
  const piperModel = str("PIPER_MODEL");
  if (ttsProvider === "piper" && !piperModel) {
    problems.push("PIPER_MODEL is required when TTS_PROVIDER=piper (path to a .onnx voice).");
  }

  const botToken = str("TELEGRAM_BOT_TOKEN");
  const chatId = str("TELEGRAM_CHAT_ID");
  const mirror = bool("TELEGRAM_MIRROR", Boolean(botToken && chatId));
  if (mirror && (!botToken || !chatId)) {
    problems.push("TELEGRAM_MIRROR is on but TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing.");
  }

  const sessionRotate = oneOf("HERMES_SESSION_ROTATE", ["never", "daily"] as const, "daily");

  const config: Config = {
    host: str("HOST", "127.0.0.1"),
    port: int("PORT", 8765),
    accessToken,
    cookieSecure: bool("COOKIE_SECURE", true),
    trustProxy: bool("TRUST_PROXY", true),
    publicDir: path.resolve(rootDir, str("PUBLIC_DIR", "public")),
    ffmpegBin: str("FFMPEG_BIN", "ffmpeg"),
    maxUploadBytes: int("MAX_UPLOAD_MB", 15) * 1024 * 1024,
    maxRecordSeconds: int("MAX_RECORD_SECONDS", 60),
    historySize: int("HISTORY_SIZE", 8),
    hermes: {
      url: trimSlash(str("HERMES_URL", "http://127.0.0.1:8642")),
      apiKey: hermesKey,
      model: str("HERMES_MODEL", "hermes-agent"),
      sessionId: str("HERMES_SESSION_ID", "push-to-talk"),
      sessionRotate,
      sessionKey: str("HERMES_SESSION_KEY", "push-to-talk"),
      systemPrompt: env.HERMES_SYSTEM_PROMPT === undefined ? DEFAULT_SYSTEM_PROMPT : env.HERMES_SYSTEM_PROMPT.trim(),
      timeoutMs: int("HERMES_TIMEOUT_SECONDS", 600) * 1000,
    },
    stt: {
      provider: sttProvider,
      url: sttUrl,
      apiKey: str("STT_API_KEY"),
      model: str("STT_MODEL", "whisper-1"),
      language: str("STT_LANGUAGE", "auto").toLowerCase(),
      prompt: str("STT_PROMPT"),
      timeoutMs: int("STT_TIMEOUT_SECONDS", 120) * 1000,
    },
    tts: {
      provider: ttsProvider,
      format: oneOf("TTS_FORMAT", ["mp3", "wav"] as const, "mp3"),
      maxChars: int("TTS_MAX_CHARS", 1200),
      sayBin: str("SAY_BIN", "say"),
      sayVoice: str("SAY_VOICE"),
      sayRate: str("SAY_RATE"),
      piperBin: str("PIPER_BIN", "piper"),
      piperModel,
      url: ttsUrl,
      apiKey: str("TTS_API_KEY"),
      model: str("TTS_MODEL", "kokoro"),
      voice: str("TTS_VOICE", "af_heart"),
      timeoutMs: int("TTS_TIMEOUT_SECONDS", 120) * 1000,
    },
    telegram: {
      enabled: mirror,
      botToken,
      chatId,
      apiUrl: trimSlash(str("TELEGRAM_API_URL", "https://api.telegram.org")),
      label: str("TELEGRAM_LABEL", "Voice"),
    },
  };

  if (config.port < 1 || config.port > 65535) problems.push("PORT must be between 1 and 65535.");
  if (config.maxRecordSeconds < 5) problems.push("MAX_RECORD_SECONDS must be at least 5.");
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(config.hermes.sessionId)) {
    problems.push("HERMES_SESSION_ID may use only letters, digits, dot, dash, underscore and colon (max 100).");
  }
  if (config.hermes.sessionKey.length > 256 || /[\r\n\0]/.test(config.hermes.sessionKey)) {
    problems.push("HERMES_SESSION_KEY must be one line of at most 256 characters.");
  }

  if (problems.length) throw new ConfigError(problems);
  return config;
}
