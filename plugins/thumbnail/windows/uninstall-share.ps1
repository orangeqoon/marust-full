$ErrorActionPreference = 'Stop'
$package = Get-AppxPackage -Name 'Marust.Thumbnail'
if ($package) { $package | Remove-AppxPackage -ErrorAction Stop }
Write-Output 'Removed Marust thumbnail Share Target.'
