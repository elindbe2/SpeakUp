// Runs the Kokoro model off the main thread, so generating speech never stalls the web server.
// Messages in:  { type: "load" } | { type: "speak", id, voice, parts: string[] }
// Messages out: { type: "loaded", ms } | { type: "data", id, buf } | { type: "done", id } | { type: "error", id?, message }
import { parentPort } from "node:worker_threads";

let model;
let Mp3Encoder;

async function load() {
  if (model) return model;
  const t = Date.now();
  const { KokoroTTS } = await import("kokoro-js");
  ({ Mp3Encoder } = (await import("@breezystack/lamejs")).default);
  model = await KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", {
    dtype: process.env.KOKORO_DTYPE || "fp32", // fp32 is the fastest on CPU
    device: "cpu",
  });
  parentPort.postMessage({ type: "loaded", ms: Date.now() - t });
  return model;
}

async function speak({ id, voice, parts }) {
  const m = await load();
  const encoder = new Mp3Encoder(1, 24000, 64);
  // Sentence by sentence, so the first words can play while the rest is being made.
  for (const part of parts) {
    const { audio } = await m.generate(part, { voice });
    const pcm = new Int16Array(audio.length);
    for (let i = 0; i < audio.length; i++) pcm[i] = Math.max(-1, Math.min(1, audio[i])) * 0x7fff;
    const out = [];
    for (let i = 0; i < pcm.length; i += 1152) {
      const mp3 = encoder.encodeBuffer(pcm.subarray(i, i + 1152));
      if (mp3.length) out.push(Buffer.from(mp3));
    }
    if (out.length) parentPort.postMessage({ type: "data", id, buf: Buffer.concat(out) });
  }
  const tail = encoder.flush();
  if (tail.length) parentPort.postMessage({ type: "data", id, buf: Buffer.from(tail) });
  parentPort.postMessage({ type: "done", id });
}

parentPort.on("message", (msg) => {
  const task = msg.type === "load" ? load() : speak(msg);
  task.catch((e) => parentPort.postMessage({ type: "error", id: msg.id, message: e.message }));
});
