#!/usr/bin/env bash
# herdr-voice installer for macOS (and Linux).
#   curl -fsSL https://raw.githubusercontent.com/x-zh/herdr-voice/main/install.sh | bash
# Run it again to update. Open the Herdr app first.
set -euo pipefail

REPO="${HERDR_VOICE_REPO:-x-zh/herdr-voice}"
BRANCH="${HERDR_VOICE_BRANCH:-main}"
APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
BASE="$HOME/.herdr-voice"
MODEL="${HERDR_VOICE_MODEL:-ggml-large-v3-turbo-q5_0.bin}"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# ---- Herdr must be installed and running
HERDR=""
for c in herdr-app "$HOME/.local/bin/herdr-app" /Applications/Herdr.app/Contents/MacOS/herdr-app; do
  if have "$c" || [ -x "$c" ]; then HERDR="$c"; break; fi
done
[ -n "$HERDR" ] || die "herdr-app not found. Install the Herdr app and open it once."
[ -d "$APP_HOME" ] || die "$APP_HOME not found. Open the Herdr app once, then run this again."
"$HERDR" status >/dev/null 2>&1 || die "The Herdr app isn't running. Open it, then run this again."

# ---- programs: ffmpeg (the mic) and whisper.cpp (speech to text)
case "$(uname -s)" in
  Darwin)
    have brew || die "Homebrew is needed first: https://brew.sh"
    need=""
    have ffmpeg || need="$need ffmpeg"
    have whisper-server || need="$need whisper-cpp"
    if [ -n "$need" ]; then say "Installing$need with Homebrew"; brew install $need </dev/null; fi
    ;;
  Linux)
    for c in ffmpeg whisper-server; do
      have "$c" || die "please install $c first (whisper-server comes with whisper.cpp)"
    done
    ;;
  *) die "on Windows, use install.ps1" ;;
esac

# ---- the speech model (~550 MB, once)
mkdir -p "$BASE/models"
if [ ! -f "$BASE/models/$MODEL" ]; then
  say "Downloading the speech model $MODEL"
  curl -fL --progress-bar -o "$BASE/models/$MODEL.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL"
  mv "$BASE/models/$MODEL.part" "$BASE/models/$MODEL"
fi

# ---- where things are (yours to edit; never overwritten)
[ -f "$BASE/config.json" ] || printf '{\n  "ffmpeg": "%s",\n  "server": "%s",\n  "model": "%s"\n}\n' \
  "$(command -v ffmpeg)" "$(command -v whisper-server)" "$BASE/models/$MODEL" > "$BASE/config.json"

# ---- the mod: from this checkout, or downloaded
SRC=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/mod/voice/main.js" ]; then
  SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
else
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  say "Downloading $REPO"
  curl -fsSL "https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz" | tar xz -C "$TMP" --strip-components=1
  SRC="$TMP"
fi

say "Installing the mod into $APP_HOME/mods/voice"
KEYS="$APP_HOME/keys.json"
[ ! -f "$KEYS" ] || [ -f "$BASE/keys.json.before-voice" ] || cp "$KEYS" "$BASE/keys.json.before-voice"
mkdir -p "$APP_HOME/mods/voice"
cp "$SRC/mod/voice/mod.json" "$SRC/mod/voice/main.js" "$APP_HOME/mods/voice/"
rm -f "$APP_HOME/mods/voice/voice.mjs" # older versions

# ---- open it: it binds Space, and reopens by itself on every start
"$HERDR" do mod.open --name voice >/dev/null
ok=""
for _ in $(seq 1 40); do
  sleep 0.25
  if grep -q '"voice\.space"' "$KEYS" 2>/dev/null && "$HERDR" status 2>/dev/null | grep -q '"voice"'; then ok=1; break; fi
done
[ -n "$ok" ] || die "The mod didn't start. Try: $HERDR check $APP_HOME/mods/voice"

cat <<EOF

Done. In any Herdr terminal, hold Space and talk; let go to type it.
Tapping Space types a space as usual.
macOS asks Herdr for the microphone the first time: allow it, then hold Space again.
Settings: $BASE/config.json  (see README)
EOF
