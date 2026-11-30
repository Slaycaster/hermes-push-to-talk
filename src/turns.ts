// One "turn" = audio (or text) in, spoken reply out. Turns run in the background
// and the page polls their status. Polling keeps every request short, so a slow
// agent turn never hits a tunnel's response timeout (Cloudflare cuts at ~100 s).

import { randomUUID } from "node:crypto";
import type { AudioTools } from "./audio.ts";
import type { HermesClient } from "./hermes.ts";
import type { Stt } from "./stt.ts";
import type { TelegramMirror } from "./telegram.ts";
import { speakableText, type Speech, type Tts } from "./tts.ts";

export type TurnStatus = "transcribing" | "thinking" | "voicing" | "done" | "empty" | "error";

export interface Turn {
  id: string;
  createdAt: number;
  status: TurnStatus;
  transcript?: string;
  reply?: string;
  tool?: string;
  error?: string;
  speech?: Speech;
  speechError?: string;
}

export interface PublicTurn {
  id: string;
  status: TurnStatus;
  transcript?: string;
  reply?: string;
  tool?: string;
  error?: string;
  hasAudio: boolean;
  speechError?: string;
}

export interface HistoryEntry {
  id: string;
  at: number;
  transcript: string;
  reply: string;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface TurnDeps {
  audio: AudioTools;
  stt: Stt;
  hermes: HermesClient;
  tts: Tts;
  ttsMaxChars: number;
  mirror?: TelegramMirror;
  historySize: number;
  log: Logger;
  minSeconds?: number;
}

const KEEP_MS = 15 * 60_000;

export class TurnManager {
  deps: TurnDeps;
  turns = new Map<string, Turn>();
  log: HistoryEntry[] = [];
  constructor(deps: TurnDeps) {
    this.deps = deps;
  }

  startFromAudio(audio: Buffer, mime: string | undefined): Turn {
    const turn = this.create("transcribing");
    void this.run(turn, async () => {
      const converted = await this.deps.audio.toWhisperWav(audio, mime);
      this.deps.log.info(`turn ${short(turn.id)}: ${converted.kind} upload, ${converted.seconds.toFixed(1)} s`);
      if (converted.seconds < (this.deps.minSeconds ?? 0.3)) return "";
      return this.deps.stt.transcribe(converted.wav);
    });
    return turn;
  }

  startFromText(text: string): Turn {
    const turn = this.create("thinking");
    void this.run(turn, async () => text.trim());
    return turn;
  }

  get(id: string): Turn | undefined {
    return this.turns.get(id);
  }

  history(): HistoryEntry[] {
    return [...this.log];
  }

  create(status: TurnStatus): Turn {
    this.prune();
    const turn: Turn = { id: randomUUID(), createdAt: Date.now(), status };
    this.turns.set(turn.id, turn);
    return turn;
  }

  async run(turn: Turn, getText: () => Promise<string>): Promise<void> {
    const started = Date.now();
    try {
      const text = await getText();
      if (!text) {
        turn.status = "empty";
        return;
      }
      turn.transcript = text;
      turn.status = "thinking";

      const reply = await this.deps.hermes.ask(text, {
        idempotencyKey: `ptt-${turn.id}`,
        onTool: (label) => {
          turn.tool = label;
        },
      });
      turn.reply = reply.text;
      turn.tool = undefined;
      this.remember(turn);

      turn.status = "voicing";
      const mirrored = this.mirror(turn);
      try {
        const speech = await this.deps.tts.synthesize(speakableText(reply.text, this.deps.ttsMaxChars));
        if (speech) turn.speech = speech;
      } catch (e) {
        // The reply still shows on screen; say why there is no audio.
        turn.speechError = message(e);
        this.deps.log.error(`turn ${short(turn.id)}: speech failed: ${turn.speechError}`);
      }
      turn.status = "done";
      await mirrored;
      this.deps.log.info(`turn ${short(turn.id)}: done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    } catch (e) {
      turn.status = "error";
      turn.error = message(e);
      this.deps.log.error(`turn ${short(turn.id)}: ${turn.error}`);
    }
  }

  async mirror(turn: Turn): Promise<void> {
    if (!this.deps.mirror || !turn.transcript || !turn.reply) return;
    try {
      await this.deps.mirror.send(turn.transcript, turn.reply);
    } catch (e) {
      this.deps.log.warn(`turn ${short(turn.id)}: ${message(e)}`);
    }
  }

  remember(turn: Turn): void {
    this.log.push({ id: turn.id, at: Date.now(), transcript: turn.transcript ?? "", reply: turn.reply ?? "" });
    while (this.log.length > this.deps.historySize) this.log.shift();
  }

  prune(): void {
    const cutoff = Date.now() - KEEP_MS;
    for (const [id, t] of this.turns) if (t.createdAt < cutoff) this.turns.delete(id);
  }
}

export function toPublic(turn: Turn): PublicTurn {
  return {
    id: turn.id,
    status: turn.status,
    transcript: turn.transcript,
    reply: turn.reply,
    tool: turn.tool,
    error: turn.error,
    hasAudio: Boolean(turn.speech),
    speechError: turn.speechError,
  };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function short(id: string): string {
  return id.slice(0, 8);
}
