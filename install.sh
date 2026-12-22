#!/usr/bin/env bash
# herdr-voice installer for macOS (and Linux).
#   curl -fsSL https://raw.githubusercontent.com/x-zh/herdr-voice/main/install.sh | bash
# Run it again to update. Open the Herdr app first.
set -euo pipefail

FROM=https://raw.githubusercontent.com/x-zh/herdr-voice/main/mod/voice
BASE="$HOME/.herdr-voice"
MODEL="$BASE/models/ggml-large-v3-turbo-q5_0.bin"
MOD="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/voice"
PATH="$PATH:$HOME/.local/bin:/Applications/Herdr.app/Contents/MacOS"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
download() { curl -fL --progress-bar -o "$2.part" "$1" && mv "$2.part" "$2"; }

herdr-app status >/dev/null 2>&1 || die "The Herdr app isn't running. Install it (https://herdr.dev), open it, then run this again."

# ffmpeg records the mic; whisper.cpp turns speech into text.
if have brew; then
  have ffmpeg || { say "Installing ffmpeg"; brew install ffmpeg </dev/null; }
  have whisper-server || { say "Installing whisper.cpp"; brew install whisper-cpp </dev/null; }
fi
have ffmpeg && have whisper-server || die "ffmpeg and whisper.cpp are needed. On a Mac, install Homebrew (https://brew.sh) and run this again."

mkdir -p "$BASE/models" "$MOD"
[ -f "$MODEL" ] || { say "Downloading the speech model (550 MB)"; download "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL##*/}" "$MODEL"; }

# Where things are. Yours to edit: never overwritten.
[ -f "$BASE/config.json" ] || printf '{\n  "ffmpeg": "%s",\n  "server": "%s",\n  "model": "%s"\n}\n' \
  "$(command -v ffmpeg)" "$(command -v whisper-server)" "$MODEL" > "$BASE/config.json"

# The mod: from this checkout, or downloaded.
say "Installing the mod into $MOD"
HERE="$(dirname "${BASH_SOURCE[0]:-.}")/mod/voice"
for f in mod.json main.js; do
  if [ -f "$HERE/$f" ]; then cp "$HERE/$f" "$MOD/$f"; else download "$FROM/$f" "$MOD/$f"; fi
done

# Open it. It sends Space in terminals to itself, and Herdr reopens it on every start.
for i in 1 2 3 4 5 6 7 8; do # Herdr takes a moment to notice a new mod
  herdr-app do mod.open --name voice >/dev/null 2>&1 || true
  sleep 1
  herdr-app status 2>/dev/null | grep -q '"voice"' && break
  [ "$i" -lt 8 ] || die "The mod didn't start. This says why: herdr-app check $MOD"
done

cat <<EOF

Done. In any Herdr terminal, hold Space and talk; let go to type it.
Tapping Space types a space as usual.
macOS asks Herdr for the microphone the first time: allow it, then hold Space again.
Settings: $BASE/config.json (see README)
EOF
