# J.A.R.V.I.S. — Claude + ElevenLabs voice assistant (local HTTPS)

```
Browser (https://localhost:8443)                FastAPI server (server.py)
┌───────────────────────────────┐               ┌────────────────────────────────────┐
│ Web Speech API  (mic → text)  │── /api/chat ─▶│ Haiku (talks) ─deep_think─▶ Opus   │
│ Arc-reactor HUD + transcript  │◀─ SSE text ───│  ├ web_search (server tool)         │
│ Sentence splitter → TTS queue │               │  ├ time, system status, open site  │
│ WebAudio playback + analyser  │── /api/tts ──▶│  └ long-term memory (data/*.json)  │
└───────────────────────────────┘◀─ mp3 stream ─│ ElevenLabs TTS proxy (keys stay here)│
                                                └────────────────────────────────────┘
```

Two models share the work: Haiku answers every turn instantly, and when a request needs real work
(research, comparisons, planning, maths) it calls `deep_think`, which runs Opus with web search and
page reading, then speaks a short summary. Opus's searches show up in the activity panel as it works.

Replies are spoken sentence-by-sentence while Claude is still writing, so the
voice starts after the first sentence instead of the whole answer.

## Setup

```bash
cp .env.example .env        # add ANTHROPIC_API_KEY and ELEVENLABS_API_KEY
./run.sh                    # generates certs on first run, serves https://localhost:8443
```

(Dependencies are already in `.venv`; to recreate: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`.)

## Remove the browser certificate warning (one-time)

`gen_cert.sh` creates a local CA (`certs/ca.crt`) and signs a `localhost` cert with it. Trust the CA:

- Fedora system-wide (Firefox + Chrome on Fedora): `sudo trust anchor --store certs/ca.crt`
- Chrome/Chromium per-user NSS store: `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "JARVIS Local CA" -i certs/ca.crt`
- Firefox alternative: Settings → Certificates → View Certificates → Authorities → Import `certs/ca.crt`

Restart the browser afterwards. HTTPS matters because browsers only allow
microphone access on secure origins.

## Using it

- **Mic button / Space**: push to talk. **Esc** or clicking the reactor interrupts.
- **Wake word**: continuously listens; say "Jarvis, what's the weather in Zurich?"
- Voice recognition uses the browser's Web Speech API → use **Chrome or Edge** (Firefox lacks it; typing still works).

## Config (.env)

| Var | Default | |
|---|---|---|
| `TALK_MODEL` | `claude-haiku-5-5` | fast model that holds the conversation and speaks |
| `TALK_EFFORT` | `low` | `low`/`medium`/`high` — higher = smarter but slower replies |
| `DEEP_MODEL` | `claude-opus-5-5` | model the talker hands demanding tasks to via the `deep_think` tool |
| `DEEP_EFFORT` | `high` | `medium` is faster and cheaper; `xhigh`/`max` for the hardest tasks |
| `ELEVENLABS_VOICE_ID` | `JBFqnCBsd6RMkjVDRZzb` (George) | any voice id from your ElevenLabs library |
| `ELEVENLABS_MODEL` | `eleven_flash_v2_5` | lowest-latency model; `eleven_multilingual_v2` for higher quality |
| `JARVIS_USER_NAME` | `sir` | how JARVIS addresses you |

Add tools in `tools.py` (schema in `TOOLS`, async function in `HANDLERS`).
