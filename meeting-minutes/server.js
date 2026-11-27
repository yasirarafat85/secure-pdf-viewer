import express from "express";
import multer from "multer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const run = promisify(execFile);
const PORT = process.env.PORT || 3000;
const TRANSCRIBE_MODEL = process.env.TRANSCRIBE_MODEL || "whisper-1";
const MINUTES_MODEL = process.env.MINUTES_MODEL || "claude-sonnet-5-5";

const app = express();
const upload = multer({ dest: path.join(os.tmpdir(), "mm-uploads"), limits: { fileSize: 500 * 1024 * 1024 } });
app.use(express.static("public"));

// ---------- 1) ট্রান্সক্রিপশন ----------
// বড় ফাইলকে ffmpeg দিয়ে ১০ মিনিটের টুকরোয় ভেঙে (মনো, 16kHz, ছোট সাইজ) পাঠানো হয়
async function splitAudio(file, dir) {
  await run("ffmpeg", ["-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k",
    "-f", "segment", "-segment_time", "600", path.join(dir, "part-%03d.mp3")]);
  return (await fs.readdir(dir)).filter((f) => f.startsWith("part-")).sort().map((f) => path.join(dir, f));
}

async function transcribeChunk(file, prompt) {
  const form = new FormData();
  form.append("file", new Blob([await fs.readFile(file)]), path.basename(file));
  form.append("model", TRANSCRIBE_MODEL);
  form.append("response_format", "text");
  // ভাষা নির্দিষ্ট করা হয়নি: বাংলা-ইংরেজি মিশ্র কথায় auto-detect ভালো কাজ করে
  if (prompt) form.append("prompt", prompt);
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
  });
  if (!r.ok) throw new Error(`Transcription failed: ${r.status} ${await r.text()}`);
  return (await r.text()).trim();
}

async function transcribe(file, glossary) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mm-"));
  try {
    const parts = await splitAudio(file, dir);
    // আগের টুকরোর শেষ অংশ + শব্দতালিকা প্রম্পট হিসেবে দিলে ধারাবাহিকতা ও নামের বানান ভালো থাকে
    let out = [], prev = "";
    for (const p of parts) {
      const hint = [glossary, prev.slice(-200)].filter(Boolean).join(" ");
      const t = await transcribeChunk(p, hint);
      out.push(t); prev = t;
    }
    return out.join("\n");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---------- 2) মিনিটস তৈরি (Claude) ----------
const SYSTEM = `তুমি একজন দক্ষ কর্পোরেট মিটিং সেক্রেটারি। ইনপুট একটি বাংলা-ইংরেজি মিশ্র মিটিং ট্রান্সক্রিপ্ট (ভুল বানান/শব্দ থাকতে পারে)।
নিয়ম:
- আউটপুট প্রধানত বাংলায়; টেকনিক্যাল শব্দ, নাম ও সংক্ষিপ্ত রূপ ইংরেজিতেই রাখো।
- ট্রান্সক্রিপ্টে যা নেই তা বানিয়ো না। অস্পষ্ট হলে "অস্পষ্ট" লেখো। মালিক/ডেডলাইন না থাকলে null দাও।
- শুধু একটি JSON অবজেক্ট ফেরত দাও, অন্য কোনো লেখা নয়।
স্কিমা:
{"summary": string, "topics":[{"title":string,"points":[string]}], "decisions":[string],
 "action_items":[{"task":string,"owner":string|null,"due":string|null}], "open_questions":[string]}`;

async function makeMinutes(transcript, meta) {
  const user = `মিটিং: ${meta.title || "-"}\nতারিখ: ${meta.date || "-"}\nঅংশগ্রহণকারী: ${meta.attendees || "-"}\nএজেন্ডা: ${meta.agenda || "-"}\n\nট্রান্সক্রিপ্ট:\n${transcript}`;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: MINUTES_MODEL, max_tokens: 4096, system: SYSTEM, messages: [{ role: "user", content: user }] }),
  });
  if (!r.ok) throw new Error(`Minutes failed: ${r.status} ${await r.text()}`);
  const text = (await r.json()).content.map((c) => c.text || "").join("");
  const m = text.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : text);
}

// ---------- API ----------
app.post("/api/transcribe", upload.single("audio"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "অডিও ফাইল দিন" });
    res.json({ transcript: await transcribe(req.file.path, req.body.glossary || "") });
  } catch (e) {
    console.error(e); res.status(500).json({ error: e.message });
  } finally {
    if (req.file) fs.rm(req.file.path, { force: true }); // রেকর্ডিং সার্ভারে রাখা হয় না
  }
});

app.post("/api/minutes", express.json({ limit: "5mb" }), async (req, res) => {
  try {
    const { transcript, meta = {} } = req.body;
    if (!transcript) return res.status(400).json({ error: "ট্রান্সক্রিপ্ট নেই" });
    res.json(await makeMinutes(transcript, meta));
  } catch (e) {
    console.error(e); res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log(`http://localhost:${PORT}`));
