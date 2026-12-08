import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractArticle, ExtractError } from "./extract.js";
import { listVoices, defaultVoice, getJob, loadKokoro } from "./tts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // behind Render/Fly/etc., so rate limiting sees real client IPs
app.use(express.json({ limit: "64kb" }));

// Very small per-IP rate limiter, enough to stop one client hammering the TTS provider.
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.path}|${req.ip}`;
    const now = Date.now();
    const rec = hits.get(key) || { n: 0, t: now };
    if (now - rec.t > windowMs) Object.assign(rec, { n: 0, t: now });
    rec.n++;
    hits.set(key, rec);
    if (rec.n > max) return res.status(429).json({ error: "Slow down a little and try again." });
    next();
  };
}
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of hits) if (v.t < cutoff) hits.delete(k);
}, 60 * 1000).unref();

app.get("/healthz", (req, res) => res.type("text").send("ok"));

app.get("/api/voices", (req, res) => {
  res.json({ voices: listVoices(), default: defaultVoice() });
});

app.get("/api/extract", rateLimit(30, 60_000), async (req, res) => {
  try {
    if (!req.query.url) return res.status(400).json({ error: "Missing url" });
    res.json(await extractArticle(String(req.query.url)));
  } catch (e) {
    if (e instanceof ExtractError) return res.status(e.status).json({ error: e.message });
    console.error("extract failed", e);
    res.status(500).json({ error: "Something went wrong reading that page. Try pasting the text instead." });
  }
});

function readTtsParams(src) {
  const text = typeof src.text === "string" ? src.text.trim() : "";
  const voice = typeof src.voice === "string" && src.voice ? src.voice : defaultVoice();
  if (!text) throw Object.assign(new Error("Missing text"), { status: 400 });
  if (text.length > 1500) throw Object.assign(new Error("Text chunk too long"), { status: 413 });
  return { text, voice };
}

// Stream one chunk of speech. The <audio> element points straight at this URL, so the
// browser starts playing as soon as the first bytes arrive.
app.get("/api/tts", rateLimit(300, 60_000), (req, res) => {
  let job;
  try {
    const { text, voice } = readTtsParams(req.query);
    job = getJob(voice, text, { priority: true });
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }
  res.set({ "content-type": "audio/mpeg", "cache-control": "no-store", "accept-ranges": "bytes" });
  if (process.env.DEBUG_TTS) console.log(`${new Date().toISOString().slice(17, 23)} GET ${req.headers.range || ""} done=${job.done} size=${job.size} ${job.text.slice(0, 30)}`);

  if (job.done) {
    if (job.error) return res.status(502).json({ error: "The voice service didn't respond." });
    const buf = job.buffer;
    // Finished audio: honour Range requests so seeking and duration work.
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : buf.length - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : buf.length - 1;
      start = Math.max(0, start);
      end = Math.min(end, buf.length - 1);
      if (start > end) return res.status(416).set("content-range", `bytes */${buf.length}`).end();
      res.status(206).set({ "content-range": `bytes ${start}-${end}/${buf.length}`, "content-length": end - start + 1 });
      return res.end(buf.subarray(start, end + 1));
    }
    res.set("content-length", buf.length);
    return res.end(buf);
  }

  // Still being made: send what we have, then stream the rest as it arrives.
  for (const part of job.parts) res.write(part);
  const listener = {
    data: (d) => res.write(d),
    end: (err) => {
      if (err && !res.headersSent) res.status(502);
      res.end();
    },
  };
  job.listeners.add(listener);
  res.on("close", () => job.listeners.delete(listener));
});

// Start making upcoming chunks in the background so they're ready when needed.
app.post("/api/tts/prefetch", rateLimit(120, 60_000), (req, res) => {
  const { voice, texts } = req.body || {};
  if (!Array.isArray(texts)) return res.status(400).json({ error: "Missing texts" });
  try {
    for (const text of texts.slice(0, 6)) {
      const p = readTtsParams({ text, voice });
      getJob(p.voice, p.text);
    }
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }
  res.status(204).end();
});

app.use(
  express.static(path.join(__dirname, "..", "public"), {
    setHeaders(res, file) {
      if (file.endsWith("sw.js") || file.endsWith(".html")) res.set("cache-control", "no-cache");
    },
  })
);

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`SpeakUp listening on http://localhost:${port}`);
  // Load the open-source model up front so the first listener doesn't wait for it.
  if (process.env.ENABLE_KOKORO === "1") loadKokoro().catch((e) => console.error("Kokoro failed to load:", e.message));
});
