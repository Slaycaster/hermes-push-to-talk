# hermes-push-to-talk

A push-to-talk web page for [Hermes Agent](https://github.com/NousResearch/hermes-agent). Tap one big button, speak, tap again. Your words are transcribed on your own machine with Whisper, sent to Hermes, and the answer is read out loud.

It was built to be bookmarked in a car's built-in browser (Tesla software 2026.26 and later lets websites use the cabin microphone on cars with AMD infotainment) and it works the same in Safari or Chrome on a phone.

```
 car or phone browser                Mac Mini
┌──────────────────┐  HTTPS   ┌─────────────────────────────────────────────┐
│  one big button  │ ───────► │ hermes-push-to-talk (Node, port 8765)       │
│  webm or mp4     │          │   ffmpeg ─► whisper.cpp ─► Hermes API server │
│  ◄── mp3 reply   │ ◄─────── │   ◄── say / Piper / Kokoro ◄── reply text    │
└──────────────────┘          └─────────────────────────────────────────────┘
        Cloudflare Tunnel or Tailscale Funnel in between
```

## How a turn works

1. Tap the button. You hear a rising beep and the button turns red.
2. Speak, then tap again (or hold the button while you talk and let go). A falling beep confirms.
3. The browser uploads the recording. The server converts it with ffmpeg and transcribes it with whisper.cpp.
4. The text goes to the Hermes API server. The button turns amber while Hermes works, and shows which tool it is using.
5. The reply is turned into speech and plays by itself. The button turns green.
6. Tap while it speaks to cut it off and ask something else.

What you said and the reply show in large type, with a short history underneath. The page is built for listening, not reading.

## Requirements

- A Mac with Apple Silicon (a Mac Mini is the target) running Hermes Agent with its gateway.
- Node.js 22.18 or newer (runs the TypeScript directly, no build step, no runtime dependencies).
- ffmpeg and whisper.cpp from Homebrew.
- An HTTPS address for the Mac (Cloudflare Tunnel or Tailscale Funnel). Browsers only allow the microphone over HTTPS.

## Setup on the Mac Mini

```bash
brew install node ffmpeg whisper-cpp
git clone https://github.com/Slaycaster/hermes-push-to-talk.git ~/hermes-push-to-talk
cd ~/hermes-push-to-talk
cp .env.example .env
npm run token          # paste the output into ACCESS_TOKEN in .env
```

### Speech to text: whisper.cpp

Download a model. `large-v3-turbo` (quantized, about 550 MB) is a good balance of speed and accuracy, including for Tagalog and Taglish:

```bash
mkdir -p models
curl -L -o models/ggml-large-v3-turbo-q5_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
whisper-server --model models/ggml-large-v3-turbo-q5_0.bin --host 127.0.0.1 --port 8178
```

Why whisper.cpp: it runs on the Apple Silicon GPU through Metal, installs as one Homebrew package, and ships an HTTP server that keeps the model loaded. faster-whisper has no Metal backend on macOS, so it runs on the CPU only. mlx-whisper is fast but needs a Python stack and a server of your own. If you prefer it (or a cloud service), point `STT_PROVIDER=openai` at any OpenAI-compatible `/audio/transcriptions` endpoint.

Language: `STT_LANGUAGE=auto` detects the language of each recording, which suits code-switching. Use `tl` if you mostly speak Tagalog or `en` for English only. `STT_PROMPT` can nudge spelling, for example `STT_PROMPT=Halo ng Tagalog at English ang usapan.`

### Text to speech

| `TTS_PROVIDER` | What it is | Install |
| --- | --- | --- |
| `say` (default) | macOS built-in voice | nothing |
| `piper` | Local neural voices | `pip install piper-tts`, download a voice `.onnx` and set `PIPER_MODEL` |
| `openai` | Any OpenAI-compatible `/audio/speech` endpoint | Kokoro-FastAPI locally (`TTS_URL=http://127.0.0.1:8880/v1`), or a cloud service with `TTS_API_KEY` |
| `none` | Text only | nothing |

`say` sounds much better with a Premium or Enhanced voice. Download one in System Settings, Accessibility, Spoken Content, System Voice, Manage Voices, then set `SAY_VOICE` (list voices with `say -v '?'`). Kokoro sounds best among the local options.

Replies are sent as MP3, which plays in Chromium-based car browsers and in Safari. Markdown, links and code blocks are stripped before speaking, and replies longer than `TTS_MAX_CHARS` stop at a sentence with "The rest is on screen."

None of the local engines listed here has a Filipino voice that I know of, so Tagalog replies are read with an English voice. A cloud voice through `TTS_PROVIDER=openai` handles Tagalog better.

### Start it

```bash
npm start
# hermes-push-to-talk listening on http://127.0.0.1:8765
```

Check it without a microphone:

```bash
npm run smoke -- --text "What is on my calendar today?"
npm run smoke -- path/to/recording.webm
```

## Wiring it to Hermes

Turn on the Hermes API server. In `~/.hermes/.env` (or the `.env` of the profile your Telegram bot runs on):

```bash
API_SERVER_ENABLED=true
API_SERVER_KEY=<a long random key>
```

Restart the gateway (`hermes gateway`) and confirm it answers on `http://127.0.0.1:8642`:

```bash
curl -s http://127.0.0.1:8642/health
```

Then in this project's `.env`, set `HERMES_API_KEY` to the same key. Leave the API server on 127.0.0.1. This page talks to it from the server side, so Hermes needs no CORS setting and never faces the internet.

### Sessions and memory

Each voice turn sends only the new message to `/v1/chat/completions` with a fixed `X-Hermes-Session-Id`, so Hermes keeps the conversation on its side, tool calls included. With `HERMES_SESSION_ROTATE=daily` (the default) a fresh session starts each day, which keeps context short and gives Hermes a natural point to save what it learned. `HERMES_SESSION_KEY` is sent as `X-Hermes-Session-Key`, the stable scope that memory providers such as Honcho use.

What this page cannot do is join your Telegram chat's session directly. Hermes keeps a session per platform, and the API server refuses to write into a session that another surface (Telegram, the CLI, the desktop app) owns. So the car conversation is its own session. What it does share with Telegram, as long as both run on the same Hermes profile:

- `MEMORY.md` and `USER.md`, Hermes's long-term notes about you, loaded at the start of every session on every platform.
- `session_search`, which reads past sessions from every platform. Ask Hermes on Telegram "what did I ask you from the car this morning?" and it can find it.

If you also want each exchange to show up in your Telegram history, turn on the mirror:

```bash
TELEGRAM_BOT_TOKEN=<your Hermes bot token>
TELEGRAM_CHAT_ID=<your chat id with the bot>
```

The server then posts "You: ... Hermes: ..." into that chat with the Bot API, silently. It is a visible record only: a bot never receives its own messages, so Hermes does not treat the copy as a new turn. A failed mirror never blocks the spoken reply.

## HTTPS and auth

Auth is always on. The server refuses to start without an `ACCESS_TOKEN` of at least 32 characters.

How it works: you bookmark `https://your-host/#key=<ACCESS_TOKEN>`. The part after `#` never leaves the browser in a request line, so the token stays out of tunnel and proxy logs. The page sends it once to `/api/login` and gets back an HttpOnly, Secure, SameSite=Lax cookie that holds an HMAC of the token, valid for a year. Wrong keys are rate limited per address. Changing `ACCESS_TOKEN` signs every device out. API calls also need an `X-PTT` header, which blocks cross-site form posts. Scripts can use `Authorization: Bearer <ACCESS_TOKEN>`.

This page reaches an agent that can read your email and run commands, so put a second lock in front of it with one of the options below.

### Option A: Cloudflare Tunnel plus Cloudflare Access

Needs a domain on Cloudflare.

```bash
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create hermes-ptt
cloudflared tunnel route dns hermes-ptt ptt.example.com
cp deploy/cloudflared/config.yml.example ~/.cloudflared/config.yml   # fill in the tunnel id, user and hostname
cloudflared tunnel run hermes-ptt                                    # test, then:
cloudflared service install                                          # run at login
```

Then in the Cloudflare dashboard, Zero Trust, Access, Applications, add a self-hosted application for `ptt.example.com` with a policy that allows only your email address. Sign in once in the car with the one-time PIN. Set the session duration long (for example one month) so you are not asked again on the road.

Cloudflare closes a response after about 100 seconds. This page never holds a request that long: it uploads, then polls for the result, so slow agent turns are fine.

### Option B: Tailscale Funnel

```bash
tailscale funnel --bg 8765
```

Your page is then at `https://<machine-name>.<tailnet>.ts.net`. Funnel is public on the internet, so the access token is the only lock here. Keep it long and keep the bookmark private. If you only use the page from a phone that runs Tailscale, `tailscale serve --bg 8765` keeps it inside your tailnet instead (the car cannot join a tailnet).

Keep `HOST=127.0.0.1` in both cases, so the only way in is through the tunnel.

## Start on boot (launchd)

Two LaunchAgents are in `deploy/launchd/`: one for this server and one for `whisper-server`. Replace `YOUR_USER` and the paths, then:

```bash
cp deploy/launchd/*.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.whisper-server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.hermes-push-to-talk.plist
tail -f ~/Library/Logs/hermes-push-to-talk.log
```

LaunchAgents start when the user logs in. On a headless Mac Mini, turn on automatic login for that user so everything (including Hermes's gateway) comes back after a power cut.

## In the car

- The cabin microphone is open to websites from Tesla software 2026.26, on cars with the AMD infotainment computer. Older Intel cars may load the page but get no microphone.
- Try it while parked first. Some countries block the browser while the car is moving. If yours does, use the page on your phone instead, with the phone's audio going to the car over Bluetooth.
- If you rely on Wi-Fi (home or a hotspot), turn on "Remain connected in Drive" in the car's Wi-Fi settings, or the car switches to LTE when you leave Park.
- Open the bookmarked `#key=` link once. After that the plain address works until the cookie expires or you change the token.
- The page scales to the full screen when parked and to the narrow column beside the driving view.
- The car's browser has no developer tools. If something fails, the error shows on the button. Test the same URL on a phone or laptop to see more.

## Safety

This is push-to-talk on purpose. Nothing listens until you tap, and the beeps tell you when the mic opens and closes, so you never need to look. Replies are spoken. The on-screen text is for passengers and for later. Do not read it while driving.

Hermes can act on your behalf. The default voice prompt tells it to ask before sending, deleting or paying. Speech recognition makes mistakes, so treat anything with consequences as a draft to confirm later.

## Configuration

All settings live in `.env`. See [`.env.example`](.env.example) for every option with comments. The ones you will touch:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACCESS_TOKEN` | (required) | Shared secret, at least 32 characters. `npm run token` makes one. |
| `HERMES_API_KEY` | (required) | The `API_SERVER_KEY` from Hermes. |
| `HERMES_URL` | `http://127.0.0.1:8642` | Hermes API server. |
| `HERMES_SESSION_ID` | `push-to-talk` | Session for voice turns. |
| `HERMES_SESSION_ROTATE` | `daily` | `daily` or `never`. |
| `STT_PROVIDER` | `whispercpp` | `whispercpp` or `openai`. |
| `STT_LANGUAGE` | `auto` | `auto`, `en`, `tl`, or any Whisper language code. |
| `TTS_PROVIDER` | `say` | `say`, `piper`, `openai` or `none`. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | (off) | Mirror each exchange into Telegram. |

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Server exits with "Invalid configuration" | It lists each problem. Usually `ACCESS_TOKEN` or `HERMES_API_KEY`. |
| "Locked" page in the car | Open the full bookmarked link with `#key=`. If it says "Wrong key", compare it with `.env`. |
| "The microphone needs HTTPS" | You opened the `http://` address. Use the tunnel's `https://` address. |
| "Microphone blocked" | Allow the microphone for the site in the browser's settings. In a Tesla, check the software version and that the car has AMD hardware. |
| "Didn't catch that" | Nothing was heard. Speak closer, or check the recording reaches the server: `tail -f ~/Library/Logs/hermes-push-to-talk.log` shows each upload's format and length. |
| "Transcription failed" | `whisper-server` is not running or `STT_URL` is wrong. `curl http://127.0.0.1:8178` should answer. |
| "Could not reach Hermes" | Start `hermes gateway`, and check `API_SERVER_ENABLED=true`. |
| "Hermes rejected the API key" | `HERMES_API_KEY` must equal Hermes's `API_SERVER_KEY`. |
| Reply on screen but no sound, "No audio: ..." | The TTS engine failed; the message says why. For `say`, try `say -o /tmp/t.aiff hello`. For `piper`, check `PIPER_MODEL`. |
| "Tap to hear" instead of speech | The browser blocked autoplay. One tap plays it. This happens when the page was opened without a tap, for example after the car woke up. |
| Wrong words in Tagalog | Use the `large-v3-turbo` model, not `base` or `small`. Try `STT_LANGUAGE=tl` and an `STT_PROMPT`. |
| Signed out in the car | The cookie was cleared. Open the bookmarked `#key=` link again. |

## Development

```bash
npm install      # dev tools only: TypeScript for type checks
npm test         # node:test, no microphone needed; uses ffmpeg if installed
npm run typecheck
```

The code is small on purpose:

- `src/server.ts` starts everything. `src/app.ts` has the routes. `src/auth.ts` the cookie and rate limit.
- `src/audio.ts` detects webm/opus (Chromium, Android, the car) and mp4/aac (iOS Safari) by magic bytes and converts with ffmpeg.
- `src/stt.ts`, `src/tts.ts` hold the swappable engines. `src/hermes.ts` is the streaming Hermes client. `src/telegram.ts` the optional mirror.
- `src/turns.ts` runs each turn in the background. The page polls it.
- `public/` is the page: plain HTML, CSS and one script, no framework, no build.

## Credits

Ideas borrowed, not code: [VoiceClaw](https://github.com/yagudaev/voiceclaw) (a thin voice layer in front of an OpenAI-compatible agent) and [jarvis-voice-agent](https://github.com/kucau0901/jarvis-voice-agent) (Tesla browser findings and push-to-talk in the car). Both MIT.

## License

MIT. See [LICENSE](LICENSE).
