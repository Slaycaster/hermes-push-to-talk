// End-to-end check against a running server, no microphone needed.
//
//   npm run smoke -- path/to/recording.webm      # audio in, as a browser would send it
//   npm run smoke -- --text "what time is it"    # skip speech to text
//
// Reads BASE_URL (default http://127.0.0.1:$PORT) and ACCESS_TOKEN from the
// environment or .env. Saves the spoken reply next to the input as reply.<ext>.

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { kindFromMime, sniffAudio } from "../src/audio.ts";

const root = path.resolve(import.meta.dirname, "..");
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));

const base = (process.env.BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8765}`).replace(/\/+$/, "");
const token = process.env.ACCESS_TOKEN ?? "";
const args = process.argv.slice(2);
if (!token || !args.length) {
  console.error("usage: npm run smoke -- <audio file> | --text \"question\"   (needs ACCESS_TOKEN)");
  process.exit(2);
}

const MIMES: Record<string, string> = {
  webm: "audio/webm;codecs=opus",
  mp4: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  flac: "audio/flac",
  aiff: "audio/aiff",
};

const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "X-PTT": "1" };
let body: BodyInit;
let outDir = process.cwd();
if (args[0] === "--text") {
  headers["Content-Type"] = "application/json";
  body = JSON.stringify({ text: args.slice(1).join(" ") });
} else {
  const file = await readFile(args[0]);
  const kind = sniffAudio(file) ?? kindFromMime(undefined);
  headers["Content-Type"] = kind ? MIMES[kind] : "application/octet-stream";
  body = new Uint8Array(file);
  outDir = path.dirname(path.resolve(args[0]));
  console.log(`uploading ${args[0]} as ${headers["Content-Type"]} (${file.length} bytes)`);
}

const t0 = Date.now();
const res = await fetch(`${base}/api/turn`, { method: "POST", headers, body });
const turn = (await res.json()) as { id: string; error?: string };
if (!res.ok) {
  console.error(`upload failed: ${res.status} ${turn.error}`);
  process.exit(1);
}

let last = "";
for (;;) {
  await new Promise((r) => setTimeout(r, 500));
  const r = await fetch(`${base}/api/turn/${turn.id}`, { headers });
  const t = (await r.json()) as {
    status: string; transcript?: string; reply?: string; tool?: string; error?: string; hasAudio: boolean; speechError?: string;
  };
  const line = `${t.status}${t.tool ? ` (${t.tool})` : ""}`;
  if (line !== last) console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${line}`);
  last = line;
  if (t.status === "error") {
    console.error(`error: ${t.error}`);
    process.exit(1);
  }
  if (t.status === "empty") {
    console.error("no speech found in the audio");
    process.exit(1);
  }
  if (t.status === "done") {
    console.log(`transcript: ${t.transcript}`);
    console.log(`reply:      ${t.reply}`);
    if (t.hasAudio) {
      const a = await fetch(`${base}/api/turn/${turn.id}/audio`, { headers });
      const ext = (a.headers.get("content-type") ?? "").includes("wav") ? "wav" : "mp3";
      const out = path.join(outDir, `reply.${ext}`);
      await writeFile(out, Buffer.from(await a.arrayBuffer()));
      console.log(`audio:      ${out}`);
    } else {
      console.log(`audio:      none${t.speechError ? ` (${t.speechError})` : ""}`);
    }
    break;
  }
}
