[CmdletBinding()]
param(
  [ValidateSet('install', 'check', 'repair', 'uninstall')]
  [string]$Action = 'install',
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

function Resolve-Action {
  param([string]$Value)
  $requested = @()
  if ($Uninstall) { $requested += 'uninstall' }
  if ($Check) { $requested += 'check' }
  if ($Repair) { $requested += 'repair' }
  if ($requested.Count -gt 1) { throw 'Only one context-menu action may be selected.' }
  if ($requested.Count -eq 1) { return $requested[0] }
  return $Value
}

$Action = Resolve-Action $Action
$MenuId = 'MarustThumbnail'
$Owner = 'marust-thumbnail-context-v1'
$Version = '1'
$Label = 'Marust' + [char]0x3067 + [char]0x30B5 + [char]0x30E0 + [char]0x30CD + [char]0x30A4 + [char]0x30EB + [char]0x306B + [char]0x3059 + [char]0x308B
$Extensions = @('.png', '.jpg', '.jpeg')
$ClassesRoot = 'HKCU:\Software\Classes'
$FileExtsRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts'
$Operations = @()
$Changed = $false
$RegistrationIndex = Join-Path $env:LOCALAPPDATA 'Marust\thumbnail\context-menu-keys.json'

function Add-Operation {
  param([string]$Operation, [string]$Key, [string]$Name = '', [string]$Value = '')
  $script:Operations += [pscustomobject]@{
    operation = $Operation
    key = $Key
    name = $Name
    value = $Value
  }
}

function Resolve-File {
  param([string]$Candidate)
  if ([string]::IsNullOrWhiteSpace($Candidate)) { return '' }
  try {
    if (Test-Path -LiteralPath $Candidate -PathType Leaf) {
      return [IO.Path]::GetFullPath($Candidate)
    }
  } catch { }
  return ''
}

function Test-SafeProgId {
  param([string]$Value)
  return -not [string]::IsNullOrWhiteSpace($Value) -and $Value -match '^[A-Za-z0-9_.-]+(?:\\[A-Za-z0-9_.-]+)*$'
}

function Get-OverrideProgIds {
  $result = @{}
  $items = @()
  foreach ($value in @($ProgIdOverride)) { $items += ($value -split ',') }
  foreach ($item in @($items)) {
    if ([string]::IsNullOrWhiteSpace($item)) { continue }
    $at = $item.IndexOf('=')
    if ($at -lt 1) { continue }
    $extension = $item.Substring(0, $at).ToLowerInvariant()
    $progId = $item.Substring($at + 1)
    if ($Extensions -contains $extension -and (Test-SafeProgId $progId)) {
      $result[$extension] = $progId
    }
  }
  return $result
}

function Get-PropertyValue {
  param($Properties, [string]$Name)
  if ($null -eq $Properties) { return '' }
  $property = $Properties.PSObject.Properties[$Name]
  if ($null -eq $property -or $null -eq $property.Value) { return '' }
  return [string]$property.Value
}

function Get-CurrentProgId {
  param([string]$Extension, [hashtable]$Overrides)
  $lower = $Extension.ToLowerInvariant()
  if ($Overrides.ContainsKey($lower)) { return $Overrides[$lower] }

  $userChoicePath = Join-Path (Join-Path $FileExtsRoot $Extension) 'UserChoice'
  $choice = Get-ItemProperty -LiteralPath $userChoicePath -ErrorAction SilentlyContinue
  $progId = Get-PropertyValue $choice 'ProgId'
  if ($progId) { return $progId }

  $extensionPath = 'Registry::HKEY_CLASSES_ROOT\' + $Extension
  $association = Get-ItemProperty -LiteralPath $extensionPath -ErrorAction SilentlyContinue
  return Get-PropertyValue $association '(default)'
}

function New-Target {
  param([string]$Kind, [string]$Extension, [string]$ProgId, [string]$Key)
  return [pscustomobject]@{
    kind = $Kind
    extension = $Extension
    progId = $ProgId
    key = $Key
  }
}

function Get-Targets {
  $targets = @()
  $static = @(
    @{ kind = 'image'; extension = 'image'; key = (Join-Path $ClassesRoot 'SystemFileAssociations\image\shell\MarustThumbnail') },
    @{ kind = 'extension'; extension = '.png'; key = (Join-Path $ClassesRoot 'SystemFileAssociations\.png\shell\MarustThumbnail') },
    @{ kind = 'extension'; extension = '.jpg'; key = (Join-Path $ClassesRoot 'SystemFileAssociations\.jpg\shell\MarustThumbnail') },
    @{ kind = 'extension'; extension = '.jpeg'; key = (Join-Path $ClassesRoot 'SystemFileAssociations\.jpeg\shell\MarustThumbnail') }
  )
  foreach ($row in $static) {
    if (-not ($targets.key -contains $row.key)) {
      $targets += New-Target $row.kind $row.extension '' $row.key
    }
  }

  $overrides = Get-OverrideProgIds
  foreach ($extension in $Extensions) {
    $progId = Get-CurrentProgId $extension $overrides
    if (-not $progId) { continue }
    if (-not (Test-SafeProgId $progId)) { continue }
    $key = Join-Path $ClassesRoot ($progId + '\shell\MarustThumbnail')
    if (-not ($targets.key -contains $key)) {
      $targets += New-Target 'progId' $extension $progId $key
    }
  }
  return @($targets)
}

function Get-RegistryProperties {
  param([string]$Key)
  if (-not (Test-Path -LiteralPath $Key)) { return $null }
  return Get-ItemProperty -LiteralPath $Key -ErrorAction SilentlyContinue
}

function Add-Candidate {
  param([System.Collections.ArrayList]$List, [string]$Key)
  if ([string]::IsNullOrWhiteSpace($Key)) { return }
  if (-not ($List -contains $Key)) { [void]$List.Add($Key) }
}

function Get-OwnedCandidates {
  param([object[]]$Targets)
  $candidates = New-Object System.Collections.ArrayList
  foreach ($target in @($Targets)) { Add-Candidate $candidates $target.key }

  if (Test-Path -LiteralPath $RegistrationIndex) {
    $previous = Get-Content -LiteralPath $RegistrationIndex -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($candidate in @($previous)) {
      if ($candidate -is [string] -and $candidate.StartsWith($ClassesRoot + '\', [StringComparison]::OrdinalIgnoreCase) -and $candidate.EndsWith('\shell\' + $MenuId, [StringComparison]::OrdinalIgnoreCase) -and $candidate -notmatch '[*?\[\]]') { Add-Candidate $candidates $candidate }
    }
  }
  return @($candidates)
}

function Quote-WindowsArgument {
  param([string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value)) { return '""' }
  if ($Value.IndexOf('"') -ge 0 -or $Value.IndexOf([char]0) -ge 0) { throw 'Execution path contains an unsupported quote or NUL.' }
  return '"' + $Value + '"'
}

function Test-OwnedMenu {
  param($Properties, [string]$ExpectedCommand, [string]$MenuKey)
  if ((Get-PropertyValue $Properties 'MarustOwner') -eq $Owner) { return $true }
  if ((Get-PropertyValue $Properties 'MUIVerb') -ne $Label) { return $false }
  $commandPath = Join-Path $MenuKey 'command'
  $commandProperties = Get-RegistryProperties $commandPath
  $command = Get-PropertyValue $commandProperties '(default)'
  if ($ExpectedCommand -and $command -eq $ExpectedCommand) { return $true }
  return $command -match 'thumbnail-context\.js" +"%1"'
}

function Get-MenuState {
  param($Target, [string]$ExpectedCommand, [string]$IconPath)
  $key = $Target.key
  $properties = Get-RegistryProperties $key
  $reasons = @()
  $exists = $null -ne $properties
  if (-not $exists) {
    $reasons += 'missing'
  } else {
    if ((Get-PropertyValue $properties '(default)') -ne $Label) { $reasons += 'label' }
    if ((Get-PropertyValue $properties 'MUIVerb') -ne $Label) { $reasons += 'mui-verb' }
    if ((Get-PropertyValue $properties 'Icon') -ne $IconPath -or -not (Test-Path -LiteralPath $IconPath -PathType Leaf)) { $reasons += 'icon' }
    if ((Get-PropertyValue $properties 'MultiSelectModel') -ne 'Single') { $reasons += 'multi-select' }
    if ((Get-PropertyValue $properties 'MarustOwner') -ne $Owner) { $reasons += 'owner' }
    if ((Get-PropertyValue $properties 'MarustContextMenuVersion') -ne $Version) { $reasons += 'version' }
    if ($properties.PSObject.Properties.Name -contains 'LegacyDisable') { $reasons += 'disabled' }
    $commandProperties = Get-RegistryProperties (Join-Path $key 'command')
    if ((Get-PropertyValue $commandProperties '(default)') -ne $ExpectedCommand) { $reasons += 'command' }
  }
  return [pscustomobject]@{
    kind = $Target.kind
    extension = $Target.extension
    progId = $Target.progId
    key = $key
    exists = $exists
    valid = ($reasons.Count -eq 0)
    reasons = @($reasons)
  }
}

function Set-MenuValue {
  param([string]$Key, [string]$Name, [string]$Value)
  if ($DryRun) {
    Add-Operation 'set' $Key $Name $Value
    return
  }
  $existingProperties = Get-RegistryProperties $Key
  if ($existingProperties -and (Get-PropertyValue $existingProperties $Name) -eq $Value) { return }
  $parent = Split-Path -Parent $Key
  if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -Path $parent -Force | Out-Null }
  if (-not (Test-Path -LiteralPath $Key)) { New-Item -Path $Key -Force | Out-Null }
  Set-ItemProperty -LiteralPath $Key -Name $Name -Value $Value -Force
  $script:Changed = $true
}

function Remove-MenuValue {
  param([string]$Key, [string]$Name)
  if (-not (Test-Path -LiteralPath $Key)) { return }
  $properties = Get-RegistryProperties $Key
  if (-not $properties -or -not ($properties.PSObject.Properties.Name -contains $Name)) { return }
  if ($DryRun) {
    Add-Operation 'remove-value' $Key $Name ''
    return
  }
  Remove-ItemProperty -LiteralPath $Key -Name $Name -Force -ErrorAction Stop
  $script:Changed = $true
}

function Remove-MenuKey {
  param([string]$Key)
  if (-not (Test-Path -LiteralPath $Key)) { return }
  if ($DryRun) {
    Add-Operation 'remove-key' $Key '' ''
    return
  }
  Remove-Item -LiteralPath $Key -Recurse -Force -ErrorAction Stop
  $script:Changed = $true
}

function Notify-Shell {
  if ($DryRun -or -not $Changed) { return }
  if (-not ('MarustThumbnailShellNotify' -as [type])) {
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class MarustThumbnailShellNotify { [DllImport("shell32.dll")] public static extern void SHChangeNotify(uint e, uint f, IntPtr a, IntPtr b); }'
  }
  [MarustThumbnailShellNotify]::SHChangeNotify(0x08000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)
}

function ConvertTo-AsciiJson {
  param([object]$Value)
  $json = $Value | ConvertTo-Json -Depth 10 -Compress
  $builder = New-Object System.Text.StringBuilder
  foreach ($character in $json.ToCharArray()) {
    $code = [int][char]$character
    if ($code -gt 127) {
      [void]$builder.Append(('\u{0:x4}' -f $code))
    } else {
      [void]$builder.Append($character)
    }
  }
  return $builder.ToString()
}

function Write-Result {
  param([object]$Result)
  if ($Json -or $DryRun) {
    ConvertTo-AsciiJson $Result
    return
  }
  if ($Result.ok) {
    if ($Result.action -eq 'check') { Write-Output 'Marust thumbnail context menu is registered and valid.' }
    elseif ($Result.action -eq 'uninstall') { Write-Output 'Removed Marust thumbnail context menu.' }
    elseif ($Result.action -eq 'repair') { Write-Output 'Repaired Marust thumbnail context menu.' }
    else { Write-Output 'Registered Marust thumbnail context menu.' }
  } else {
    Write-Output 'Marust thumbnail context menu needs attention.'
    foreach ($state in @($Result.targets)) {
      if (-not $state.valid) { Write-Output ($state.key + ': ' + (@($state.reasons) -join ', ')) }
    }
  }
}

try {
  $appRoot = if ($RootOverride) {
    [IO.Path]::GetFullPath($RootOverride)
  } else {
    $pluginRoot = Split-Path -Parent $PSScriptRoot
    Split-Path -Parent (Split-Path -Parent $pluginRoot)
  }
  $entryPath = Resolve-File (Join-Path $appRoot 'cli\thumbnail-context.js')
  $iconPath = Resolve-File (Join-Path $PSScriptRoot 'assets\thumbnail.ico')
  $nodePath = Resolve-File $NodePathOverride
  if (-not $nodePath -and $env:MARUST_NODE) { $nodePath = Resolve-File $env:MARUST_NODE }
  if (-not $nodePath) {
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($nodeCommand) {
      $nodePath = Resolve-File $nodeCommand.Source
      if (-not $nodePath) { $nodePath = Resolve-File $nodeCommand.Path }
    }
  }
  $expectedCommand = if ($nodePath -and $entryPath) {
    (Quote-WindowsArgument $nodePath) + ' ' + (Quote-WindowsArgument $entryPath) + ' "%1"'
  } else { '' }
  $targets = Get-Targets

  if ($Action -eq 'check') {
    $states = @($targets | ForEach-Object { Get-MenuState $_ $expectedCommand $iconPath })
    $ok = ($entryPath -ne '' -and $iconPath -ne '' -and $nodePath -ne '' -and @($states | Where-Object { -not $_.valid }).Count -eq 0)
    $result = [ordered]@{
      ok = $ok
      action = $Action
      dryRun = [bool]$DryRun
      menuId = $MenuId
      label = $Label
      entry = $entryPath
      node = $nodePath
      icon = $iconPath
      command = $expectedCommand
      targets = $states
      operations = @()
      changed = $false
    }
    Write-Result $result
    if (-not $ok) { exit 1 }
    exit 0
  }

  if ($Action -eq 'uninstall') {
    $owned = Get-OwnedCandidates $targets
    foreach ($candidate in @($owned)) {
      $properties = Get-RegistryProperties $candidate
      if (Test-OwnedMenu $properties $expectedCommand $candidate) { Remove-MenuKey $candidate }
    }
    Notify-Shell
    $result = [ordered]@{
      ok = $true
      action = $Action
      dryRun = [bool]$DryRun
      menuId = $MenuId
      label = $Label
      entry = $entryPath
      node = $nodePath
      icon = $iconPath
      command = $expectedCommand
      targets = @()
      operations = @($Operations)
      changed = [bool]$Changed
    }
    Write-Result $result
    exit 0
  }

  if (-not $entryPath) { throw 'thumbnail-context.js was not found for this installation.' }
  if (-not $iconPath) { throw 'thumbnail.ico was not found for this installation.' }
  if (-not $nodePath) { throw 'node.exe was not found. Install Node.js or set MARUST_NODE, then retry.' }

  # Validate every destination before changing any key. Keep a targeted backup.
  foreach ($target in @($targets)) {
    $properties = Get-RegistryProperties $target.key
    if ($properties -and -not (Test-OwnedMenu $properties $expectedCommand $target.key)) {
      throw 'A context-menu destination is owned by another application.'
    }
  }
  if (-not $DryRun) {
    $backupDir = Join-Path $env:LOCALAPPDATA 'Marust\thumbnail\context-menu-backups'
    [void](New-Item -ItemType Directory -Path $backupDir -Force)
    function Snapshot-Values($properties) {
      $values = [ordered]@{}
      if ($properties) { foreach ($property in $properties.PSObject.Properties) {
        if ($property.Name -notmatch '^PS') { $values[$property.Name] = $property.Value }
      } }
      return $values
    }
    $backup = @($targets | ForEach-Object {
      [ordered]@{ key = $_.key; values = (Snapshot-Values (Get-RegistryProperties $_.key)); command = (Snapshot-Values (Get-RegistryProperties (Join-Path $_.key 'command'))) }
    })
    $backupFile = Join-Path $backupDir ((Get-Date -Format 'yyyyMMdd-HHmmss-ffff') + '.json')
    $backup | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $backupFile -Encoding UTF8
  }

  foreach ($target in @($targets)) {
    Set-MenuValue $target.key '(default)' $Label
    Set-MenuValue $target.key 'MUIVerb' $Label
    Set-MenuValue $target.key 'Icon' $iconPath
    Set-MenuValue $target.key 'MultiSelectModel' 'Single'
    Set-MenuValue $target.key 'MarustOwner' $Owner
    Set-MenuValue $target.key 'MarustContextMenuVersion' $Version
    Remove-MenuValue $target.key 'LegacyDisable'
    $commandKey = Join-Path $target.key 'command'
    Set-MenuValue $commandKey '(default)' $expectedCommand
  }

  if ($Action -eq 'repair') {
    $activeKeys = @($targets | ForEach-Object { $_.key })
    foreach ($candidate in @(Get-OwnedCandidates $targets)) {
      if ($activeKeys -contains $candidate) { continue }
      $properties = Get-RegistryProperties $candidate
      if ((Get-PropertyValue $properties 'MarustOwner') -eq $Owner) { Remove-MenuKey $candidate }
    }
  }

  Notify-Shell
  $states = @($targets | ForEach-Object { Get-MenuState $_ $expectedCommand $iconPath })
  if (-not $DryRun) {
    [void](New-Item -ItemType Directory -Path (Split-Path -Parent $RegistrationIndex) -Force)
    @($targets | ForEach-Object { $_.key }) | ConvertTo-Json | Set-Content -LiteralPath $RegistrationIndex -Encoding UTF8
  }
  $result = [ordered]@{
    ok = $true
    action = $Action
    dryRun = [bool]$DryRun
    menuId = $MenuId
    label = $Label
    entry = $entryPath
    node = $nodePath
    icon = $iconPath
    command = $expectedCommand
    targets = $states
    operations = @($Operations)
    changed = [bool]$Changed
  }
  Write-Result $result
  exit 0
} catch {
  $message = $_.Exception.Message
  if ($Json -or $DryRun) {
    ConvertTo-AsciiJson ([ordered]@{ ok = $false; action = $Action; dryRun = [bool]$DryRun; error = $message })
  } else {
    Write-Error $message
  }
  exit 1
}
