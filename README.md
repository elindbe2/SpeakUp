# SpeakUp

Paste a link to an article (or any text) and listen to it in a natural voice, on your phone or desktop.

Built to fix what's wrong with browser-based readers like read-aloud.com:

- **Works on phones, including Brave on Android.** Those sites use the browser's built-in speech engine, which Brave blocks and mobile browsers cut off when the screen locks. SpeakUp makes real audio on the server and plays it in a normal audio player, so it keeps going with the screen off and shows lock-screen / headphone / car controls.
- **Good voices.** Microsoft's neural voices (the ones in Edge's "Read aloud") by default, free and no key needed. Optional: open-source Kokoro running on your own server, OpenAI, or ElevenLabs.

## Features

- Paste a URL → the article text is extracted (ads, menus, footnotes, reference lists and promo boxes stripped), or paste text directly
- Open **EPUB books** (DRM-free: Project Gutenberg, Standard Ebooks, etc.) or `.txt` files; Contents menu to jump between chapters; Gutenberg license text and printed tables of contents are skipped
- Article images shown inline (never read aloud)
- Starts speaking in about a second; upcoming paragraphs are generated ahead of time so there are no pauses
- Highlights what's being read and scrolls along; tap any sentence to jump there
- Speed 0.5×–3× without chipmunk pitch, sleep timer, skip headings
- Remembers where you stopped in each article; recent list
- Installable to the home screen (PWA); Android Chrome share-sheet target; desktop bookmarklet

## Run it

```bash
npm install --omit=optional   # without Kokoro (small, ~80 MB RAM)
npm start                     # http://localhost:3000
```

With the open-source Kokoro voices (needs ~1.5 GB RAM; the ~330 MB model downloads on first start):

```bash
npm install
ENABLE_KOKORO=1 npm start
```

Docker:

```bash
docker build -t speakup .                       # Microsoft voices only
docker build -t speakup --build-arg KOKORO=1 .  # plus Kokoro
docker run -p 3000:3000 speakup
```

## Deploy for free (Render)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/elindbe2/SpeakUp)

`render.yaml` sets up a free web service with the Microsoft voices. The free plan sleeps after 15 minutes without visitors; the first visit after that takes about a minute to wake up. Kokoro needs ~1.5 GB of RAM, so it needs a paid instance (add `ENABLE_KOKORO=1` and change the build command to `npm ci`).

## Configuration (environment variables)

| Variable | What it does |
|---|---|
| `PORT` | Port to listen on (default 3000) |
| `ENABLE_KOKORO=1` | Turn on the open-source Kokoro voices (runs on this server's CPU) |
| `KOKORO_DTYPE` | Kokoro model precision: `fp32` (default, fastest on CPU), `q8`, `q4` |
| `OPENAI_API_KEY` | Adds OpenAI voices (`OPENAI_TTS_MODEL`, default `gpt-4o-mini-tts`) |
| `ELEVENLABS_API_KEY` | Adds ElevenLabs voices (`ELEVENLABS_MODEL`, default `eleven_flash_v2_5`) |
| `DISABLE_EDGE_TTS=1` | Hide the Microsoft voices |
| `TTS_CACHE_MB` | In-memory audio cache size (default 200) |
| `TTS_CONCURRENCY` | Max simultaneous cloud TTS requests (default 8) |

The Microsoft voices use the same free service as Edge's Read Aloud (via the `msedge-tts` package). It isn't an official API, so if Microsoft changes it, switch to Kokoro or a paid provider.

## How it works

- `server/extract.js`: fetches the page (blocking private/internal addresses), runs Mozilla Readability, and turns the result into clean paragraphs.
- `server/tts.js`: one streaming "job" per chunk of text; listeners join a job mid-stream, finished audio is cached. Kokoro runs in a worker thread (`server/kokoro-worker.js`) with a priority queue so the chunk you're waiting on is made first.
- `public/app.js`: splits the article into sentence-sized chunks, points the `<audio>` element at `/api/tts?…` so playback starts on the first bytes, and asks the server to prefetch the next few chunks.

## Tests

```bash
npm test
```
