// Voice typing for any terminal, local or remote: hold Space to talk; the
// words appear in the prompt as you speak; release to finish. Audio is
// recorded and transcribed on THIS computer (ffmpeg + whisper.cpp, see
// voice.mjs), then typed into the focused pane, so it works for Claude Code
// running on another machine.
//
// keys.json sends Space and Enter in terminals here ("space": "voice.space",
// "enter": "voice.enter"). A tap of Space is passed straight on. A hold is
// told apart by the OS's key repeat, like Claude Code's /voice: the first
// repeat arrives after the repeat delay, then repeats come every ~30 ms. When
// they stop, the key was released. Enter (and Space) pressed while a take is
// still being finished wait until its text is typed, then go through.
//
// Live text: the helper writes the text so far to run/partial.json; finished
// parts of it never change. The mod keeps what it typed, and for each new
// draft takes back only the changed end (Backspace) and pastes the new end.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, run, focused, theme, nextCommand, notify, appHome, home, readTextFile, checking, terminals, props, openOverlay, closeOverlay, settings, shared, setShared, terminalRows, writeTextFile } from "herdr";

const FAST_GAP = 150;    // ms between key repeats (taps are never this close)
const RELEASE_GAP = 350; // ms without a repeat: released
const HELPER = `${appHome()}/mods/voice/voice.mjs`;
const BARS = 14;         // the level meter's history
const RED = "#e5484d", AMBER = "#f5a524", GREEN = "#30a46c";
const PILL_W = 300, PILL_H = 30;
const LOG = `${appHome()}/data/voice-last-take.json`; // what the last take did, for debugging
const wait = (cx, ms) => new Promise((done) => cx.timer.after(ms, () => done()));
const squash = (s) => s.replace(/\s+/g, "");

// The text at the bottom of a terminal, without spaces (wrapping and the
// prompt box's layout don't matter), or null if it has no view here.
function screenTail(terminal) {
  const info = terminalRows(terminal, 0, 0);
  if (!info) return null;
  const from = Math.max(0, info.total - 40);
  const r = terminalRows(terminal, from, 40);
  return r ? squash(r.rows.map((row) => row.cells.map((c) => c.text).join("")).join("")) : null;
}
const PILL = 7;          // the pill window's version (older ones replace themselves)
// Re-place the pill once per app start (or reload), so it follows a resized window.
let placedThisRun = false;
const MARGIN = 8;        // px from the window's bottom edge (centered across it)

export default class Voice extends View {
  init(_props, cx) {
    this.phase = "idle"; // idle | starting | listening | transcribing
    this.last = 0;
    this.target = null;
    this.message = "";
    this.levels = new Array(BARS).fill(0);
    this.held = [];      // keys pressed while finishing, sent once the text is in
    this.doneAt = 0;
    this.typing = false;
    if (checking()) return;
    const p = props() || {};
    // Opening the pill (mod.open, from the palette or the installer) goes in
    // two steps: a see-through window as big as Herdr's measures it, then the
    // pill opens at the bottom center of the window, below the prompt.
    // Drag it anywhere: Herdr remembers the spot, and it reopens on every start.
    if (p.measure) {
      this.measurer = true;
      cx.timer.after(1500, () => this.place(null)); // no size reported: a fallback spot
      return;
    }
    if (p.pill === PILL && !placedThisRun) {
      placedThisRun = true;
      run("mod.open", { name: "voice" }); // measure the window again; a new spot replaces this pill
    }
    if (p.pill !== PILL) {
      this.launcher = true;
      closeOverlay(p.overlay); // the launcher, or an older pill (top of the window)
      if (p.pill) run("mod.open", { name: "voice" });
      else openOverlay({ mod: "voice", props: { measure: true }, kind: "window", frame: "none", width: 1, height: 1, at: { x: 0, y: 0 } });
      return;
    }
    // Load the model now, so the first hold is quick.
    exec("node", [HELPER, "serve"], { timeout: 60000 }).catch(() => {});
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (this.retired) continue; // a newer pill handles keys
        if (c === "space") this.space(cx);
        else if (c === "enter") this.enter(cx);
        else if (c === "stop") this.stop(cx);
      }
    });
  }

  place(size) {
    if (this.placed) return;
    this.placed = true;
    const zoom = settings()?.zoom || 1;
    const w = size ? size.width / zoom : 0, h = size ? size.height / zoom : 0;
    const at = w > PILL_W + MARGIN && h > PILL_H + MARGIN
      ? { x: Math.round((w - PILL_W) / 2), y: Math.round(h - PILL_H - MARGIN) }
      : { x: 400, y: 600 };
    // The window size is in the key: a new size opens a new pill, and the old one closes itself.
    const key = `voice-pill-${PILL}-${Math.round(w)}x${Math.round(h)}`;
    placedThisRun = true;
    setShared("voice.pill", key);
    openOverlay({ mod: "voice", props: { pill: PILL, key }, kind: "window", frame: "none", key, keep: true, width: PILL_W, height: PILL_H, at });
    closeOverlay(props()?.overlay);
  }

  runFile(name) { return `${home()}/.herdr-voice/run/${name}`; }

  busy() { return this.phase !== "idle" || this.typing; }

  space(cx) {
    const now = Date.now();
    const gap = now - this.last;
    this.last = now;
    if (this.phase === "starting" || this.phase === "listening") { this.spaces = (this.spaces || 0) + 1; return; } // a repeat while held
    // After a take, repeats still queued from the hold arrive in a burst: drop
    // them until a real new press (a pause before it) comes.
    if (this.draining) {
      this.drained = (this.drained || 0) + 1;
      if (gap < FAST_GAP) return;
      this.draining = false;
    }
    if (this.phase === "transcribing") { this.held.push("space"); return; }
    if (this.phase === "idle" && gap < FAST_GAP) {
      // Second repeat in a row: Space is held. Take back the press and the
      // first repeat, which were typed as spaces, and start listening.
      run("terminal.send_key", { keys: "backspace" });
      run("terminal.send_key", { keys: "backspace" });
      this.start(cx);
      return;
    }
    run("terminal.send_key", { keys: "space" });
  }

  enter(cx) {
    if (!this.busy()) { run("terminal.send_key", { keys: "enter" }); return; }
    this.held.push("enter"); // sent after the final text, not before
    cx.notify();
  }

  start(cx) {
    this.target = focused()?.terminal ?? null;
    this.phase = "starting";
    this.message = "";
    this.levels.fill(0);
    this.typed = [];      // code points this take has typed into the pane
    this.want = null;     // the newest text to show, not typed yet
    this.waiters = [];
    this.seq = 0;
    this.final = false;
    this.t0 = Date.now();
    this.log = [];
    this.spaces = 0;
    this.drained = 0;
    this.draining = false;
    cx.notify();

    // Release detection, the mic's "capturing" signal, the level meter and live drafts.
    this.watch = cx.timer.every(60, (cx) => {
      if (this.phase === "starting") {
        readTextFile(this.runFile("ready")).then((r) => {
          if (r && this.phase === "starting") { this.phase = "listening"; cx.notify(); }
        }, () => {});
      }
      if (this.phase === "listening") {
        readTextFile(this.runFile("level")).then((r) => {
          const l = Number(r);
          if (r && Number.isFinite(l) && this.phase === "listening") {
            this.levels.push(l);
            this.levels.shift();
            cx.notify();
          }
        }, () => {});
      }
      if (this.phase === "listening" || this.phase === "transcribing") {
        readTextFile(this.runFile("partial.json")).then((r) => {
          if (!r || this.final) return;
          let d;
          try { d = JSON.parse(r); } catch { return; }
          if (d.seq > this.seq) { this.seq = d.seq; this.show(cx, d.text); }
        }, () => {});
      }
      if (this.phase === "starting" || this.phase === "listening") {
        readTextFile(this.runFile("released")).then((r) => { if (r) this.stop(cx, "key up"); }, () => {});
      }
      if ((this.phase === "starting" || this.phase === "listening") && Date.now() - this.last > RELEASE_GAP) {
        this.stop(cx);
      }
    });

    cx.spawn(async (cx) => {
      let res;
      try {
        const r = await exec("node", [HELPER, "record"], { timeout: 330000 });
        const line = r.stdout.trim().split("\n").pop() || "{}";
        res = JSON.parse(line);
        if (r.code !== 0 && !res.error) res.error = r.stderr.trim() || `exit ${r.code}`;
      } catch (e) {
        res = { error: String(e?.message ?? e) };
      }
      this.final = true;
      this.watch?.cancel();
      this.watch = null;
      if (res.error || typeof res.text !== "string") {
        // Keep whatever the drafts typed: never erase text because a take failed.
        this.message = res.error || (res.cancelled ? "Stopped" : "Stopped early");
        if (res.error) notify({ title: "Voice typing failed", body: res.error, level: "error" });
      } else if (res.text || this.typed.length) {
        this.show(cx, res.text || "");
        this.message = res.text ? (res.text.length > 60 ? res.text.slice(0, 57) + "…" : res.text) : "";
      } else {
        this.message = res.silent ? "Heard nothing" : "";
      }
      this.note("result", { text: res.text, error: res.error, held: [...this.held], keyUp: res.keyUp, seconds: res.seconds });
      await this.settled();
      this.phase = "idle";
      if (res.text) this.doneAt = Date.now();
      cx.notify();
      cx.timer.after(1600, (cx) => cx.notify()); // the green "done" fades
      // Keys pressed while finishing go in now, after the text, in order.
      const keys = this.held.splice(0);
      if (keys.length) {
        cx.timer.after(80, () => {
          for (const k of keys) run("terminal.send_key", { keys: k, terminal: this.target ?? undefined });
        });
      }
      cx.timer.after(3000, () => this.note("late spaces", { drained: this.drained }));
      const snapshot = () => JSON.stringify({ when: new Date().toISOString(), target: this.target, events: this.log }, null, 1);
      const save = () => readTextFile(LOG).then((prev) => writeTextFile(LOG, snapshot(), prev ?? null)).catch(() => {});
      save();
      cx.timer.after(3100, save); // again with the late repeats counted
      // Put your own clipboard back once the last paste has been read.
      cx.timer.after(800, () => { exec("node", [HELPER, "restore"]).catch(() => {}); });
    });
  }

  stop(cx, why = "repeats stopped") {
    if (this.phase !== "starting" && this.phase !== "listening") return;
    this.note("released", { why, spaces: this.spaces || 0 });
    this.draining = true;
    this.phase = "transcribing";
    cx.notify();
    exec("node", [HELPER, "stop"]).catch(() => {});
  }

  // Make the pane show `text` for this take. Drafts that arrive while one is
  // being typed replace each other: only the newest is typed next.
  show(cx, text) {
    this.want = text;
    if (this.typing) return;
    this.typing = true;
    cx.spawn(async (cx) => {
      try {
        while (this.want != null) {
          const next = this.want;
          this.want = null;
          await this.typeText(cx, next);
        }
      } finally {
        this.typing = false;
        for (const done of this.waiters.splice(0)) done();
      }
    });
  }

  settled() {
    if (!this.typing && this.want == null) return Promise.resolve();
    return new Promise((done) => this.waiters.push(done));
  }

  note(event, data = {}) { this.log?.push({ ms: Date.now() - (this.t0 || 0), event, ...data }); }

  async typeText(cx, text) {
    const want = Array.from(text);
    let same = 0;
    while (same < want.length && same < this.typed.length && want[same] === this.typed[same]) same++;
    const terminal = this.target ?? undefined;
    const back = this.typed.length - same;
    for (let i = 0; i < back; i++) run("terminal.send_key", { keys: "backspace", terminal });
    this.typed = this.typed.slice(0, same);
    const add = want.slice(same).join("");
    if (!add) { this.note("erase", { back }); if (back) await wait(cx, 60); return; }
    const r = await exec("node", [HELPER, "clip", add]).catch(() => null);
    if (!r || r.code !== 0) { this.note("clip failed", { add, code: r?.code, err: r?.stderr }); return; }
    // Paste goes to the focused pane: make it the one you started in.
    const still = this.target && terminals().some((t) => t.address === this.target || t.id === this.target);
    if (still && focused()?.terminal !== this.target) run("pane.focus", { terminal: this.target });
    run("terminal.paste");
    this.typed = want;
    // The paste lands a moment later. Wait until the screen shows it before
    // the next backspace, paste or a waiting Enter, so none of them overtakes it.
    const end = squash(text).slice(-12);
    const t = Date.now();
    let seen = null;
    for (;;) {
      const screen = terminal ? screenTail(terminal) : null;
      if (screen == null) { await wait(cx, 120); seen = "no view"; break; }
      if (!end || screen.includes(end)) { seen = "yes"; break; }
      if (Date.now() - t > 1200) { seen = "timeout"; break; }
      await wait(cx, 30);
    }
    this.note("paste", { back, add, seen, waited: Date.now() - t });
  }

  render(cx) {
    const t = theme();
    if (this.launcher) return div();
    const current = shared("voice.pill");
    if (!this.measurer && props()?.key && current && current !== props().key) {
      if (!this.retired) { this.retired = true; closeOverlay(props().overlay); } // a newer pill took over
      return div();
    }
    if (this.measurer) return div().id("measure").size_full().on_size_change((size, _cx) => { if (size?.width > 0) this.place(size); });
    const p = this.phase;
    const dot = (color) => div().w(8).h(8).rounded(4).bg(color);
    const label = (text, color = t.foreground) => div().flex_1().truncate().text_color(color).child(text);
    // A tint over the whole pill: it breathes while the mic is on.
    const tint = (color, from, to, period) => {
      const el = div().absolute().inset_0().rounded(PILL_H / 2).bg(color);
      return from === to ? el.opacity(from) : el.loop("opacity", { from, to, period });
    };
    const meter = () => h_flex().h(18).gap(2).items_center().children(this.levels.map((l, i) =>
      div().id(`bar-${i}`).w(3).rounded(1).bg(RED).h(3 + Math.round(l * 15)).transition("height", { duration: 70 })));
    const waiting = this.held.includes("enter") ? " · Enter waits" : "";
    let layer, row;
    if (p === "starting") {
      layer = tint(AMBER, 0.08, 0.3, 500);
      row = [dot(AMBER).loop("opacity", { from: 0.3, to: 1, period: 500 }), label("Starting mic… keep holding")];
    } else if (p === "listening") {
      layer = tint(RED, 0.06, 0.24, 1100);
      row = [dot(RED).loop("opacity", { from: 0.35, to: 1, period: 900 }), meter(), label("Listening · release to finish")];
    } else if (p === "transcribing" || this.typing) {
      layer = tint(t.accent, 0.12, 0.12);
      row = [div().text_color(t.accent).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 80), label(`Finishing…${waiting}`)];
    } else if (Date.now() - this.doneAt < 1500) {
      layer = tint(GREEN, 0.25, 0.25).transition("opacity", { duration: 400 });
      row = [div().text_color(GREEN).child("✓"), label(this.message || "Done")];
    } else {
      return div().id("voice").size_full(); // idle: nothing shows
    }
    // No frame from Herdr (it would show when idle too): the pill draws its own.
    return div().id("voice").relative().size_full().overflow_hidden()
      .rounded(PILL_H / 2).bg(t.popover).border(1).border_color(t.border)
      .when(layer != null, (el) => el.child(layer))
      .child(h_flex().id("voice-row").relative().size_full().px(10).gap(8).items_center().text_size(12).children(row));
  }
}
