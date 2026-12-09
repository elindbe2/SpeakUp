// SpeakUp front end: load an article, split it into chunks, play neural-voice audio chunk by chunk.
const $ = (id) => document.getElementById(id);
const audio = $("audio");
const player = $("player");

const CHARS_PER_SEC = 15; // rough speaking speed at 1x, for "time left"
const MAX_CHUNK = 420;
const FIRST_CHUNK = 180; // short first chunk so playback starts quickly
const PREFETCH = 3;

// ---------- storage ----------
const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(`speakup.${key}`)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`speakup.${key}`, JSON.stringify(value)); return true; } catch { return false; }
  },
};

const settings = Object.assign(
  { voice: null, rate: 1, follow: true, skipHeadings: false },
  store.get("settings", {})
);
const saveSettings = () => store.set("settings", settings);
// Earlier versions defaulted to Microsoft's "Multilingual" voices, which sometimes switch
// language mid-article. Move people to the same voice's English-only version.
if (/^edge:en-US-(Ava|Andrew|Emma|Brian)MultilingualNeural$/.test(settings.voice || "")) {
  settings.voice = settings.voice.replace("MultilingualNeural", "Neural");
  saveSettings();
}

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

// The recent list and reading positions live in localStorage; the documents themselves
// (a book can be megabytes) live in IndexedDB.
const bodies = (() => {
  const mem = new Map(); // fallback if IndexedDB isn't available (e.g. some private modes)
  let dbp = null;
  const open = () =>
    (dbp ??= new Promise((resolve, reject) => {
      const req = indexedDB.open("speakup", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("docs");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction("docs", mode);
      const req = fn(t.objectStore("docs"));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
    });
  };
  const safe = (p, fallback) => p.catch(fallback);
  return {
    get: (id) => safe(run("readonly", (st) => st.get(id)), () => mem.get(id)).then((v) => v ?? mem.get(id)),
    put: (id, v) => safe(run("readwrite", (st) => st.put(v, id)), () => mem.set(id, v)),
    del: (id) => { mem.delete(id); return safe(run("readwrite", (st) => st.delete(id)), () => {}); },
    clear: () => { mem.clear(); return safe(run("readwrite", (st) => st.clear()), () => {}); },
  };
})();

function loadDocs() { return store.get("docs", []); }
function saveDoc(doc) {
  const { paragraphs, ...meta } = doc;
  if (paragraphs) bodies.put(doc.id, paragraphs);
  let docs = loadDocs().filter((d) => d.id !== doc.id);
  docs.unshift({ ...meta, savedAt: Date.now() });
  for (const old of docs.slice(25)) bodies.del(old.id);
  docs = docs.slice(0, 25);
  store.set("docs", docs);
}
// Older versions kept whole documents in localStorage; move them to IndexedDB.
(function migrateDocs() {
  const docs = loadDocs();
  if (!docs.some((d) => d.paragraphs)) return;
  for (const d of docs) if (d.paragraphs) { bodies.put(d.id, d.paragraphs); delete d.paragraphs; }
  store.set("docs", docs);
})();
function savePosition() {
  if (!state.doc) return;
  const docs = loadDocs();
  const d = docs.find((x) => x.id === state.doc.id);
  if (d) { d.pos = state.idx; store.set("docs", docs); }
}

// ---------- text ----------
const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: "sentence" }) : null;
const ABBREV = /\b(mr|mrs|ms|dr|prof|sr|jr|st|mt|vs|etc|inc|ltd|co|no|fig|approx|e\.g|i\.e|u\.s)\.\s*$/i;
function sentences(text) {
  const raw = segmenter
    ? [...segmenter.segment(text)].map((s) => s.segment).filter((s) => s.trim())
    : text.match(/[^.!?…]+(?:[.!?…]+["'”’)\]]*\s*|$)/g) || [text];
  // Don't split after "Mr." and friends.
  const out = [];
  for (const s of raw) {
    if (out.length && ABBREV.test(out[out.length - 1])) out[out.length - 1] += s;
    else out.push(s);
  }
  return out;
}

// Break a long sentence at commas, then at spaces.
function splitLong(s, max) {
  if (s.length <= max) return [s];
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let cut = Math.max(rest.lastIndexOf(", ", max), rest.lastIndexOf("; ", max), rest.lastIndexOf(" – ", max), rest.lastIndexOf(" — ", max));
    if (cut < max * 0.4) cut = rest.lastIndexOf(" ", max);
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut + 1));
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) out.push(rest);
  return out;
}

function speakable(text, heading) {
  let t = text
    .replace(/https?:\/\/\S+/g, " link ")
    .replace(/\bwww\.\S+/g, " link ")
    .replace(/[*_#>`~|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (heading && !/[.!?:]$/.test(t)) t += ".";
  return t;
}

function buildChunks(paragraphs) {
  const chunks = [];
  paragraphs.forEach((p, pi) => {
    if (p.image) return; // images are shown, not spoken
    let buf = "";
    const flush = () => {
      if (buf.trim()) chunks.push({ pi, text: buf, heading: p.heading });
      buf = "";
    };
    for (const s of sentences(p.text)) {
      const limit = chunks.length === 0 ? FIRST_CHUNK : MAX_CHUNK;
      for (const piece of splitLong(s, MAX_CHUNK)) {
        if (buf && buf.length + piece.length > limit) flush();
        buf += piece;
      }
    }
    flush();
  });
  chunks.forEach((c) => (c.spoken = speakable(c.text, c.heading)));
  return chunks.filter((c) => /[\p{L}\p{N}]/u.test(c.spoken));
}

function splitPlainText(text) {
  return text
    .replace(/\r/g, "")
    .split(/\n\s*\n|\n(?=\s*[-*•\d]+[.)]?\s)/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

// ---------- state ----------
const state = {
  doc: null,
  chunks: [],
  idx: 0,
  playing: false, // user intent: should audio be playing?
  voices: [],
  deviceVoices: [],
  retries: 0,
  playToken: 0,
  sleepAt: null, // timestamp, or "end"
  lastUserScroll: 0,
};

const isDevice = (v) => String(v || "").startsWith("device:");

// ---------- views ----------
function showHome(push = true) {
  $("homeView").hidden = false;
  $("contentsBtn").hidden = true;
  $("readerView").hidden = true;
  renderRecent();
  if (push && location.hash === "#read") history.back();
  window.scrollTo(0, 0);
}
function showReader(push = true) {
  $("homeView").hidden = true;
  $("contentsBtn").hidden = (state.contents?.length || 0) < 2;
  $("readerView").hidden = false;
  player.hidden = false;
  if (push && location.hash !== "#read") history.pushState({ read: true }, "", "#read");
}
window.addEventListener("popstate", () => {
  if (location.hash === "#read" && state.doc) showReader(false);
  else showHome(false);
});
$("homeBtn").addEventListener("click", () => showHome());

function renderRecent() {
  const docs = loadDocs();
  $("recentSection").hidden = !docs.length;
  const list = $("recentList");
  list.innerHTML = "";
  for (const d of docs) {
    const total = d.chunkCount || 1;
    const pct = Math.min(100, Math.round(((d.pos || 0) / total) * 100));
    const li = document.createElement("li");
    const open = document.createElement("button");
    open.className = "open";
    open.innerHTML = `<span class="title"></span><span class="info"></span>`;
    open.querySelector(".title").textContent = d.title;
    open.querySelector(".info").textContent = [d.kind === "book" ? `📖 ${d.byline || "Book"}` : d.siteName, pct ? `${pct}% listened` : "Not started"].filter(Boolean).join(" · ");
    open.addEventListener("click", () => openSaved(d));
    const del = document.createElement("button");
    del.className = "icon-btn del";
    del.setAttribute("aria-label", `Remove ${d.title}`);
    del.textContent = "✕";
    del.addEventListener("click", () => {
      store.set("docs", loadDocs().filter((x) => x.id !== d.id));
      bodies.del(d.id);
      renderRecent();
    });
    li.append(open, del);
    list.append(li);
  }
}
$("clearRecent").addEventListener("click", () => {
  store.set("docs", []);
  bodies.clear();
  renderRecent();
});

async function openSaved(meta) {
  const paragraphs = await bodies.get(meta.id);
  if (!paragraphs) {
    store.set("docs", loadDocs().filter((x) => x.id !== meta.id));
    renderRecent();
    $("formError").textContent = "That one isn't saved on this device any more. Open it again to listen.";
    $("formError").hidden = false;
    return;
  }
  openDoc({ ...meta, paragraphs }, meta.pos || 0);
}

function renderArticle() {
  const { doc, chunks } = state;
  const meta = $("articleMeta");
  meta.textContent = "";
  const parts = [];
  if (doc.url) {
    const a = document.createElement("a");
    a.href = doc.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = doc.siteName || new URL(doc.url).hostname;
    parts.push(a);
  }
  if (doc.byline) parts.push(doc.byline);
  parts.push(`${fmtDuration(chunks.reduce((n, c) => n + c.spoken.length, 0) / CHARS_PER_SEC / 60)} listen`);
  parts.forEach((part, i) => meta.append(...(i ? [" · ", part] : [part])));

  const body = $("articleBody");
  body.innerHTML = "";
  const paraEls = doc.paragraphs.map((p, pi) => {
    if (p.image) return renderImage(p);
    const el = document.createElement(p.heading ? (pi === 0 ? "h2" : "h3") : "p");
    el.className = "para";
    return el;
  });
  state.spans = [];
  state.markedIdx = -1;
  chunks.forEach((c, i) => {
    const span = document.createElement("span");
    state.spans.push(span);
    span.className = "chunk";
    span.dataset.i = i;
    span.textContent = c.text;
    const el = paraEls[c.pi];
    if (el.childNodes.length) el.append(" ");
    el.append(span);
  });
  // Paragraphs with nothing speakable still show, just not clickable.
  doc.paragraphs.forEach((p, pi) => {
    if (!p.image && !paraEls[pi].childNodes.length) paraEls[pi].textContent = p.text;
  });
  body.append(...paraEls);
}

function renderImage(p) {
  const fig = document.createElement("figure");
  fig.className = "para figure";
  const img = document.createElement("img");
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer"; // some sites refuse images linked from elsewhere
  img.alt = p.alt || "";
  if (p.width && p.height) {
    img.width = p.width;
    img.height = p.height;
  }
  if (p.srcset) {
    img.srcset = p.srcset;
    img.sizes = "(max-width: 720px) 100vw, 688px";
  }
  img.src = p.image;
  img.addEventListener("error", () => fig.remove()); // broken or blocked: just leave it out
  fig.append(img);
  if (p.caption) {
    const cap = document.createElement("figcaption");
    cap.textContent = p.caption;
    fig.append(cap);
  }
  return fig;
}

$("articleBody").addEventListener("click", (e) => {
  const span = e.target.closest(".chunk");
  if (!span) return;
  if (window.getSelection()?.toString()) return; // user is selecting text
  unlockAudio();
  jumpTo(Number(span.dataset.i), true);
});

for (const ev of ["wheel", "touchmove"]) {
  window.addEventListener(ev, () => (state.lastUserScroll = Date.now()), { passive: true });
}

function markCurrent(scroll = true) {
  const spans = state.spans;
  if (!spans?.length) return;
  // Books have thousands of sentences: only update the ones between the old and new position.
  const prev = state.markedIdx ?? -1;
  if (prev >= 0 && spans[prev]) spans[prev].classList.remove("current");
  const [from, to] = prev < 0 ? [0, spans.length] : [Math.min(prev, state.idx), Math.max(prev, state.idx) + 1];
  for (let i = from; i < to && i < spans.length; i++) spans[i].classList.toggle("done", i < state.idx);
  state.markedIdx = state.idx;
  const cur = spans[state.idx];
  if (!cur) return;
  cur.classList.add("current");
  if (scroll && settings.follow && !document.hidden && !$("readerView").hidden && Date.now() - state.lastUserScroll > 4000) {
    const r = cur.getBoundingClientRect();
    const playerTop = player.getBoundingClientRect().top;
    if (r.top < 80 || r.bottom > playerTop - 20) {
      cur.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }
}

// ---------- loading content ----------
function looksLikeUrl(s) {
  const t = s.trim();
  if (/^https?:\/\/\S+$/i.test(t)) return t;
  if (/^(www\.)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(t) && !/\s/.test(t)) return `https://${t}`;
  // Shared from another app: "Some headline https://site/article"
  const urls = t.match(/https?:\/\/\S+/g);
  if (urls?.length === 1 && t.length < 400) return urls[0];
  return null;
}

async function loadInput(raw, titleHint) {
  const err = $("formError");
  err.hidden = true;
  const text = raw.trim();
  if (!text) {
    err.textContent = "Paste a link or some text first.";
    err.hidden = false;
    return null;
  }
  const url = looksLikeUrl(text);
  if (url) {
    const btn = $("goBtn");
    const label = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "Fetching article…";
    try {
      const res = await fetch(`/api/extract?url=${encodeURIComponent(url)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Couldn't load that page.");
      return { id: hash(data.url), ...data };
    } catch (e) {
      err.textContent = e.message === "Failed to fetch" ? "No connection. Check your internet and try again." : e.message;
      err.hidden = false;
      return null;
    } finally {
      btn.disabled = false;
      btn.innerHTML = label;
    }
  }
  const paras = splitPlainText(text);
  const first = paras[0] || "Pasted text";
  const title = titleHint || (first.length > 80 ? `${first.slice(0, 77).replace(/\s+\S*$/, "")}…` : first);
  return {
    id: hash(text),
    title,
    siteName: "Pasted text",
    url: null,
    byline: null,
    paragraphs: paras.map((t) => ({ text: t, heading: false })),
  };
}

function openDoc(doc, pos = 0) {
  stopPlayback();
  clearAudioCache();
  state.doc = doc;
  state.chunks = buildChunks(doc.paragraphs);
  // Characters left from each chunk to the end, for "time left" (cheap even for books).
  state.charsLeft = new Array(state.chunks.length + 1).fill(0);
  for (let i = state.chunks.length - 1; i >= 0; i--) state.charsLeft[i] = state.charsLeft[i + 1] + state.chunks[i].spoken.length;
  // New book: start where the text starts (after cover, copyright...), if the book says.
  if (!pos && doc.startAt) pos = Math.max(0, state.chunks.findIndex((c) => c.pi >= doc.startAt));
  state.idx = pos >= state.chunks.length - 1 ? 0 : Math.max(0, pos);
  doc.chunkCount = state.chunks.length;
  saveDoc({ ...doc, pos: state.idx });
  renderArticle();
  renderContents();
  showReader();
  window.scrollTo(0, 0);
  markCurrent(state.idx > 0);
  updateProgress();
  updateMediaMetadata();
  setPlayerError(null);
  prefetch(state.idx);
}

$("inputForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  unlockAudio();
  const doc = await loadInput($("input").value);
  if (!doc) return;
  $("input").value = "";
  // Start reading straight away: the tap counts as permission to play.
  openAndPlay(doc);
});

// Pasting a link into the empty box starts reading straight away. (The paste is a user
// gesture, so audio is allowed to start.)
$("input").addEventListener("paste", (e) => {
  const text = e.clipboardData?.getData("text") || "";
  if ($("input").value.trim() || !looksLikeUrl(text)) return;
  e.preventDefault();
  $("input").value = text.trim();
  $("formError").hidden = true;
  unlockAudio();
  $("inputForm").requestSubmit();
});

// ---------- audio ----------
// A few frames of silent MP3, built in memory. Playing it inside a tap "unlocks" the
// <audio> element on iOS so later chunks can play without another tap.
let unlocked = false;
const silentUrl = (() => {
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0xc0]); // MPEG-1 Layer III, 128 kbps, 44.1 kHz, mono; zero data = silence
  const all = new Uint8Array(frame.length * 4);
  for (let i = 0; i < 4; i++) all.set(frame, i * frame.length);
  return URL.createObjectURL(new Blob([all], { type: "audio/mpeg" }));
})();
function unlockAudio() {
  if (unlocked) return;
  unlocked = true;
  if (!audio.src) {
    audio.src = silentUrl;
    audio.play().catch(() => {});
  }
  // Warm up speech synthesis too, for device voices.
  if ("speechSynthesis" in window) speechSynthesis.getVoices();
}

function ttsUrl(i, voice = settings.voice) {
  return new URL(`/api/tts?voice=${encodeURIComponent(voice)}&text=${encodeURIComponent(state.chunks[i].spoken)}`, location.href).href;
}
const isOurAudio = () => audio.src.includes("/api/tts?");

// Ask the server to start making the next few chunks now, so they're ready (or already
// streaming) by the time we need them.
const prefetched = new Set();
function prefetch(from) {
  if (isDevice(settings.voice) || !settings.voice) return;
  const texts = [];
  for (let j = from; j < Math.min(state.chunks.length, from + PREFETCH); j++) {
    const key = `${settings.voice}|${state.chunks[j].spoken}`;
    if (prefetched.has(key)) continue;
    prefetched.add(key);
    texts.push(state.chunks[j].spoken);
  }
  if (!texts.length) return;
  fetch("/api/tts/prefetch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ voice: settings.voice, texts }),
    keepalive: true,
  }).catch(() => {
    texts.forEach((t) => prefetched.delete(`${settings.voice}|${t}`));
  });
}
function clearAudioCache() {
  prefetched.clear();
  if (isStreaming()) {
    streamStop();
    audio.removeAttribute("src");
  }
}

function setLoading(on) { player.classList.toggle("loading", on); }
function setPlayingUI(on) {
  player.classList.toggle("playing", on);
  $("playBtn").setAttribute("aria-label", on ? "Pause" : "Play");
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = on ? "playing" : "paused";
}

function setPlayerError(msg, { retry = false } = {}) {
  const el = $("playerError");
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg + " ";
  if (retry) {
    const b = document.createElement("button");
    b.textContent = "Try again";
    b.addEventListener("click", () => { setPlayerError(null); play(); });
    el.append(b);
  }
  if (state.deviceVoices.length && !isDevice(settings.voice)) {
    const b = document.createElement("button");
    b.textContent = "Use device voice";
    b.addEventListener("click", () => {
      setVoice(`device:${bestDeviceVoice().voiceURI}`);
      setPlayerError(null);
      play();
    });
    el.append(b);
  }
  el.hidden = false;
}

async function playIndex(i) {
  if (i >= state.chunks.length) return finished();
  state.idx = i;
  state.playing = true;
  const token = ++state.playToken;
  markCurrent();
  updateProgress();
  savePositionSoon();
  setPlayingUI(true);
  setPlayerError(null);

  if (isDevice(settings.voice)) return speakDevice(i, token);

  setLoading(true);
  state.retries = 0;
  prefetch(i + 1);
  if (canStream) {
    streamStart(i);
    playLoaded(token);
  } else {
    startAudio(ttsUrl(i), token);
  }
}

function startAudio(url, token) {
  audio.src = url;
  playLoaded(token);
}

function playLoaded(token) {
  audio.defaultPlaybackRate = settings.rate;
  audio.playbackRate = settings.rate;
  if ("preservesPitch" in audio) audio.preservesPitch = true;
  audio.play().catch((e) => {
    if (token !== state.playToken || e.name === "AbortError") return;
    if (e.name === "NotAllowedError") {
      state.playing = false;
      setPlayingUI(false);
      setLoading(false);
      setPlayerError("Tap play to start.");
    }
    // Other failures surface through the "error" event below.
  });
}

// ---------- continuous stream (Android, desktop) ----------
// Every chunk is appended, back to back, to ONE audio stream (Media Source Extensions), with
// a minute or two buffered ahead. The audio never stops between chunks, so phones don't freeze
// the page when the screen is off, and even if they did, the buffered audio keeps playing.
// iPhones don't support this for MP3, so they use one <audio> source per chunk instead.
const canStream = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported?.("audio/mpeg");
const BUFFER_AHEAD = 90; // seconds
const stream = { ms: null, sb: null, url: null, timeline: [], next: 0, loading: false, token: 0, ctrl: null, ended: false };
const isStreaming = () => !!stream.url && audio.src === stream.url;

function streamStop() {
  stream.token++;
  stream.ctrl?.abort();
  if (stream.url) URL.revokeObjectURL(stream.url);
  Object.assign(stream, { ms: null, sb: null, url: null, timeline: [], loading: false, ended: false });
}

function streamStart(i) {
  streamStop();
  const token = stream.token;
  stream.next = i;
  stream.ms = new MediaSource();
  stream.url = URL.createObjectURL(stream.ms);
  audio.src = stream.url;
  stream.ms.addEventListener(
    "sourceopen",
    () => {
      if (token !== stream.token) return;
      stream.sb = stream.ms.addSourceBuffer("audio/mpeg");
      if (stream.sb.mode !== "sequence") stream.sb.mode = "sequence";
      pumpStream(token);
    },
    { once: true }
  );
}

function appendToStream(data) {
  const sb = stream.sb;
  return new Promise((resolve, reject) => {
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error("Couldn't add audio to the stream")); };
    const cleanup = () => { sb.removeEventListener("updateend", done); sb.removeEventListener("error", fail); };
    sb.addEventListener("updateend", done);
    sb.addEventListener("error", fail);
    try {
      sb.appendBuffer(data);
    } catch (e) {
      cleanup();
      reject(e);
    }
  });
}

async function appendWithRoom(data, token) {
  try {
    await appendToStream(data);
  } catch (e) {
    if (e.name !== "QuotaExceededError" || token !== stream.token) throw e;
    // Out of buffer space (very long listening session): drop audio we've already played.
    const upTo = audio.currentTime - 30;
    if (upTo <= 0) throw e;
    await new Promise((r) => { stream.sb.addEventListener("updateend", r, { once: true }); stream.sb.remove(0, upTo); });
    await appendToStream(data);
  }
}

const bufferedEnd = () => {
  const b = stream.sb?.buffered;
  return b && b.length ? b.end(b.length - 1) : 0;
};

// Load chunks until enough is buffered ahead. Called again from "timeupdate" as playback moves on,
// so no timers are needed (timers are throttled in the background; media events are not).
async function pumpStream(token) {
  if (stream.loading || !stream.sb) return;
  stream.loading = true;
  try {
    while (token === stream.token) {
      if (stream.next >= state.chunks.length) {
        if (!stream.ended && stream.ms.readyState === "open" && !stream.sb.updating) {
          stream.ms.endOfStream();
          stream.ended = true;
        }
        break;
      }
      if (bufferedEnd() - audio.currentTime > BUFFER_AHEAD) break;
      const j = stream.next;
      stream.next = nextIndex(j);
      prefetch(j + 1); // let the server make upcoming chunks in parallel
      const entry = { i: j, start: stream.sb.timestampOffset, end: null };
      stream.timeline.push(entry);
      let got = 0;
      for (let attempt = 0; attempt < 3 && !got && token === stream.token; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 1000 * attempt));
        try {
          stream.ctrl = new AbortController();
          const res = await fetch(ttsUrl(j), { signal: stream.ctrl.signal });
          if (!res.ok) throw new Error(`voice error ${res.status}`);
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done || token !== stream.token) break;
            await appendWithRoom(value, token);
            got += value.length;
          }
        } catch (e) {
          if (e.name === "AbortError" || token !== stream.token) return;
          if (got) break; // part of the chunk made it: keep going rather than repeat it
        }
      }
      if (token !== stream.token) return;
      if (!got) throw new Error("The voice service didn't respond.");
      entry.end = stream.sb.timestampOffset;
    }
  } catch (e) {
    if (token !== stream.token) return;
    // Only an error if we've run out of audio; otherwise playback continues and we retry later.
    if (bufferedEnd() - audio.currentTime < 1) {
      state.playing = false;
      audio.pause();
      setLoading(false);
      setPlayingUI(false);
      setPlayerError(navigator.onLine === false ? "You're offline." : e.message, { retry: true });
    }
  } finally {
    if (token === stream.token) stream.loading = false;
  }
}

// Which chunk is playing right now, from the audio clock.
function streamEntryAt(t) {
  const tl = stream.timeline;
  for (let k = tl.length - 1; k >= 0; k--) if (t + 0.05 >= tl[k].start) return tl[k];
  return null;
}
function syncStreamPosition() {
  const entry = streamEntryAt(audio.currentTime);
  if (entry && entry.i !== state.idx) {
    state.idx = entry.i;
    markCurrent();
    savePositionSoon();
  }
}
// Seek within what's already buffered, if chunk i is there.
function streamSeekTo(i) {
  if (!isStreaming()) return false;
  const entry = stream.timeline.find((e) => e.i === i);
  if (!entry) return false;
  const b = stream.sb.buffered;
  for (let k = 0; k < b.length; k++) {
    if (entry.start + 0.01 >= b.start(k) && entry.start < b.end(k)) {
      audio.currentTime = entry.start + 0.01;
      state.idx = i;
      markCurrent();
      updateProgress();
      savePositionSoon();
      return true;
    }
  }
  return false;
}

audio.addEventListener("playing", () => {
  if (isOurAudio() || isStreaming()) setLoading(false);
});
audio.addEventListener("waiting", () => {
  if ((isOurAudio() || isStreaming()) && state.playing) setLoading(true);
});
audio.addEventListener("error", () => {
  if (isStreaming() && state.playing) {
    state.playing = false;
    setLoading(false);
    setPlayingUI(false);
    setPlayerError("Playback failed.", { retry: true });
    return;
  }
  if (!isOurAudio() || !state.playing) return;
  const token = state.playToken;
  if (state.retries < 2) {
    state.retries++;
    setTimeout(() => {
      if (token === state.playToken) startAudio(`${ttsUrl(state.idx)}&retry=${state.retries}`, token);
    }, 1000 * state.retries);
    return;
  }
  state.playing = false;
  setLoading(false);
  setPlayingUI(false);
  setPlayerError(navigator.onLine === false ? "You're offline." : "The voice service didn't respond.", { retry: true });
});

audio.addEventListener("ended", () => {
  if (!state.playing) return;
  if (isStreaming()) return finished();
  if (isOurAudio()) advance();
});
audio.addEventListener("timeupdate", () => {
  if (isStreaming()) {
    syncStreamPosition();
    if (!stream.loading && bufferedEnd() - audio.currentTime < BUFFER_AHEAD) pumpStream(stream.token);
  }
  updateProgress();
  checkSleep();
});
audio.addEventListener("pause", () => {
  // Paused by the system (headphones unplugged, phone call, another app).
  if (state.playing && !audio.ended && (isOurAudio() || isStreaming()) && !player.classList.contains("loading")) {
    state.playing = false;
    setPlayingUI(false);
  }
});
audio.addEventListener("play", () => {
  if ((isOurAudio() || isStreaming()) && !state.playing) {
    state.playing = true;
    setPlayingUI(true);
  }
});

function nextIndex(i) {
  let n = i + 1;
  if (settings.skipHeadings) while (n < state.chunks.length && state.chunks[n].heading) n++;
  return n;
}

function advance() {
  if (state.sleepAt === "end" && nextIndex(state.idx) >= state.chunks.length) state.sleepAt = null;
  if (checkSleep()) return;
  playIndex(nextIndex(state.idx));
}

function finished() {
  state.playing = false;
  state.idx = state.chunks.length - 1;
  setPlayingUI(false);
  updateProgress(1);
  const docs = loadDocs();
  const d = docs.find((x) => x.id === state.doc?.id);
  if (d) { d.pos = state.chunks.length; store.set("docs", docs); }
  state.idx = 0; // next press of play starts over
  markCurrent(false);
}

function play() {
  if (!state.chunks.length) return;
  if (!settings.voice) return setPlayerError("No voices are available right now.");
  unlockAudio();
  if (!isDevice(settings.voice) && isStreaming() && audio.paused && !audio.ended && stream.timeline.some((e) => e.i === state.idx)) {
    state.playing = true;
    setPlayingUI(true);
    audio.playbackRate = settings.rate;
    if (streamEntryAt(audio.currentTime)?.i !== state.idx) streamSeekTo(state.idx);
    audio.play().catch(() => playIndex(state.idx));
    return;
  }
  if (!isDevice(settings.voice) && isOurAudio() && audio.src.startsWith(ttsUrl(state.idx)) && audio.paused && !audio.ended && audio.currentTime > 0) {
    state.playing = true;
    setPlayingUI(true);
    audio.playbackRate = settings.rate;
    audio.play().catch(() => playIndex(state.idx));
    return;
  }
  playIndex(state.idx);
}

function pause() {
  state.playing = false;
  state.playToken++;
  setLoading(false);
  setPlayingUI(false);
  audio.pause();
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  savePosition();
}

function stopPlayback() {
  pause();
  streamStop();
  audio.removeAttribute("src");
  audio.load();
}

function jumpTo(i, autoplay = state.playing) {
  i = Math.max(0, Math.min(state.chunks.length - 1, i));
  // Already buffered (e.g. next/previous sentence): just move the playhead.
  if (streamSeekTo(i)) {
    if (autoplay && audio.paused) play();
    return;
  }
  if (autoplay) return playIndex(i);
  state.playToken++;
  streamStop();
  audio.pause();
  audio.removeAttribute("src");
  state.idx = i;
  markCurrent();
  updateProgress();
  savePositionSoon();
  prefetch(i);
}

$("playBtn").addEventListener("click", () => (state.playing ? pause() : play()));
$("prevBtn").addEventListener("click", () => {
  if (isStreaming() && state.playing) {
    const entry = streamEntryAt(audio.currentTime);
    if (entry && audio.currentTime - entry.start > 3) {
      audio.currentTime = entry.start + 0.01;
      return;
    }
    return jumpTo(state.idx - 1);
  }
  if (!isDevice(settings.voice) && state.playing && audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  jumpTo(state.idx - 1);
});
$("nextBtn").addEventListener("click", () => jumpTo(nextIndex(state.idx)));

let saveTimer;
function savePositionSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(savePosition, 1500);
}
window.addEventListener("pagehide", savePosition);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) savePosition();
  else markCurrent();
});

// ---------- device voices (fallback) ----------
function loadDeviceVoices() {
  if (!("speechSynthesis" in window)) return;
  const voices = speechSynthesis.getVoices();
  state.deviceVoices = voices;
  renderVoices();
}
if ("speechSynthesis" in window) {
  loadDeviceVoices();
  speechSynthesis.addEventListener?.("voiceschanged", loadDeviceVoices);
}

function bestDeviceVoice() {
  const lang = (navigator.language || "en").slice(0, 2);
  const vs = state.deviceVoices.filter((v) => v.lang?.toLowerCase().startsWith(lang));
  const pool = vs.length ? vs : state.deviceVoices;
  const score = (v) => (/natural|neural|premium|enhanced/i.test(v.name) ? 3 : 0) + (/google|siri|samantha/i.test(v.name) ? 1 : 0) + (v.default ? 0.5 : 0);
  return [...pool].sort((a, b) => score(b) - score(a))[0];
}

function speakDevice(i, token) {
  const synth = window.speechSynthesis;
  const voice = state.deviceVoices.find((v) => `device:${v.voiceURI}` === settings.voice);
  synth.cancel();
  const u = new SpeechSynthesisUtterance(state.chunks[i].spoken);
  if (voice) { u.voice = voice; u.lang = voice.lang; }
  u.rate = Math.min(settings.rate, 2.5);
  u.onend = () => {
    if (token === state.playToken && state.playing) advance();
  };
  u.onerror = (e) => {
    if (token !== state.playToken || e.error === "interrupted" || e.error === "canceled") return;
    state.playing = false;
    setPlayingUI(false);
    setPlayerError("This browser's built-in voice failed. Pick a different voice.");
  };
  synth.speak(u);
}

// ---------- progress ----------
function fmtDuration(mins) {
  mins = Math.max(1, Math.round(mins));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m && h < 10 ? `${h} h ${m} min` : `${h} h`;
}

function updateProgress(forceFrac) {
  const n = state.chunks.length || 1;
  let frac;
  if (forceFrac != null) frac = forceFrac;
  else {
    let within = 0;
    const entry = isStreaming() ? stream.timeline.find((e) => e.i === state.idx) : null;
    if (entry) {
      const len = (entry.end ?? entry.start + state.chunks[state.idx].spoken.length / CHARS_PER_SEC) - entry.start;
      within = len > 0 ? Math.min(1, Math.max(0, (audio.currentTime - entry.start) / len)) : 0;
    } else if (!isDevice(settings.voice) && isOurAudio() && state.chunks[state.idx]) {
      // While a chunk is still streaming its duration is unknown, so estimate it.
      const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : state.chunks[state.idx].spoken.length / CHARS_PER_SEC;
      within = Math.min(1, audio.currentTime / d);
    }
    frac = (state.idx + (within || 0)) / n;
  }
  $("progressFill").style.width = `${(frac * 100).toFixed(2)}%`;
  $("progressBar").setAttribute("aria-valuenow", Math.round(frac * 100));
  const remainingChars = state.charsLeft?.[state.idx] ?? 0;
  const mins = Math.round(remainingChars / CHARS_PER_SEC / settings.rate / 60);
  $("timeLeft").textContent = forceFrac === 1 ? "Done" : mins < 1 ? "<1 min left" : `${fmtDuration(mins)} left`;
}

function seekFromPointer(e) {
  const r = $("progressBar").getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  return Math.min(state.chunks.length - 1, Math.floor(frac * state.chunks.length));
}
$("progressBar").addEventListener("pointerdown", (e) => {
  const bar = $("progressBar");
  bar.setPointerCapture(e.pointerId);
  const move = (ev) => {
    const i = seekFromPointer(ev);
    $("progressFill").style.width = `${(i / state.chunks.length) * 100}%`;
  };
  const up = (ev) => {
    bar.removeEventListener("pointermove", move);
    bar.removeEventListener("pointerup", up);
    state.lastUserScroll = 0;
    jumpTo(seekFromPointer(ev));
  };
  bar.addEventListener("pointermove", move);
  bar.addEventListener("pointerup", up);
});
$("progressBar").addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight") jumpTo(state.idx + 1);
  if (e.key === "ArrowLeft") jumpTo(state.idx - 1);
});

// ---------- lock screen / headphone controls ----------
function updateMediaMetadata() {
  if (!("mediaSession" in navigator) || !state.doc) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: state.doc.title,
    artist: state.doc.siteName || "SpeakUp",
    album: "SpeakUp",
    artwork: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  });
}
if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch {} };
  set("play", () => play());
  set("pause", () => pause());
  set("stop", () => pause());
  set("previoustrack", () => jumpTo(state.idx - 1));
  set("nexttrack", () => jumpTo(nextIndex(state.idx)));
  set("seekbackward", () => {
    if (!isDevice(settings.voice) && audio.currentTime > 5) audio.currentTime -= 10;
    else jumpTo(state.idx - 1);
  });
  set("seekforward", () => {
    if (isStreaming() && bufferedEnd() - audio.currentTime > 10) audio.currentTime += 10;
    else if (!isStreaming() && !isDevice(settings.voice) && Number.isFinite(audio.duration) && audio.duration - audio.currentTime > 10) audio.currentTime += 10;
    else jumpTo(nextIndex(state.idx));
  });
}

// ---------- keyboard ----------
document.addEventListener("keydown", (e) => {
  if (e.target.matches("textarea, input") || $("readerView").hidden) return;
  if (e.key === " " || e.key === "k") { e.preventDefault(); state.playing ? pause() : play(); }
  if (e.key === "ArrowRight" || e.key === "l") jumpTo(nextIndex(state.idx));
  if (e.key === "ArrowLeft" || e.key === "j") jumpTo(state.idx - 1);
});

// ---------- settings ----------
const dialog = $("settings");
$("settingsBtn").addEventListener("click", () => {
  renderVoices();
  dialog.showModal();
});
dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
$("speedBtn").addEventListener("click", () => {
  const steps = [1, 1.25, 1.5, 1.75, 2, 2.5, 0.75];
  const i = steps.findIndex((s) => Math.abs(s - settings.rate) < 0.01);
  setRate(steps[(i + 1) % steps.length]);
});

function fmtRate(r) { return `${Number(r.toFixed(2))}×`; }
function setRate(r) {
  settings.rate = Math.min(3, Math.max(0.5, r));
  saveSettings();
  audio.playbackRate = settings.rate;
  audio.defaultPlaybackRate = settings.rate;
  $("speedBtn").textContent = fmtRate(settings.rate);
  $("speedLabel").textContent = fmtRate(settings.rate);
  $("speedRange").value = settings.rate;
  document.querySelectorAll("[data-speed]").forEach((b) => b.classList.toggle("active", Math.abs(Number(b.dataset.speed) - settings.rate) < 0.01));
  updateProgress();
}
$("speedRange").addEventListener("input", (e) => setRate(Number(e.target.value)));
document.querySelectorAll("[data-speed]").forEach((b) => b.addEventListener("click", () => setRate(Number(b.dataset.speed))));

$("followToggle").checked = settings.follow;
$("followToggle").addEventListener("change", (e) => { settings.follow = e.target.checked; saveSettings(); });
$("skipHeadingsToggle").checked = settings.skipHeadings;
$("skipHeadingsToggle").addEventListener("change", (e) => { settings.skipHeadings = e.target.checked; saveSettings(); });

document.querySelectorAll("[data-sleep]").forEach((b) =>
  b.addEventListener("click", () => {
    const v = b.dataset.sleep;
    state.sleepAt = v === "0" ? null : v === "end" ? "end" : Date.now() + Number(v) * 60000;
    document.querySelectorAll("[data-sleep]").forEach((x) => x.classList.toggle("active", x === b && v !== "0"));
  })
);
function checkSleep() {
  if (typeof state.sleepAt === "number" && Date.now() >= state.sleepAt) {
    state.sleepAt = null;
    document.querySelectorAll("[data-sleep]").forEach((x) => x.classList.remove("active"));
    pause();
    return true;
  }
  if (state.sleepAt === "end" && state.idx >= state.chunks.length - 1 && audio.ended) {
    state.sleepAt = null;
  }
  return false;
}

function setVoice(id) {
  if (id === settings.voice) return;
  const wasPlaying = state.playing;
  if (wasPlaying) pause();
  settings.voice = id;
  saveSettings();
  clearAudioCache();
  audio.removeAttribute("src");
  renderVoices();
  if (wasPlaying) play();
  else if (state.doc) prefetch(state.idx);
}

let previewAudio;
function previewVoice(v) {
  if (previewAudio) previewAudio.pause();
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  const text = `Hi, I'm ${v.name}. This is how I'll sound reading your articles.`;
  if (isDevice(v.id)) {
    const u = new SpeechSynthesisUtterance(text);
    u.voice = v.native;
    u.rate = settings.rate;
    speechSynthesis.speak(u);
    return;
  }
  // Start playback inside the tap so mobile browsers allow it.
  previewAudio = new Audio(`/api/tts?voice=${encodeURIComponent(v.id)}&text=${encodeURIComponent(text)}`);
  previewAudio.playbackRate = settings.rate;
  previewAudio.play().catch(() => {});
}

function renderVoices() {
  const list = $("voiceList");
  list.innerHTML = "";
  const groups = new Map();
  for (const v of state.voices) {
    if (!groups.has(v.provider)) groups.set(v.provider, []);
    groups.get(v.provider).push(v);
  }
  const device = state.deviceVoices
    .filter((v) => v.lang?.startsWith((navigator.language || "en").slice(0, 2)))
    .map((v) => ({ id: `device:${v.voiceURI}`, name: v.name, desc: `${v.lang}${v.localService ? " · offline" : ""}`, native: v }));
  if (device.length) groups.set("Built into this device (lower quality)", device);

  if (!state.voices.length && !device.length) {
    list.textContent = "No voices are available right now. Check your connection.";
    return;
  }
  for (const [name, voices] of groups) {
    const h = document.createElement("div");
    h.className = "voice-group";
    h.textContent = name;
    list.append(h);
    for (const v of voices) {
      const row = document.createElement("div");
      row.className = "voice";
      row.setAttribute("role", "radio");
      row.setAttribute("aria-checked", String(v.id === settings.voice));
      row.tabIndex = 0;
      row.innerHTML = `<span class="v-main"><span class="v-name"></span><span class="v-desc"></span></span>`;
      row.querySelector(".v-name").textContent = v.name;
      row.querySelector(".v-desc").textContent = v.desc;
      const pv = document.createElement("button");
      pv.type = "button";
      pv.className = "v-preview";
      pv.setAttribute("aria-label", `Preview ${v.name}`);
      pv.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>`;
      pv.addEventListener("click", (e) => { e.stopPropagation(); previewVoice(v); });
      row.append(pv);
      const choose = () => { setVoice(v.id); previewVoice(v); };
      row.addEventListener("click", choose);
      row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(); } });
      list.append(row);
    }
  }
}

async function loadVoices() {
  try {
    const res = await fetch("/api/voices");
    const data = await res.json();
    state.voices = data.voices || [];
    if (data.version) $("versionLabel").textContent = `Version ${data.version}${canStream ? "" : " · basic player"}`;
    const known = state.voices.some((v) => v.id === settings.voice) || isDevice(settings.voice);
    if (!known) {
      settings.voice = data.default || (state.deviceVoices.length ? `device:${bestDeviceVoice().voiceURI}` : null);
      saveSettings();
    }
  } catch {
    if (!settings.voice && state.deviceVoices.length) settings.voice = `device:${bestDeviceVoice().voiceURI}`;
  }
  renderVoices();
}

// ---------- files: EPUB books and text files ----------
async function loadFile(file) {
  const err = $("formError");
  err.hidden = true;
  const name = file.name || "";
  const isEpub = /\.epub$/i.test(name) || file.type === "application/epub+zip";
  const isText = /\.(txt|text|md)$/i.test(name) || file.type.startsWith("text/plain");
  if (!isEpub && !isText) {
    err.textContent = "SpeakUp can open EPUB books and .txt files. (PDF isn't supported yet.)";
    err.hidden = false;
    return;
  }
  if (isText) {
    const text = await file.text();
    const doc = await loadInput(text, name.replace(/\.[^.]+$/, ""));
    if (doc) openAndPlay({ ...doc, siteName: "Text file" });
    return;
  }
  const btn = $("goBtn");
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Opening book…";
  try {
    const res = await fetch("/api/epub", { method: "POST", headers: { "content-type": "application/epub+zip" }, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Couldn't open that book.");
    const id = hash(`${data.title}|${data.byline}|${data.paragraphs.length}|${data.paragraphs[1]?.text || ""}`);
    openAndPlay({ id, ...data });
  } catch (e) {
    err.textContent = e.message === "Failed to fetch" ? "No connection. Check your internet and try again." : e.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

function openAndPlay(doc) {
  openDoc(doc, loadDocs().find((d) => d.id === doc.id)?.pos || 0);
  play();
}

$("fileBtn").addEventListener("click", () => {
  unlockAudio();
  $("fileInput").click();
});
$("fileInput").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) loadFile(file);
});
// Drag a file anywhere onto the home screen (desktop).
document.addEventListener("dragover", (e) => {
  if ($("homeView").hidden || !e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  document.body.classList.add("dragging");
});
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) document.body.classList.remove("dragging");
});
document.addEventListener("drop", (e) => {
  document.body.classList.remove("dragging");
  const file = e.dataTransfer?.files?.[0];
  if (!file || $("homeView").hidden) return;
  e.preventDefault();
  unlockAudio();
  loadFile(file);
});

// ---------- contents (chapters / headings) ----------
function renderContents() {
  const list = $("contentsList");
  list.innerHTML = "";
  const items = [];
  state.doc.paragraphs.forEach((p, pi) => {
    if (!p.heading || pi === 0) return;
    const ci = state.chunks.findIndex((c) => c.pi >= pi);
    if (ci >= 0) items.push({ text: p.text, ci });
  });
  $("contentsBtn").hidden = items.length < 2;
  state.contents = items;
  for (const it of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "toc-item";
    b.textContent = it.text;
    b.addEventListener("click", () => {
      $("contents").close();
      state.lastUserScroll = 0;
      jumpTo(it.ci, true);
    });
    list.append(b);
  }
}
$("contentsBtn").addEventListener("click", () => {
  // Highlight the section being read and scroll it into view.
  const items = state.contents || [];
  let cur = -1;
  items.forEach((it, i) => { if (it.ci <= state.idx) cur = i; });
  [...$("contentsList").children].forEach((el, i) => el.classList.toggle("active", i === cur));
  $("contents").showModal();
  $("contentsList").children[cur]?.scrollIntoView({ block: "center" });
});
$("contents").addEventListener("click", (e) => { if (e.target === $("contents")) $("contents").close(); });

// ---------- start up ----------
function initBookmarklet() {
  $("bookmarklet").href = `javascript:location.href='${location.origin}/?url='+encodeURIComponent(location.href)`;
  $("bookmarklet").addEventListener("click", (e) => e.preventDefault());
}

async function handleIncoming() {
  const q = new URLSearchParams(location.search);
  const incoming = q.get("url") || q.get("text");
  if (!incoming) return false;
  history.replaceState(null, "", "/");
  $("input").value = incoming;
  const doc = await loadInput(incoming, q.get("title"));
  if (doc) {
    $("input").value = "";
    openDoc(doc, loadDocs().find((d) => d.id === doc.id)?.pos || 0);
  }
  return true;
}

setRate(settings.rate);
initBookmarklet();
renderRecent();
loadVoices();
if (location.hash === "#read") history.replaceState(null, "", location.pathname + location.search);
handleIncoming();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
