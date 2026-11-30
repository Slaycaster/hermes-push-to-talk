import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { ROOT, TOKEN, testConfig } from "./helpers.ts";

const base = { ACCESS_TOKEN: TOKEN, HERMES_API_KEY: "k" };

function problems(env: Record<string, string>): string[] {
  try {
    loadConfig(env, ROOT);
    return [];
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    return e.problems;
  }
}

test("refuses to start without an access token", () => {
  assert.match(problems({ HERMES_API_KEY: "k" }).join(), /ACCESS_TOKEN is required/);
});

test("refuses a short access token", () => {
  assert.match(problems({ ...base, ACCESS_TOKEN: "short-secret" }).join(), /at least 32/);
});

test("refuses the placeholder from .env.example", () => {
  assert.match(problems({ ...base, ACCESS_TOKEN: "replace-me-with-npm-run-token-xxxxxxxx" }).join(), /placeholder/);
});

test("requires the Hermes API key", () => {
  assert.match(problems({ ACCESS_TOKEN: TOKEN }).join(), /HERMES_API_KEY/);
});

test("defaults are local and safe", () => {
  const c = testConfig();
  assert.equal(c.host, "127.0.0.1");
  assert.equal(c.cookieSecure, true);
  assert.equal(c.stt.provider, "whispercpp");
  assert.equal(c.stt.url, "http://127.0.0.1:8178/inference");
  assert.equal(c.stt.language, "auto");
  assert.equal(c.tts.provider, "say");
  assert.equal(c.hermes.url, "http://127.0.0.1:8642");
  assert.equal(c.hermes.sessionRotate, "daily");
  assert.equal(c.telegram.enabled, false);
  assert.ok(c.hermes.systemPrompt.length > 20);
});

test("an empty HERMES_SYSTEM_PROMPT turns the voice prompt off", () => {
  assert.equal(testConfig({ HERMES_SYSTEM_PROMPT: "" }).hermes.systemPrompt, "");
});

test("openai STT and TTS need a URL", () => {
  assert.match(problems({ ...base, STT_PROVIDER: "openai" }).join(), /STT_URL/);
  assert.match(problems({ ...base, TTS_PROVIDER: "openai" }).join(), /TTS_URL/);
  assert.match(problems({ ...base, TTS_PROVIDER: "piper" }).join(), /PIPER_MODEL/);
});

test("rejects unknown providers and bad numbers", () => {
  const p = problems({ ...base, TTS_PROVIDER: "robot", PORT: "abc" }).join();
  assert.match(p, /TTS_PROVIDER/);
  assert.match(p, /PORT/);
});

test("telegram mirror turns on with both token and chat id", () => {
  assert.equal(testConfig({ TELEGRAM_BOT_TOKEN: "1:abc", TELEGRAM_CHAT_ID: "42" }).telegram.enabled, true);
  assert.match(problems({ ...base, TELEGRAM_MIRROR: "true", TELEGRAM_BOT_TOKEN: "1:abc" }).join(), /TELEGRAM_CHAT_ID/);
});

test("validates the session id", () => {
  assert.match(problems({ ...base, HERMES_SESSION_ID: "has spaces" }).join(), /HERMES_SESSION_ID/);
});
