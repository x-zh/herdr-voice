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

# ---- Herdr must be installed and running (the Space key is only safe once the mic window is open)
HERDR=""
for c in herdr-app "$HOME/.local/bin/herdr-app" /Applications/Herdr.app/Contents/MacOS/herdr-app; do
  if have "$c" || [ -x "$c" ]; then HERDR="$c"; break; fi
done
[ -n "$HERDR" ] || die "herdr-app not found. Install the Herdr app and open it once."
[ -d "$APP_HOME" ] || die "$APP_HOME not found. Open the Herdr app once, then run this again."
"$HERDR" status >/dev/null 2>&1 || die "The Herdr app isn't running. Open it, then run this again."

# ---- programs: ffmpeg (mic), whisper.cpp (speech to text), node (helper)
case "$(uname -s)" in
  Darwin)
    have brew || die "Homebrew is needed first: https://brew.sh"
    need=""
    have ffmpeg || need="$need ffmpeg"
    have whisper-server || need="$need whisper-cpp"
    have node || need="$need node"
    if [ -n "$need" ]; then say "Installing$need with Homebrew"; brew install $need; fi
    ;;
  Linux)
    for c in ffmpeg node whisper-server; do
      have "$c" || die "please install $c first (whisper-server comes with whisper.cpp)"
    done
    ;;
  *) die "on Windows, use install.ps1" ;;
esac

# ---- the mod's files: from this checkout, or downloaded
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
mkdir -p "$APP_HOME/mods/voice"
cp "$SRC/mod/voice/main.js" "$SRC/mod/voice/mod.json" "$SRC/mod/voice/voice.mjs" "$APP_HOME/mods/voice/"

# ---- the speech model (~550 MB, once)
mkdir -p "$BASE/models"
if [ ! -f "$BASE/models/$MODEL" ]; then
  say "Downloading the speech model $MODEL"
  curl -fL --progress-bar -o "$BASE/models/$MODEL.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL"
  mv "$BASE/models/$MODEL.part" "$BASE/models/$MODEL"
fi

# ---- open the mic window (it reopens by itself on every start)
say "Opening the mic window"
"$HERDR" do mod.open --name voice >/dev/null
for _ in $(seq 1 25); do
  "$HERDR" status 2>/dev/null | grep -q '"voice"' && break
  sleep 0.2
done
"$HERDR" status 2>/dev/null | grep -q '"voice"' || die "The mic window didn't open; Space was left alone. Try: $HERDR check $APP_HOME/mods/voice"

# ---- hold Space to talk: "space": "voice.space" in keys.json's terminal section
say "Binding Space and Enter in terminals"
KEYS="$APP_HOME/keys.json" BACKUP="$BASE/keys.json.before-voice" node -e '
const fs = require("fs");
const f = process.env.KEYS;
let k = {};
if (fs.existsSync(f)) {
  k = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
  if (!fs.existsSync(process.env.BACKUP)) fs.copyFileSync(f, process.env.BACKUP);
}
k.terminal = k.terminal || {};
let changed = false;
for (const [key, action] of [["space", "voice.space"], ["enter", "voice.enter"]]) {
  const cur = k.terminal[key];
  if (cur === action) continue;
  if (cur) { console.error(`    ${key} is already bound to "${cur}"; left as is. Bind it to "${action}" yourself.`); continue; }
  k.terminal[key] = action;
  changed = true;
}
if (!changed) { console.log("    already bound"); process.exit(0); }
fs.writeFileSync(f, JSON.stringify(k, null, 2) + "\n");
'
sleep 1
[ -f "$APP_HOME/keys.error" ] && { cat "$APP_HOME/keys.error"; die "Herdr rejected keys.json (see above)"; }

node "$APP_HOME/mods/voice/voice.mjs" doctor || true
cat <<EOF

Done. In any Herdr terminal, hold Space and talk; release to finish.
Tap Space types a space as usual.
macOS asks Herdr for the microphone the first time: allow it, then hold Space again.
Settings: $BASE/config.json  (see README)
EOF
