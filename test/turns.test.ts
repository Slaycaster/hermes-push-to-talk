import assert from "node:assert/strict";
import { test } from "node:test";
import type { AudioTools } from "../src/audio.ts";
import type { HermesClient } from "../src/hermes.ts";
import type { TelegramMirror } from "../src/telegram.ts";
import type { Tts } from "../src/tts.ts";
import { TurnManager, toPublic, type Turn, type TurnDeps } from "../src/turns.ts";
import { silentLog } from "./helpers.ts";

function deps(over: Partial<TurnDeps> = {}) {
  const asked: string[] = [];
  const mirrored: string[][] = [];
  const spoken: string[] = [];
  const d: TurnDeps = {
    audio: { toWhisperWav: async () => ({ kind: "webm", wav: Buffer.from("wav"), seconds: 2 }) } as unknown as AudioTools,
    stt: { transcribe: async () => "what is on my calendar" },
    hermes: {
      ask: async (text: string, opts?: { onTool?: (l: string) => void }) => {
        asked.push(text);
        opts?.onTool?.("calendar");
        return { text: "**Dentist** at 3.", finishReason: "stop", sessionId: "s" };
      },
    } as unknown as HermesClient,
    tts: { synthesize: async (t: string) => { spoken.push(t); return { audio: Buffer.from("mp3"), mime: "audio/mpeg" }; } },
    ttsMaxChars: 1000,
    mirror: { send: async (a: string, b: string) => { mirrored.push([a, b]); } } as unknown as TelegramMirror,
    historySize: 2,
    log: silentLog,
    ...over,
  };
  return { d, asked, mirrored, spoken };
}

async function settle(m: TurnManager, turn: Turn): Promise<Turn> {
  for (let i = 0; i < 100; i++) {
    const t = m.get(turn.id)!;
    if (["done", "empty", "error"].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("turn never settled");
}

test("audio turn: transcribe, ask Hermes, speak, mirror, remember", async () => {
  const { d, asked, mirrored, spoken } = deps();
  const m = new TurnManager(d);
  const t = await settle(m, m.startFromAudio(Buffer.from("webm"), "audio/webm"));
  assert.equal(t.status, "done");
  assert.equal(t.transcript, "what is on my calendar");
  assert.equal(t.reply, "**Dentist** at 3.");
  assert.deepEqual(asked, ["what is on my calendar"]);
  assert.deepEqual(spoken, ["Dentist at 3."], "markdown is stripped before speaking");
  assert.deepEqual(mirrored, [["what is on my calendar", "**Dentist** at 3."]]);
  assert.equal(toPublic(t).hasAudio, true);
  assert.equal("speech" in toPublic(t), false, "audio bytes are not in the JSON");
  assert.equal(m.history().length, 1);
});

test("silence never reaches Hermes", async () => {
  const { d, asked } = deps({ stt: { transcribe: async () => "" } });
  const m = new TurnManager(d);
  const t = await settle(m, m.startFromAudio(Buffer.from("x"), "audio/webm"));
  assert.equal(t.status, "empty");
  assert.equal(asked.length, 0);
});

test("very short audio is treated as empty without calling STT", async () => {
  let sttCalls = 0;
  const { d } = deps({
    audio: { toWhisperWav: async () => ({ kind: "mp4", wav: Buffer.from("w"), seconds: 0.1 }) } as unknown as AudioTools,
    stt: { transcribe: async () => { sttCalls++; return "x"; } },
  });
  const m = new TurnManager(d);
  assert.equal((await settle(m, m.startFromAudio(Buffer.from("x"), "audio/mp4"))).status, "empty");
  assert.equal(sttCalls, 0);
});

test("a Hermes failure ends the turn with an error", async () => {
  const { d } = deps({ hermes: { ask: async () => { throw new Error("Hermes error 401"); } } as unknown as HermesClient });
  const m = new TurnManager(d);
  const t = await settle(m, m.startFromText("hi"));
  assert.equal(t.status, "error");
  assert.match(t.error!, /401/);
});

test("a TTS failure still delivers the text reply", async () => {
  const tts: Tts = { synthesize: async () => { throw new Error("say not found"); } };
  const { d } = deps({ tts });
  const m = new TurnManager(d);
  const t = await settle(m, m.startFromText("hi"));
  assert.equal(t.status, "done");
  assert.equal(t.reply, "**Dentist** at 3.");
  assert.equal(toPublic(t).hasAudio, false);
  assert.match(t.speechError!, /say not found/);
});

test("a Telegram failure does not break the turn", async () => {
  const { d } = deps({ mirror: { send: async () => { throw new Error("chat not found"); } } as unknown as TelegramMirror });
  const m = new TurnManager(d);
  assert.equal((await settle(m, m.startFromText("hi"))).status, "done");
});

test("history keeps only the newest entries", async () => {
  const { d } = deps();
  const m = new TurnManager(d);
  for (const q of ["one", "two", "three"]) await settle(m, m.startFromText(q));
  assert.deepEqual(m.history().map((h) => h.transcript), ["two", "three"]);
});
