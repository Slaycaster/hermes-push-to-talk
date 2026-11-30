// Optional: copy each voice exchange into a Telegram chat with the Bot API, so it
// shows up next to your normal Hermes chat history.
//
// This is a visible record only. A bot never receives its own messages, so
// Hermes's Telegram session does not see these as turns. Hermes still links the
// two through its shared memory and session search.

import type { Config } from "./config.ts";

type Fetch = typeof fetch;

const TELEGRAM_LIMIT = 4096;

export function mirrorText(label: string, transcript: string, reply: string): string {
  const head = `${label}\n\nYou: ${transcript}\n\nHermes: `;
  const room = TELEGRAM_LIMIT - head.length;
  const body = reply.length > room ? reply.slice(0, Math.max(0, room - 1)) + "…" : reply;
  return (head + body).slice(0, TELEGRAM_LIMIT);
}

export class TelegramMirror {
  cfg: Config["telegram"];
  fetch: Fetch;
  constructor(cfg: Config["telegram"], fetchImpl: Fetch = fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  async send(transcript: string, reply: string): Promise<void> {
    const res = await this.fetch(`${this.cfg.apiUrl}/bot${this.cfg.botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: this.cfg.chatId,
        text: mirrorText(this.cfg.label, transcript, reply),
        disable_notification: true,
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let description = body.slice(0, 200);
      try {
        description = (JSON.parse(body) as { description?: string }).description ?? description;
      } catch {
        /* not JSON */
      }
      // Never include the URL: it carries the bot token.
      throw new Error(`Telegram sendMessage failed: HTTP ${res.status} ${description}`);
    }
  }
}
