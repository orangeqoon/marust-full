[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('list-procs', 'stop-procs', 'start-lnk', 'smtc-list', 'smtc-control')]
    [string]$Action
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Write-JsonLine {
    param([Parameter(Mandatory = $true)]$Value)
    $json = ConvertTo-Json -InputObject $Value -Depth 6 -Compress
    if ([string]::IsNullOrEmpty($json)) {
        $json = '{}'
    }
    [Console]::Out.WriteLine($json)
}

function Normalize-WinPath {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        return $null
    }
    try {
        return [System.IO.Path]::GetFullPath($PathValue.Trim()).TrimEnd('\')
    } catch {
        return $PathValue.Trim().TrimEnd('\')
    }
}

function Ensure-WindowHelper {
    if ('VoiceAppControl.Win32.WindowHelper' -as [type]) {
        return
    }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace VoiceAppControl.Win32 {
    public static class WindowHelper {
        private const uint WM_CLOSE = 0x0010;
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        public static int PostCloseToProcessWindows(uint targetPid) {
            int posted = 0;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
                uint pid = 0;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == targetPid && IsWindowVisible(hWnd)) {
                    if (PostMessage(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) {
                        posted++;
                    }
                }
                return true;
            }, IntPtr.Zero);
            return posted;
        }
    }
}
'@ -Language CSharp
}

function Invoke-ListProcs {
    $currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $procs = [System.Diagnostics.Process]::GetProcesses()
    $items = New-Object 'System.Collections.Generic.List[object]'
    foreach ($p in $procs) {
        try {
            if ($p.SessionId -ne $currentSessionId) {
                continue
            }
            $imgPath = $null
            try {
                $imgPath = $p.MainModule.FileName
            } catch {
                $imgPath = $null
            }
            $items.Add([pscustomobject]@{
                ProcessName = $p.ProcessName
                Pid         = $p.Id
                ImagePath   = $imgPath
            })
        } catch {
            # Ignore processes that exit or deny metadata access mid-enumeration
        } finally {
            $p.Dispose()
        }
    }
    Write-JsonLine ([object[]]$items.ToArray())
}

function Test-ProcessExited {
    param([Parameter(Mandatory = $true)][System.Diagnostics.Process]$Process)
    try {
        $Process.Refresh()
        return [bool]$Process.HasExited
    } catch [System.InvalidOperationException] {
        return $true
    } catch {
        return $false
    }
}

function Invoke-StopProcs {
    $targetPath = Normalize-WinPath $env:VAC_PATH
    $targetProc = ''
    if (-not [string]::IsNullOrWhiteSpace($env:VAC_PROCESS)) {
        $targetProc = ($env:VAC_PROCESS.Trim() -replace '\.exe$', '')
    }
    if ((-not $targetPath) -and (-not $targetProc)) {
        Write-JsonLine ([pscustomobject]@{
            ok     = $false
            code   = 'invalid-target'
            error  = 'VAC_PATH or VAC_PROCESS is required'
            count  = 0
            closed = 0
            killed = 0
        })
        return
    }

    $waitMs = 3000
    if (-not [string]::IsNullOrWhiteSpace($env:VAC_WAIT_MS)) {
        $parsedWait = 0
        if ([int]::TryParse($env:VAC_WAIT_MS.Trim(), [ref]$parsedWait)) {
            $waitMs = [Math]::Min(15000, [Math]::Max(500, $parsedWait))
        }
    }

    $currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $procs = [System.Diagnostics.Process]::GetProcesses()
    $targets = New-Object 'System.Collections.Generic.List[System.Diagnostics.Process]'

    try {
        foreach ($p in $procs) {
            $keep = $false
            $normImg = $null
            try {
                if ($p.Id -eq $PID -or $p.SessionId -ne $currentSessionId) {
                    continue
                }
                if ($targetPath) {
                    $imgPath = $null
                    try {
                        $imgPath = $p.MainModule.FileName
                    } catch {
                        $imgPath = $null
                    }
                    $normImg = Normalize-WinPath $imgPath
                    if ($normImg -and [string]::Equals($normImg, $targetPath, [System.StringComparison]::OrdinalIgnoreCase)) {
                        $keep = $true
                    }
                }
                if ((-not $keep) -and $targetProc -and ((-not $targetPath) -or (-not $normImg))) {
                    if ([string]::Equals($p.ProcessName, $targetProc, [System.StringComparison]::OrdinalIgnoreCase)) {
                        $keep = $true
                    }
                }
                if ($keep) {
                    $targets.Add($p)
                }
            } catch {
                $keep = $false
            } finally {
                if (-not $keep) {
                    $p.Dispose()
                }
            }
        }

        $totalCount = $targets.Count
        if ($totalCount -eq 0) {
            Write-JsonLine ([pscustomobject]@{
                ok     = $true
                count  = 0
                closed = 0
                killed = 0
            })
            return
        }

        # Pass 1: send graceful close to every target before waiting
        foreach ($proc in $targets) {
            try {
                if (Test-ProcessExited $proc) {
                    continue
                }
                $closedMain = $false
                try {
                    $closedMain = $proc.CloseMainWindow()
                } catch {
                    $closedMain = $false
                }
                if (-not $closedMain) {
                    Ensure-WindowHelper
                    $null = [VoiceAppControl.Win32.WindowHelper]::PostCloseToProcessWindows([uint32]$proc.Id)
                }
            } catch {
                # Process may have exited or denied window close; Pass 2/3 handles exit verification
            }
        }

        # Pass 2: poll all remaining targets every 100ms up to VAC_WAIT_MS
        $closedCount = 0
        $killedCount = 0
        $failedCount = 0
        $lastError = ''
        $remaining = New-Object 'System.Collections.Generic.List[System.Diagnostics.Process]'
        foreach ($proc in $targets) {
            if (Test-ProcessExited $proc) {
                $closedCount++
            } else {
                $remaining.Add($proc)
            }
        }

        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        while ($remaining.Count -gt 0 -and $sw.ElapsedMilliseconds -lt $waitMs) {
            $sleepMs = [Math]::Min(100, [Math]::Max(1, [int]($waitMs - $sw.ElapsedMilliseconds)))
            Start-Sleep -Milliseconds $sleepMs
            $stillAlive = New-Object 'System.Collections.Generic.List[System.Diagnostics.Process]'
            foreach ($proc in $remaining) {
                if (Test-ProcessExited $proc) {
                    $closedCount++
                } else {
                    $stillAlive.Add($proc)
                }
            }
            $remaining = $stillAlive
        }

        # Pass 3: force kill only processes that stayed alive past the timeout
        foreach ($proc in $remaining) {
            if (Test-ProcessExited $proc) {
                $closedCount++
                continue
            }
            try {
                $proc.Kill()
                try {
                    $null = $proc.WaitForExit(1000)
                } catch {
                }
                if (Test-ProcessExited $proc) {
                    $killedCount++
                } else {
                    $failedCount++
                    $lastError = "Process PID $($proc.Id) ($($proc.ProcessName)) did not exit after Kill()"
                }
            } catch {
                if (Test-ProcessExited $proc) {
                    $closedCount++
                } else {
                    $failedCount++
                    $lastError = $_.Exception.Message
                }
            }
        }

        if ($failedCount -gt 0) {
            Write-JsonLine ([pscustomobject]@{
                ok     = $false
                code   = 'stop-failed'
                error  = $lastError
                count  = $totalCount
                closed = $closedCount
                killed = $killedCount
                failed = $failedCount
            })
            return
        }

        Write-JsonLine ([pscustomobject]@{
            ok     = $true
            count  = $totalCount
            closed = $closedCount
            killed = $killedCount
        })
    } finally {
        foreach ($proc in $targets) {
            try {
                $proc.Dispose()
            } catch {
            }
        }
    }
}

function Invoke-StartLnk {
    $target = if ($env:VAC_TARGET) { $env:VAC_TARGET.Trim() } else { '' }
    if (-not $target -or -not ($target -match '\.lnk$')) {
        Write-JsonLine ([pscustomobject]@{
            ok    = $false
            code  = 'invalid-target'
            error = 'VAC_TARGET must be a .lnk file path'
        })
        return
    }
    if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
        Write-JsonLine ([pscustomobject]@{
            ok    = $false
            code  = 'missing-target'
            error = 'Shortcut target not found'
        })
        return
    }

    $spParams = @{
        FilePath = $target
        PassThru = $true
    }
    if (-not [string]::IsNullOrWhiteSpace($env:VAC_WORKDIR)) {
        $spParams.WorkingDirectory = $env:VAC_WORKDIR.Trim()
    }
    if (-not [string]::IsNullOrWhiteSpace($env:VAC_ARGS_JSON)) {
        $parsedArgs = $env:VAC_ARGS_JSON | ConvertFrom-Json
        if ($null -ne $parsedArgs) {
            [string[]]$argArray = @($parsedArgs | ForEach-Object { [string]$_ })
            if ($argArray.Count -gt 0) {
                $spParams.ArgumentList = $argArray
            }
        }
    }

    $proc = Start-Process @spParams
    $pidVal = $null
    if ($proc) {
        $pidVal = $proc.Id
        $proc.Dispose()
    }
    Write-JsonLine ([pscustomobject]@{
        ok  = $true
        pid = $pidVal
    })
}

function Get-WinRtAsTaskMethod {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and
        $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    if ($null -eq $method) {
        throw 'WindowsRuntimeSystemExtensions.AsTask(IAsyncOperation<T>) was not found'
    }
    return $method
}

function Await-WinRtOperation {
    param(
        [Parameter(Mandatory = $true)]$AsyncOp,
        [Parameter(Mandatory = $true)][Type]$ResultType,
        [int]$TimeoutMs = 5000
    )
    $asTaskGeneric = Get-WinRtAsTaskMethod
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $task = $asTask.Invoke($null, @($AsyncOp))
    if (-not $task.Wait($TimeoutMs)) {
        throw "WinRT SMTC operation timed out after ${TimeoutMs}ms"
    }
    return $task.Result
}

function Get-SmtcSessionManager {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
    $op = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()
    return Await-WinRtOperation -AsyncOp $op -ResultType ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]) -TimeoutMs 5000
}

function Get-SmtcMatchRank {
    param(
        [string]$SessionAppId,
        [string]$QueryAppId
    )
    if ([string]::IsNullOrWhiteSpace($SessionAppId) -or [string]::IsNullOrWhiteSpace($QueryAppId)) {
        return 0
    }
    $cand = $SessionAppId.Trim()
    $query = $QueryAppId.Trim()
    if ([string]::Equals($cand, $query, [System.StringComparison]::OrdinalIgnoreCase)) {
        return 3
    }

    $candFile = $cand
    $slashIdx = $candFile.LastIndexOfAny(@([char]'\', [char]'/'))
    if ($slashIdx -ge 0) {
        $candFile = $candFile.Substring($slashIdx + 1)
    }
    $bangIdx = $candFile.LastIndexOf('!')
    $candBang = if ($bangIdx -ge 0) { $candFile.Substring($bangIdx + 1) } else { $candFile }
    $candStem = $candFile -replace '\.exe$', ''
    $candBangStem = $candBang -replace '\.exe$', ''
    $queryStem = $query -replace '\.exe$', ''

    if (
        [string]::Equals($candFile, $query, [System.StringComparison]::OrdinalIgnoreCase) -or
        [string]::Equals($candStem, $queryStem, [System.StringComparison]::OrdinalIgnoreCase) -or
        [string]::Equals($candBang, $query, [System.StringComparison]::OrdinalIgnoreCase) -or
        [string]::Equals($candBangStem, $queryStem, [System.StringComparison]::OrdinalIgnoreCase)
    ) {
        return 2
    }

    if ($queryStem.Length -ge 2 -and $cand.IndexOf($queryStem, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return 1
    }
    return 0
}

function Invoke-SmtcList {
    $manager = Get-SmtcSessionManager
    $sessions = $manager.GetSessions()
    $items = New-Object 'System.Collections.Generic.List[object]'
    foreach ($session in $sessions) {
        try {
            $appId = [string]$session.SourceAppUserModelId
            $info = $session.GetPlaybackInfo()
            $status = if ($info) { [string]$info.PlaybackStatus } else { 'Unknown' }
            $items.Add([pscustomobject]@{
                appId  = $appId
                status = $status
            })
        } catch {
            # Ignore transient session read errors
        }
    }
    Write-JsonLine ([object[]]$items.ToArray())
}

function Invoke-SmtcControl {
    $queryAppId = if ($env:VAC_APP_ID) { $env:VAC_APP_ID.Trim() } else { '' }
    $op = if ($env:VAC_OP) { $env:VAC_OP.Trim().ToLowerInvariant() } else { '' }
    if (-not $queryAppId) {
        Write-JsonLine ([pscustomobject]@{
            ok    = $false
            code  = 'invalid-target'
            error = 'VAC_APP_ID is required'
        })
        return
    }
    if ($op -notin @('play', 'pause', 'next', 'prev')) {
        Write-JsonLine ([pscustomobject]@{
            ok    = $false
            code  = 'invalid-op'
            error = 'VAC_OP must be play, pause, next, or prev'
        })
        return
    }

    $manager = Get-SmtcSessionManager
    $sessions = $manager.GetSessions()
    $bestSession = $null
    $bestRank = 0
    foreach ($session in $sessions) {
        try {
            $rank = Get-SmtcMatchRank -SessionAppId ([string]$session.SourceAppUserModelId) -QueryAppId $queryAppId
            if ($rank -gt $bestRank) {
                $bestRank = $rank
                $bestSession = $session
            }
        } catch {
        }
    }

    if ($null -eq $bestSession) {
        Write-JsonLine ([pscustomobject]@{
            ok    = $false
            code  = 'smtc-session-not-found'
            appId = $queryAppId
            op    = $op
            error = 'SMTC session not found'
        })
        return
    }

    $matchedAppId = [string]$bestSession.SourceAppUserModelId
    $info = $bestSession.GetPlaybackInfo()
    $playbackStatus = if ($info) { [string]$info.PlaybackStatus } else { 'Unknown' }

    if ($op -eq 'play' -and $playbackStatus -eq 'Playing') {
        Write-JsonLine ([pscustomobject]@{
            ok             = $true
            status         = 'already-playing'
            appId          = $matchedAppId
            playbackStatus = $playbackStatus
            op             = $op
            executed       = $false
        })
        return
    }

    if ($op -eq 'pause' -and $playbackStatus -ne 'Playing') {
        Write-JsonLine ([pscustomobject]@{
            ok             = $true
            status         = 'already-paused'
            appId          = $matchedAppId
            playbackStatus = $playbackStatus
            op             = $op
            executed       = $false
        })
        return
    }

    $asyncOp = switch ($op) {
        'play'  { $bestSession.TryPlayAsync() }
        'pause' { $bestSession.TryPauseAsync() }
        'next'  { $bestSession.TrySkipNextAsync() }
        'prev'  { $bestSession.TrySkipPreviousAsync() }
    }
    $applied = [bool](Await-WinRtOperation -AsyncOp $asyncOp -ResultType ([System.Boolean]) -TimeoutMs 5000)

    Write-JsonLine ([pscustomobject]@{
        ok             = $applied
        status         = if ($applied) { 'executed' } else { 'smtc-command-rejected' }
        code           = if ($applied) { 'executed' } else { 'smtc-command-rejected' }
        appId          = $matchedAppId
        previousStatus = $playbackStatus
        op             = $op
        executed       = $true
    })
}

try {
    switch ($Action) {
        'list-procs'   { Invoke-ListProcs }
        'stop-procs'   { Invoke-StopProcs }
        'start-lnk'    { Invoke-StartLnk }
        'smtc-list'    { Invoke-SmtcList }
        'smtc-control' { Invoke-SmtcControl }
    }
} catch {
    Write-JsonLine ([pscustomobject]@{
        ok    = $false
        code  = 'helper-error'
        error = $_.Exception.Message
    })
    exit 1
}
