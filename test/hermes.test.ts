import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanReply, HermesClient, HermesError, localDate, parseSse } from "../src/hermes.ts";
import { fakeFetch, streamOf, testConfig } from "./helpers.ts";

const sse = (pieces: string[], status = 200) =>
  new Response(streamOf(pieces), { status, headers: { "Content-Type": "text/event-stream" } });

const chunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

const fixedNow = () => new Date(2026, 0, 31, 9, 30);

test("parseSse handles split chunks, comments, named events and CRLF", async () => {
  const events = [];
  for await (const ev of parseSse(streamOf([
    ": keepalive\n\n",
    "event: hermes.tool.progress\r\ndata: {\"tool\":\"term",
    "inal\"}\r\n\r\n",
    "data: line1\ndata: line2\n\n",
    "data: [DONE]",
  ]))) events.push(ev);
  assert.deepEqual(events, [
    { event: "hermes.tool.progress", data: "{\"tool\":\"terminal\"}" },
    { event: "message", data: "line1\nline2" },
    { event: "message", data: "[DONE]" },
  ]);
});

test("ask sends one user message with a stable session id and streams the reply", async () => {
  const cfg = testConfig().hermes;
  const tools: string[] = [];
  const { fn, calls } = fakeFetch(() =>
    sse([
      ": keepalive\n\n",
      "event: hermes.tool.progress\n" + `data: ${JSON.stringify({ tool: "web_search", label: "searching the web", status: "running" })}\n\n`,
      "event: hermes.tool.progress\n" + `data: ${JSON.stringify({ tool: "web_search", status: "completed" })}\n\n`,
      chunk("It is "),
      chunk("sunny."),
      chunk("", "stop"),
      "data: [DONE]\n\n",
    ]),
  );
  const client = new HermesClient(cfg, fn, fixedNow);
  const reply = await client.ask("kumusta ang panahon?", { idempotencyKey: "ptt-1", onTool: (t) => tools.push(t) });

  assert.equal(reply.text, "It is sunny.");
  assert.equal(reply.sessionId, "push-to-talk-2026-01-31");
  assert.deepEqual(tools, ["searching the web"]);

  const { url, init } = calls[0];
  assert.equal(url, "http://127.0.0.1:8642/v1/chat/completions");
  const h = init.headers as Record<string, string>;
  assert.equal(h.Authorization, "Bearer hermes-key");
  assert.equal(h["X-Hermes-Session-Id"], "push-to-talk-2026-01-31");
  assert.equal(h["X-Hermes-Session-Key"], "push-to-talk");
  assert.equal(h["Idempotency-Key"], "ptt-1");
  const body = JSON.parse(String(init.body));
  assert.equal(body.stream, true);
  assert.equal(body.model, "hermes-agent");
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].role, "system");
  assert.deepEqual(body.messages[1], { role: "user", content: "kumusta ang panahon?" });
});

test("session id stays fixed when rotation is off", () => {
  const client = new HermesClient(testConfig({ HERMES_SESSION_ROTATE: "never", HERMES_SESSION_ID: "car" }).hermes, fetch, fixedNow);
  assert.equal(client.sessionId(), "car");
  assert.equal(localDate(new Date(2026, 11, 5)), "2026-12-05");
});

test("no system message when the prompt is empty", async () => {
  const { fn, calls } = fakeFetch(() => sse([chunk("ok", "stop")]));
  await new HermesClient(testConfig({ HERMES_SYSTEM_PROMPT: "" }).hermes, fn).ask("hi");
  assert.equal(JSON.parse(String(calls[0].init.body)).messages.length, 1);
});

test("finish_reason length still returns the wrap-up text", async () => {
  const { fn } = fakeFetch(() => sse([chunk("Partial answer.", "length")]));
  const r = await new HermesClient(testConfig().hermes, fn).ask("long job");
  assert.equal(r.text, "Partial answer.");
  assert.equal(r.finishReason, "length");
});

test("an error chunk in the stream throws", async () => {
  const { fn } = fakeFetch(() =>
    sse([`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "error" }], error: { message: "admission_conflict" } })}\n\n`]),
  );
  await assert.rejects(new HermesClient(testConfig().hermes, fn).ask("x"), /admission_conflict/);
});

test("cancelled and empty turns throw", async () => {
  const cancelled = fakeFetch(() => sse([chunk("", "cancelled")]));
  await assert.rejects(new HermesClient(testConfig().hermes, cancelled.fn).ask("x"), /cancelled/);
  const empty = fakeFetch(() => sse([chunk("   ", "stop")]));
  await assert.rejects(new HermesClient(testConfig().hermes, empty.fn).ask("x"), /empty reply/);
});

test("HTTP errors become readable messages", async () => {
  const unauthorized = fakeFetch(() => Response.json({ error: { message: "Invalid API key" } }, { status: 401 }));
  await assert.rejects(new HermesClient(testConfig().hermes, unauthorized.fn).ask("x"), /HERMES_API_KEY/);

  const owned = fakeFetch(() => Response.json({ error: { message: "nope", code: "permission_denied" } }, { status: 409 }));
  await assert.rejects(new HermesClient(testConfig().hermes, owned.fn).ask("x"), (e: unknown) => {
    assert.ok(e instanceof HermesError);
    assert.equal(e.status, 409);
    assert.match(e.message, /HERMES_SESSION_ID/);
    return true;
  });
});

test("connection failures name the URL", async () => {
  const fn = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(new HermesClient(testConfig().hermes, fn).ask("x"), /Could not reach Hermes at http:\/\/127\.0\.0\.1:8642/);
});

test("falls back to a plain JSON completion", async () => {
  const { fn } = fakeFetch(() =>
    Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "Plain." }, finish_reason: "stop" }] }),
  );
  const r = await new HermesClient(testConfig().hermes, fn).ask("x");
  assert.equal(r.text, "Plain.");
});

test("cleanReply drops citation markers and keeps entity names", () => {
  const S = "", E = "", SEP = "";
  assert.equal(
    cleanReply(`"The Lord is my shepherd." ${S}cite${SEP}turn158561view0${E}`),
    `"The Lord is my shepherd."`,
  );
  assert.equal(
    cleanReply(`Showers tonight ${S}cite${SEP}turn5search2${SEP}turn7forecast0${E}.`),
    "Showers tonight.",
  );
  assert.equal(cleanReply(`Rain in ${S}entity${SEP}["place","Springfield"]${E} later.`), "Rain in Springfield later.");
  assert.equal(cleanReply(`Stray ${S}marker here.`), "Stray marker here.");
  assert.equal(cleanReply("Mostly cloudy citeturn530416forecast0turn530416forecast1"), "Mostly cloudy");
  assert.equal(cleanReply("See the notes 【4:0†notes.txt】."), "See the notes.");
  assert.equal(cleanReply("Plain text, nothing to do."), "Plain text, nothing to do.");
});

test("replies come back without citation markers", async () => {
  const { fn } = fakeFetch(() => sse([chunk("It will rain "), chunk("citeturn1search0.", "stop")]));
  const r = await new HermesClient(testConfig().hermes, fn).ask("weather");
  assert.equal(r.text, "It will rain.");
});
