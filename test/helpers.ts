import path from "node:path";
import { loadConfig, type Config } from "../src/config.ts";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const TOKEN = "test-token-0123456789-abcdefghijklmnop";

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ ACCESS_TOKEN: TOKEN, HERMES_API_KEY: "hermes-key", ...env }, ROOT);
}

export interface FetchCall {
  url: string;
  init: RequestInit;
}

/** A fetch stand-in that records calls and answers with the given function. */
export function fakeFetch(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    return answer(url, init);
  }) as typeof fetch;
  return { fn, calls };
}

/** A ReadableStream that delivers the given pieces one by one, like a socket would. */
export function streamOf(pieces: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < pieces.length) controller.enqueue(enc.encode(pieces[i++]));
      else controller.close();
    },
  });
}

export const silentLog = { info() {}, warn() {}, error() {} };
