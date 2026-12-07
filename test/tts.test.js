import { test } from "node:test";
import assert from "node:assert/strict";
import { speechParts, listVoices } from "../server/tts.js";

test("sentence splitting keeps abbreviations and tiny fragments together", () => {
  assert.deepEqual(speechParts("By Mr. Money Mustache. I love it. Dr. Smith came at 5 p.m. today, e.g. on time. Ok."), [
    "By Mr. Money Mustache. I love it.",
    "Dr. Smith came at 5 p.m. today, e.g. on time.",
    "Ok.",
  ]);
});

test("voice list depends on configuration", () => {
  const saved = { ...process.env };
  try {
    delete process.env.OPENAI_API_KEY;
    delete process.env.ELEVENLABS_API_KEY;
    delete process.env.ENABLE_KOKORO;
    let v = listVoices();
    assert.ok(v.length > 10 && v.every((x) => x.id.startsWith("edge:")));
    process.env.ENABLE_KOKORO = "1";
    process.env.OPENAI_API_KEY = "x";
    v = listVoices();
    assert.ok(v.some((x) => x.id.startsWith("kokoro:")));
    assert.ok(v[0].id.startsWith("openai:"), "paid voices are listed first when configured");
  } finally {
    process.env = saved;
  }
});
