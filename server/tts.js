// Text-to-speech providers. Each returns MP3 bytes for a chunk of text.
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { HttpsProxyAgent } from "https-proxy-agent";
import crypto from "node:crypto";
import { Worker } from "node:worker_threads";

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const edgeAgent = proxy ? new HttpsProxyAgent(proxy) : undefined;

// Hand-picked Edge neural voices. These are all single-language voices on purpose: the
// "Multilingual" variants guess the language of every chunk and sometimes read a short
// English heading in French. (Microsoft's free endpoint rejects the <lang> tag that would pin it.)
const EDGE_VOICES = [
  ["en-US-AvaNeural", "Ava", "US · female · warm (recommended)"],
  ["en-US-AndrewNeural", "Andrew", "US · male · warm (recommended)"],
  ["en-US-EmmaNeural", "Emma", "US · female · bright"],
  ["en-US-BrianNeural", "Brian", "US · male · casual"],
  ["en-US-AriaNeural", "Aria", "US · female · newsy"],
  ["en-US-GuyNeural", "Guy", "US · male · newsy"],
  ["en-US-JennyNeural", "Jenny", "US · female · friendly"],
  ["en-US-ChristopherNeural", "Christopher", "US · male · authoritative"],
  ["en-US-SteffanNeural", "Steffan", "US · male · calm"],
  ["en-GB-SoniaNeural", "Sonia", "UK · female"],
  ["en-GB-RyanNeural", "Ryan", "UK · male"],
  ["en-GB-LibbyNeural", "Libby", "UK · female · young"],
  ["en-AU-NatashaNeural", "Natasha", "Australia · female"],
  ["en-IE-ConnorNeural", "Connor", "Ireland · male"],
  ["en-IN-NeerjaNeural", "Neerja", "India · female"],
  ["en-CA-LiamNeural", "Liam", "Canada · male"],
  ["fr-FR-YvetteNeural", "Yvette", "French · female"],
  ["de-DE-TanjaNeural", "Tanja", "German · female"],
  ["es-ES-ElviraNeural", "Elvira", "Spanish · female"],
  ["it-IT-DiegoNeural", "Diego", "Italian · male"],
  ["pt-BR-FranciscaNeural", "Francisca", "Portuguese · female"],
].map(([id, name, desc]) => ({ id: `edge:${id}`, name, desc, provider: "Microsoft neural (free)" }));

const OPENAI_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"].map(
  (v) => ({ id: `openai:${v}`, name: v[0].toUpperCase() + v.slice(1), desc: "OpenAI", provider: "OpenAI" })
);

// A few of ElevenLabs' stock voices. Any voice ID from your account works too: elevenlabs:<voice_id>.
const ELEVEN_VOICES = [
  ["JBFqnCBsd6RMkjVDRZzb", "George", "UK · male · storyteller"],
  ["21m00Tcm4TlvDq8ikWAM", "Rachel", "US · female · calm"],
  ["pNInz6obpgDQGcFmaJgB", "Adam", "US · male · deep"],
  ["EXAVITQu4vr4xnSDxMaL", "Sarah", "US · female · soft"],
  ["nPczCjzI2devNBz1zQrb", "Brian", "US · male · narrator"],
].map(([id, name, desc]) => ({ id: `elevenlabs:${id}`, name, desc, provider: "ElevenLabs" }));

// Kokoro: open-source model (Apache 2.0) that runs on this server's CPU. Only the voices
// its authors grade B- or better are listed; the rest sound noticeably worse.
const KOKORO_VOICES = [
  ["af_heart", "Heart", "US · female · best quality"],
  ["af_bella", "Bella", "US · female · expressive"],
  ["af_nicole", "Nicole", "US · female · soft, close-mic"],
  ["am_michael", "Michael", "US · male"],
  ["am_fenrir", "Fenrir", "US · male · deeper"],
  ["am_puck", "Puck", "US · male · lively"],
  ["bf_emma", "Emma", "UK · female"],
  ["bm_george", "George", "UK · male"],
  ["bm_fable", "Fable", "UK · male · storyteller"],
].map(([id, name, desc]) => ({ id: `kokoro:${id}`, name, desc, provider: "Kokoro (open source, runs on this server)" }));

const kokoroEnabled = () => process.env.ENABLE_KOKORO === "1";

export function listVoices() {
  const voices = [];
  if (process.env.ELEVENLABS_API_KEY) voices.push(...ELEVEN_VOICES);
  if (process.env.OPENAI_API_KEY) voices.push(...OPENAI_VOICES);
  if (process.env.DISABLE_EDGE_TTS !== "1") voices.push(...EDGE_VOICES);
  if (kokoroEnabled()) voices.push(...KOKORO_VOICES);
  return voices;
}

export function defaultVoice() {
  return listVoices()[0]?.id || null;
}

const escapeXml = (s) =>
  s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);

// Each provider streams MP3 bytes to onData as they arrive, and resolves when finished.

async function edgeStream(voice, text, onData) {
  const tts = new MsEdgeTTS({ agent: edgeAgent, connectionTimeoutMs: 10000, synthesisTimeoutMs: 30000 });
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(escapeXml(text));
    await new Promise((resolve, reject) => {
      audioStream.on("data", onData);
      audioStream.on("end", resolve);
      audioStream.on("error", reject);
    });
  } finally {
    tts.close();
  }
}

async function pipeResponse(res, onData, name) {
  if (!res.ok) throw new Error(`${name} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    onData(Buffer.from(value));
  }
}

async function openaiStream(voice, text, onData) {
  const res = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts",
      voice,
      input: text,
      response_format: "mp3",
      instructions: "Read this article aloud in a natural, engaging narrator voice.",
    }),
    signal: AbortSignal.timeout(90000),
  });
  await pipeResponse(res, onData, "OpenAI");
}

async function elevenStream(voice, text, onData) {
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/stream?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ text, model_id: process.env.ELEVENLABS_MODEL || "eleven_flash_v2_5" }),
      signal: AbortSignal.timeout(90000),
    }
  );
  await pipeResponse(res, onData, "ElevenLabs");
}

// ---- Kokoro (local, open source) ----
// The model runs in a worker thread; chunks are made one at a time. Chunks someone is
// waiting on right now ("urgent") go first, prefetched ones follow in order.
let worker = null;
let workerReady = null;
const pending = new Map(); // id -> { onData, resolve, reject }
let nextId = 1;

export function loadKokoro() {
  if (workerReady) return workerReady;
  worker = new Worker(new URL("./kokoro-worker.js", import.meta.url));
  workerReady = new Promise((resolve, reject) => {
    worker.on("message", (msg) => {
      if (msg.type === "loaded") {
        console.log(`Kokoro model loaded in ${msg.ms} ms`);
        return resolve();
      }
      const p = pending.get(msg.id);
      if (msg.type === "error" && !p) return reject(new Error(msg.message));
      if (!p) return;
      if (msg.type === "data") p.onData(Buffer.from(msg.buf));
      else if (msg.type === "done") { pending.delete(msg.id); p.resolve(); }
      else if (msg.type === "error") { pending.delete(msg.id); p.reject(new Error(msg.message)); }
    });
    worker.on("error", (e) => {
      reject(e);
      for (const p of pending.values()) p.reject(e);
      pending.clear();
      worker = null;
      workerReady = null; // try again on the next request
    });
  });
  workerReady.catch(() => {});
  worker.postMessage({ type: "load" });
  return workerReady;
}

const kokoroQueue = [];
let kokoroBusy = false;
function kokoroTurn(job) {
  return new Promise((resolve) => {
    kokoroQueue.push({ job, resolve });
    pumpKokoro();
  });
}
function pumpKokoro() {
  if (kokoroBusy || !kokoroQueue.length) return;
  let i = kokoroQueue.findIndex((e) => e.job?.urgent);
  if (i < 0) i = 0;
  const [entry] = kokoroQueue.splice(i, 1);
  kokoroBusy = true;
  entry.resolve(() => {
    kokoroBusy = false;
    pumpKokoro();
  });
}

async function kokoroStream(voice, text, onData, job) {
  await loadKokoro();
  const release = await kokoroTurn(job);
  try {
    await new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { onData, resolve, reject });
      worker.postMessage({ type: "speak", id, voice, parts: speechParts(text) });
    });
  } finally {
    release();
  }
}

// Split into sentences for streaming, without breaking at "Mr." or leaving tiny fragments
// (both make the voice sound choppy).
const sentenceSplitter = new Intl.Segmenter("en", { granularity: "sentence" });
const ABBREV = /\b(mr|mrs|ms|dr|prof|sr|jr|st|mt|vs|etc|inc|ltd|co|no|fig|approx|e\.g|i\.e|u\.s)\.\s*$/i;
export function speechParts(text) {
  const out = [];
  for (const { segment } of sentenceSplitter.segment(text)) {
    const seg = segment.trim();
    if (!seg) continue;
    const prev = out[out.length - 1];
    if (prev && (ABBREV.test(prev) || prev.length < 25)) out[out.length - 1] = `${prev} ${seg}`;
    else out.push(seg);
  }
  return out;
}

const PROVIDERS = { edge: edgeStream, openai: openaiStream, elevenlabs: elevenStream, kokoro: kokoroStream };

// ---------------------------------------------------------------------------
// Jobs: one per (voice, text). A job streams audio to any number of listeners
// while it's being made, then stays in an LRU cache as one finished buffer.
// ---------------------------------------------------------------------------

const MAX_CONCURRENT = Number(process.env.TTS_CONCURRENCY || 8);
const CACHE_MAX = Number(process.env.TTS_CACHE_MB || 200) * 1024 * 1024;
const jobs = new Map(); // key -> job (insertion order = LRU order)
let cachedBytes = 0;
let running = 0;
const queue = [];

class Job {
  constructor(key, provider, voice, text) {
    Object.assign(this, { key, provider, voice, text });
    this.parts = [];
    this.size = 0;
    this.done = false;
    this.error = null;
    this.listeners = new Set();
    this.lastUsed = Date.now();
  }
  emit(buf) {
    this.parts.push(buf);
    this.size += buf.length;
    for (const l of this.listeners) l.data(buf);
  }
  finish(err) {
    this.done = true;
    this.error = err || null;
    if (!err && this.parts.length > 1) this.parts = [Buffer.concat(this.parts)];
    for (const l of this.listeners) l.end(err);
    this.listeners.clear();
  }
  // Drop audio from a failed attempt. Anyone already listening gets cut off (they've
  // heard a partial take); later listeners get the clean retry.
  reset() {
    for (const l of this.listeners) l.end(new Error("restarted"));
    this.listeners.clear();
    this.parts = [];
    this.size = 0;
  }
  get buffer() {
    return this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
  }
}

async function run(job) {
  running++;
  const fn = PROVIDERS[job.provider];
  let lastErr;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fn(job.voice, job.text, (d) => job.emit(d), job);
        if (!job.size) throw new Error("no audio returned");
        job.finish();
        if (process.env.DEBUG_TTS) console.log(`${new Date().toISOString().slice(17, 23)} job done ${job.size}B ${job.text.slice(0, 30)}`);
        cachedBytes += job.size;
        evict();
        return;
      } catch (e) {
        lastErr = e;
        console.warn(`tts attempt ${attempt + 1} failed (${job.provider}): ${e.message}`);
        if (job.size) job.reset();
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    job.finish(lastErr);
    jobs.delete(job.key);
  } finally {
    running--;
    const next = queue.shift();
    if (next) run(next);
  }
}

function evict() {
  for (const [key, job] of jobs) {
    if (cachedBytes <= CACHE_MAX) break;
    if (!job.done) continue;
    jobs.delete(key);
    cachedBytes -= job.size;
  }
}

function parseVoice(voiceId) {
  const [provider, ...rest] = String(voiceId || "").split(":");
  let voice = rest.join(":");
  if (provider === "edge") voice = voice.replace(/^(en-US-(?:Ava|Andrew|Emma|Brian))MultilingualNeural$/, "$1Neural");
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (!PROVIDERS[provider] || !voice) throw bad("Unknown voice");
  if (provider === "openai" && !process.env.OPENAI_API_KEY) throw bad("OpenAI is not set up");
  if (provider === "elevenlabs" && !process.env.ELEVENLABS_API_KEY) throw bad("ElevenLabs is not set up");
  if (provider === "edge" && process.env.DISABLE_EDGE_TTS === "1") throw bad("Microsoft voices are turned off");
  if (provider === "kokoro" && !kokoroEnabled()) throw bad("Kokoro voices are turned off");
  return { provider, voice };
}

/** Get (or start) the job for this voice + text. */
export function getJob(voiceId, text, { priority = false } = {}) {
  const { provider, voice } = parseVoice(voiceId);
  const key = crypto.createHash("sha256").update(`${voiceId}\n${text}`).digest("hex");
  let job = jobs.get(key);
  if (job && priority) job.urgent = true;
  if (job) {
    jobs.delete(key); // move to the back of the LRU
    jobs.set(key, job);
    // Promote a queued prefetch if someone is now waiting on it.
    const qi = queue.indexOf(job);
    if (priority && qi > 0) queue.unshift(...queue.splice(qi, 1));
    return job;
  }
  job = new Job(key, provider, voice, text);
  job.urgent = priority;
  jobs.set(key, job);
  if (running < MAX_CONCURRENT) run(job);
  else if (priority) queue.unshift(job);
  else queue.push(job);
  return job;
}

/** Collect a whole job as one buffer (for tests and simple callers). */
export function synthesize(voiceId, text) {
  const job = getJob(voiceId, text, { priority: true });
  if (job.done && !job.error) return Promise.resolve(job.buffer);
  return new Promise((resolve, reject) => {
    const parts = [...job.parts];
    job.listeners.add({
      data: (d) => parts.push(d),
      end: (err) => (err ? reject(err) : resolve(Buffer.concat(parts))),
    });
  });
}
