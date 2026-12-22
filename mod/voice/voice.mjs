#!/usr/bin/env node
// herdr voice helper: records the local mic with ffmpeg and transcribes it
// with whisper.cpp while you talk (a whisper-server keeps the model loaded).
// Same file on Windows, macOS and Linux.
//
//   node voice.mjs record     record until `stop`/`cancel`; while recording, writes the
//                             text so far to run/partial.json ({seq, text}); at the end
//                             prints {"text": ...} | {"cancelled": true} | {"error": ...}
//   node voice.mjs stop       finish the recording (final transcript)
//   node voice.mjs cancel     drop the recording
//   node voice.mjs serve      start the whisper server if it isn't running (warm-up)
//   node voice.mjs clip TEXT  put TEXT on the clipboard (the first call saves yours)
//   node voice.mjs restore    put back the clipboard text from before
//   node voice.mjs doctor     show what it found
//   node voice.mjs check WAV  does this take have speech?
//
// Optional settings: ~/.herdr-voice/config.json
//   { "ffmpeg", "whisper", "server", "model", "language": "auto", "input", "threshold",
//     "prompt", "port": 8178, "every": 600 }

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const HOME = os.homedir();
const BASE = path.join(HOME, ".herdr-voice");
const RUN = path.join(BASE, "run");
const PCM = path.join(RUN, "take.pcm");
const WAV = path.join(RUN, "take.wav");
const PARTIAL = path.join(RUN, "partial.json");
const STOP = path.join(RUN, "stop");
const CANCEL = path.join(RUN, "cancel");
const READY = path.join(RUN, "ready");
const PID = path.join(RUN, "pid");
const SAVED_CLIP = path.join(RUN, "clipboard.txt");
const SERVER_LOG = path.join(RUN, "server.log");
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const RATE = 16000;

fs.mkdirSync(RUN, { recursive: true });

function readConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(BASE, "config.json"), "utf8")); } catch { return {}; }
}
const cfg = readConfig();
const PORT = cfg.port || 8178;
const URL_BASE = `http://127.0.0.1:${PORT}`;

// ---- finding programs ----
function onPath(name) {
  const exts = IS_WIN ? (process.env.PATHEXT || ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (dir && fs.existsSync(p)) return p;
    }
  }
  return null;
}
const firstExisting = (list) => list.find((p) => p && fs.existsSync(p)) || null;

function wingetFfmpeg() {
  const root = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Packages");
  try {
    for (const pkg of fs.readdirSync(root).filter((d) => d.startsWith("Gyan.FFmpeg"))) {
      for (const sub of fs.readdirSync(path.join(root, pkg))) {
        const p = path.join(root, pkg, sub, "bin", "ffmpeg.exe");
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {}
  return null;
}

const findFfmpeg = () => cfg.ffmpeg || onPath("ffmpeg") ||
  firstExisting(["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) ||
  (IS_WIN ? wingetFfmpeg() : null);

function findTool(name) {
  return firstExisting([path.join(BASE, "bin", IS_WIN ? `${name}.exe` : name)]) || onPath(name) ||
    firstExisting([`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`]);
}
const findWhisper = () => cfg.whisper || findTool("whisper-cli");
const findServer = () => cfg.server || findTool("whisper-server");

function findModel() {
  if (cfg.model) return cfg.model;
  const dir = path.join(BASE, "models");
  try {
    const bins = fs.readdirSync(dir).filter((f) => f.startsWith("ggml-") && f.endsWith(".bin")).sort();
    const pick = bins.find((f) => f.includes("turbo")) || bins[0];
    if (pick) return path.join(dir, pick);
  } catch {}
  return null;
}

function dshowMic(ffmpeg) {
  const r = spawnSync(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { encoding: "utf8" });
  const m = /"([^"]+)"\s+\(audio\)/.exec((r.stderr || "") + (r.stdout || ""));
  return m ? m[1] : null;
}

function micName(ffmpeg) {
  // The mic list takes ~0.3 s on Windows: remember it.
  const cache = path.join(RUN, "mic.txt");
  try { const m = fs.readFileSync(cache, "utf8").trim(); if (m) return m; } catch {}
  const m = dshowMic(ffmpeg);
  if (m) fs.writeFileSync(cache, m);
  return m;
}

function inputArgs(ffmpeg) {
  if (process.env.HERDR_VOICE_TEST_INPUT) return ["-re", "-i", process.env.HERDR_VOICE_TEST_INPUT]; // tests: a file plays as the mic
  if (IS_MAC) return ["-f", "avfoundation", "-i", cfg.input || ":0"];
  if (IS_WIN) {
    const mic = cfg.input || micName(ffmpeg);
    if (!mic) throw new Error("no microphone found (ffmpeg -list_devices true -f dshow -i dummy)");
    return ["-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${mic}`];
  }
  return ["-f", "pulse", "-i", cfg.input || "default"];
}

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const rm = (p) => { try { fs.unlinkSync(p); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- clipboard ----
function clipGet() {
  if (IS_WIN) {
    const r = spawnSync("powershell", ["-NoProfile", "-Command",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($t) { [Console]::Out.Write($t) }"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout : null;
  }
  const r = spawnSync(IS_MAC ? "pbpaste" : "xclip", IS_MAC ? [] : ["-o", "-selection", "clipboard"],
    { encoding: "utf8", env: { ...process.env, LANG: "en_US.UTF-8" } });
  return r.status === 0 ? r.stdout : null;
}

function clipSet(text) {
  if (IS_WIN) {
    // clip.exe is fast and takes UTF-16 (no byte-order mark, or it is pasted too).
    const r = spawnSync("clip", [], { input: Buffer.from(text, "utf16le") });
    return r.status === 0;
  }
  const r = spawnSync(IS_MAC ? "pbcopy" : "xclip", IS_MAC ? [] : ["-selection", "clipboard"],
    { input: text, encoding: "utf8", env: { ...process.env, LANG: "en_US.UTF-8" } });
  return r.status === 0;
}

function clip(text) {
  if (!fs.existsSync(SAVED_CLIP)) {
    const prev = clipGet();
    if (prev != null) fs.writeFileSync(SAVED_CLIP, prev);
  }
  return clipSet(text);
}

// ---- audio ----
function wavOf(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// Whisper invents words ("Thank you.") for silence, so skip takes without
// a quarter second clearly above the room's noise. 30 ms frames, skipping
// the mic's opening click. The bar is 3x the quietest fifth of the take, at
// least config "threshold" (frame RMS, default 0.004): quiet USB mics (some
// speak at ~0.015) still count.
function hasSpeechPcm(pcm) {
  const F = 480, rms = [];
  for (let i = RATE * 2 * 0.1; i + F * 2 <= pcm.length; i += F * 2) {
    let s = 0;
    for (let j = 0; j < F; j++) { const v = pcm.readInt16LE(i + j * 2) / 32768; s += v * v; }
    rms.push(Math.sqrt(s / F));
  }
  if (rms.length < 8) return false;
  const floor = [...rms].sort((a, c) => a - c)[Math.floor(rms.length * 0.2)];
  const bar = Math.max(cfg.threshold ?? 0.004, floor * 3);
  return rms.filter((r) => r > bar).length >= 8;
}
const hasSpeech = (wavFile) => hasSpeechPcm(fs.readFileSync(wavFile).subarray(44));

// ---- transcription ----
const NOISE = /^\s*[\[(（【].*[\])）】]\s*$/; // [BLANK_AUDIO], (music), ...
const clean = (s) => s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !NOISE.test(l)).join(" ").replace(/\s+/g, " ").trim();

async function serverUp() {
  try { const r = await fetch(URL_BASE + "/", { signal: AbortSignal.timeout(500) }); return r.ok || r.status < 500; } catch { return false; }
}

// Something is listening on the port (a busy server can miss the HTTP check).
const portOpen = () => new Promise((res) => {
  const c = net.connect({ host: "127.0.0.1", port: PORT });
  const done = (v) => { c.destroy(); res(v); };
  c.once("connect", () => done(true)); c.once("error", () => done(false)); c.setTimeout(500, () => done(false));
});

async function ensureServer(waitMs = 20000) {
  if (await serverUp()) return true;
  if (await portOpen()) { // already running, just busy: wait for it, never start a second one
    const until = Date.now() + waitMs;
    while (Date.now() < until) { if (await serverUp()) return true; await sleep(200); }
    return false;
  }
  const server = findServer(), model = findModel();
  if (!server || !model) return false;
  const lock = path.join(RUN, "server.starting");
  let starter = false;
  try { fs.writeFileSync(lock, String(Date.now()), { flag: "wx" }); starter = true; } catch {
    try { if (Date.now() - Number(fs.readFileSync(lock, "utf8")) > 30000) { rm(lock); return ensureServer(waitMs); } } catch {}
  }
  if (starter) {
    const log = fs.openSync(SERVER_LOG, "w");
    const p = spawn(server, ["-m", model, "--host", "127.0.0.1", "--port", String(PORT), "-l", cfg.language || "auto"],
      { cwd: path.dirname(server), detached: true, stdio: ["ignore", log, log], windowsHide: true });
    p.unref();
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (await serverUp()) { if (starter) rm(lock); return true; }
    await sleep(200);
  }
  if (starter) rm(lock);
  return false;
}

async function inferServer(pcm) {
  const form = new FormData();
  form.append("file", new Blob([wavOf(pcm)], { type: "audio/wav" }), "take.wav");
  form.append("response_format", "json");
  form.append("temperature", "0");
  form.append("language", cfg.language || "auto");
  if (cfg.prompt) form.append("prompt", cfg.prompt);
  const r = await fetch(URL_BASE + "/inference", { method: "POST", body: form, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`whisper-server: HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`whisper-server: ${j.error}`);
  return clean(j.text || "");
}

function inferCli(file) {
  const whisper = findWhisper(), model = findModel();
  const args = ["-m", model, "-f", file, "-l", cfg.language || "auto", "-nt", "-np"];
  if (cfg.prompt) args.push("--prompt", cfg.prompt);
  const r = spawnSync(whisper, args, { encoding: "utf8", cwd: path.dirname(whisper), maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`whisper failed: ${(r.stderr || "").trim().split("\n").slice(-3).join(" ")}`);
  return clean(r.stdout);
}

// ---- commands ----
async function record() {
  const ffmpeg = findFfmpeg(), model = findModel();
  const missing = [!ffmpeg && "ffmpeg", !findServer() && !findWhisper() && "whisper-cli", !model && "a model in ~/.herdr-voice/models"].filter(Boolean);
  if (missing.length) return out({ error: `missing ${missing.join(", ")}` });

  // One recording at a time: end an older one.
  try { process.kill(Number(fs.readFileSync(PID, "utf8")), "SIGTERM"); } catch {}
  for (const f of [STOP, CANCEL, READY, PCM, WAV, PARTIAL]) rm(f);
  fs.writeFileSync(PID, String(process.pid));

  const serverReady = ensureServer(); // starts it in parallel with the mic if needed

  const ff = spawn(ffmpeg, ["-hide_banner", "-nostats", "-loglevel", "error", "-y", ...inputArgs(ffmpeg),
    "-ac", "1", "-ar", String(RATE), "-t", "300", "-f", "s16le", "-flush_packets", "1", "-progress", "pipe:1", PCM],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let err = "";
  ff.stderr.on("data", (d) => { err += d; });
  ff.stdout.once("data", () => fs.writeFileSync(READY, "1")); // first progress report: capturing
  let done = false;
  const exited = new Promise((r) => ff.on("close", () => { done = true; r(); }));

  // Live drafts: transcribe everything so far, again and again.
  let seq = 0, busy = false, lastLen = 0, live = false;
  const every = cfg.every || 600;
  let nextAt = Date.now() + every;
  const readPcm = () => { try { return fs.readFileSync(PCM); } catch { return Buffer.alloc(0); } };
  const draft = async () => {
    busy = true;
    try {
      const pcm = readPcm();
      const usable = pcm.subarray(0, pcm.length - (pcm.length % 2));
      if (usable.length - lastLen >= RATE * 2 * 0.3 && usable.length >= RATE * 2 * 0.8 && hasSpeechPcm(usable)) {
        lastLen = usable.length;
        if (live || (live = await serverUp())) {
          const text = await inferServer(usable);
          const tmp = PARTIAL + ".tmp";
          fs.writeFileSync(tmp, JSON.stringify({ seq: ++seq, text }));
          fs.renameSync(tmp, PARTIAL);
        }
      }
    } catch {} finally { busy = false; nextAt = Date.now() + every; }
  };

  let cancelled = false;
  const started = Date.now();
  for (;;) {
    if (fs.existsSync(CANCEL)) { cancelled = true; break; }
    if (fs.existsSync(STOP) || done) break;
    if (Date.now() - started > 310_000) break;
    if (!busy && Date.now() >= nextAt) draft();
    await sleep(30);
  }
  if (!done) { try { ff.stdin.write("q"); ff.stdin.end(); } catch {} }
  const timer = setTimeout(() => ff.kill(), 3000);
  await exited;
  clearTimeout(timer);
  while (busy) await sleep(20);
  for (const f of [STOP, CANCEL, READY, PID]) rm(f);

  if (cancelled) return out({ cancelled: true });
  const pcm = readPcm();
  if (pcm.length < RATE * 2 * 0.3) return out(err.trim() ? { error: err.trim().split("\n").pop() } : { text: "" });
  fs.writeFileSync(WAV, wavOf(pcm.subarray(0, pcm.length - (pcm.length % 2))));
  if (!hasSpeechPcm(pcm)) return out({ text: "", silent: true });
  let text;
  if (await serverReady) text = await inferServer(pcm.subarray(0, pcm.length - (pcm.length % 2)));
  else text = inferCli(WAV);
  out({ text, seconds: (Date.now() - started) / 1000 });
}

function restore() {
  try { clipSet(fs.readFileSync(SAVED_CLIP, "utf8")); } catch {}
  rm(SAVED_CLIP);
  out({ ok: true });
}

async function doctor() {
  const ffmpeg = findFfmpeg();
  out({ platform: process.platform, ffmpeg, server: findServer(), whisper: findWhisper(), model: findModel(),
    mic: ffmpeg && IS_WIN ? dshowMic(ffmpeg) : cfg.input || "(default)", language: cfg.language || "auto",
    serverUp: await serverUp(), run: RUN });
}

const cmd = process.argv[2];
try {
  if (cmd === "record") await record();
  else if (cmd === "stop") { fs.writeFileSync(STOP, "1"); out({ ok: true }); }
  else if (cmd === "cancel") { fs.writeFileSync(CANCEL, "1"); out({ ok: true }); }
  else if (cmd === "serve") out({ up: await ensureServer() });
  else if (cmd === "clip") out({ ok: clip(process.argv[3] ?? "") });
  else if (cmd === "restore") restore();
  else if (cmd === "doctor") await doctor();
  else if (cmd === "check") out({ speech: hasSpeech(process.argv[3] || WAV) });
  else { out({ error: `unknown command: ${cmd}` }); process.exitCode = 2; }
} catch (e) {
  out({ error: String(e?.message || e) });
}
