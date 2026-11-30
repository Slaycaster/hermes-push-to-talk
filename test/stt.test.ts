import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanTranscript, createStt, OpenAiStt, WhisperCppStt } from "../src/stt.ts";
import { fakeFetch, testConfig } from "./helpers.ts";

const wav = Buffer.from("RIFF....WAVEfake");

test("whisper.cpp adapter posts the WAV with language and prompt", async () => {
  const cfg = testConfig({ STT_LANGUAGE: "tl", STT_PROMPT: "Taglish" }).stt;
  const { fn, calls } = fakeFetch(() => Response.json({ text: "  Kumusta,  ano ang schedule ko bukas? \n" }));
  const stt = new WhisperCppStt(cfg, fn);
  assert.equal(await stt.transcribe(wav), "Kumusta, ano ang schedule ko bukas?");
  assert.equal(calls[0].url, "http://127.0.0.1:8178/inference");
  const form = calls[0].init.body as FormData;
  assert.equal(form.get("language"), "tl");
  assert.equal(form.get("prompt"), "Taglish");
  assert.equal(form.get("response_format"), "json");
  const file = form.get("file") as File;
  assert.equal(file.type, "audio/wav");
  assert.equal(file.size, wav.length);
});

test("whisper.cpp adapter sends auto by default", async () => {
  const { fn, calls } = fakeFetch(() => Response.json({ text: "hello" }));
  await new WhisperCppStt(testConfig().stt, fn).transcribe(wav);
  assert.equal((calls[0].init.body as FormData).get("language"), "auto");
});

test("OpenAI-compatible adapter uses /audio/transcriptions, model and bearer key", async () => {
  const cfg = testConfig({ STT_PROVIDER: "openai", STT_URL: "https://stt.example/v1/", STT_API_KEY: "sk-x", STT_MODEL: "whisper-large-v3-turbo" }).stt;
  const { fn, calls } = fakeFetch(() => Response.json({ text: "hi there" }));
  const stt = createStt(cfg, fn);
  assert.ok(stt instanceof OpenAiStt);
  assert.equal(await stt.transcribe(wav), "hi there");
  assert.equal(calls[0].url, "https://stt.example/v1/audio/transcriptions");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer sk-x");
  const form = calls[0].init.body as FormData;
  assert.equal(form.get("model"), "whisper-large-v3-turbo");
  assert.equal(form.get("language"), null, "auto means: let the server detect");
});

test("OpenAI-compatible adapter passes an explicit language", async () => {
  const cfg = testConfig({ STT_PROVIDER: "openai", STT_URL: "http://x/v1", STT_LANGUAGE: "en" }).stt;
  const { fn, calls } = fakeFetch(() => Response.json({ text: "ok" }));
  await createStt(cfg, fn).transcribe(wav);
  assert.equal((calls[0].init.body as FormData).get("language"), "en");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, undefined);
});

test("HTTP errors throw with the status", async () => {
  const { fn } = fakeFetch(() => new Response("model not loaded", { status: 500 }));
  await assert.rejects(new WhisperCppStt(testConfig().stt, fn).transcribe(wav), /HTTP 500/);
});

test("cleanTranscript drops silence markers and stock hallucinations", () => {
  assert.equal(cleanTranscript("[BLANK_AUDIO]"), "");
  assert.equal(cleanTranscript(" (wind blowing) [Music] "), "");
  assert.equal(cleanTranscript("♪♪"), "");
  assert.equal(cleanTranscript("Thanks for watching!"), "");
  assert.equal(cleanTranscript("Thank you."), "Thank you.");
  assert.equal(cleanTranscript("Call  mom\nlater"), "Call mom later");
});
