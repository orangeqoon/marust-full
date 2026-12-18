param([string]$ExternalLocation = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($ExternalLocation) { throw 'Custom ExternalLocation is unsupported; the installer deploys a complete versioned receiver' }
$build = Join-Path $PSScriptRoot 'build-share.ps1'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $build
if ($LASTEXITCODE -ne 0) { throw 'Sparse Package build failed' }
$relativeReceiver = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'out\build-receiver.txt') -Raw -Encoding UTF8).Trim()
if ($relativeReceiver -notmatch '^receiver/releases/[0-9.]+-[a-f0-9]{32}$') { throw 'Invalid receiver build metadata' }
$ExternalLocation = Join-Path $root $relativeReceiver
$exePath = Join-Path $ExternalLocation 'MarustThumbnailReceiver.exe'
if (!(Test-Path -LiteralPath $exePath) -or (Get-Item -LiteralPath $exePath).Length -lt 1048576 -or !(Test-Path -LiteralPath (Join-Path $ExternalLocation 'Assets\logo.png')) -or !(Test-Path -LiteralPath (Join-Path $ExternalLocation 'receiver-root.txt'))) { throw 'Incomplete receiver build' }
if (!(Test-Path -LiteralPath (Join-Path $ExternalLocation 'receiver-node.txt')) -and -not $env:MARUST_NODE) { throw 'Receiver Node path missing. Re-run with Node on PATH or set MARUST_NODE.' }
$msix = Join-Path $PSScriptRoot 'out\MarustThumbnail.identity.msix'
$out = Join-Path $PSScriptRoot 'out'
$cer = Join-Path $out 'MarustThumbnail-dev.cer'
$cert = Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq 'CN=Marust Thumbnail Dev' -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date).AddDays(1) } | Sort-Object NotAfter -Descending | Select-Object -First 1
if (!$cert) { $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Marust Thumbnail Dev' -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy Exportable -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddYears(3) }
Export-Certificate -Cert $cert -FilePath $cer | Out-Null
& certutil.exe -user -addstore -f TrustedPeople $cer | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Certificate trust failed' }
$machineCert = Get-Item -LiteralPath ('Cert:\LocalMachine\TrustedPeople\' + $cert.Thumbprint) -ErrorAction SilentlyContinue
if (!$machineCert) {
    & certutil.exe -addstore -f TrustedPeople $cer | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Certificate trust requires administrator PowerShell. Package registration was not changed.' }
}
$sdkBin = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$sign = Get-ChildItem $sdkBin -Recurse -Filter signtool.exe | Where-Object { $_.Directory.Name -eq 'x64' } | Sort-Object FullName -Descending | Select-Object -First 1
if (!$sign) { throw 'signtool.exe not found' }
& $sign.FullName sign /fd SHA256 /sha1 $cert.Thumbprint $msix | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'MSIX signing failed' }
& $sign.FullName verify /pa $msix | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'MSIX signature verification failed' }
$receiverRoot = [IO.Path]::GetFullPath((Join-Path $root 'receiver')) + [IO.Path]::DirectorySeparatorChar
$running = @(Get-CimInstance Win32_Process -Filter "Name='MarustThumbnailReceiver.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($receiverRoot, [StringComparison]::OrdinalIgnoreCase) })
if (@($running | Where-Object { $_.CommandLine -notmatch '--clipboard' }).Count) { throw 'A share receiver is active. Finish or close that share, then retry installation.' }
$running | ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction Stop }
Add-AppxPackage -Path $msix -ExternalLocation (Resolve-Path -LiteralPath $ExternalLocation).Path -ErrorAction Stop
$activeFile = Join-Path $PSScriptRoot 'out\active-receiver.txt'
Set-Content -LiteralPath ($activeFile + '.tmp') -Value $relativeReceiver -Encoding UTF8
Move-Item -LiteralPath ($activeFile + '.tmp') -Destination $activeFile -Force
Write-Output 'Registered Marust thumbnail Share Target.'
