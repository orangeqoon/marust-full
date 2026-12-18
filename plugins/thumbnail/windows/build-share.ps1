param([string]$Version = '')
$ErrorActionPreference = 'Stop'
if (!$Version) {
    $installed = Get-AppxPackage -Name 'Marust.Thumbnail' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1
    $revision = if ($installed) { ([version]$installed.Version).Revision + 1 } else { 1 }
    if ($revision -gt 65535) { throw 'Package revision limit reached; specify a new version' }
    $Version = '1.0.0.' + $revision
}
if ($Version -notmatch '^\d+\.\d+\.\d+\.\d+$') { throw 'Invalid package version' }
$root = Split-Path -Parent $PSScriptRoot
$receiver = Join-Path $root 'receiver'
$releaseName = $Version + '-' + [guid]::NewGuid().ToString('N')
$publish = Join-Path $receiver ('releases\' + $releaseName)
$stage = Join-Path $PSScriptRoot 'stage'
$out = Join-Path $PSScriptRoot 'out'
New-Item -ItemType Directory -Force $stage, $out | Out-Null
New-Item -ItemType Directory -Force (Join-Path $publish 'Assets') | Out-Null
Copy-Item (Join-Path $root '..\..\assets\tray-live.png') (Join-Path $publish 'Assets\logo.png') -Force
dotnet publish (Join-Path $receiver 'MarustThumbnailReceiver.csproj') -c Release --self-contained true -r win-x64 -p:PublishSingleFile=true --output $publish
if ($LASTEXITCODE -ne 0) { throw 'Receiver publish failed' }
Set-Content -LiteralPath (Join-Path $publish 'receiver-root.txt') -Value (Resolve-Path (Join-Path $root '..\..')).Path -Encoding UTF8
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if ($node -and $node.Source) { Set-Content -LiteralPath (Join-Path $publish 'receiver-node.txt') -Value $node.Source -Encoding UTF8 }
$manifest = (Get-Content (Join-Path $PSScriptRoot 'AppxManifest.xml') -Raw -Encoding UTF8).Replace('Version="1.0.0.0"', 'Version="' + $Version + '"')
Set-Content (Join-Path $stage 'AppxManifest.xml') $manifest -Encoding utf8
$sdkBin = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$make = Get-ChildItem $sdkBin -Recurse -Filter MakeAppx.exe | Where-Object { $_.Directory.Name -eq 'x64' } | Sort-Object FullName -Descending | Select-Object -First 1
if (!$make) { throw 'MakeAppx.exe not found' }
$msix = Join-Path $out 'MarustThumbnail.identity.msix'
& $make.FullName pack /o /d $stage /nv /p $msix
if ($LASTEXITCODE -ne 0) { throw 'MakeAppx packaging failed' }
Set-Content -LiteralPath (Join-Path $out 'build-receiver.txt') -Value ('receiver/releases/' + $releaseName) -Encoding UTF8
Write-Output $msix
