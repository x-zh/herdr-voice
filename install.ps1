# herdr-voice installer for Windows.
#   irm https://raw.githubusercontent.com/x-zh/herdr-voice/main/install.ps1 | iex
# Run it again to update. Open the Herdr app first.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$From   = 'https://raw.githubusercontent.com/x-zh/herdr-voice/main/mod/voice'
$Base   = "$HOME\.herdr-voice"
$Server = "$Base\bin\whisper-server.exe"
$Model  = "$Base\models\ggml-large-v3-turbo-q5_0.bin"
$Mod    = "$(if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { "$HOME\.config\herdr-app" })\mods\voice"

# Programs installed since this window opened are only on the stored PATH.
$OldPath = "$env:Path;$env:LOCALAPPDATA\Programs\herdr-app"
function Update-Path { $env:Path = (@($OldPath) + ('User', 'Machine' | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) })) -join ';' }
Update-Path

function Say($text) { Write-Host "==> $text" -ForegroundColor Cyan }
function Have($command) { [bool](Get-Command $command -ErrorAction SilentlyContinue) }
function Download($url, $to) {
  curl.exe -fL --progress-bar -o "$to.part" $url
  if ($LASTEXITCODE) { throw "Couldn't download $url" }
  Move-Item "$to.part" $to -Force
}
# herdr-app.exe is a GUI program: PowerShell waits for it only when its output is piped.
function Herdr { $ErrorActionPreference = 'Continue'; herdr-app.exe @args 2>&1 | Out-String }

if (-not (Have herdr-app.exe) -or (Herdr status) -notmatch '"layout"') { throw "The Herdr app isn't running. Install it (https://herdr.dev), open it, then run this again." }

# ffmpeg records the mic.
if (-not (Have ffmpeg)) {
  Say 'Installing ffmpeg'
  winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
  Update-Path
}

New-Item -ItemType Directory -Force "$Base\bin", "$Base\models", $Mod | Out-Null

# whisper.cpp turns speech into text. The CUDA build is for NVIDIA GPUs.
if (-not (Test-Path $Server)) {
  $build = if (Have nvidia-smi) { 'whisper-bin-win-cuda-12.4.0-x64' } else { 'whisper-bin-x64' }
  $tmp = "$env:TEMP\herdr-voice-$(New-Guid)"
  Say "Downloading whisper.cpp ($build)"
  Download "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/$build.zip" "$tmp.zip"
  Expand-Archive "$tmp.zip" $tmp
  Get-ChildItem $tmp -Recurse -Filter whisper-server.exe | ForEach-Object { Copy-Item "$($_.DirectoryName)\*" "$Base\bin" -Recurse -Force }
  Remove-Item $tmp, "$tmp.zip" -Recurse -Force
}

if (-not (Test-Path $Model)) {
  Say 'Downloading the speech model (550 MB)'
  Download "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$(Split-Path $Model -Leaf)" $Model
}

# Where things are. Yours to edit: never overwritten.
if (-not (Test-Path "$Base\config.json")) {
  $json = [ordered]@{ ffmpeg = (Get-Command ffmpeg).Source; server = $Server; model = $Model } | ConvertTo-Json
  [IO.File]::WriteAllText("$Base\config.json", $json) # UTF-8 without a byte-order mark
}

# The mod: from this checkout, or downloaded.
Say "Installing the mod into $Mod"
foreach ($f in 'mod.json', 'main.js') {
  if ($PSScriptRoot) { Copy-Item "$PSScriptRoot\mod\voice\$f" $Mod -Force } else { Download "$From/$f" "$Mod\$f" }
}

# Open it. It sends Space in terminals to itself, and Herdr reopens it on every start.
for ($i = 1; ; $i++) { # Herdr takes a moment to notice a new mod
  $null = Herdr do mod.open --name voice
  Start-Sleep 1
  if ((Herdr status) -match '"voice"') { break }
  if ($i -eq 8) { throw "The mod didn't start. This says why: herdr-app check $Mod" }
}

Write-Host @"

Done. In any Herdr terminal, hold Space and talk; let go to type it.
Tapping Space types a space as usual.
Settings: $Base\config.json (see README)
"@
