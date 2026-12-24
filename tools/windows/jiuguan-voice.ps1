param([ValidateSet('start','stop','status')][string]$Action = 'status')
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
function Get-VoiceDataRoot {
  if ($env:JG_VOICE_DATA_DIR) { return [IO.Path]::GetFullPath($env:JG_VOICE_DATA_DIR) }
  if ($env:JG_USER_DATA_DIR) {
    $provided = [IO.Path]::GetFullPath($env:JG_USER_DATA_DIR)
    if (-not $env:LOCALAPPDATA) { return $provided }
    $private = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Jiuguan/public-data'))
    if (-not [string]::Equals($provided,$private,[StringComparison]::OrdinalIgnoreCase)) { return $provided }
  }
  return [IO.Path]::GetFullPath((Join-Path $root 'runtime/voice/library-data'))
}
$runtime = Join-Path $root 'runtime/voice/run'
$stateFile = Join-Path $runtime 'worker.json'
$backendStateFile = Join-Path $runtime 'voicestudio-backend.json'
$tokenFile = Join-Path $runtime 'token'
$configFile = Join-Path $root 'tools/voice/config.local.json'
if (-not (Test-Path -LiteralPath $configFile)) { $configFile = Join-Path $root 'tools/voice/config.example.json' }
$config = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
$port = [int]$config.proposed.workerPort
if ($port -ne 17930 -or $config.proposed.workerHost -ne '127.0.0.1') { throw 'Voice worker currently requires 127.0.0.1:17930; custom ports are not yet supported.' }
$url = "http://127.0.0.1:$port"
function Read-Identity {
  if (!(Test-Path -LiteralPath $stateFile) -or !(Test-Path -LiteralPath $tokenFile)) { return $null }
  try {
    $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $secret = [IO.File]::ReadAllText($tokenFile).Trim([char]0xFEFF).Trim()
    $headers = @{ Authorization = "Bearer $secret" }
    $identity = Invoke-RestMethod -Uri "$url/identity" -Headers $headers -TimeoutSec 3
    $process = Get-Process -Id ([int]$state.pid) -ErrorAction Stop
    if ($identity.service -ne 'jiuguan-voice-worker' -or $identity.version -ne 1 -or $identity.nonce -ne $state.nonce -or $identity.pid -ne $state.pid -or $process.StartTime.ToUniversalTime().Ticks -ne [long]$state.startTicks) { return $null }
    return @{ state=$state; headers=$headers; identity=$identity }
  } catch { return $null }
}
if ($Action -eq 'status') {
  $known = Read-Identity
  if (!$known) { Write-Output '{"running":false}'; exit 1 }
  $ready = Invoke-RestMethod -Uri "$url/ready" -Headers $known.headers -TimeoutSec 6
  [pscustomobject]@{running=$true;identity=$known.identity;readiness=$ready} | ConvertTo-Json -Depth 5
  exit 0
}
if ($Action -eq 'stop') {
  $known = Read-Identity
  if (!$known) { Write-Output 'No verified worker to stop.'; exit 1 }
  $ready = Invoke-RestMethod -Uri "$url/ready" -Headers $known.headers -TimeoutSec 6
  if ($ready.error -eq 'voice-voicestudio-synthesis-uncertain') {
    # A disconnected inference may still occupy the backend. Only recover a
    # matched pair owned by this workspace; never kill by port or process name.
    $backendStatusJson = & (Join-Path $PSScriptRoot 'jiuguan-voicestudio-backend.ps1') -Action status
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $backendStateFile -PathType Leaf)) { throw 'Cannot verify the managed backend; uncertain synthesis requires manual investigation.' }
    $backendState = Get-Content -LiteralPath $backendStateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($known.state.provider -ne 'voicestudio' -or !$known.state.backendNonce -or $known.state.backendNonce -ne $backendState.nonce) { throw 'Worker and managed backend identities do not match; refusing recovery.' }
    & (Join-Path $PSScriptRoot 'jiuguan-voicestudio-backend.ps1') -Action stop
    if ($LASTEXITCODE -ne 0) { throw 'Managed backend could not be stopped; worker remains running.' }
    $again = Read-Identity
    if (!$again -or $again.state.pid -ne $known.state.pid -or $again.state.nonce -ne $known.state.nonce) { throw 'Worker identity changed during recovery; no worker was stopped.' }
    $workerProcess = Get-Process -Id ([int]$known.state.pid) -ErrorAction Stop
    Stop-Process -Id ([int]$known.state.pid) -ErrorAction Stop
    if (!$workerProcess.WaitForExit(10000)) { throw 'Voice worker is still exiting after backend recovery.' }
    Write-Output 'Recovered uncertain synthesis by stopping the verified managed backend and worker.'; exit 0
  }
  try { Invoke-RestMethod -Method Post -Uri "$url/shutdown" -Headers $known.headers -TimeoutSec 5 | Out-Null }
  catch { Write-Error 'Worker is busy or shutdown failed; no process was killed.'; exit 1 }
  $process = Get-Process -Id ([int]$known.state.pid) -ErrorAction SilentlyContinue
  if ($process -and !$process.WaitForExit(10000)) { throw 'Voice worker is still exiting; managed backend remains running.' }
  & (Join-Path $PSScriptRoot 'jiuguan-voicestudio-backend.ps1') -Action stop
  if ($LASTEXITCODE -ne 0) { Write-Output 'Voice worker stopped; no verified managed VoiceStudio backend was stopped.' }
  exit 0
}
$running = Read-Identity
if ($running) {
  $recoveryReady = Invoke-RestMethod -Uri "$url/ready" -Headers $running.headers -TimeoutSec 6
  if ($recoveryReady.error -eq 'voice-voicestudio-synthesis-uncertain') {
    & $PSCommandPath -Action stop
    if ($LASTEXITCODE -ne 0) { throw 'Could not recover the uncertain VoiceStudio synthesis.' }
    $running = $null
  }
}
if ($running) {
  $expectedDataRoot = Get-VoiceDataRoot
  if (-not [string]::Equals([IO.Path]::GetFullPath($running.identity.userDataRoot), [IO.Path]::GetFullPath($expectedDataRoot), [StringComparison]::OrdinalIgnoreCase)) { throw 'Running worker belongs to a different user-data root.' }
  $runningReady = Invoke-RestMethod -Uri "$url/ready" -Headers $running.headers -TimeoutSec 5
  $physicalField = $runningReady.PSObject.Properties['physicalLoading']
  $backendStatusJson = & (Join-Path $PSScriptRoot 'jiuguan-voicestudio-backend.ps1') -Action status
  $backendStatusCode = $LASTEXITCODE
  $backendState = if (Test-Path -LiteralPath $backendStateFile -PathType Leaf) { try { Get-Content -LiteralPath $backendStateFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $null } } else { $null }
  $boundBackend = $running.state.provider -eq 'voicestudio' -and $running.state.backendNonce -and $backendState -and $running.state.backendNonce -eq $backendState.nonce
  if ($running.identity.lifecycleVersion -ge 2 -and $running.identity.synthesisVersion -ge 4 -and $running.identity.provider -eq 'voicestudio' -and $running.identity.modelFingerprintVersion -ge 1 -and $physicalField -and $physicalField.Value -is [bool] -and $boundBackend -and $backendStatusCode -eq 0) {
    Write-Output 'VoiceStudio worker and its bound managed backend are running; inference requires explicit enable.'; exit 0
  }
  # Upgrade only our identity-verified idle worker; a busy legacy worker refuses shutdown.
  if ($runningReady.busy -or $runningReady.loading -or ($physicalField -and $physicalField.Value)) { throw 'Previous voice worker is busy or loading; retry the upgrade when it is idle.' }
  Invoke-RestMethod -Method Post -Uri "$url/shutdown" -Headers $running.headers -TimeoutSec 6 | Out-Null
  $oldProcess = Get-Process -Id ([int]$running.state.pid) -ErrorAction SilentlyContinue
  if ($oldProcess -and !$oldProcess.WaitForExit(10000)) { throw 'Previous voice worker is still exiting; retry shortly.' }
}
try { $tcp = New-Object Net.Sockets.TcpClient; $tcp.Connect('127.0.0.1',$port); $tcp.Close(); throw 'Voice port already occupied by an unverified process.' } catch [Net.Sockets.SocketException] { }
function Resolve-VoicePath([string]$value) { if ([string]::IsNullOrWhiteSpace($value)) { throw 'Missing VoiceStudio configuration.' }; if ([IO.Path]::IsPathRooted($value)) { return [IO.Path]::GetFullPath($value) }; return [IO.Path]::GetFullPath((Join-Path $root $value)) }
$python = Resolve-VoicePath ([string]$config.sources.voiceStudioPython)
$model = Resolve-VoicePath ([string]$config.sources.voiceStudioModel)
if (!(Test-Path -LiteralPath $python -PathType Leaf) -or !(Test-Path -LiteralPath $model -PathType Container)) { throw 'VoiceStudio Python or OmniVoice checkpoint missing; prepare the isolated backend first.' }
$dataRoot = Get-VoiceDataRoot
if (!(Test-Path -LiteralPath $dataRoot -PathType Container)) { throw 'Jiuguan user-data root missing; start Jiuguan first or set JG_USER_DATA_DIR.' }
[IO.Directory]::CreateDirectory($runtime) | Out-Null
# A fresh bridge cannot prove whether a previous bridge left an inference running.
# Restart only a healthy, identity-verified backend owned by this workspace. A
# starting/unhealthy managed backend or an unverified listener must not be reused.
$backendStatusJson = & (Join-Path $PSScriptRoot 'jiuguan-voicestudio-backend.ps1') -Action status
$backendStatusCode = $LASTEXITCODE
if ($backendStatusCode -eq 0) {
  & (Join-Path $PSScriptRoot 'jiuguan-voicestudio-backend.ps1') -Action stop
  if ($LASTEXITCODE -ne 0) { throw 'Could not stop the identity-verified managed backend; refusing to bind a fresh worker.' }
} elseif ($backendStatusCode -ne 1) { throw 'Managed VoiceStudio backend is starting or unhealthy; retry after it stops.' }
$rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $bytes = New-Object byte[] 32; $rng.GetBytes($bytes); $rng.Dispose()
$secret = [Convert]::ToBase64String($bytes)
$nonce = [Guid]::NewGuid().ToString('N')
# Restrict the temporary file before writing the secret, then replace atomically.
$temp = Join-Path $runtime ('token.' + [Guid]::NewGuid().ToString('N'))
$security = New-Object Security.AccessControl.FileSecurity
$security.SetAccessRuleProtection($true, $false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')))
$file = [IO.File]::Open($temp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
$file.Dispose()
# Do not depend on PowerShell module auto-discovery here: a server started
# from another PowerShell edition can inherit an incompatible PSModulePath.
# Both APIs apply the same protected ACL before any secret is written.
if ($PSVersionTable.PSVersion.Major -ge 6) {
  [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]::new($temp), $security)
} else {
  [IO.File]::SetAccessControl($temp, $security)
}
$file = [IO.File]::Open($temp, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::None)
try { $buffer = [Text.Encoding]::UTF8.GetBytes($secret); $file.Write($buffer, 0, $buffer.Length) } finally { $file.Dispose() }
if (Test-Path -LiteralPath $tokenFile) {
  $backup = $temp + '.backup'
  [IO.File]::Replace($temp, $tokenFile, $backup)
  [IO.File]::Delete($backup)
} else { [IO.File]::Move($temp, $tokenFile) }
& (Join-Path $PSScriptRoot 'jiuguan-voicestudio-backend.ps1') -Action start
if ($LASTEXITCODE -ne 0) { throw 'VoiceStudio backend could not be started.' }
$backendState = Get-Content -LiteralPath $backendStateFile -Raw -Encoding UTF8 | ConvertFrom-Json
if (!$backendState.nonce) { throw 'Managed VoiceStudio backend identity is incomplete.' }
$script = Join-Path $root 'apps/voice-worker/voicestudio_worker.py'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$tempRoot = Join-Path $root 'runtime/voice/tmp'
[IO.Directory]::CreateDirectory($tempRoot) | Out-Null
$env:TEMP = $tempRoot
$env:TMP = $tempRoot
$args = @('-B', ('"' + $script + '"'), '--port', $port, '--token-file', ('"' + $tokenFile + '"'), '--nonce', $nonce, '--user-data-dir', ('"' + $dataRoot + '"'), '--backend-url', 'http://127.0.0.1:3900', '--model-path', ('"' + $model + '"'), '--voice-studio-version', '0.5.8')
# The server waits for this launcher via execFile. A long-lived child must not
# inherit its output pipes, or that callback cannot observe launcher completion.
$process = Start-Process -FilePath $python -ArgumentList $args -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtime 'worker.stdout.log') -RedirectStandardError (Join-Path $runtime 'worker.stderr.log')
$state = @{pid=$process.Id; startTicks=$process.StartTime.ToUniversalTime().Ticks; nonce=$nonce; port=$port; provider='voicestudio'; backendNonce=$backendState.nonce}
[IO.File]::WriteAllText($stateFile, ($state | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
for ($i=0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 250; if (Read-Identity) { Write-Output 'VoiceStudio bridge started; explicit enable warms the model and verifies CUDA readiness.'; exit 0 }; if ($process.HasExited) { break } }
throw 'Worker did not identify itself; inspect configuration and port. No unrelated process was stopped.'
