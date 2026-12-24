param([ValidateSet('start','stop','status')][string]$Action='status')
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$configPath=Join-Path $root 'tools/voice/config.local.json'
if(!(Test-Path -LiteralPath $configPath -PathType Leaf)){$configPath=Join-Path $root 'tools/voice/config.example.json'}
$config=Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
function Resolve-VoicePath([string]$p){if([string]::IsNullOrWhiteSpace($p)){throw 'Missing VoiceStudio configuration.'};if([IO.Path]::IsPathRooted($p)){return [IO.Path]::GetFullPath($p)};return [IO.Path]::GetFullPath((Join-Path $root $p))}
$studio=Resolve-VoicePath ([string]$config.sources.voiceStudioRoot)
$python=Resolve-VoicePath ([string]$config.sources.voiceStudioPython)
$model=Resolve-VoicePath ([string]$config.sources.voiceStudioModel)
$runtime=Join-Path $root 'runtime/voice/voicestudio'
$run=Join-Path $root 'runtime/voice/run'
$stateFile=Join-Path $run 'voicestudio-backend.json'
$port=3900
function Read-ManagedBackend {
  if(!(Test-Path -LiteralPath $stateFile -PathType Leaf)){return $null}
  try {
    $state=Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $p=Get-Process -Id ([int]$state.pid) -ErrorAction Stop
    if($p.StartTime.ToUniversalTime().Ticks -ne [long]$state.startTicks -or -not [string]::Equals([IO.Path]::GetFullPath($p.Path),[IO.Path]::GetFullPath([string]$state.python),[StringComparison]::OrdinalIgnoreCase)){return $null}
    return @{state=$state;process=$p}
  }catch{return $null}
}
function Port-IsListening { $l=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners();return @($l|Where-Object {$_.Port -eq $port}).Count -gt 0 }
function Test-PortOwner([int]$pidValue) {
  try { return @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop | Where-Object { $_.OwningProcess -eq $pidValue -and $_.LocalAddress -in @('127.0.0.1','::1') }).Count -gt 0 } catch {
    foreach($line in @(& netstat.exe -ano -p tcp 2>$null)) {
      if($line -match '^\s*TCP\s+(?:127\.0\.0\.1|\[::1\]):3900\s+\S+\s+\S+\s+(\d+)\s*$' -and [int]$Matches[1] -eq $pidValue){return $true}
    }
    return $false
  }
}
function Get-EngineRegistry([int]$timeoutSeconds) {
  # Windows PowerShell 5.1's Invoke-RestMethod misdecodes UTF-8 JSON when
  # the response omits charset. Decode the actual response bytes explicitly;
  # otherwise a Chinese model path never equals the configured path.
  $request=[Net.WebRequest]::Create("http://127.0.0.1:$port/engines/tts")
  $request.Proxy=$null
  $request.Timeout=$timeoutSeconds*1000
  $request.ReadWriteTimeout=$timeoutSeconds*1000
  $response=$request.GetResponse()
  try {
    $reader=New-Object IO.StreamReader($response.GetResponseStream(),(New-Object Text.UTF8Encoding($false,$true)))
    try {$json=$reader.ReadToEnd()} finally {$reader.Dispose()}
    return $json|ConvertFrom-Json
  } finally {$response.Dispose()}
}
function Wait-EngineRegistry([int]$pidValue) {
  # The first registry request can initialise native engine discovery. Wait
  # here, before reporting startup, without loading or warming the model.
  $deadline=[DateTime]::UtcNow.AddSeconds(120)
  while([DateTime]::UtcNow -lt $deadline) {
    if(!(Test-PortOwner $pidValue)){throw 'Managed VoiceStudio backend lost its listener while initialising the engine registry.'}
    $remaining=[Math]::Max(1,[Math]::Ceiling(($deadline-[DateTime]::UtcNow).TotalSeconds))
    try {
      $registry=Get-EngineRegistry ([int]$remaining)
      if($registry.active -ne 'omnivoice' -or !$registry.active_model -or
         -not [string]::Equals([IO.Path]::GetFullPath([string]$registry.active_model),$model,[StringComparison]::OrdinalIgnoreCase) -or
         @($registry.backends | Where-Object {$_.id -eq 'omnivoice'}).Count -ne 1) {
        throw 'VoiceStudio engine registry does not match the configured OmniVoice model.'
      }
      if(!(Test-PortOwner $pidValue)){throw 'Managed VoiceStudio backend listener changed during engine discovery.'}
      return
    } catch {
      if([DateTime]::UtcNow -ge $deadline){break}
      Start-Sleep -Milliseconds 500
    }
  }
  throw 'Managed VoiceStudio engine registry did not become ready within 120 seconds.'
}
if($Action -eq 'status'){
  $known=Read-ManagedBackend
  if(!$known){Write-Output '{"running":false,"managed":false}';exit 1}
  if(!(Test-PortOwner ([int]$known.state.pid))){Write-Output '{"running":true,"managed":true,"healthy":false}';exit 2}
  try{$health=Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3;[pscustomobject]@{running=$true;managed=$true;pid=$known.state.pid;health=$health}|ConvertTo-Json -Depth 8;exit 0}catch{Write-Output '{"running":true,"managed":true,"healthy":false}';exit 2}
}
if($Action -eq 'stop'){
  $known=Read-ManagedBackend
  if(!$known){Write-Output 'No identity-verified managed VoiceStudio backend to stop.';exit 1}
  # Only this recorded Python process may be stopped. Do not kill by port or name.
  Stop-Process -Id ([int]$known.state.pid) -ErrorAction Stop
  if (!$known.process.WaitForExit(10000)) { throw 'Managed VoiceStudio backend is still exiting.' }
  Write-Output 'Identity-verified managed VoiceStudio backend stopped.';exit 0
}
$known=Read-ManagedBackend
if($known){if(Test-PortOwner ([int]$known.state.pid)){Wait-EngineRegistry ([int]$known.state.pid);Write-Output 'Managed VoiceStudio backend and engine registry are ready.';exit 0};throw 'Managed VoiceStudio backend is starting or unhealthy; inspect its logs.'}
if(Port-IsListening){throw 'VoiceStudio port 3900 belongs to an unverified process; it will not be stopped or reused.'}
if(!(Test-Path -LiteralPath $python -PathType Leaf) -or !(Test-Path -LiteralPath (Join-Path $studio 'backend/main.py') -PathType Leaf)){throw 'VoiceStudio backend Python or installed source is missing.'}
foreach($file in @('config.json','model.safetensors','tokenizer.json','audio_tokenizer/config.json','audio_tokenizer/model.safetensors')){if(!(Test-Path -LiteralPath (Join-Path $model $file) -PathType Leaf)){throw "VoiceStudio OmniVoice checkpoint incomplete: $file"}}
$site=Resolve-VoicePath ([string]$config.sources.analysisRuntimeSite)
$backendDeps=Join-Path $runtime 'backend-deps'
if(!(Test-Path -LiteralPath $site -PathType Container) -or !(Test-Path -LiteralPath $backendDeps -PathType Container)){throw 'VoiceStudio backend dependencies are not prepared.'}
$env:PYTHONPATH=$backendDeps+[IO.Path]::PathSeparator+$site
& $python -c "import torch; assert torch.cuda.is_available(), 'CUDA unavailable'"
if($LASTEXITCODE -ne 0){throw 'VoiceStudio backend CUDA unavailable.'}
foreach($dir in @($runtime,$run,(Join-Path $runtime 'data'),(Join-Path $runtime 'cache'),(Join-Path $runtime 'engines'),(Join-Path $runtime 'tmp'))){[IO.Directory]::CreateDirectory($dir)|Out-Null}
$env:OMNIVOICE_DATA_DIR=Join-Path $runtime 'data'
$env:OMNIVOICE_CACHE_DIR=Join-Path $runtime 'cache'
$env:OMNIVOICE_ENGINES_DIR=Join-Path $runtime 'engines'
$env:OMNIVOICE_MODEL=$model
$env:OMNIVOICE_DEVICE='cuda'
$env:OMNIVOICE_FORCE_CUDA='1'
$env:OMNIVOICE_TTS_BACKEND='omnivoice'
$env:OMNIVOICE_PRELOAD_CAPTURE_ASR='0';$env:OMNIVOICE_PRELOAD_WATERMARK='0';$env:OMNIVOICE_PRELOAD_TTS_ASR='0'
$env:OMNIVOICE_PORT="$port"
$env:OMNIVOICE_BIND_HOST='127.0.0.1'
$env:HF_HOME=Join-Path $runtime 'cache'
$env:HF_HUB_OFFLINE='1';$env:TRANSFORMERS_OFFLINE='1';$env:PYTHONUTF8='1';$env:PYTHONDONTWRITEBYTECODE='1'
$env:TEMP=Join-Path $runtime 'tmp';$env:TMP=$env:TEMP
$script=Join-Path $root 'apps/voice-worker/start_voicestudio_backend.py'
$args=@('-B',('"'+$script+'"'),'--studio-root',('"'+$studio+'"'))
$p=Start-Process -FilePath $python -ArgumentList $args -WorkingDirectory $studio -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtime 'backend.stdout.log') -RedirectStandardError (Join-Path $runtime 'backend.stderr.log')
$state=@{pid=$p.Id;startTicks=$p.StartTime.ToUniversalTime().Ticks;python=$python;nonce=[guid]::NewGuid().ToString('N');port=$port;model=$model}
[IO.File]::WriteAllText($stateFile,($state|ConvertTo-Json),(New-Object Text.UTF8Encoding($false)))
for($i=0;$i -lt 240;$i++){
  Start-Sleep -Milliseconds 500
  if($p.HasExited){throw 'VoiceStudio backend exited during startup; inspect workspace backend logs.'}
  $healthy=$false
  if(Test-PortOwner $p.Id){try{Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2|Out-Null;$healthy=$true}catch{}}
  if($healthy){Wait-EngineRegistry $p.Id;Write-Output 'Managed VoiceStudio backend and engine registry are ready; startup preload is disabled.';exit 0}
}
throw 'VoiceStudio backend did not become healthy; its identity record and logs are preserved.'
