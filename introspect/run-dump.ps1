# run-dump.ps1: asks the running Adobe Audition to map its scripting DOM (dom-dump.jsx)
# and saves the result as dom-dump.json next to this script.
[CmdletBinding()]
param(
  [string]$AuditionExe = "",
  [int]$TimeoutSeconds = 180
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $AuditionExe) {
  $proc = Get-Process -Name "Adobe Audition" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($proc) { $AuditionExe = $proc.Path } else { $AuditionExe = "D:\ADOBE\Adobe Audition 2027\Adobe Audition.exe" }
}
if (-not (Test-Path $AuditionExe)) { throw "Adobe Audition.exe not found at $AuditionExe" }

$work = Join-Path $env:TEMP ("aumcp-dump-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $work | Out-Null

# 3 s, 48 kHz, 16-bit stereo, 440 Hz at -12 dBFS.
$rate = 48000; $seconds = 3; $frames = $rate * $seconds
$wav = Join-Path $work "tone.wav"
$fs = [System.IO.File]::Create($wav); $bw = New-Object System.IO.BinaryWriter($fs)
$dataBytes = $frames * 4
$bw.Write([Text.Encoding]::ASCII.GetBytes("RIFF")); $bw.Write([int](36 + $dataBytes))
$bw.Write([Text.Encoding]::ASCII.GetBytes("WAVEfmt ")); $bw.Write([int]16); $bw.Write([int16]1); $bw.Write([int16]2)
$bw.Write([int]$rate); $bw.Write([int]($rate * 4)); $bw.Write([int16]4); $bw.Write([int16]16)
$bw.Write([Text.Encoding]::ASCII.GetBytes("data")); $bw.Write([int]$dataBytes)
$amp = 32767 * [Math]::Pow(10, -12 / 20)
for ($i = 0; $i -lt $frames; $i++) {
  $s = [int16]([Math]::Round($amp * [Math]::Sin(2 * [Math]::PI * 440 * $i / $rate)))
  $bw.Write($s); $bw.Write($s)
}
$bw.Close()

$esc = [System.Security.SecurityElement]::Escape($wav)
$sesx = Join-Path $work "probe.sesx"
@"
<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<!DOCTYPE sesx>
<sesx version="1.9">
<session appBuild="27.0" appVersion="27.0" audioChannelType="stereo" bitDepth="32" duration="$frames" sampleRate="$rate">
<name>probe</name>
<tracks>
<audioTrack automationLaneOpenState="false" id="10001" index="1" select="false" visible="true"><trackParameters trackHeight="134" trackHue="-1" trackMinimized="false"><name>Track 1</name></trackParameters><trackAudioParameters audioChannelType="stereo" automationMode="1" monitoring="false" recordArmed="false" solo="false" soloSafe="false"><trackOutput outputID="10000" type="trackID"/><trackInput inputID="-1"/></trackAudioParameters>
<audioClip clipAutoCrossfade="true" crossFadeHeadClipID="-1" crossFadeTailClipID="-1" endPoint="$frames" fileID="0" hue="-1" id="0" lockedInTime="false" looped="false" name="tone" offline="false" select="false" sourceInPoint="0" sourceOutPoint="$frames" startPoint="0" zOrder="0"/>
</audioTrack>
<masterTrack automationLaneOpenState="false" id="10000" index="2" select="false" visible="true"><trackParameters trackHeight="134" trackHue="-1" trackMinimized="false"><name>Mix</name></trackParameters><trackAudioParameters audioChannelType="stereo" automationMode="1" monitoring="false" recordArmed="false" solo="false" soloSafe="true"/></masterTrack>
</tracks>
<sessionState ctiPosition="0" smpteStart="0"/>
</session>
<files>
<file absolutePath="$esc" id="0" mediaHandler="AmioWav"/>
</files>
</sesx>
"@ | Set-Content -Path $sesx -Encoding UTF8

$out = Join-Path $work "dom-dump.json"
$js = { param($p) ($p -replace '\\', '/') }
$wrapper = Join-Path $work "run.jsx"
@"
`$.global.__AUMCP_DUMP = { out: "$(& $js $out)", open: ["$(& $js $wav)", "$(& $js $sesx)"] };
`$.evalFile(new File("$(& $js (Join-Path $here 'dom-dump.jsx'))"));
"@ | Set-Content -Path $wrapper -Encoding UTF8

Start-Process -FilePath $AuditionExe -ArgumentList @("/C", "es.processFile", "`"$wrapper`"") | Out-Null

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while (-not (Test-Path $out)) {
  if ((Get-Date) -gt $deadline) { throw "No answer from Audition after $TimeoutSeconds s. Check for an open dialog. Work folder: $work" }
  Start-Sleep -Milliseconds 500
}
Start-Sleep -Seconds 1
$dest = Join-Path $here "dom-dump.json"
Copy-Item $out $dest -Force
$json = Get-Content $dest -Raw -Encoding UTF8 | ConvertFrom-Json
"Audition {0} (build {1}); classes: {2}; instances: {3}; commands: {4}; errors: {5}" -f `
  $json.app.version, $json.app.buildNumber, @($json.classes.PSObject.Properties).Count, `
  @($json.instances.PSObject.Properties).Count, @($json.commands).Count, @($json.errors).Count
"Saved $dest"
