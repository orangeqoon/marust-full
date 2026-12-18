param(
  [switch]$Uninstall,
  [switch]$Check,
  [switch]$Repair,
  [switch]$DryRun,
  [switch]$Json,
  [string]$RootOverride = '',
  [string]$NodePathOverride = '',
  [string[]]$ProgIdOverride = @()
)

$ErrorActionPreference = 'Stop'
$manager = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins\thumbnail\windows\context-menu.ps1'
if (-not (Test-Path -LiteralPath $manager -PathType Leaf)) {
  throw 'Thumbnail context-menu manager was not found beside this CLI.'
}

$actions = @()
if ($Uninstall) { $actions += 'uninstall' }
if ($Check) { $actions += 'check' }
if ($Repair) { $actions += 'repair' }
if ($actions.Count -gt 1) { throw 'Only one context-menu action may be selected.' }
$action = if ($actions.Count -eq 1) { $actions[0] } else { 'install' }

$parameters = @{ Action = $action }
if ($DryRun) { $parameters.DryRun = $true }
if ($Json) { $parameters.Json = $true }
if ($RootOverride) { $parameters.RootOverride = $RootOverride }
if ($NodePathOverride) { $parameters.NodePathOverride = $NodePathOverride }
if (@($ProgIdOverride).Count -gt 0) { $parameters.ProgIdOverride = (@($ProgIdOverride) -join ',') }

& $manager @parameters
exit $LASTEXITCODE
