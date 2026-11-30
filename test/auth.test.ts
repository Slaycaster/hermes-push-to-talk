import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import {
  clientIp,
  COOKIE_NAME,
  cookieValue,
  FailureLimiter,
  generateToken,
  isAuthorized,
  loginCookie,
  parseCookies,
  safeEqual,
} from "../src/auth.ts";
import { TOKEN } from "./helpers.ts";

function req(headers: Record<string, string>, remote = "10.0.0.1"): IncomingMessage {
  return { headers, socket: { remoteAddress: remote } } as unknown as IncomingMessage;
}

test("generated tokens are long and unique", () => {
  const a = generateToken();
  const b = generateToken();
  assert.ok(a.length >= 48);
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test("safeEqual compares exactly, at any length", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", "x"), false);
});

test("cookie value is an HMAC of the token, not the token", () => {
  const v = cookieValue(TOKEN);
  assert.notEqual(v, TOKEN);
  assert.ok(!v.includes(TOKEN));
  assert.equal(v, cookieValue(TOKEN));
  assert.notEqual(v, cookieValue(TOKEN + "x"));
});

test("login cookie is HttpOnly, SameSite=Lax and Secure when asked", () => {
  const c = loginCookie(TOKEN, true);
  assert.match(c, new RegExp(`^${COOKIE_NAME}=`));
  assert.match(c, /HttpOnly/);
  assert.match(c, /SameSite=Lax/);
  assert.match(c, /Secure/);
  assert.doesNotMatch(loginCookie(TOKEN, false), /Secure/);
});

test("parseCookies reads multiple cookies", () => {
  assert.deepEqual(parseCookies("a=1; b=two%20words; c="), { a: "1", b: "two words", c: "" });
  assert.deepEqual(parseCookies(undefined), {});
});

test("isAuthorized accepts the cookie or a bearer token, nothing else", () => {
  assert.equal(isAuthorized(req({ cookie: `${COOKIE_NAME}=${cookieValue(TOKEN)}` }), TOKEN), true);
  assert.equal(isAuthorized(req({ authorization: `Bearer ${TOKEN}` }), TOKEN), true);
  assert.equal(isAuthorized(req({ cookie: `${COOKIE_NAME}=${TOKEN}` }), TOKEN), false);
  assert.equal(isAuthorized(req({ cookie: `${COOKIE_NAME}=nope` }), TOKEN), false);
  assert.equal(isAuthorized(req({ authorization: "Bearer wrong" }), TOKEN), false);
  assert.equal(isAuthorized(req({}), TOKEN), false);
});

test("clientIp trusts proxy headers only when told to", () => {
  const r = req({ "x-forwarded-for": "1.2.3.4, 5.6.7.8", "cf-connecting-ip": "9.9.9.9" });
  assert.equal(clientIp(r, true), "9.9.9.9");
  assert.equal(clientIp(req({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" }), true), "1.2.3.4");
  assert.equal(clientIp(r, false), "10.0.0.1");
});

test("FailureLimiter blocks after too many misses and forgets after the window", () => {
  let now = 0;
  const l = new FailureLimiter(3, 1000, () => now);
  for (let i = 0; i < 3; i++) l.fail("ip");
  assert.equal(l.blocked("ip"), true);
  assert.equal(l.blocked("other"), false);
  now = 1001;
  assert.equal(l.blocked("ip"), false);
  l.fail("ip");
  l.reset("ip");
  assert.equal(l.blocked("ip"), false);
});
