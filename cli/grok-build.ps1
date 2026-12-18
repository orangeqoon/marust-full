# grok-build.ps1
# Headless Grok Build runner for marust / Grok Bot.
# - Default permission mode: dontAsk (never bypassPermissions)
# - If auth is missing/expired/rejected, opens browser login via `grok login`
#   on the interactive desktop, waits, then retries the prompt once.

# Avoid [CmdletBinding]/param so flags like -p are not stolen by PowerShell
# common parameters (e.g. -ProgressAction). All CLI args stay in $args.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$GrokArgs = @($args)

function Write-GrokBuildInfo {
  param([string]$Message)
  [Console]::Error.WriteLine("[grok-build] $Message")
}

function Get-GrokExe {
  $cmd = Get-Command grok -ErrorAction SilentlyContinue
  if ($null -ne $cmd -and $cmd.Source) {
    return $cmd.Source
  }
  $fallback = Join-Path $env:USERPROFILE '.grok\bin\grok.exe'
  if (Test-Path -LiteralPath $fallback) {
    return $fallback
  }
  throw 'grok.exe not found on PATH or in %USERPROFILE%\.grok\bin'
}

function Test-XaiApiKeyPresent {
  return -not [string]::IsNullOrWhiteSpace($env:XAI_API_KEY)
}

function Get-GrokAuthStatus {
  # Returns: ok | missing | expired | unreadable
  $authPath = Join-Path $env:USERPROFILE '.grok\auth.json'
  if (-not (Test-Path -LiteralPath $authPath)) {
    return 'missing'
  }
  try {
    $raw = Get-Content -Raw -Encoding utf8 -LiteralPath $authPath
    $json = $raw | ConvertFrom-Json
    $props = @($json.PSObject.Properties)
    if ($props.Count -lt 1) {
      return 'missing'
    }
    $entry = $props[0].Value
    if ($null -eq $entry) {
      return 'missing'
    }
    $hasKey = $false
    $hasRefresh = $false
    $expiresAt = $null
    foreach ($p in $entry.PSObject.Properties) {
      if ($p.Name -eq 'key' -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) {
        $hasKey = $true
      }
      if ($p.Name -eq 'refresh_token' -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) {
        $hasRefresh = $true
      }
      if ($p.Name -eq 'expires_at' -and -not [string]::IsNullOrWhiteSpace([string]$p.Value)) {
        $expiresAt = [string]$p.Value
      }
    }
    if (-not $hasKey -and -not $hasRefresh) {
      return 'missing'
    }
    if ($expiresAt) {
      $exp = [DateTimeOffset]::Parse($expiresAt)
      # Soft-expired only when access is past expiry AND refresh is missing.
      if (($exp -lt [DateTimeOffset]::UtcNow) -and (-not $hasRefresh)) {
        return 'expired'
      }
    }
    return 'ok'
  } catch {
    return 'unreadable'
  }
}

function Test-AuthFailureText {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) {
    return $false
  }
  $patterns = @(
    '(?i)not logged in',
    '(?i)please\s+(log|sign)\s*in',
    '(?i)authentication required',
    '(?i)auth(entication)? (failed|error|expired|required)',
    '(?i)unauthorized',
    '(?i)invalid[_ ]?(token|credentials|session)',
    '(?i)session (expired|invalid)',
    '(?i)token (expired|invalid|revoked)',
    '(?i)run [`'']?grok login',
    '(?i)sign in to (grok|continue)'
  )
  foreach ($pat in $patterns) {
    if ($Text -match $pat) {
      return $true
    }
  }
  return $false
}

function Test-GrokAuthLive {
  param([string]$GrokExe)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $GrokExe
  $psi.Arguments = 'models'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  $combined = ($stdout + "`n" + $stderr)
  $exit = $proc.ExitCode
  $authBad = Test-AuthFailureText -Text $combined
  if ($exit -ne 0 -or $authBad) {
    return @{ Ok = $false; ExitCode = $exit; Text = $combined }
  }
  if ($combined -match '(?i)logged in|You are logged in|Available models') {
    return @{ Ok = $true; ExitCode = $exit; Text = $combined }
  }
  return @{ Ok = ($exit -eq 0); ExitCode = $exit; Text = $combined }
}

function Invoke-GrokLoginBrowser {
  param([string]$GrokExe)
  Write-GrokBuildInfo 'Login required. Opening browser login (grok login --oauth) on the interactive desktop...'
  # Prefer a visible process so the default browser can pop up.
  # Do NOT use --device-auth: that prints a code for headless/remote.
  $workDir = Split-Path -Parent $GrokExe
  try {
    $proc = Start-Process -FilePath $GrokExe -ArgumentList @('login', '--oauth') -WorkingDirectory $workDir -Wait -PassThru -WindowStyle Normal
    $code = $proc.ExitCode
    Write-GrokBuildInfo "grok login exited with code $code"
    return ($code -eq 0)
  } catch {
    Write-GrokBuildInfo ("Start-Process login failed: " + $_.Exception.Message)
    $taskName = 'marust-grok-login-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $tr = 'cmd.exe /c "' + $GrokExe + '" login --oauth'
    try {
      schtasks /Create /TN $taskName /TR $tr /SC ONCE /ST 00:00 /RL LIMITED /F /IT | Out-Null
      schtasks /Run /TN $taskName | Out-Null
      $deadline = (Get-Date).AddMinutes(10)
      do {
        Start-Sleep -Seconds 2
        $status = Get-GrokAuthStatus
        $live = Test-GrokAuthLive -GrokExe $GrokExe
        if ($status -eq 'ok' -and $live.Ok) {
          schtasks /Delete /TN $taskName /F 2>$null | Out-Null
          return $true
        }
      } while ((Get-Date) -lt $deadline)
      schtasks /Delete /TN $taskName /F 2>$null | Out-Null
      return $false
    } catch {
      Write-GrokBuildInfo ("Scheduled-task login fallback failed: " + $_.Exception.Message)
      return $false
    }
  }
}

function Build-HeadlessArgumentList {
  param([string[]]$Incoming)
  $list = New-Object System.Collections.Generic.List[string]
  $hasPermissionMode = $false
  $hasOutputFormat = $false
  $hasSingle = $false
  $hasPromptFile = $false
  $i = 0
  while ($i -lt $Incoming.Count) {
    $a = $Incoming[$i]
    if ($a -eq '--permission-mode' -or $a.StartsWith('--permission-mode=')) {
      $hasPermissionMode = $true
      if ($a -eq '--permission-mode') {
        $next = ''
        if (($i + 1) -lt $Incoming.Count) { $next = $Incoming[$i + 1] }
        if ($next -eq 'bypassPermissions' -or $next -eq 'bypass') {
          throw 'bypassPermissions / bypass is not allowed by grok-build.ps1. Use dontAsk or acceptEdits.'
        }
      } elseif ($a -match '^--permission-mode=(bypassPermissions|bypass)$') {
        throw 'bypassPermissions / bypass is not allowed by grok-build.ps1. Use dontAsk or acceptEdits.'
      }
    }
    if ($a -eq '--always-approve' -or $a -eq '--yolo' -or $a -eq '--dangerously-skip-permissions') {
      throw 'bypass / always-approve flags are not allowed by grok-build.ps1'
    }
    if ($a -eq '--output-format' -or $a.StartsWith('--output-format=')) { $hasOutputFormat = $true }
    if ($a -eq '-p' -or $a -eq '--single' -or $a.StartsWith('--single=')) { $hasSingle = $true }
    if ($a -eq '--prompt-file' -or $a.StartsWith('--prompt-file=')) { $hasPromptFile = $true }
    [void]$list.Add($a)
    $i++
  }
  if (-not $hasPermissionMode) {
    $list.Insert(0, 'dontAsk')
    $list.Insert(0, '--permission-mode')
  }
  if (-not $hasOutputFormat) {
    $list.Insert(0, 'plain')
    $list.Insert(0, '--output-format')
  }
  if (-not $hasSingle -and -not $hasPromptFile) {
    throw 'Provide a prompt via -p/--single or --prompt-file (headless only).'
  }
  return ,$list.ToArray()
}

function Invoke-GrokOnce {
  param(
    [string]$GrokExe,
    [string[]]$ArgList
  )
  $quoted = New-Object System.Collections.Generic.List[string]
  foreach ($item in $ArgList) {
    $v = [string]$item
    if ($v -match '[\s"]') {
      [void]$quoted.Add('"' + ($v -replace '"', '\"') + '"')
    } else {
      [void]$quoted.Add($v)
    }
  }
  $argString = [string]::Join(' ', $quoted.ToArray())
  Write-GrokBuildInfo ("Running: grok " + $argString)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $GrokExe
  $psi.Arguments = $argString
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  return @{
    ExitCode = $proc.ExitCode
    StdOut = $stdout
    StdErr = $stderr
  }
}

# --- main ---
$grokExe = Get-GrokExe
if (-not $GrokArgs -or $GrokArgs.Count -eq 0) {
  Write-GrokBuildInfo 'Usage: grok-build.ps1 -p "<prompt>" [grok options...]'
  Write-GrokBuildInfo 'Default --permission-mode dontAsk; bypass is refused.'
  exit 2
}

if ($GrokArgs.Count -eq 1 -and ($GrokArgs[0] -eq '--check-auth' -or $GrokArgs[0] -eq 'check-auth')) {
  $fileStatus = Get-GrokAuthStatus
  $apiKey = Test-XaiApiKeyPresent
  Write-Output ("auth_file=" + $fileStatus)
  Write-Output ("xai_api_key=" + $(if ($apiKey) { 'SET' } else { 'UNSET' }))
  $live = Test-GrokAuthLive -GrokExe $grokExe
  Write-Output ("auth_live=" + $(if ($live.Ok) { 'ok' } else { 'fail' }))
  Write-Output ("models_exit=" + $live.ExitCode)
  if ($live.Ok) {
    if ($live.Text -match '(?i)logged in with ([^\r\n]+)') {
      Write-Output ("login_banner=" + $Matches[1].Trim())
    }
    exit 0
  }
  exit 1
}

if ($GrokArgs.Count -eq 1 -and ($GrokArgs[0] -eq '--help' -or $GrokArgs[0] -eq '-h' -or $GrokArgs[0] -eq 'help')) {
  Write-Output @'
grok-build.ps1 - headless Grok Build wrapper for marust

Usage:
  cli\grok-build.cmd -p "prompt" [--cwd PATH] [other grok flags...]
  cli\grok-build.cmd --check-auth
  cli\grok-build.cmd --help

Behavior:
  - Forwards to grok.exe headless (-p).
  - Default --permission-mode dontAsk (bypassPermissions refused).
  - Default --output-format plain.
  - If auth is missing or the run fails with an auth error, runs
    `grok login --oauth` so the default browser opens, waits, retries once.
  - Does not set or require XAI_API_KEY (subscription OIDC is preferred).
'@
  exit 0
}

$argList = Build-HeadlessArgumentList -Incoming $GrokArgs

$needLogin = $false
$fileStatus = Get-GrokAuthStatus
if ($fileStatus -eq 'missing' -or $fileStatus -eq 'expired') {
  Write-GrokBuildInfo ("auth.json status: " + $fileStatus)
  $needLogin = $true
} elseif ($fileStatus -eq 'unreadable') {
  Write-GrokBuildInfo 'auth.json unreadable; falling back to live probe only.'
  $live = Test-GrokAuthLive -GrokExe $grokExe
  if (-not $live.Ok) {
    Write-GrokBuildInfo 'Live auth probe failed; will try browser login.'
    $needLogin = $true
  }
} else {
  $live = Test-GrokAuthLive -GrokExe $grokExe
  if (-not $live.Ok) {
    Write-GrokBuildInfo 'Live auth probe failed; will try browser login.'
    $needLogin = $true
  }
}

if ($needLogin) {
  $okLogin = Invoke-GrokLoginBrowser -GrokExe $grokExe
  if (-not $okLogin) {
    Write-GrokBuildInfo 'Browser login did not complete successfully.'
    exit 10
  }
  $live2 = Test-GrokAuthLive -GrokExe $grokExe
  if (-not $live2.Ok) {
    Write-GrokBuildInfo 'Still not authenticated after login.'
    exit 11
  }
}

$result = Invoke-GrokOnce -GrokExe $grokExe -ArgList $argList
if ($result.StdErr) { [Console]::Error.Write($result.StdErr) }
if ($result.StdOut) { [Console]::Out.Write($result.StdOut) }

$authFailed = Test-AuthFailureText -Text ($result.StdOut + "`n" + $result.StdErr)
$emptyOut = [string]::IsNullOrWhiteSpace($result.StdOut)
if (($result.ExitCode -ne 0 -and $authFailed) -or ($authFailed -and $emptyOut)) {
  Write-GrokBuildInfo 'Auth error detected in run output; attempting browser login and one retry...'
  $okLogin = Invoke-GrokLoginBrowser -GrokExe $grokExe
  if (-not $okLogin) {
    Write-GrokBuildInfo 'Browser login failed on retry path.'
    exit 12
  }
  $result = Invoke-GrokOnce -GrokExe $grokExe -ArgList $argList
  if ($result.StdErr) { [Console]::Error.Write($result.StdErr) }
  if ($result.StdOut) { [Console]::Out.Write($result.StdOut) }
}

exit $result.ExitCode
