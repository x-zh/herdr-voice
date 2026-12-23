# herdr-voice

Push-to-talk voice typing for the [Herdr app](https://herdr.dev). Hold **Space** in any terminal pane and talk; a small pill shows your words as you speak. Let go, and the finished text is typed into the prompt.

- Works with Claude Code and any other program, including terminals on **remote machines**. Audio is recorded and transcribed on the computer in front of you, then pasted into the pane.
- Runs fully offline with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and the `large-v3-turbo` model. It handles English, Chinese and about 100 other languages, and detects the language by itself.
- Tapping Space still types a space.
- Pressing Enter right after letting go is safe: it waits until the text is in.

## Install

Open the Herdr app first. Then run one command.

**macOS** (needs [Homebrew](https://brew.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/x-zh/herdr-voice/main/install.sh | bash
```

**Windows** (PowerShell):

```powershell
irm https://raw.githubusercontent.com/x-zh/herdr-voice/main/install.ps1 | iex
```

The installer:

1. Installs `ffmpeg` and `whisper.cpp` if they're missing: with Homebrew on macOS; on Windows with winget and the whisper.cpp release (the CUDA build when there's an NVIDIA GPU).
2. Downloads the speech model (550 MB) to `~/.herdr-voice/models`, and writes `~/.herdr-voice/config.json`.
3. Copies the mod to `~/.config/herdr-app/mods/voice` and opens it. The mod adds `"space": "voice.space"` to the `terminal` section of `keys.json`.

To update, run the same command again.

On macOS, the first time you hold Space, the system asks whether Herdr may use the microphone. Allow it, then hold Space again.

## Using it

| Pill | Meaning |
|---|---|
| amber: "Starting mic…" | keep holding; start talking when it turns red |
| red, with level bars | talk; your words so far appear, and the pill grows with them |
| blue: "Finishing…" | you let go; the whole take is being transcribed (about a second on a GPU, more for long takes) |
| green ✓ | typed |

- **Escape** while holding drops the take.
- Keys you press before the text is in (such as Enter) are sent right after it, in order.
- The text ends with a space, so two takes don't run together.
- You can read the whole text in the prompt before you send it. Claude Code folds a paste of over 800 characters into `[Pasted text #1]`, so long takes go in as a few shorter pastes.
- Switching to another window while holding ends the take; the text still goes to the pane you started in. If you closed that pane, your words are left on the clipboard.
- The mod borrows your clipboard to paste, and puts back the text that was on it. An image on the clipboard is lost.
- The last take is kept in `~/.config/herdr-app/data/` (`voice-last.wav`, `voice-last.json`), so you can see what it heard. The next take replaces it.

## Settings

`~/.herdr-voice/config.json`; changes apply on the next take.

- `ffmpeg`, `server`, `model`: paths to ffmpeg, `whisper-server` and the model.
- `language`: `"auto"` (default), `"en"`, `"zh"`, …. Fixing it is a little faster and helps short takes.
- `prompt`: a few sentences whose style and spelling Whisper copies. The default gets punctuation into long takes, and names like herdr, PostHog and Claude Code spelled right. To teach it your own names, write your own with them in it; it replaces the default. Keep it under about 150 words (Whisper reads only 224 tokens), and end with the names that matter most. `"以下是普通话的句子，使用简体中文。"` makes Chinese come out in simplified characters.
- `input`: which microphone:
  - macOS: `":0"`, `":1"`, …. List them with `ffmpeg -f avfoundation -list_devices true -i ""`.
  - Windows: the device name, from `ffmpeg -list_devices true -f dshow -i dummy`.
  - or a list of ffmpeg input arguments, for anything else.
- `port`: whisper-server's port (default 8178).

## How it works

It's one file, `mod/voice/main.js`:

1. Herdr sends Space in terminals to the mod. An invisible 2-pixel window listens for it and passes taps on. Key repeat tells a hold from a tap.
2. A hold opens the pill, which lives for one take. It has the keyboard, so it sees you let go. ffmpeg streams the microphone to it over a local socket, and the audio stays in memory.
3. When you let go (plus 0.35 s, for the end of the last word), the whole take goes to `whisper-server` once, and the text is pasted. Whisper is never asked to finish from a short piece of audio: it makes things up, and the end of what you said is lost.

`whisper-server` keeps the model loaded between takes (about 1 GB of GPU memory). The mod starts it through herdr-core as the terminal `voice-whisper`: `hc read voice-whisper` shows its log, and `hc kill voice-whisper` frees the memory until the next take.

## If Space stops working

Open **Voice typing: turn on** from the palette. `ctrl-alt-shift-escape` resets Herdr's keys and layout.

## Uninstall

1. Delete `~/.config/herdr-app/mods/voice`.
2. Remove `"space": "voice.space"` from `~/.config/herdr-app/keys.json`.
3. Run `hc kill voice-whisper` and delete `~/.herdr-voice`.

MIT license.
