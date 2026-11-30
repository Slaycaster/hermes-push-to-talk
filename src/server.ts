// Entry point: `npm start` (or `node src/server.ts`).

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { createHandler } from "./app.ts";
import { AudioTools } from "./audio.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { runCommand } from "./exec.ts";
import { HermesClient } from "./hermes.ts";
import { createStt } from "./stt.ts";
import { TelegramMirror } from "./telegram.ts";
import { createTts } from "./tts.ts";
import { TurnManager, type Logger } from "./turns.ts";

const root = path.resolve(import.meta.dirname, "..");
const envFile = process.env.ENV_FILE ?? path.join(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

let config;
try {
  config = loadConfig(process.env, root);
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message);
    console.error("\nCopy .env.example to .env and fill it in. The server will not start without auth.");
    process.exit(1);
  }
  throw e;
}

const stamp = () => new Date().toISOString();
const log: Logger = {
  info: (m) => console.log(`${stamp()} ${m}`),
  warn: (m) => console.warn(`${stamp()} WARN ${m}`),
  error: (m) => console.error(`${stamp()} ERROR ${m}`),
};

const audio = new AudioTools(config.ffmpegBin, runCommand);
const hermes = new HermesClient(config.hermes);
const turns = new TurnManager({
  audio,
  stt: createStt(config.stt),
  hermes,
  tts: createTts(config.tts, runCommand, audio),
  ttsMaxChars: config.tts.maxChars,
  mirror: config.telegram.enabled ? new TelegramMirror(config.telegram) : undefined,
  historySize: config.historySize,
  log,
});

const server = createServer(createHandler({ config, turns }));
server.requestTimeout = 120_000;
server.listen(config.port, config.host, () => {
  log.info(`hermes-push-to-talk listening on http://${config.host}:${config.port}`);
  log.info(
    `STT ${config.stt.provider} (${config.stt.language}), TTS ${config.tts.provider}, ` +
      `Hermes ${config.hermes.url} session ${hermes.sessionId()}, Telegram mirror ${config.telegram.enabled ? "on" : "off"}`,
  );
  if (config.host !== "127.0.0.1" && config.host !== "localhost" && config.host !== "::1") {
    log.warn(`bound to ${config.host}: anyone on that network can reach the login page. Prefer 127.0.0.1 behind a tunnel.`);
  }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log.info(`${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
