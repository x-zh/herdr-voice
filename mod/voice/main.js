// Voice typing for Herdr terminals: hold Space, talk, let go.
//
// Space in terminals comes to this mod (keys.json: "space": "voice.space"). A 2 px window
// listens for it and passes taps on. A hold opens the pill, which lives for one take: it has
// the keyboard, so it sees you let go, and other keys wait their turn. It records and shows
// the words so far. When you let go, the whole take is transcribed once and pasted where you
// started.
//
// Whisper never gets a short piece to finish with: from a second or so of speech it makes
// things up ("Thank you."), and the end of what you said is lost.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { Buffer } from "buffer";
import net from "net";
import * as fs from "fs/promises";
import { appHome, checking, closeOverlay, exec, focused, hc, home, nextCommand, notify, openOverlay, props, readTextFile, run, settings, theme, window as app, writeTextFile } from "herdr";

const LOST = 700;     // ms without a key repeat: you let go, but another window got the key-up
const TAIL = 350;     // ms recorded after you let go: the end of the last word
const SECOND = 32000; // bytes of audio: 16 kHz, 16 bit, mono
const MOST = 8e6;     // bytes Herdr sends or saves in one go (8 MiB, really): 4 minutes

let listener = null;  // the copy that listens for Space
let heard = 0;        // when the Space held for a take last repeated; 0 when none is held
let firstMic;         // Windows: its name

const complain = (e) => notify({ title: "Voice typing", body: String(e?.message ?? e), level: "error" });
const join = (parts) => {
  const all = new Uint8Array(parts.reduce((size, p) => size + p.length, 0));
  parts.reduce((at, p) => { all.set(p, at); return at + p.length; }, 0);
  return all;
};

// ~/.herdr-voice/config.json: the installer writes the paths; README.md explains the rest.
async function config() {
  const base = `${home()}/.herdr-voice`;
  return {
    ffmpeg: "ffmpeg", server: "whisper-server", model: `${base}/models/ggml-large-v3-turbo-q5_0.bin`, port: 8178, language: "auto",
    // Whisper copies its style and spelling: without one, long takes have no punctuation, and "herdr" comes out as "Herder".
    prompt: "Okay, let's see. Here's what I think: ask Claude Code or Codex to use a worktree, put it behind a PostHog feature flag, fine-tune the LoRA, hillclimb the evals, deploy to Vercel, and open a PR to main. We use the herdr app, herdr-core and herdr agents.",
    ...JSON.parse((await readTextFile(`${base}/config.json`)) ?? "{}"),
  };
}

// Have Herdr send Space in terminals here.
async function bindSpace() {
  const file = `${appHome()}/keys.json`, text = await readTextFile(file), keys = JSON.parse(text ?? "{}"), action = keys.terminal?.space;
  if (action === "voice.space") return;
  if (action) throw new Error(`Space already does "${action}" in keys.json: make it "voice.space" to talk`);
  keys.terminal = { ...keys.terminal, space: "voice.space" };
  await writeTextFile(file, JSON.stringify(keys, null, 2) + "\n", text);
}

// ffmpeg's arguments for the microphone.
async function source({ ffmpeg, input }) {
  const os = app().platform;
  if (Array.isArray(input)) return input;
  if (os === "macos") return ["-f", "avfoundation", "-i", input ?? ":0"];
  if (os === "linux") return ["-f", "pulse", "-i", input ?? "default"];
  const name = input ?? (firstMic ??= /"([^"]+)"\s+\(audio\)/.exec((await exec(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"])).stderr)?.[1]);
  if (!name) throw new Error("no microphone found");
  return ["-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${name}`];
}

// The mic as a WAV stream: a local socket from ffmpeg, and the header it began with. ffmpeg ends when we hang up.
async function openMic(cx, c) {
  const port = 46000 + (Date.now() % 3000); // never the last take's: it may still be closing
  let mic, ended;
  exec(c.ffmpeg, ["-loglevel", "error", ...(await source(c)), "-ac", "1", "-ar", "16000", "-bitexact", "-f", "wav", "-flush_packets", "1", `tcp://127.0.0.1:${port}?listen=1&listen_timeout=2000`], { timeout: 600000 })
    .then((r) => { ended = r.stderr.trim().split("\n").pop() || "ffmpeg stopped"; }, (e) => { ended = e.message; });
  for (let i = 0; i < 270 && !ended; i++) {
    // Don't wait for each try (Windows takes 2 s to refuse), and only trust one that ffmpeg answers.
    net.connect("127.0.0.1", port).then(async (socket) => { const header = await socket.read(44); if (header) mic ??= { socket, header }; }).catch(() => {});
    await cx.sleep(30);
    if (mic) return mic;
  }
  throw new Error(ended ?? "the microphone didn't start");
}

// whisper-server keeps the model loaded. Herdr's core runs it; the name is unique there, so there's never a second one.
async function startServer(cx, { server, model, port }) {
  for (let i = 0; i < 100; i++) {
    if (await Promise.race([fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false), cx.sleep(500)])) return;
    if (!i) await hc(["run", "--bg", "--no-parent", "--rm", "--name", "voice-whisper", "--", server, "-m", model, "--host", "127.0.0.1", "--port", `${port}`]);
    await cx.sleep(300);
  }
  throw new Error(`whisper-server didn't start: check "server" and "model" in ~/.herdr-voice/config.json`);
}

// After a pause in mid-sentence, Whisper starts a new line with a capital ("but" / "It's not").
// These words lose it there; anything else may be a name.
const EVERYDAY = "A|An|The|And|But|Or|So|Because|Then|Than|That|This|These|Those|There|Here|It|He|She|We|You|They|Which|Who|What|When|Where|Why|How|If|While|Until|To|Of|In|On|At|For|From|" +
  "With|Without|By|As|About|Into|Is|Are|Was|Were|Be|Been|Do|Does|Did|Have|Has|Had|Can|Could|Should|Would|Won|Not|No|My|Your|Our|Their|His|Her|Its|Like|Just|Also|Maybe|Even|Only|After|Before|Once|Let|More|Some|Any|All";
const RESUMED = new RegExp(String.raw`(?<=[^.!?。！？"”’)\s]|\.\.\.)\n+ (${EVERYDAY})(?=n't|\b)`, "g");

async function transcribe(c, wav) {
  if (wav.length > MOST) { // in halves, then
    const half = (wav.length >> 2) * 2;
    return `${await transcribe(c, wav.subarray(0, half))} ${await transcribe(c, join([wav.subarray(0, 44), wav.subarray(half)]))}`;
  }
  const field = (name, value) => `--voice\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`;
  const r = await fetch(`http://127.0.0.1:${c.port}/inference`, {
    method: "POST",
    headers: { "Content-Type": "multipart/form-data; boundary=voice" },
    body: join([Buffer.from(`${field("language", c.language)}\r\n${field("prompt", c.prompt)}\r\n${field('file"; filename="take.wav', "")}`), wav, Buffer.from("\r\n--voice--\r\n")]),
  });
  const { text, error } = await r.json();
  if (error) throw new Error(`whisper-server: ${error}`);
  return text
    .replace(/^\s*([[(（【].*[\])）】]|[^\p{L}\p{N}]*)\s*$/gmu, "") // sounds, not words: "[BLANK_AUDIO]", "(music)", "."
    .replace(RESUMED, (_, word) => ` ${word.toLowerCase()}`)
    .replace(/\n/g, "").trim(); // (each line has its own space in front, if its language uses them)
}

// How loud a piece of audio is, 0 to 1.
function loudness(chunk) {
  const v = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
  let sum = 1;
  for (let i = 0; i + 1 < chunk.length; i += 8) sum += v.getInt16(i, true) ** 2;
  return Math.min(1, Math.max(0, Math.log10((sum * 8) / chunk.length) / 4 - 0.75));
}

export default class Voice extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (checking()) return;
    if (p.terminal) this.take(cx, p);
    else if (p.listen) this.listen(cx);
    else { // opened by name: (re)open the window that listens. Herdr reopens it on every start.
      openOverlay({ mod: "voice", key: "voice", keep: true, kind: "window", frame: "none", width: 2, height: 2, at: { x: 0, y: 0 }, props: { listen: true } });
      closeOverlay(p.overlay);
    }
  }

  listen(cx) {
    listener = this;
    cx.spawn(async (cx) => { // find the mic and load the model now, so the first take is quick
      try {
        await bindSpace();
        const c = await config();
        source(c).catch(() => {});
        await startServer(cx, c);
      } catch (e) { complain(e); }
    });
    this.times = [0, 0, 0]; // of the last three Spaces
    cx.spawn(async () => {
      for (;;) {
        await nextCommand();
        try { this.space(); } catch (e) { complain(e); } // whatever happens, keep listening
      }
    });
  }

  // Space was pressed, or repeats because it's held.
  space() {
    const now = Date.now(), [first, second] = this.times;
    if (heard) { heard = now; return; } // a take is on, and the pill doesn't have the keyboard (yet)
    this.times = [...this.times.slice(1), now];
    // Held: the press, a pause of 225 ms to a second, then repeats every 30 to 90 ms.
    if (now - first > 1300 || now - second > 220) return run("terminal.send_key", { keys: "space" });
    // Open the pill at the bottom center, and take back the three spaces typed so far.
    const { terminal } = focused(), { zoom } = settings(), size = window.viewport_size(), width = Math.min(640, size.width / zoom - 16), height = 210;
    openOverlay({ mod: "voice", kind: "window", frame: "none", width, height, at: { x: (size.width - width * zoom) / 2, y: size.height - (height + 8) * zoom }, props: { terminal } });
    heard = now;
    for (let i = 0; i < 3; i++) run("terminal.send_key", { keys: "backspace", terminal });
  }

  // One take, from the hold until the text is in.
  take(cx, { terminal, overlay }) {
    this.keyboard = cx.focus_handle();
    this.keyboard.focus();
    this.audio = [];
    this.levels = Array(12).fill(0);
    this.preview = "";
    this.keys = []; // pressed before the text is in
    cx.timer.every(50, (cx) => {
      if (Date.now() - heard > LOST) this.release();
      if (Date.now() - this.released > TAIL) this.mic?.close();
      cx.notify();
    });
    cx.spawn(async (cx) => {
      const start = Date.now();
      try {
        const c = await config();
        const { socket, header } = await openMic(cx, c);
        this.mic = socket;
        this.audio.push(header);
        cx.spawn((cx) => this.follow(cx, c));
        for (let chunk; (chunk = await socket.read(65536).catch(() => null)); ) {
          this.audio.push(chunk);
          this.levels = [...this.levels.slice(1), loudness(chunk)];
        }
        const wav = join(this.audio);
        if (wav.length > SECOND / 2) {
          fs.writeFile(`${appHome()}/data/voice-last.wav`, wav.subarray(0, MOST));
          await startServer(cx, c);
          const text = await transcribe(c, wav);
          fs.writeFile(`${appHome()}/data/voice-last.json`, JSON.stringify({ seconds: wav.length / SECOND, finish: Date.now() - this.released, preview: this.preview, text }, null, 1));
          if (text) await this.type(cx, terminal, text);
          this.done = !!text;
        } else if (!(this.released - start < 1000)) throw new Error("no sound from the microphone");
        for (const keys of this.keys) run("terminal.send_key", { keys, terminal });
        if (this.done) {
          run("pane.focus", { terminal }); // the keyboard goes back
          cx.notify();
          await cx.sleep(900);
        }
      } catch (e) {
        complain(e);
        firstMic = null; // it may have been unplugged: look again next time
      }
      while (!this.released) await cx.sleep(50); // it failed while you hold Space: don't start over
      closeOverlay(overlay);
    });
  }

  // You let go: the listener may have Space back.
  release() {
    if (this.released) return;
    this.released = Date.now();
    heard = 0;
  }

  // The words so far. After 15 s they are kept and only what follows is heard again: the final text waits for a preview under way.
  async follow(cx, c) {
    await startServer(cx, c);
    for (let from = 44, before = ""; !this.released; await cx.sleep(150)) {
      const wav = join(this.audio);
      if (wav.length - from < SECOND) continue;
      const words = await transcribe(c, join([wav.subarray(0, 44), wav.subarray(from)])).catch(() => "");
      if (words) this.preview = before + words;
      if (wav.length - from > 15 * SECOND) { before = `${this.preview} `; from = wav.length; }
    }
  }

  // Paste the text and a space (none after Chinese or Japanese), then put your clipboard back. In pieces:
  // Claude Code folds a paste of over 800 characters into "[Pasted text #1]", and you couldn't read it before sending.
  async type(cx, terminal, text) {
    const mine = cx.read_from_clipboard(), elsewhere = () => focused()?.terminal !== terminal;
    for (const piece of text.replace(/[^⺀-鿿＀-￯]$/u, "$& ").match(/[^]{1,700}(?=\s|$)|[^]{1,700}/gu)) {
      if (elsewhere()) run("pane.focus", { terminal });
      for (let i = 0; i < 20 && elsewhere(); i++) await cx.sleep(50);
      if (elsewhere()) {
        cx.write_to_clipboard(text);
        throw new Error("The terminal you started in is gone. Your words are on the clipboard.");
      }
      cx.write_to_clipboard(piece);
      run("terminal.paste");
      await cx.sleep(300); // until it's read
    }
    if (mine !== undefined) cx.write_to_clipboard(mine);
  }

  // The pill closes after its take or on Escape, and whatever it was doing stops. A layout switch closes every window.
  async close(cx) {
    this.mic?.close();
    if (this.keyboard) this.release();
    if (this !== listener) return;
    listener = null;
    await cx.sleep(100);
    if (!listener) run("mod.open", { name: "voice" }); // listen in the new layout too
  }

  render() {
    if (!this.keyboard) return div(); // listening for Space: nothing to see
    const t = theme();
    const bars = () => h_flex().h(18).gap(2).items_center().children(this.levels.map((l, i) =>
      div().id(`bar-${i}`).w(3).rounded(1).bg(color).h(3 + Math.round(l * 15)).transition("height", { duration: 90 })));
    const [color, period, sign, words] = this.done ? ["#30a46c", 900, () => div().child("✓"), "Typed"]
      : this.released ? [t.accent, 700, () => div().frames([..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"], 80), this.keys.includes("enter") ? "Finishing… then Enter" : "Finishing…"]
      : this.audio.length ? ["#e5484d", 1100, bars, this.preview || "Listening · let go to finish"]
      : ["#f5a524", 500, bars, "Starting mic… keep holding"];
    return v_flex().id("voice").size_full().justify_end().track_focus(this.keyboard)
      .on_key_down((e, cx) => {
        cx.stop_propagation();
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "space" && !this.released) heard = Date.now();
        else if (!e.is_held && (e.key !== "space" || this.keys.length)) this.keys.push(e.keystroke); // (the text ends with a space already)
      })
      .on_key_up((e) => { if (e.key === "space") this.release(); })
      .child(h_flex().relative().px(12).py(6).gap(8).items_end().rounded(15).bg(t.popover).border(1).border_color(t.border).text_size(12).text_color(t.foreground)
        .child(div().absolute().inset_0().rounded(15).bg(color).loop("opacity", { from: 0.08, to: 0.25, period }))
        .child(div().flex_none().text_color(color).child(sign()))
        .child(v_flex().flex_1().max_h(195).overflow_hidden().justify_end().child(words)));
  }
}
