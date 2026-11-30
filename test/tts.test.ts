import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { AudioTools } from "../src/audio.ts";
import type { Runner } from "../src/exec.ts";
import { createTts, NoTts, OpenAiTts, PiperTts, SayTts, speakableText } from "../src/tts.ts";
import { fakeFetch, testConfig } from "./helpers.ts";

/** Fake say/piper/ffmpeg: writes a recognizable file wherever the command was told to write. */
function fakeRunner() {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  const run: Runner = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input?.toString() });
    const outFlag = ["-o", "--output_file"].find((f) => args.includes(f));
    const out = outFlag ? args[args.indexOf(outFlag) + 1] : args[args.length - 1];
    await writeFile(out, Buffer.from(cmd === "ffmpeg" ? "ID3encoded" : "raw-audio"));
    return { stdout: Buffer.alloc(0), stderr: "" };
  };
  return { run, calls };
}

test("speakableText strips markdown, links and code", () => {
  const out = speakableText(
    "## Today\n\n- **Dentist** at 3pm\n- Call [the bank](https://bank.example/x)\n\n```js\nconsole.log(1)\n```\nSee https://example.com/page for more.",
    0,
  );
  assert.doesNotMatch(out, /[#*`\[\]]|https?:/);
  assert.match(out, /Dentist at 3pm/);
  assert.match(out, /Call the bank/);
  assert.match(out, /code block on screen/);
  assert.match(out, /a link/);
});

test("speakableText cuts long replies at a sentence", () => {
  const long = "First sentence here. ".repeat(100);
  const out = speakableText(long, 200);
  assert.ok(out.length < 260);
  assert.match(out, /here\. The rest is on screen\.$/);
});

test("say adapter writes text to a file, then encodes to mp3", async () => {
  const cfg = testConfig({ SAY_VOICE: "Samantha", SAY_RATE: "190" }).tts;
  const { run, calls } = fakeRunner();
  const tts = new SayTts(cfg, run, new AudioTools("ffmpeg", run));
  const out = await tts.synthesize("Hello there");
  assert.ok(out);
  assert.equal(out.mime, "audio/mpeg");
  assert.equal(out.audio.toString(), "ID3encoded");
  assert.equal(calls[0].cmd, "say");
  assert.deepEqual(calls[0].args.slice(0, 4), ["-r", "190", "-v", "Samantha"]);
  assert.ok(calls[0].args.includes("-f"), "text goes in a file, not on the command line");
  assert.ok(!calls[0].args.includes("Hello there"));
  assert.equal(calls[1].cmd, "ffmpeg");
  assert.ok(calls[1].args.includes("libmp3lame"));
});

test("say adapter can return wav", async () => {
  const cfg = testConfig({ TTS_FORMAT: "wav" }).tts;
  const { run, calls } = fakeRunner();
  const out = await new SayTts(cfg, run, new AudioTools("ffmpeg", run)).synthesize("Hi");
  assert.equal(out?.mime, "audio/wav");
  assert.ok(calls[1].args.includes("pcm_s16le"));
});

test("piper adapter passes text on stdin", async () => {
  const cfg = testConfig({ TTS_PROVIDER: "piper", PIPER_MODEL: "/models/voice.onnx" }).tts;
  const { run, calls } = fakeRunner();
  const tts = createTts(cfg, run, new AudioTools("ffmpeg", run));
  assert.ok(tts instanceof PiperTts);
  await tts.synthesize("Magandang umaga");
  assert.equal(calls[0].cmd, "piper");
  assert.equal(calls[0].input, "Magandang umaga");
  assert.deepEqual(calls[0].args.slice(0, 2), ["--model", "/models/voice.onnx"]);
});

test("OpenAI-compatible adapter posts JSON to /audio/speech", async () => {
  const cfg = testConfig({ TTS_PROVIDER: "openai", TTS_URL: "http://127.0.0.1:8880/v1", TTS_VOICE: "af_bella" }).tts;
  const { fn, calls } = fakeFetch(() => new Response(new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3])));
  const tts = createTts(cfg, fakeRunner().run, new AudioTools("ffmpeg", fakeRunner().run), fn);
  assert.ok(tts instanceof OpenAiTts);
  const out = await tts.synthesize("Hi");
  assert.equal(out?.mime, "audio/mpeg");
  assert.equal(out?.audio.length, 6);
  assert.equal(calls[0].url, "http://127.0.0.1:8880/v1/audio/speech");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { model: "kokoro", voice: "af_bella", input: "Hi", response_format: "mp3" });
});

test("OpenAI-compatible adapter reports HTTP errors", async () => {
  const cfg = testConfig({ TTS_PROVIDER: "openai", TTS_URL: "http://x/v1" }).tts;
  const { fn } = fakeFetch(() => new Response("bad voice", { status: 400 }));
  await assert.rejects(new OpenAiTts(cfg, fn).synthesize("Hi"), /HTTP 400/);
});

test("none adapter returns no audio", async () => {
  assert.equal(await new NoTts().synthesize(), null);
  const cfg = testConfig({ TTS_PROVIDER: "none" }).tts;
  assert.ok(createTts(cfg, fakeRunner().run, new AudioTools("ffmpeg", fakeRunner().run)) instanceof NoTts);
});

