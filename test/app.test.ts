import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createHandler } from "../src/app.ts";
import type { AudioTools } from "../src/audio.ts";
import { COOKIE_NAME, FailureLimiter } from "../src/auth.ts";
import type { HermesClient } from "../src/hermes.ts";
import { TurnManager } from "../src/turns.ts";
import { silentLog, testConfig, TOKEN } from "./helpers.ts";

let server: Server;
let base = "";
let lastMime = "";

before(async () => {
  const config = testConfig();
  const turns = new TurnManager({
    audio: {
      toWhisperWav: async (_b: Buffer, mime?: string) => {
        lastMime = mime ?? "";
        return { kind: "webm", wav: Buffer.from("w"), seconds: 2 };
      },
    } as unknown as AudioTools,
    stt: { transcribe: async () => "hello" },
    hermes: { ask: async (t: string) => ({ text: `You said ${t}`, finishReason: "stop", sessionId: "s" }) } as unknown as HermesClient,
    tts: { synthesize: async () => ({ audio: Buffer.from("ID3audio"), mime: "audio/mpeg" }) },
    ttsMaxChars: 1000,
    historySize: 5,
    log: silentLog,
  });
  server = createServer(createHandler({ config, turns, limiter: new FailureLimiter(3, 60_000) }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

const login = (key: string, headers: Record<string, string> = { "X-PTT": "1" }, ip = "198.51.100.1") =>
  fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip, ...headers },
    body: JSON.stringify({ key }),
  });

async function cookie(): Promise<string> {
  const res = await login(TOKEN);
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie")!.split(";")[0];
}

test("signed out: the page is the login screen and the API is closed", async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Locked/);
  assert.match(page.headers.get("content-security-policy")!, /default-src 'self'/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");

  assert.equal((await fetch(`${base}/app.js`)).status, 404);
  assert.equal((await fetch(`${base}/api/history`)).status, 401);
  const turn = await fetch(`${base}/api/turn`, { method: "POST", headers: { "X-PTT": "1" }, body: "x" });
  assert.equal(turn.status, 401);
  assert.equal((await fetch(`${base}/login.js`)).status, 200);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test("login needs the X-PTT header", async () => {
  assert.equal((await login(TOKEN, {})).status, 403);
});

test("a correct key sets a secure HttpOnly cookie that opens the app", async () => {
  const res = await login(TOKEN);
  const set = res.headers.get("set-cookie")!;
  assert.match(set, new RegExp(`^${COOKIE_NAME}=`));
  assert.match(set, /HttpOnly/);
  assert.match(set, /Secure/);
  assert.match(set, /SameSite=Lax/);
  assert.ok(!set.includes(TOKEN), "the cookie does not hold the raw token");

  const c = set.split(";")[0];
  const page = await fetch(`${base}/`, { headers: { cookie: c } });
  assert.match(await page.text(), /id="talk"/);
  assert.equal((await fetch(`${base}/app.js`, { headers: { cookie: c } })).status, 200);
  const cfg = await (await fetch(`${base}/api/config`, { headers: { cookie: c } })).json();
  assert.equal(cfg.maxRecordSeconds, 60);
});

test("wrong keys are rate limited per address", async () => {
  const ip = "203.0.113.9";
  for (let i = 0; i < 3; i++) assert.equal((await login("wrong-key", undefined, ip)).status, 401);
  assert.equal((await login(TOKEN, undefined, ip)).status, 429, "even the right key waits once blocked");
  assert.equal((await login(TOKEN, undefined, "203.0.113.10")).status, 200);
});

test("bearer token works for scripts", async () => {
  const res = await fetch(`${base}/api/history`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
});

test("full turn over HTTP: upload audio, poll, fetch the spoken reply", async () => {
  const c = await cookie();
  const noHeader = await fetch(`${base}/api/turn`, { method: "POST", headers: { cookie: c, "Content-Type": "audio/webm" }, body: "x" });
  assert.equal(noHeader.status, 403, "cross-site posts without X-PTT are refused");

  const up = await fetch(`${base}/api/turn`, {
    method: "POST",
    headers: { cookie: c, "X-PTT": "1", "Content-Type": "audio/mp4;codecs=mp4a.40.2" },
    body: new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4]),
  });
  assert.equal(up.status, 202);
  const { id } = await up.json();
  assert.match(id, /^[0-9a-f-]{36}$/);

  let t: { status: string; transcript?: string; reply?: string; hasAudio?: boolean } = { status: "" };
  for (let i = 0; i < 50 && t.status !== "done"; i++) {
    await new Promise((r) => setTimeout(r, 10));
    t = await (await fetch(`${base}/api/turn/${id}`, { headers: { cookie: c } })).json();
  }
  assert.equal(lastMime, "audio/mp4;codecs=mp4a.40.2", "the browser's MIME reaches the converter");
  assert.equal(t.status, "done");
  assert.equal(t.transcript, "hello");
  assert.equal(t.reply, "You said hello");
  assert.equal(t.hasAudio, true);

  const audio = await fetch(`${base}/api/turn/${id}/audio`, { headers: { cookie: c } });
  assert.equal(audio.headers.get("content-type"), "audio/mpeg");
  assert.equal(Buffer.from(await audio.arrayBuffer()).toString(), "ID3audio");

  const hist = await (await fetch(`${base}/api/history`, { headers: { cookie: c } })).json();
  assert.ok(hist.history.some((h: { reply: string }) => h.reply === "You said hello"));
});

test("text turns work for testing without a mic", async () => {
  const res = await fetch(`${base}/api/turn`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "X-PTT": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ text: "ping" }),
  });
  assert.equal(res.status, 202);
});

test("oversized uploads are refused", async () => {
  const c = await cookie();
  const res = await fetch(`${base}/api/turn`, {
    method: "POST",
    headers: { cookie: c, "X-PTT": "1", "Content-Type": "audio/webm" },
    body: new Uint8Array(16 * 1024 * 1024),
  });
  assert.equal(res.status, 413);
});

test("unknown turn ids are 404", async () => {
  const c = await cookie();
  const res = await fetch(`${base}/api/turn/00000000-0000-0000-0000-000000000000`, { headers: { cookie: c } });
  assert.equal(res.status, 404);
});
