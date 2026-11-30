import assert from "node:assert/strict";
import { test } from "node:test";
import { mirrorText, TelegramMirror } from "../src/telegram.ts";
import { fakeFetch, testConfig } from "./helpers.ts";

const cfg = () => testConfig({ TELEGRAM_BOT_TOKEN: "123:SECRET", TELEGRAM_CHAT_ID: "4242", TELEGRAM_LABEL: "Car" }).telegram;

test("sends the exchange to the chat, quietly", async () => {
  const { fn, calls } = fakeFetch(() => Response.json({ ok: true }));
  await new TelegramMirror(cfg(), fn).send("anong oras na?", "It is 3 pm.");
  assert.equal(calls[0].url, "https://api.telegram.org/bot123:SECRET/sendMessage");
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.chat_id, "4242");
  assert.equal(body.disable_notification, true);
  assert.equal(body.text, "Car\n\nYou: anong oras na?\n\nHermes: It is 3 pm.");
});

test("keeps messages under Telegram's 4096 character limit", () => {
  const t = mirrorText("Voice", "q", "x".repeat(10_000));
  assert.ok(t.length <= 4096);
  assert.ok(t.endsWith("…"));
});

test("errors never leak the bot token", async () => {
  const { fn } = fakeFetch(() => Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 }));
  await assert.rejects(new TelegramMirror(cfg(), fn).send("a", "b"), (e: Error) => {
    assert.match(e.message, /chat not found/);
    assert.doesNotMatch(e.message, /SECRET/);
    return true;
  });
});
