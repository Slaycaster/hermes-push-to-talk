import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { AudioTools, detectAudio, kindFromMime, sniffAudio, UnsupportedAudioError, wavDurationSeconds } from "../src/audio.ts";
import { runCommand, type Runner } from "../src/exec.ts";

const pad = (head: number[] | string, len = 32) => {
  const b = Buffer.alloc(len);
  (typeof head === "string" ? Buffer.from(head, "latin1") : Buffer.from(head)).copy(b);
  return b;
};

test("sniffs the formats browsers record", () => {
  assert.equal(sniffAudio(pad([0x1a, 0x45, 0xdf, 0xa3])), "webm"); // Chromium, Tesla, Android
  assert.equal(sniffAudio(pad("\0\0\0\x1cftypiso5")), "mp4"); // iOS Safari
  assert.equal(sniffAudio(pad("\0\0\0\x18ftypM4A ")), "mp4");
  assert.equal(sniffAudio(pad("OggS")), "ogg");
  assert.equal(sniffAudio(pad("RIFF\0\0\0\0WAVE")), "wav");
  assert.equal(sniffAudio(pad("FORM\0\0\0\0AIFF")), "aiff");
  assert.equal(sniffAudio(pad("ID3\x04")), "mp3");
  assert.equal(sniffAudio(pad([0xff, 0xfb, 0x90])), "mp3");
  assert.equal(sniffAudio(pad([0xff, 0xf1, 0x50])), "aac");
  assert.equal(sniffAudio(pad("fLaC")), "flac");
  assert.equal(sniffAudio(pad("hello world, not audio")), null);
  assert.equal(sniffAudio(Buffer.from("tiny")), null);
});

test("maps MIME types, codecs parameter and all", () => {
  assert.equal(kindFromMime("audio/webm;codecs=opus"), "webm");
  assert.equal(kindFromMime("video/webm"), "webm");
  assert.equal(kindFromMime("audio/mp4;codecs=mp4a.40.2"), "mp4");
  assert.equal(kindFromMime("audio/x-m4a"), "mp4");
  assert.equal(kindFromMime("audio/ogg; codecs=opus"), "ogg");
  assert.equal(kindFromMime("audio/x-wav"), "wav");
  assert.equal(kindFromMime("audio/mpeg"), "mp3");
  assert.equal(kindFromMime("text/plain"), null);
  assert.equal(kindFromMime(undefined), null);
});

test("magic bytes beat a wrong Content-Type", () => {
  assert.equal(detectAudio(pad("\0\0\0\x1cftypiso5"), "audio/webm"), "mp4");
  assert.equal(detectAudio(pad("unknown bytes here"), "audio/webm"), "webm");
  assert.throws(() => detectAudio(pad("unknown bytes here"), "text/plain"), UnsupportedAudioError);
});

test("reads WAV duration from the header", () => {
  const wav = Buffer.alloc(44 + 32000);
  wav.write("RIFF", 0, "ascii");
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt32LE(32000, 28); // byte rate: 16 kHz * 2 bytes
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(32000, 40);
  assert.equal(wavDurationSeconds(wav), 1);
  wav.writeUInt32LE(0xffffffff, 40); // ffmpeg's "unknown size"
  assert.equal(wavDurationSeconds(wav), 1);
  assert.equal(wavDurationSeconds(Buffer.from("nope")), 0);
});

test("toWhisperWav asks ffmpeg for 16 kHz mono PCM", async () => {
  const calls: string[][] = [];
  const run: Runner = async (_cmd, args) => {
    calls.push(args);
    await writeFile(args[args.length - 1], Buffer.from("RIFF"));
    return { stdout: Buffer.alloc(0), stderr: "" };
  };
  const tools = new AudioTools("ffmpeg", run);
  const out = await tools.toWhisperWav(pad([0x1a, 0x45, 0xdf, 0xa3]), "audio/webm;codecs=opus");
  assert.equal(out.kind, "webm");
  const args = calls[0];
  assert.ok(args[args.indexOf("-i") + 1].endsWith("in.webm"));
  assert.deepEqual(args.slice(args.indexOf("-ac"), args.indexOf("-ac") + 6), ["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"]);
  assert.ok(args[args.length - 1].endsWith("out.wav"));
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("real ffmpeg: converts webm/opus and mp4/aac uploads", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const tools = new AudioTools("ffmpeg", runCommand);
  // One second of tone in each browser format. The mp4 is fragmented, like Safari's MediaRecorder output.
  const cases = [
    { kind: "webm", mime: "audio/webm;codecs=opus", args: ["-c:a", "libopus", "-f", "webm"] },
    { kind: "mp4", mime: "audio/mp4", args: ["-c:a", "aac", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4"] },
  ];
  for (const c of cases) {
    const input = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", ...c.args, "pipe:1",
    ], { maxBuffer: 10 * 1024 * 1024 }).stdout;
    assert.ok(input.length > 100, `generated ${c.kind}`);
    const out = await tools.toWhisperWav(input, c.mime);
    assert.equal(out.kind, c.kind);
    assert.equal(out.wav.toString("ascii", 0, 4), "RIFF");
    assert.ok(Math.abs(out.seconds - 1) < 0.15, `${c.kind} duration ${out.seconds}`);
  }
});

test("real ffmpeg: encodes speech to mp3", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const tools = new AudioTools("ffmpeg", runCommand);
  const wav = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=0.5", "-f", "wav", "pipe:1"]).stdout;
  const mp3 = await tools.encodeSpeech(wav, "wav", "mp3");
  assert.equal(sniffAudio(mp3), "mp3");
});
