# herdr-voice installer for Windows.
#   irm https://raw.githubusercontent.com/x-zh/herdr-voice/main/install.ps1 | iex
# Run it again to update. Open the Herdr app first.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo    = if ($env:HERDR_VOICE_REPO) { $env:HERDR_VOICE_REPO } else { 'x-zh/herdr-voice' }
$Branch  = if ($env:HERDR_VOICE_BRANCH) { $env:HERDR_VOICE_BRANCH } else { 'main' }
$AppHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config\herdr-app' }
$Base    = Join-Path $HOME '.herdr-voice'
$Model   = if ($env:HERDR_VOICE_MODEL) { $env:HERDR_VOICE_MODEL } else { 'ggml-large-v3-turbo-q5_0.bin' }
$Whisper = 'b5907' # whisper.cpp release with Windows builds

function Say($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Fail($m) { Write-Host "error: $m" -ForegroundColor Red; throw $m }
function Have($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
# herdr-app.exe is a GUI program: PowerShell waits for it, and sets $LASTEXITCODE, only when its output is piped.
function Invoke-Herdr { $ErrorActionPreference = 'Continue'; & $Herdr @args 2>&1 | Out-String }

# ---- Herdr must be installed and running (the Space key is only safe once the mic window is open)
$Herdr = (Get-Command herdr-app -ErrorAction SilentlyContinue).Source
if (-not $Herdr) { $Herdr = Join-Path $env:LOCALAPPDATA 'Programs\herdr-app\herdr-app.exe' }
if (-not (Test-Path $Herdr)) { Fail 'herdr-app not found. Install the Herdr app and open it once.' }
if (-not (Test-Path $AppHome)) { Fail "$AppHome not found. Open the Herdr app once, then run this again." }
$null = Invoke-Herdr status
if ($LASTEXITCODE -ne 0) { Fail "The Herdr app isn't running. Open it, then run this again." }

# ---- programs: ffmpeg (mic), node (helper)
if (-not (Have node)) { Say 'Installing Node.js'; winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements }
$ffmpegKnown = (Have ffmpeg) -or (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') -Filter 'Gyan.FFmpeg*' -ErrorAction SilentlyContinue)
if (-not $ffmpegKnown) { Say 'Installing ffmpeg'; winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements }
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (Have node)) { Fail 'node is still not on PATH: open a new terminal and run this again.' }

# ---- whisper.cpp (speech to text): the NVIDIA build when there's an NVIDIA GPU
$bin = Join-Path $Base 'bin'
if (-not (Test-Path (Join-Path $bin 'whisper-server.exe'))) {
  $asset = if (Have nvidia-smi) { 'whisper-bin-win-cuda-12.4.0-x64.zip' } else { 'whisper-bin-x64.zip' }
  Say "Downloading whisper.cpp ($asset)"
  $tmp = Join-Path $env:TEMP "herdr-voice-$([guid]::NewGuid())"
  New-Item -ItemType Directory -Force $tmp | Out-Null
  Invoke-WebRequest "https://github.com/ggml-org/whisper.cpp/releases/download/$Whisper/$asset" -OutFile "$tmp\w.zip"
  Expand-Archive "$tmp\w.zip" "$tmp\x"
  $server = Get-ChildItem "$tmp\x" -Recurse -Filter whisper-server.exe | Select-Object -First 1
  if (-not $server) { Fail "whisper-server.exe not in $asset" }
  New-Item -ItemType Directory -Force $bin | Out-Null
  Copy-Item (Join-Path $server.DirectoryName '*') $bin -Recurse -Force
  Remove-Item $tmp -Recurse -Force
}

# ---- the mod's files: from this checkout, or downloaded
$src = $null
if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'mod\voice\main.js'))) { $src = $PSScriptRoot }
else {
  Say "Downloading $Repo"
  $tmp = Join-Path $env:TEMP "herdr-voice-$([guid]::NewGuid())"
  New-Item -ItemType Directory -Force $tmp | Out-Null
  Invoke-WebRequest "https://github.com/$Repo/archive/refs/heads/$Branch.zip" -OutFile "$tmp\r.zip"
  Expand-Archive "$tmp\r.zip" "$tmp\x"
  $src = (Get-ChildItem "$tmp\x" -Directory | Select-Object -First 1).FullName
}
Say "Installing the mod into $AppHome\mods\voice"
$mod = Join-Path $AppHome 'mods\voice'
New-Item -ItemType Directory -Force $mod | Out-Null
foreach ($f in 'main.js', 'mod.json', 'voice.mjs') { Copy-Item (Join-Path $src "mod\voice\$f") $mod -Force }

# ---- the speech model (~550 MB, once)
$models = Join-Path $Base 'models'
New-Item -ItemType Directory -Force $models | Out-Null
$modelPath = Join-Path $models $Model
if (-not (Test-Path $modelPath)) {
  Say "Downloading the speech model $Model"
  Invoke-WebRequest "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$Model" -OutFile "$modelPath.part"
  Move-Item "$modelPath.part" $modelPath -Force
}

# ---- open the mic window (it reopens by itself on every start)
Say 'Opening the mic window'
$null = Invoke-Herdr do mod.open --name voice
$open = $false
for ($i = 0; $i -lt 25 -and -not $open; $i++) {
  $open = (Invoke-Herdr status) -match '"voice"'
  if (-not $open) { Start-Sleep -Milliseconds 200 }
}
if (-not $open) { Fail "The mic window didn't open; Space was left alone. Try: herdr-app check $mod" }

# ---- hold Space to talk: "space": "voice.space" in keys.json's terminal section
Say 'Binding Space and Enter in terminals'
$env:KEYS = Join-Path $AppHome 'keys.json'
$env:BACKUP = Join-Path $Base 'keys.json.before-voice'
$merge = Join-Path $env:TEMP "herdr-voice-keys.js"
Set-Content -Path $merge -Encoding ASCII -Value @'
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
'@
node $merge
Remove-Item $merge
Start-Sleep -Seconds 1
if (Test-Path (Join-Path $AppHome 'keys.error')) { Get-Content (Join-Path $AppHome 'keys.error'); Fail 'Herdr rejected keys.json (see above)' }

node (Join-Path $mod 'voice.mjs') doctor
Write-Host ''
Write-Host 'Done. In any Herdr terminal, hold Space and talk; release to finish.'
Write-Host 'Tapping Space types a space as usual.'
Write-Host "Settings: $Base\config.json  (see README)"
