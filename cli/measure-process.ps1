param(
  [int]$ProcessId,
  [ValidateRange(1, 86400)][int]$DurationSeconds = 120,
  [ValidateRange(1, 60)][int]$IntervalSeconds = 10
)
$ErrorActionPreference = 'Stop'
$previousProcess = Get-Process -Id $ProcessId
$previousCpu = $previousProcess.TotalProcessorTime.TotalMilliseconds
$watch = [System.Diagnostics.Stopwatch]::StartNew()
$previousTime = $watch.Elapsed.TotalMilliseconds
while ($watch.Elapsed.TotalSeconds -lt $DurationSeconds) {
  Start-Sleep -Seconds $IntervalSeconds
  $measuredProcess = Get-Process -Id $ProcessId
  $elapsed = $watch.Elapsed.TotalMilliseconds
  $cpu = $measuredProcess.TotalProcessorTime.TotalMilliseconds
  [ordered]@{
    at = [DateTime]::UtcNow.ToString('o')
    pid = $ProcessId
    intervalMs = [math]::Round($elapsed - $previousTime)
    cpuPercentOneCore = [math]::Round(100 * ($cpu - $previousCpu) / ($elapsed - $previousTime), 3)
    rssBytes = $measuredProcess.WorkingSet64
    privateBytes = $measuredProcess.PrivateMemorySize64
  } | ConvertTo-Json -Compress
  $previousCpu = $cpu
  $previousTime = $elapsed
}
