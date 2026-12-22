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

# ---- Herdr must be installed and running 
$Herdr = (Get-Command herdr-app -ErrorAction SilentlyContinue).Source
if (-not $Herdr) { $Herdr = Join-Path $env:LOCALAPPDATA 'Programs\herdr-app\herdr-app.exe' }
if (-not (Test-Path $Herdr)) { Fail 'herdr-app not found. Install the Herdr app and open it once.' }
if (-not (Test-Path $AppHome)) { Fail "$AppHome not found. Open the Herdr app once, then run this again." }
$null = Invoke-Herdr status
if ($LASTEXITCODE -ne 0) { Fail "The Herdr app isn't running. Open it, then run this again." }

# ---- ffmpeg (the mic)
function Find-Ffmpeg {
  $f = (Get-Command ffmpeg -ErrorAction SilentlyContinue).Source
  if (-not $f) { $f = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe') -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName }
  $f
}
if (-not (Find-Ffmpeg)) { Say 'Installing ffmpeg'; winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements }
$ffmpeg = Find-Ffmpeg
if (-not $ffmpeg) { Fail 'ffmpeg not found after installing it: open a new terminal and run this again.' }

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

# ---- the speech model (~550 MB, once)
$models = Join-Path $Base 'models'
New-Item -ItemType Directory -Force $models | Out-Null
$modelPath = Join-Path $models $Model
if (-not (Test-Path $modelPath)) {
  Say "Downloading the speech model $Model"
  Invoke-WebRequest "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$Model" -OutFile "$modelPath.part"
  Move-Item "$modelPath.part" $modelPath -Force
}

# ---- where things are (yours to edit; never overwritten)
$config = Join-Path $Base 'config.json'
if (-not (Test-Path $config)) {
  $json = [ordered]@{ ffmpeg = $ffmpeg; server = (Join-Path $bin 'whisper-server.exe'); model = $modelPath } | ConvertTo-Json
  [IO.File]::WriteAllText($config, $json + "`n") # UTF-8 without a byte-order mark
}

# ---- the mod: from this checkout, or downloaded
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
$keys = Join-Path $AppHome 'keys.json'
$backup = Join-Path $Base 'keys.json.before-voice'
if ((Test-Path $keys) -and -not (Test-Path $backup)) { Copy-Item $keys $backup }
New-Item -ItemType Directory -Force $mod | Out-Null
foreach ($f in 'mod.json', 'main.js') { Copy-Item (Join-Path $src "mod\voice\$f") $mod -Force }
Remove-Item (Join-Path $mod 'voice.mjs') -ErrorAction SilentlyContinue # older versions

# ---- open it: it binds Space, and reopens by itself on every start
$null = Invoke-Herdr do mod.open --name voice
$ok = $false
for ($i = 0; $i -lt 40 -and -not $ok; $i++) { Start-Sleep -Milliseconds 250; $ok = (Test-Path $keys) -and ((Get-Content $keys -Raw) -match '"voice\.space"') -and ((Invoke-Herdr status) -match '"voice"') }
if (-not $ok) { Fail "The mod didn't start. Try: herdr-app check $mod" }

Write-Host ''
Write-Host 'Done. In any Herdr terminal, hold Space and talk; let go to type it.'
Write-Host 'Tapping Space types a space as usual.'
Write-Host "Settings: $Base\config.json  (see README)"
