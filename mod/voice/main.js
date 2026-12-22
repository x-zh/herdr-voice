// Voice typing for any Herdr terminal, local or remote: hold Space, talk, let go.
//
//   hold Space -> ffmpeg streams the mic to this mod (a local socket, in memory)
//   while held -> the pill previews the words (nothing is typed yet)
//   let go     -> the WHOLE take is transcribed once and pasted once
//
// Whisper is never given a short piece of a take to finish with: from under
// a second or so of speech it makes things up ("Thank you."), and the end of
// what you said is lost.
//
// The mod binds Space in terminals to itself (keys.json: "space": "voice.space").
// A tap is passed on. Once it's a hold, the pill takes the keyboard: that gives it the
// real key-up, and keys pressed before the text is in (Enter) wait their turn.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { Buffer } from "buffer";
import net from "net";
import * as fs from "fs/promises";
import { exec, hc, run, focused, theme, nextCommand, notify, appHome, home, readTextFile, writeTextFile, checking, props, openOverlay, closeOverlay, settings, shared, setShared, window as appWindow } from "herdr";

const REPEAT = 150;     // ms: three Spaces in a row this close are key repeat, not taps
const LOST = 700;       // ms without a repeat: let go, even if the key-up never came (you switched windows)
const TAIL = 350;       // ms of audio kept after you let go: the end of the last word
const PREVIEW = 12;     // s of audio the preview covers, so it stays quick in long takes
const RATE = 32000;     // bytes per second: 16 kHz, 16 bit, mono
const PILL = 8;         // the pill window's version (older ones replace themselves)
const PILL_W = 460, PILL_H = 30, MARGIN = 8, BARS = 12;
const RED = "#e5484d", AMBER = "#f5a524", GREEN = "#30a46c";
// Whisper copies the style of its prompt: without one, long takes come out with no punctuation.
const HINT = "Okay, let's see. Here's what I think:";
let placed = false;     // once per app start, so the pill follows the window's size
let port = 48170;       // the next take's audio socket

const wait = (cx, ms) => new Promise((done) => cx.timer.after(ms, () => done()));

// ---- settings: ~/.herdr-voice/config.json (the installer writes the paths)
async function config() {
  const text = await readTextFile(`${home()}/.herdr-voice/config.json`);
  const c = text ? JSON.parse(text.replace(/^\uFEFF/, "")) : {};
  return { ffmpeg: "ffmpeg", server: "whisper-server", model: `${home()}/.herdr-voice/models/ggml-large-v3-turbo-q5_0.bin`, language: "auto", port: 8178, prompt: HINT, ...c };
}

// Send Space in terminals here, now that the pill is open to handle it.
// (Older versions also took Enter: give it back.)
async function bindSpace() {
  const file = `${appHome()}/keys.json`, text = await readTextFile(file);
  const keys = text ? JSON.parse(text.replace(/^\uFEFF/, "")) : {}, t = (keys.terminal ??= {});
  if (t.space === "voice.space" && t.enter !== "voice.enter") return;
  if (t.space && t.space !== "voice.space") throw new Error(`Space is already bound to "${t.space}" in keys.json; bind it to "voice.space" to talk`);
  t.space = "voice.space";
  if (t.enter === "voice.enter") delete t.enter;
  await writeTextFile(file, JSON.stringify(keys, null, 2) + "\n", text);
}

// ---- the mic
let mic = null; // Windows needs the device's name
async function micArgs(c) {
  if (Array.isArray(c.input)) return c.input; // any ffmpeg input
  const os = appWindow()?.platform;
  if (os === "macos") return ["-f", "avfoundation", "-i", c.input || ":0"];
  if (os === "linux") return ["-f", "pulse", "-i", c.input || "default"];
  if (!c.input && !mic) {
    const r = await exec(c.ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"]);
    mic = /"([^"]+)"\s+\(audio\)/.exec(r.stderr + r.stdout)?.[1];
    if (!mic) throw new Error("no microphone found");
  }
  return ["-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${c.input || mic}`];
}

// ---- Whisper: a whisper-server that keeps the model loaded, run by herdr-core.
// Its name is unique there, so there is never a second one.
const serverUp = (c) => fetch(`http://127.0.0.1:${c.port}/`).then((r) => r.ok, () => false);
async function startServer(cx, c) {
  if (await serverUp(c)) return;
  await hc(["run", "--bg", "--no-parent", "--rm", "--name", "voice-whisper", "--",
    c.server, "-m", c.model, "--host", "127.0.0.1", "--port", String(c.port), "-l", c.language]);
  for (let i = 0; i < 100; i++) { if (await serverUp(c)) return; await wait(cx, 300); }
  throw new Error("whisper-server didn't start: see `hc read voice-whisper`");
}

function wav(pcm) {
  const h = Buffer.alloc(44), v = new DataView(h.buffer, h.byteOffset, 44);
  h.set(Buffer.from("RIFF"), 0); h.set(Buffer.from("WAVEfmt "), 8); h.set(Buffer.from("data"), 36);
  v.setUint32(4, 36 + pcm.length, true); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, RATE / 2, true); v.setUint32(28, RATE, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  v.setUint32(40, pcm.length, true);
  return join([h, pcm]);
}
function join(parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

const WIDE = /[⺀-鿿가-힯豈-﫿＀-￯]/u; // no spaces between Chinese or Japanese lines
async function transcribe(c, pcm) {
  const edge = "herdr-voice-7d1f";
  const field = (name, value) => Buffer.from(`--${edge}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const r = await fetch(`http://127.0.0.1:${c.port}/inference`, {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${edge}` },
    body: join([
      field("response_format", "json"), field("temperature", "0"), field("language", c.language), ...(c.prompt ? [field("prompt", c.prompt)] : []),
      Buffer.from(`--${edge}\r\nContent-Disposition: form-data; name="file"; filename="take.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      wav(pcm), Buffer.from(`\r\n--${edge}--\r\n`),
    ]),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`whisper-server: ${j.error || r.status}`);
  // Lines are Whisper's segments. Bracketed ones are sounds: [BLANK_AUDIO], (music).
  const lines = (j.text || "").split("\n").map((l) => l.trim()).filter((l) => /[\p{L}\p{N}]/u.test(l) && !/^[[(（【].*[\])）】]$/.test(l));
  return lines.reduce((t, l) => (!t ? l : WIDE.test(t.at(-1)) && WIDE.test(l[0]) ? t + l : `${t} ${resume(t, l)}`), "");
}

// After a pause in the middle of a sentence, Whisper starts the next line with
// a capital ("but" / "It's not"). Undo that for everyday words; names keep theirs.
const EVERYDAY = new Set(("a an the and but or so because then than that this these those there here it he she we you they which who what when where why how if " +
  "while until to of in on at for from with without by as about into is are was were be been isn aren wasn weren do don does doesn did didn have haven has hasn had " +
  "can could couldn should shouldn would wouldn won not no my your our their his her its like just also maybe even only after before once let more some any all").split(" "));
function resume(before, line) {
  const word = /^[A-Z][a-z]*/.exec(line)?.[0].toLowerCase();
  const ended = /[.!?。！？]["”’)]*$/u.test(before) && !/(\.\.\.|…)$/.test(before);
  return !ended && EVERYDAY.has(word) ? line[0].toLowerCase() + line.slice(1) : line;
}

// How loud a chunk is, 0..1, for the pill's bars.
function loudness(chunk) {
  const v = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
  let sum = 0, n = 0;
  for (let i = 0; i + 1 < chunk.length; i += 8) { const s = v.getInt16(i, true) / 32768; sum += s * s; n++; }
  return Math.max(0, Math.min(1, (10 * Math.log10(sum / (n || 1) + 1e-9) + 60) / 40));
}

export default class Voice extends View {
  init(_props, cx) {
    this.phase = "idle"; // idle | starting | listening | finishing | done
    this.keyboard = cx.focus_handle();
    this.levels = new Array(BARS).fill(0);
    this.last = 0;       // when Space last fired
    this.fast = 0;       // Spaces in a row that came as fast as key repeat
    this.keys = [];      // pressed before the text was in
    this.preview = "";
    if (checking()) return;
    const p = props() || {};
    if (p.measure) { this.measurer = true; cx.timer.after(1500, () => this.place(null)); return; }
    if (p.pill !== PILL) { // opened by name, or an older pill
      this.launcher = true;
      closeOverlay(p.overlay);
      openOverlay({ mod: "voice", props: { measure: true }, kind: "window", frame: "none", width: 1, height: 1, at: { x: 0, y: 0 } });
      return;
    }
    if (!placed) { placed = true; run("mod.open", { name: "voice" }); }
    cx.spawn(async (cx) => {
      try { await bindSpace(); await startServer(cx, await config()); } // load the model now, so the first take is quick
      catch (e) { notify({ title: "Voice typing", body: String(e?.message ?? e), level: "warning" }); }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (this.retired) continue; // a newer pill handles keys
        if (c === "space") this.space(cx);
        else if (c === "stop") this.release(cx);
      }
    });
  }

  // A see-through window as big as Herdr's measures it; then the pill opens
  // at its bottom center. Drag it anywhere: Herdr remembers the spot.
  place(size) {
    if (this.placedPill) return;
    this.placedPill = true;
    const zoom = settings()?.zoom || 1;
    const w = Math.round((size?.width || 1200) / zoom), h = Math.round((size?.height || 700) / zoom);
    const key = `voice-pill-${PILL}-${w}x${h}`;
    placed = true;
    setShared("voice.pill", key);
    openOverlay({ mod: "voice", props: { pill: PILL, key }, kind: "window", frame: "none", key, keep: true, width: PILL_W, height: PILL_H, at: { x: Math.round((w - PILL_W) / 2 * zoom), y: Math.round((h - PILL_H - MARGIN) * zoom) } }); // (at is in window px, sizes are zoomed)
    closeOverlay(props()?.overlay);
  }

  space(cx) {
    const gap = Date.now() - this.last;
    this.last = Date.now();
    this.fast = gap < REPEAT ? this.fast + 1 : 0;
    if (this.phase === "starting" || this.phase === "listening") return; // repeats from before the pill had the keyboard
    if (this.phase === "finishing") { if (!this.fast) this.keys.push("space"); return; }
    if (this.fast < 2) { run("terminal.send_key", { keys: "space" }); return; }
    // Held: take back the spaces already typed (the press and two repeats).
    this.fast = 0;
    for (let i = 0; i < 3; i++) run("terminal.send_key", { keys: "backspace" });
    cx.spawn((cx) => this.take(cx));
  }

  key(e, cx) {
    cx.stop_propagation();
    if (this.phase === "starting" || this.phase === "listening") {
      if (e.key === "space") this.last = Date.now();
      else if (e.key === "escape") { this.cancelled = true; this.release(cx); }
      else this.keys.push(e.keystroke);
    } else if (this.phase === "finishing" && !e.is_held) this.keys.push(e.keystroke);
  }

  release(cx) {
    if (this.phase !== "starting" && this.phase !== "listening") return;
    this.phase = "finishing";
    this.releasedAt = Date.now();
    cx.notify();
  }

  // One take, start to finish.
  async take(cx) {
    const target = focused()?.terminal ?? null;
    const t0 = Date.now(), log = { when: new Date().toISOString() };
    this.phase = "starting";
    this.preview = this.error = "";
    this.keys = [];
    this.cancelled = false;
    this.levels.fill(0);
    this.keyboard.focus();
    cx.notify();
    const watch = cx.timer.every(100, (cx) => { if (this.phase !== "finishing" && Date.now() - this.last > LOST) { log.lost = true; this.release(cx); } else cx.notify(); });
    try {
      const c = await config();
      const server = startServer(cx, c);
      server.catch(() => {});
      const pcm = await this.record(cx, c, log, server);
      watch.cancel();
      log.released = this.releasedAt - t0;
      log.seconds = pcm.length / RATE;
      if (!this.cancelled && pcm.length > RATE * 0.4) {
        fs.writeFile(`${appHome()}/data/voice-last.wav`, wav(pcm)).catch(() => {});
        await server;
        const t = Date.now();
        const text = await transcribe(c, pcm);
        Object.assign(log, { whisper: Date.now() - t, preview: this.preview, text });
        if (text) await this.type(cx, target, text);
      }
    } catch (e) {
      log.error = this.error = String(e?.message ?? e);
      notify({ title: "Voice typing failed", body: this.error, level: "error" });
    }
    watch.cancel();
    if (target) run("pane.focus", { terminal: target }); // the keyboard goes back
    log.keys = [...this.keys];
    for (const keys of this.keys.splice(0)) run("terminal.send_key", { keys, terminal: target ?? undefined });
    log.done = Date.now() - t0;
    fs.writeFile(`${appHome()}/data/voice-last.json`, JSON.stringify(log, null, 1)).catch(() => {});
    this.phase = log.text ? "done" : "idle";
    cx.notify();
    if (log.text) cx.timer.after(900, (cx) => { if (this.phase === "done") { this.phase = "idle"; cx.notify(); } });
  }

  // The mic, from now until just after you let go.
  async record(cx, c, log, server) {
    const t0 = Date.now();
    const p = port = port === 48189 ? 48170 : port + 1;
    let ended = null;
    exec(c.ffmpeg, ["-hide_banner", "-nostats", "-loglevel", "error", ...await micArgs(c), "-ac", "1", "-ar", "16000",
      "-f", "s16le", "-flush_packets", "1", `tcp://127.0.0.1:${p}?listen=1`], { timeout: 600000 })
      .then((r) => { ended = r.stderr.trim().split("\n").pop() || `ffmpeg ended (${r.code})`; }, (e) => { ended = String(e?.message ?? e); });
    let socket;
    while (!socket) {
      if (ended) throw new Error(ended);
      if (Date.now() - t0 > 8000) throw new Error("the microphone didn't start");
      try { socket = await net.connect("127.0.0.1", p); } catch { await wait(cx, 30); }
    }
    const chunks = [];
    let size = 0, open = true;
    const reading = (async () => {
      for (;;) {
        const chunk = await socket.read(65536);
        if (!chunk) break;
        if (!size) { log.mic = Date.now() - t0; if (this.phase === "starting") this.phase = "listening"; }
        chunks.push(chunk);
        size += chunk.length;
        this.levels.push(loudness(chunk));
        this.levels.shift();
      }
    })().catch(() => {}).then(() => { open = false; });
    const audio = () => { const all = join(chunks); return all.subarray(0, all.length - (all.length % 2)); };

    cx.spawn(async (cx) => { // the preview
      await server;
      while (open && this.phase !== "finishing") {
        if (size > RATE * 0.8) {
          const all = audio(), from = Math.max(0, all.length - PREVIEW * RATE);
          const text = await transcribe(c, all.subarray(from - (from % 2))).catch(() => "");
          if (text && this.phase === "listening") { this.preview = text; cx.notify(); }
        }
        await wait(cx, 150);
      }
    });

    while (open && this.phase !== "finishing" && Date.now() - t0 < 590000) await wait(cx, 20);
    this.release(cx);
    await wait(cx, Math.max(0, TAIL - (Date.now() - this.releasedAt)));
    socket.close(); // ffmpeg ends when we hang up
    await Promise.race([reading, wait(cx, 300)]);
    if (!size && !this.cancelled && Date.now() - t0 > 2000) throw new Error(ended || "no sound from the microphone");
    return audio();
  }

  // Paste the text where you started, then put your clipboard back. Claude Code
  // folds a paste of over 800 characters into "[Pasted text #1]", so a long take
  // goes in as a few shorter pastes: you can read it all before you send it.
  async type(cx, target, text) {
    const mine = cx.read_from_clipboard();
    let piece;
    for (piece of text.match(/[^]{1,700}(?=\s|$)|[^]{1,700}/gu)) {
      cx.write_to_clipboard(piece);
      if (target) run("pane.focus", { terminal: target });
      run("terminal.paste");
      await wait(cx, 300); // read by now: the next piece or waiting keys may follow
    }
    if (mine !== undefined && cx.read_from_clipboard() === piece) cx.write_to_clipboard(mine);
  }

  render(cx) {
    const t = theme(), p = this.phase;
    if (this.launcher) return div();
    if (this.measurer) return div().id("measure").size_full().on_size_change((size) => { if (size?.width > 0) this.place(size); });
    if (props()?.key && shared("voice.pill") && shared("voice.pill") !== props().key) {
      if (!this.retired) { this.retired = true; closeOverlay(props().overlay); } // a newer pill took over
      return div();
    }
    const root = div().id("voice").size_full().track_focus(this.keyboard)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_key_up((e, cx) => { if (e.key === "space") this.release(cx); });
    if (p === "idle") return root; // nothing shows

    const dot = (color, period) => div().w(8).h(8).rounded(4).flex_none().bg(color).loop("opacity", { from: 0.3, to: 1, period });
    const label = (text, color = t.foreground) => div().flex_1().truncate().text_color(color).child(text);
    // The end of the preview: what you just said.
    const end = this.preview.length > 52 ? `…${this.preview.slice(-52)}` : this.preview;
    const [tint, from, to, period, row] = {
      starting: [AMBER, 0.08, 0.3, 500, () => [dot(AMBER, 500), label("Starting mic… keep holding")]],
      listening: [RED, 0.06, 0.24, 1100, () => [dot(RED, 900),
        h_flex().h(18).gap(2).items_center().flex_none().children(this.levels.map((l, i) =>
          div().id(`bar-${i}`).w(3).rounded(1).bg(RED).h(3 + Math.round(l * 15)).transition("height", { duration: 90 }))),
        label(end || "Listening · let go to finish", end ? t.foreground : t.muted)]],
      finishing: [t.accent, 0.1, 0.2, 700, () => [div().flex_none().text_color(t.accent).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 80),
        label(this.keys.includes("enter") ? "Finishing… then Enter" : "Finishing…")]],
      done: [GREEN, 0.2, 0.25, 900, () => [div().flex_none().text_color(GREEN).child("✓"), label("Typed")]],
    }[p];
    return root.relative().overflow_hidden().rounded(PILL_H / 2).bg(t.popover).border(1).border_color(t.border)
      .child(div().absolute().inset_0().rounded(PILL_H / 2).bg(tint).loop("opacity", { from, to, period }))
      .child(h_flex().id("voice-row").relative().size_full().px(12).gap(8).items_center().text_size(12).children(row()));
  }
}
