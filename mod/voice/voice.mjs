#!/usr/bin/env node
// herdr voice helper: records the local mic with ffmpeg and transcribes it
// with whisper.cpp while you talk (a whisper-server keeps the model loaded).
// Same file on Windows, macOS and Linux.
//
//   node voice.mjs record     record until `stop`/`cancel`; while recording, writes the
//                             text so far to run/partial.json ({seq, text}) and the mic
//                             level (0..1) to run/level; at the end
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
//     "prompt", "port": 8178, "every": 400 }

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const HOME = os.homedir();
const BASE = path.join(HOME, ".herdr-voice");
const RUN = process.env.HERDR_VOICE_RUN || path.join(BASE, "run"); // tests use their own
const PCM = path.join(RUN, "take.pcm");
const WAV = path.join(RUN, "take.wav");
const PARTIAL = path.join(RUN, "partial.json");
const STOP = path.join(RUN, "stop");
const CANCEL = path.join(RUN, "cancel");
const READY = path.join(RUN, "ready");
const PID = path.join(RUN, "pid");
const SAVED_CLIP = path.join(RUN, "clipboard.txt");
const LEVEL = path.join(RUN, "level");
const RELEASED = path.join(RUN, "released");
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

const debug = (m) => { if (process.env.HERDR_VOICE_DEBUG) process.stderr.write(m + "\n"); };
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

// Whisper's segments for a piece of audio: [{start, end, text}] (seconds).
async function inferSegments(pcm, signal) {
  const form = new FormData();
  form.append("file", new Blob([wavOf(pcm)], { type: "audio/wav" }), "take.wav");
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");
  form.append("language", cfg.language || "auto");
  if (cfg.prompt) form.append("prompt", cfg.prompt);
  const r = await fetch(URL_BASE + "/inference", { method: "POST", body: form, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`whisper-server: HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`whisper-server: ${j.error}`);
  const segs = Array.isArray(j.segments) ? j.segments : [{ start: 0, end: 0, text: j.text || "" }];
  // Whisper invents words for silence ("Thank you."); its no-speech score
  // gives them away.
  return segs.map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: clean(s.text || ""), quiet: Number(s.no_speech_prob) || 0 }))
    .filter((s) => s.text && s.quiet < (cfg.no_speech ?? 0.6));
}

function inferCli(file) {
  const whisper = findWhisper(), model = findModel();
  const args = ["-m", model, "-f", file, "-l", cfg.language || "auto", "-nt", "-np"];
  if (cfg.prompt) args.push("--prompt", cfg.prompt);
  const r = spawnSync(whisper, args, { encoding: "utf8", cwd: path.dirname(whisper), maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`whisper failed: ${(r.stderr || "").trim().split("\n").slice(-3).join(" ")}`);
  return clean(r.stdout);
}

// Pieces of text in a row: a space between them, except between Chinese,
// Japanese or Korean characters.
const WIDE = /[⺀-鿿가-힯豈-﫿＀-￯　-〿]/u;
// A piece that starts mid-sentence keeps a lower-case first word ("fix, and"),
// unless it is "I", a name in capitals or the like.
const midSentence = (a, b) => !/[.!?。！？]["”’)]?$/u.test(a) && /^[A-Z][a-z]+\b/.test(b) && !/^I\b/.test(b) ? b[0].toLowerCase() + b.slice(1) : b;
// Where a piece was cut, Whisper may hear the boundary word twice ("before you you commit").
const word = (w) => (w || "").toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
// Pieces overlap a little (so no word is cut off): drop the words of b that
// repeat the end of a. Up to 8 words; for Chinese and the like, characters.
function dropRepeat(a, b) {
  const aw = a.split(" ").map(word), bw = b.split(" ");
  for (let k = Math.min(8, aw.length, bw.length - 1); k >= 1; k--) {
    const tail = aw.slice(-k), head = bw.slice(0, k).map(word);
    if (tail.every((w, i) => w && w === head[i])) return bw.slice(k).join(" ");
  }
  return b;
}
function dropRepeatWide(a, b) {
  const pa = [...a.replace(/[\p{P}\s]/gu, "")], pb = [...b];
  for (let k = Math.min(12, pa.length, pb.length - 1); k >= 2; k--) {
    if (pa.slice(-k).join("") === pb.slice(0, k).join("")) return pb.slice(k).join("");
  }
  return b;
}
const joinText = (a, b) => {
  if (!a || !b) return a || b;
  if (WIDE.test(a.at(-1)) && WIDE.test(b[0])) return a + dropRepeatWide(a, b);
  return `${a} ${midSentence(a, dropRepeat(a, b))}`;
};
const joinSegs = (segs) => segs.reduce((t, s) => joinText(t, s.text), "");

// The person's clipboard, read without blocking (we borrow it to paste).
function saveClipboard() {
  if (fs.existsSync(SAVED_CLIP)) return Promise.resolve();
  return new Promise((done) => {
    const [cmd, args] = IS_WIN
      ? ["powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($t) { [Console]::Out.Write($t) }"]]
      : IS_MAC ? ["pbpaste", []] : ["xclip", ["-o", "-selection", "clipboard"]];
    let text = "";
    let p;
    try { p = spawn(cmd, args, { windowsHide: true, env: { ...process.env, LANG: "en_US.UTF-8" } }); } catch { return done(); }
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d) => { text += d; });
    p.on("error", () => done());
    p.on("close", (code) => { if (code === 0 && !fs.existsSync(SAVED_CLIP)) fs.writeFileSync(SAVED_CLIP, text); done(); });
  });
}

// Windows: watch the Space key itself. Herdr hands the mod key repeats one at
// a time, and in a long take they can queue up, so the mod alone may hear the
// release late. This ends the take the moment Space is really up.
function watchSpaceKey(onUp) {
  if (!IS_WIN || process.env.HERDR_VOICE_TEST_INPUT) return null;
  const script = [
    "Add-Type -Namespace HerdrVoice -Name Keys -MemberDefinition '[DllImport(\"user32.dll\")] public static extern short GetAsyncKeyState(int key);'",
    "$up = 0",
    "while ($true) {",
    "  if (([HerdrVoice.Keys]::GetAsyncKeyState(0x20) -band 0x8000) -eq 0) { $up++ } else { $up = 0 }",
    "  if ($up -ge 2) { [Console]::Out.WriteLine('up'); break }",
    "  Start-Sleep -Milliseconds 25",
    "}",
  ].join("\n");
  let p;
  try { p = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
  p.stdout.on("data", (d) => { if (String(d).includes("up")) onUp(); });
  p.on("error", () => {});
  return p;
}

// ---- commands ----
// Live transcription. Audio streams into memory. The text is built from
// pieces: once you pause (or a long stretch has several Whisper segments),
// the finished part is locked in and never transcribed again, so each new
// draft only covers the last few seconds, however long you talk, and the
// words already typed stay put.
async function record() {
  const ffmpeg = findFfmpeg(), model = findModel();
  const missing = [!ffmpeg && "ffmpeg", !findServer() && !findWhisper() && "whisper-cli", !model && "a model in ~/.herdr-voice/models"].filter(Boolean);
  if (missing.length) return out({ error: `missing ${missing.join(", ")}` });

  // One recording at a time: end an older one.
  try { process.kill(Number(fs.readFileSync(PID, "utf8")), "SIGTERM"); } catch {}
  for (const f of [STOP, CANCEL, READY, PCM, WAV, PARTIAL, LEVEL, RELEASED]) rm(f);
  fs.writeFileSync(PID, String(process.pid));

  const serverReady = ensureServer(); // starts it in parallel with the mic if needed
  const clipSaved = saveClipboard();   // also while the mic starts
  let releasedAt = 0;
  const keyWatch = watchSpaceKey(() => {
    releasedAt = Date.now();
    try { fs.writeFileSync(RELEASED, "1"); fs.writeFileSync(STOP, "1"); } catch {}
  });

  const ff = spawn(ffmpeg, ["-hide_banner", "-nostats", "-loglevel", "error", ...inputArgs(ffmpeg),
    "-ac", "1", "-ar", String(RATE), "-t", "300", "-f", "s16le", "-flush_packets", "1", "pipe:1"],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let err = "";
  ff.stderr.on("data", (d) => { err += d; });
  const chunks = [];
  let total = 0;
  ff.stdout.on("data", (d) => {
    if (!total) fs.writeFileSync(READY, "1"); // the first audio: capturing
    chunks.push(d);
    total += d.length;
  });
  let done = false;
  const exited = new Promise((r) => ff.on("close", () => { done = true; r(); }));
  const audio = () => {
    if (chunks.length > 1) { const b = Buffer.concat(chunks); chunks.length = 0; chunks.push(b); }
    const b = chunks[0] || Buffer.alloc(0);
    return b.subarray(0, b.length - (b.length % 2));
  };

  // Loudness of every 30 ms frame so far (the pill's level meter).
  const F = 480, FB = F * 2, BPS = RATE * 2;
  const rms = [];
  const measure = (pcm) => {
    for (let i = rms.length * FB; i + FB <= pcm.length; i += FB) {
      let s = 0;
      for (let j = 0; j < F; j++) { const v = pcm.readInt16LE(i + j * 2) / 32768; s += v * v; }
      rms.push(Math.sqrt(s / F));
    }
  };

  let committed = "";   // locked-in text
  let offset = 0;       // audio bytes it covers
  let tail = "";        // the latest draft of what came after
  let seq = 0, busy = false, lastLen = 0;
  const every = cfg.every ?? 200; // ms of rest between drafts
  let nextAt = Date.now() + every;
  const publish = async () => {
    await clipSaved; // drafts get pasted: the clipboard must be saved first
    const tmp = PARTIAL + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ seq: ++seq, text: joinText(committed, tail) }));
    fs.renameSync(tmp, PARTIAL);
  };

  // Transcribe the audio after `offset`; lock in what's finished. Loudness
  // isn't used to find pauses: on a quiet mic speech can be as quiet as the
  // room, and Whisper hears it anyway. Whisper's own segments say where to cut.
  // Whisper's stock inventions for silence: dropped unless the audio under
  // them is clearly louder than the room.
  const STOCK = /^(thank you( (so much|very much|for watching))?|thanks( for watching)?|you|bye|okay|so|uh|um|hmm|字幕.*|.*amara\.org.*|谢谢(观看|收看|大家)?|请不吝点赞.*|ご視聴.*)[.!。！]?$/iu;
  const roomFloor = () => {
    const xs = rms.slice(3);
    return xs.length ? [...xs].sort((x, y) => x - y)[Math.floor(xs.length * 0.2)] : 0;
  };
  const louderThanRoom = (from, to) => {
    const f = roomFloor() * 2.5;
    return rms.slice(Math.floor(from / FB), Math.ceil(to / FB)).filter((r) => r > f).length >= 5;
  };
  const real = (segs, base) => segs.filter((x) => /[\p{L}\p{N}]/u.test(x.text) &&
    !(STOCK.test(x.text) && !louderThanRoom(base + x.start * BPS, base + x.end * BPS)));

  const step = async (final) => {
    const pcm = audio();
    measure(pcm);
    const win = pcm.subarray(offset);
    if (!final && (win.length < BPS * 0.5 || pcm.length - lastLen < BPS * 0.2)) return;
    lastLen = pcm.length;
    if (win.length < BPS * 0.3) { if (final) { committed = joinText(committed, tail); tail = ""; } return; }
    const t = Date.now();
    // (No prompt with the text so far: it makes Whisper repeat it.)
    const segs = real(await inferSegments(win, final ? undefined : (aborter = new AbortController()).signal), offset);
    const secs = win.length / BPS;
    debug(`${final ? "final" : "draft"} ${(offset / BPS).toFixed(1)}+${secs.toFixed(1)}s -> ${Date.now() - t} ms: ${segs.map((x) => `[${x.start.toFixed(1)}-${x.end.toFixed(1)}] ${x.text}`).join(" ")}`);
    if (final || secs > 15) {
      // The end (or a very long stretch): all of it is finished.
      committed = joinText(committed, joinSegs(segs));
      tail = "";
      offset = pcm.length;
    } else if (secs > 4 && segs.length >= 2) {
      // Lock in all but the last segment, which may still change.
      const last = segs[segs.length - 1];
      committed = joinText(committed, joinSegs(segs.slice(0, -1)));
      tail = last.text;
      // Start the next piece a little before the cut: Whisper's times can be
      // late, and the overlap is taken out again when the texts are joined.
      offset += Math.floor(Math.max(0, last.start - 0.4) * RATE) * 2;
    } else {
      tail = joinSegs(segs);
    }
    if (!final) await publish();
  };

  let live = false, aborter = null;
  const draft = async () => {
    busy = true;
    try { if (live || (live = await serverUp())) await step(false); }
    catch {} finally { busy = false; nextAt = Date.now() + every; }
  };

  let cancelled = false, levelAt = 0;
  const started = Date.now();
  for (;;) {
    if (fs.existsSync(CANCEL)) { cancelled = true; break; }
    if (fs.existsSync(STOP) || done) break;
    if (Date.now() - started > 310_000) break;
    if (Date.now() - levelAt >= 80 && total) {
      // The mic's level for the pill: the last 90 ms, 0..1 on a -55..-15 dB scale.
      levelAt = Date.now();
      const pcm = audio();
      measure(pcm);
      const last = rms.slice(-3);
      const r = last.length ? Math.max(...last) : 0;
      const db = 20 * Math.log10(r + 1e-9);
      try { fs.writeFileSync(LEVEL, String(Math.max(0, Math.min(1, (db + 55) / 40)).toFixed(2))); } catch {}
    }
    if (!busy && Date.now() >= nextAt) draft();
    await sleep(20);
  }
  // The audio is already here: stop the mic now (a moment for the last packet).
  if (!done) { try { ff.stdin.write("q"); ff.stdin.end(); } catch {} }
  const timer = setTimeout(() => ff.kill(), 120);
  await exited;
  clearTimeout(timer);
  try { keyWatch?.kill(); } catch {}
  aborter?.abort(); // the final pass replaces the draft in progress
  while (busy) await sleep(10);
  for (const f of [STOP, CANCEL, READY, PID, LEVEL]) rm(f);

  if (cancelled) return out({ cancelled: true });
  const pcm = audio();
  fs.writeFileSync(PCM, pcm);
  if (pcm.length < BPS * 0.3) return out(err.trim() ? { error: err.trim().split("\n").pop() } : { text: "" });
  fs.writeFileSync(WAV, wavOf(pcm));
  measure(pcm);
  try {
    if (await serverReady) await step(true);
    else committed = inferCli(WAV);
  } catch (e) {
    // The final pass failed: keep what the drafts had.
    debug(`final failed: ${e?.stack || e}`);
    if (!committed && !tail) throw e;
    committed = joinText(committed, tail);
  }
  if (!committed) return out({ text: "", silent: true, seconds: (Date.now() - started) / 1000 });
  out({ text: committed, seconds: (Date.now() - started) / 1000, keyUp: releasedAt ? (releasedAt - started) / 1000 : null });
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
