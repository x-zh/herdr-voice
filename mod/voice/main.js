// Voice typing for any terminal, local or remote: hold Space to talk; the
// words appear in the prompt as you speak; release to finish. Audio is
// recorded and transcribed on THIS computer (ffmpeg + whisper.cpp, see
// voice.mjs), then typed into the focused pane, so it works for Claude Code
// running on another machine.
//
// keys.json sends Space in terminals here ("space": "voice.space"). A tap is
// passed straight on. A hold is told apart by the OS's key repeat, like
// Claude Code's /voice: the first repeat arrives after the repeat delay, then
// repeats come every ~30 ms. When they stop, the key was released.
//
// Live text: the helper re-transcribes everything said so far and writes it to
// run/partial.json. The mod keeps what it typed, and for each new draft takes
// back only the changed end (Backspace) and pastes the new end.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, run, focused, theme, nextCommand, notify, appHome, home, readTextFile, checking, terminals, props, openOverlay, closeOverlay } from "herdr";

const FAST_GAP = 150;    // ms between key repeats (taps are never this close)
const RELEASE_GAP = 350; // ms without a repeat: released
const HELPER = `${appHome()}/mods/voice/voice.mjs`;

export default class Voice extends View {
  init(_props, cx) {
    this.phase = "idle"; // idle | starting | listening | transcribing
    this.last = 0;
    this.target = null;
    this.message = "";
    if (checking()) return;
    // Opened from the palette or keys (mod.open): open the small floating
    // window that does the listening, and close this launcher. The window
    // reopens by itself on every start (keep).
    if (!props()?.pill) {
      openOverlay({ mod: "voice", props: { pill: true }, kind: "window", key: "voice", keep: true, width: 300, height: 30, at: { x: 1100, y: 8 } });
      closeOverlay(props()?.overlay);
      this.launcher = true;
      return;
    }
    // Load the model now, so the first hold is quick.
    exec("node", [HELPER, "serve"], { timeout: 60000 }).catch(() => {});
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "space") this.space(cx);
        else if (c === "stop") this.stop(cx);
      }
    });
  }

  runFile(name) { return `${home()}/.herdr-voice/run/${name}`; }

  space(cx) {
    const now = Date.now();
    const gap = now - this.last;
    this.last = now;
    if (this.phase === "starting" || this.phase === "listening") return; // a repeat while held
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

  start(cx) {
    this.target = focused()?.terminal ?? null;
    this.phase = "starting";
    this.message = "";
    this.typed = [];      // code points this take has typed into the pane
    this.want = null;     // the newest text to show, not typed yet
    this.typing = false;
    this.waiters = [];
    this.seq = 0;
    this.final = false;
    cx.notify();

    // Release detection, the mic's "capturing" signal, and live drafts.
    this.watch = cx.timer.every(60, (cx) => {
      if (this.phase === "starting") {
        readTextFile(this.runFile("ready")).then((r) => {
          if (r && this.phase === "starting") { this.phase = "listening"; cx.notify(); }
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
      if (res.error) {
        this.message = res.error;
        notify({ title: "Voice typing failed", body: res.error, level: "error" });
      } else if (res.text || this.typed.length) {
        this.show(cx, res.text || "");
        this.message = res.text ? (res.text.length > 60 ? res.text.slice(0, 57) + "…" : res.text) : "";
      } else {
        this.message = res.silent ? "Heard nothing" : "";
      }
      await this.settled();
      this.phase = "idle";
      cx.notify();
      // Put your own clipboard back once the last paste has been read.
      cx.timer.after(800, () => { exec("node", [HELPER, "restore"]).catch(() => {}); });
    });
  }

  stop(cx) {
    if (this.phase !== "starting" && this.phase !== "listening") return;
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
    cx.spawn(async () => {
      try {
        while (this.want != null) {
          const next = this.want;
          this.want = null;
          await this.typeText(next);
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

  async typeText(text) {
    const want = Array.from(text);
    let same = 0;
    while (same < want.length && same < this.typed.length && want[same] === this.typed[same]) same++;
    const terminal = this.target ?? undefined;
    for (let i = this.typed.length; i > same; i--) run("terminal.send_key", { keys: "backspace", terminal });
    this.typed = this.typed.slice(0, same);
    const add = want.slice(same).join("");
    if (!add) return;
    const r = await exec("node", [HELPER, "clip", add]).catch(() => null);
    if (!r || r.code !== 0) return;
    // Paste goes to the focused pane: make it the one you started in.
    const still = this.target && terminals().some((t) => t.address === this.target || t.id === this.target);
    if (still && focused()?.terminal !== this.target) run("pane.focus", { terminal: this.target });
    run("terminal.paste");
    this.typed = want;
  }

  render(cx) {
    const t = theme();
    if (this.launcher) return div();
    const p = this.phase;
    const dot = (color) => div().w(8).h(8).rounded(4).bg(color);
    let row;
    if (p === "starting") {
      row = [dot(t.blocked).loop("opacity", { from: 0.3, to: 1, period: 600 }), div().text_color(t.foreground).child("Starting mic… keep holding Space")];
    } else if (p === "listening") {
      row = [dot("#e5484d").loop("opacity", { from: 0.35, to: 1, period: 900 }), div().text_color(t.foreground).child("Listening… release Space to finish")];
    } else if (p === "transcribing") {
      row = [div().text_color(t.accent).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90), div().text_color(t.muted).child("Finishing…")];
    } else {
      row = [dot(t.dim), div().text_color(t.dim).truncate().child(this.message ? this.message : "Hold Space to talk")];
    }
    return h_flex().id("voice").size_full().px(10).gap(8).items_center().text_size(12).children(row);
  }
}
