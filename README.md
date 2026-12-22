# herdr-voice

Push-to-talk voice typing for the [Herdr app](https://herdr.dev). Hold **Space** in any terminal pane and talk. Your words appear in the prompt as you speak. Let go of Space to finish.

- Works with Claude Code and any other program, including terminals on **remote machines**. Audio is recorded and transcribed on the computer in front of you, then typed into the pane.
- Runs fully offline with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and the `large-v3-turbo` model. It handles English, Chinese and about 100 other languages, and detects the language by itself.
- Tapping Space still types a space. Holding it is detected through key repeat, the same way Claude Code's `/voice` does it.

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

1. Installs whatever is missing:
   - `ffmpeg`, `whisper.cpp` and `node`, through Homebrew on macOS;
   - `ffmpeg` and `node` through winget on Windows, plus the whisper.cpp release, using the CUDA build when an NVIDIA GPU is present.
2. Downloads the speech model (~550 MB) to `~/.herdr-voice/models`.
3. Copies the mod to `~/.config/herdr-app/mods/voice` and opens its small mic window.
4. Adds `"space": "voice.space"` to the `terminal` section of `keys.json`. It saves a backup first, to `~/.herdr-voice/keys.json.before-voice`.

To update, run the same command again.

On macOS, the first time you hold Space, the system asks whether Herdr may use the microphone. Allow it, then hold Space again.

## Using it

The small pill window shows what's happening:

| Pill | Meaning |
|---|---|
| ● amber, "Starting mic…" | keep holding Space; start talking when it turns red |
| ● red, "Listening…" | talk; the draft updates in the prompt as you go |
| ⠋ "Finishing…" | you let go; the final text replaces the draft |

Things to know:
- **Don't type other keys while holding Space.** The mod edits the prompt by backspacing what it typed. Other keys would garble that.
- **The mod borrows your clipboard** to paste the text, and puts your clipboard back when the take is done.
- **The model stays loaded** in a background `whisper-server` (127.0.0.1:8178) between takes. On a GPU it uses about 1 GB of memory. End the process to free that memory; it starts again on the next hold.

## Settings

Put settings in `~/.herdr-voice/config.json`. Every key is optional, and changes apply on the next take.

```json
{
  "language": "auto",
  "prompt": "以下是普通话的句子，使用简体中文。",
  "every": 600,
  "input": ":0",
  "threshold": 0.004
}
```

- `language`: `"auto"`, `"en"`, `"zh"`, …. Fixing it helps short takes.
- `prompt`: a hint sentence for Whisper. The one above makes Chinese come out in simplified characters.
- `every`: how often the live draft refreshes, in ms. Lower is snappier but uses more GPU.
- `input`: which microphone to use:
  - macOS: `:0` or `:1` and so on. List them with `ffmpeg -f avfoundation -list_devices true -i ""`.
  - Windows: the device name, from `ffmpeg -list_devices true -f dshow -i dummy`.
- `threshold`: the lowest level that counts as speech, used to skip silent takes.
- `ffmpeg`, `whisper`, `server`, `model`, `port`: paths and the port, when the defaults aren't right.

To see what the helper found, run `node ~/.config/herdr-app/mods/voice/voice.mjs doctor`.

## If Space stops working

The Space binding works only while the mic window is open. If you closed that window, reopen it from the command palette with **Voice typing: show the mic**. You can also delete the `"space": "voice.space"` line from `keys.json`.

To fix everything at once, `ctrl-alt-shift-escape` resets Herdr's keys and layout.

## Uninstall

1. Remove `"space": "voice.space"` from `~/.config/herdr-app/keys.json`.
2. Delete `~/.config/herdr-app/mods/voice` and `~/.herdr-voice`.

## How it works

- `mod/voice/main.js` is the Herdr mod: the pill window, hold detection and typing.
  - It tells a hold from a tap by how fast Space events arrive (key repeat).
  - It types drafts by backspacing only the part that changed and pasting the new ending.
- `mod/voice/voice.mjs` is a Node helper that does the same on every platform.
  - It records with ffmpeg: avfoundation on macOS, dshow on Windows, PulseAudio on Linux.
  - While you talk, it sends everything said so far to `whisper-server` and writes each draft to `~/.herdr-voice/run/partial.json`.
  - When you let go, it does a final pass.
  - It drops silent takes, because Whisper invents "Thank you." for silence.

MIT license.
