$ErrorActionPreference = 'Stop'
$plugin = Split-Path -Parent $PSScriptRoot
$relative = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'out\active-receiver.txt') -Raw -Encoding UTF8).Trim()
if ($relative -notmatch '^receiver/releases/[0-9.]+-[a-f0-9]{32}$') { throw 'Invalid active receiver metadata' }
$publish = Join-Path $plugin $relative
$receiver = Join-Path $publish 'MarustThumbnailReceiver.exe'
$config = Join-Path $publish 'receiver-root.txt'
if (!(Test-Path -LiteralPath $receiver)) { throw 'Receiver executable missing' }
if (!(Test-Path -LiteralPath $config)) { throw 'Receiver root configuration missing' }
$root = (Get-Content -LiteralPath $config -Encoding UTF8 -Raw).Trim()
if (!(Test-Path -LiteralPath (Join-Path $root 'cli\marust.js'))) { throw 'Configured Marust CLI missing' }
if (!(Test-Path -LiteralPath (Join-Path $publish 'Assets\logo.png'))) { throw 'Receiver Assets missing' }
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'stage\AppxManifest.xml') -Raw -Encoding UTF8
[xml]$xml = $manifest
[xml]$sourceXml = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'AppxManifest.xml') -Raw -Encoding UTF8
if ($xml.Package.Applications.Application.VisualElements.DisplayName -cne $sourceXml.Package.Applications.Application.VisualElements.DisplayName) { throw 'Share display name encoding mismatch' }
$package = Get-AppxPackage -Name 'Marust.Thumbnail'
if (!$package -or $package.Status -ne 'Ok') { throw 'Share package is not registered normally' }
$signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $PSScriptRoot 'out\MarustThumbnail.identity.msix')
if ($signature.Status -ne 'Valid') { throw ('Package signature: ' + $signature.Status) }
Write-Output ('Registered: ' + $package.PackageFullName)
Write-Output 'Share configuration and signature checks passed. This does not prove site upload.'
