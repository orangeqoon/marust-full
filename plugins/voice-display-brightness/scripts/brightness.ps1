[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('probe', 'set')]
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

function Ensure-DdcHelper {
    if ('VoiceDisplayBrightness.Win32.DdcHelper' -as [type]) {
        return
    }

    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace VoiceDisplayBrightness.Win32 {
    public sealed class MonitorProbeItem {
        public string Id { get; set; }
        public string DeviceName { get; set; }
        public string Description { get; set; }
        public bool Primary { get; set; }
        public bool Supported { get; set; }
        public string Method { get; set; }
        public int MinRaw { get; set; }
        public int MaxRaw { get; set; }
        public int CurrentRaw { get; set; }
        public int CurrentPercent { get; set; }
        public int TargetRaw { get; set; }
        public int TargetPercent { get; set; }
        public bool Updated { get; set; }
        public string SkippedReason { get; set; }
        public int Win32Error { get; set; }
    }

    public static class DdcHelper {
        private const uint MONITORINFOF_PRIMARY = 0x00000001;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private struct PHYSICAL_MONITOR {
            public IntPtr hPhysicalMonitor;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string szPhysicalMonitorDescription;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT {
            public int left;
            public int top;
            public int right;
            public int bottom;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private struct MONITORINFOEX {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [DllImport("user32.dll")]
        private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool GetNumberOfPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, out uint pdwNumberOfPhysicalMonitors);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool GetPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, uint dwPhysicalMonitorArraySize, [Out] PHYSICAL_MONITOR[] pPhysicalMonitorArray);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool DestroyPhysicalMonitors(uint dwPhysicalMonitorArraySize, [In] PHYSICAL_MONITOR[] pPhysicalMonitorArray);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool GetMonitorBrightness(IntPtr hMonitor, out uint pdwMinimumBrightness, out uint pdwCurrentBrightness, out uint pdwMaximumBrightness);

        [DllImport("dxva2.dll", SetLastError = true)]
        private static extern bool SetMonitorBrightness(IntPtr hMonitor, uint dwNewBrightness);

        private static int RawToPercent(uint cur, uint min, uint max) {
            if (max <= min) {
                return 0;
            }
            double ratio = ((double)(cur - min)) * 100.0 / (double)(max - min);
            int pct = (int)Math.Round(ratio);
            if (pct < 0) return 0;
            if (pct > 100) return 100;
            return pct;
        }

        private static uint PercentToRaw(int percent, uint min, uint max) {
            if (max <= min) {
                return min;
            }
            if (percent <= 0) return min;
            if (percent >= 100) return max;
            double scaled = (double)min + ((double)(max - min) * ((double)percent / 100.0));
            long rounded = (long)Math.Round(scaled);
            if (rounded < (long)min) return min;
            if (rounded > (long)max) return max;
            return (uint)rounded;
        }

        public static List<MonitorProbeItem> RunDdc(bool applySet, int targetPercent, bool primaryOnly) {
            List<MonitorProbeItem> results = new List<MonitorProbeItem>();
            int displayIndex = 0;

            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdc, ref RECT rect, IntPtr data) {
                displayIndex++;
                MONITORINFOEX mi = new MONITORINFOEX();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                bool hasInfo = GetMonitorInfo(hMon, ref mi);
                string devName = hasInfo && !string.IsNullOrEmpty(mi.szDevice)
                    ? mi.szDevice
                    : ("DISPLAY#" + displayIndex);
                bool isPrimary = hasInfo && ((mi.dwFlags & MONITORINFOF_PRIMARY) != 0);

                uint count = 0;
                if (!GetNumberOfPhysicalMonitorsFromHMONITOR(hMon, out count) || count == 0) {
                    int err = Marshal.GetLastWin32Error();
                    results.Add(new MonitorProbeItem {
                        Id = devName + ":0",
                        DeviceName = devName,
                        Description = "Unknown Monitor",
                        Primary = isPrimary,
                        Supported = false,
                        Method = "ddc",
                        Updated = false,
                        SkippedReason = "no-physical-monitor",
                        Win32Error = err
                    });
                    return true;
                }

                PHYSICAL_MONITOR[] pms = new PHYSICAL_MONITOR[count];
                if (!GetPhysicalMonitorsFromHMONITOR(hMon, count, pms)) {
                    int err = Marshal.GetLastWin32Error();
                    results.Add(new MonitorProbeItem {
                        Id = devName + ":0",
                        DeviceName = devName,
                        Description = "Unknown Monitor",
                        Primary = isPrimary,
                        Supported = false,
                        Method = "ddc",
                        Updated = false,
                        SkippedReason = "physical-monitor-open-failed",
                        Win32Error = err
                    });
                    return true;
                }

                try {
                    for (uint i = 0; i < count; i++) {
                        PHYSICAL_MONITOR pm = pms[i];
                        uint min = 0, cur = 0, max = 0;
                        bool brOk = GetMonitorBrightness(pm.hPhysicalMonitor, out min, out cur, out max);
                        int brErr = brOk ? 0 : Marshal.GetLastWin32Error();

                        MonitorProbeItem item = new MonitorProbeItem {
                            Id = devName + ":" + i,
                            DeviceName = devName,
                            Description = string.IsNullOrEmpty(pm.szPhysicalMonitorDescription)
                                ? "Generic Monitor"
                                : pm.szPhysicalMonitorDescription.Trim(),
                            Primary = isPrimary,
                            Supported = brOk,
                            Method = "ddc",
                            MinRaw = brOk ? (int)min : 0,
                            MaxRaw = brOk ? (int)max : 0,
                            CurrentRaw = brOk ? (int)cur : 0,
                            CurrentPercent = brOk ? RawToPercent(cur, min, max) : 0,
                            TargetPercent = targetPercent,
                            Updated = false,
                            SkippedReason = brOk ? "" : "unsupported",
                            Win32Error = brErr
                        };

                        if (applySet && brOk) {
                            if (primaryOnly && !isPrimary) {
                                item.SkippedReason = "not-primary";
                            } else {
                                uint rawTarget = PercentToRaw(targetPercent, min, max);
                                item.TargetRaw = (int)rawTarget;
                                bool setOk = SetMonitorBrightness(pm.hPhysicalMonitor, rawTarget);
                                if (setOk) {
                                    item.Updated = true;
                                    item.CurrentRaw = (int)rawTarget;
                                    item.CurrentPercent = RawToPercent(rawTarget, min, max);
                                    item.SkippedReason = "";
                                    item.Win32Error = 0;
                                } else {
                                    item.Updated = false;
                                    item.Win32Error = Marshal.GetLastWin32Error();
                                    item.SkippedReason = "set-failed";
                                }
                            }
                        }

                        results.Add(item);
                    }
                } finally {
                    DestroyPhysicalMonitors(count, pms);
                }

                return true;
            }, IntPtr.Zero);

            return results;
        }
    }
}
'@ -Language CSharp
}

function Convert-MonitorItem {
    param([Parameter(Mandatory = $true)]$Item)
    return [pscustomobject]@{
        id             = [string]$Item.Id
        deviceName     = [string]$Item.DeviceName
        description    = [string]$Item.Description
        primary        = [bool]$Item.Primary
        supported      = [bool]$Item.Supported
        method         = [string]$Item.Method
        minRaw         = [int]$Item.MinRaw
        maxRaw         = [int]$Item.MaxRaw
        currentRaw     = [int]$Item.CurrentRaw
        currentPercent = [int]$Item.CurrentPercent
        targetRaw      = [int]$Item.TargetRaw
        targetPercent  = [int]$Item.TargetPercent
        updated        = [bool]$Item.Updated
        skippedReason  = [string]$Item.SkippedReason
        win32Error     = [int]$Item.Win32Error
    }
}

function Invoke-WmiMonitors {
    param(
        [bool]$ApplySet,
        [int]$TargetPercent,
        [bool]$PrimaryOnly,
        [bool]$HasDdcPrimary
    )

    $list = New-Object 'System.Collections.Generic.List[object]'
    try {
        $wmiReaders = @(Get-CimInstance -Namespace 'root/wmi' -ClassName 'WmiMonitorBrightness' -ErrorAction SilentlyContinue)
        if ($wmiReaders.Count -eq 0) {
            return @()
        }

        $wmiMethods = @()
        if ($ApplySet) {
            $wmiMethods = @(Get-CimInstance -Namespace 'root/wmi' -ClassName 'WmiMonitorBrightnessMethods' -ErrorAction SilentlyContinue)
        }

        $idx = 0
        foreach ($r in $wmiReaders) {
            $idx++
            $inst = [string]$r.InstanceName
            $cur = [int]$r.CurrentBrightness
            $isPrimaryGuess = (-not $HasDdcPrimary) -and ($idx -eq 1)

            $updated = $false
            $skippedReason = ''
            if ($ApplySet) {
                if ($PrimaryOnly -and (-not $isPrimaryGuess)) {
                    $skippedReason = 'not-primary'
                } else {
                    $targetMethod = $wmiMethods | Where-Object { [string]$_.InstanceName -eq $inst } | Select-Object -First 1
                    if ($null -ne $targetMethod) {
                        try {
                            Invoke-CimMethod -InputObject $targetMethod -MethodName 'WmiSetBrightness' -Arguments @{
                                Timeout    = [uint32]1
                                Brightness = [byte]$TargetPercent
                            } | Out-Null
                            $updated = $true
                            $cur = $TargetPercent
                        } catch {
                            $skippedReason = 'wmi-set-failed'
                        }
                    } else {
                        $skippedReason = 'wmi-method-missing'
                    }
                }
            }

            $list.Add([pscustomobject]@{
                id             = "WMI:$idx"
                deviceName     = $inst
                description    = 'Built-in Display (WMI)'
                primary        = $isPrimaryGuess
                supported      = $true
                method         = 'wmi'
                minRaw         = 0
                maxRaw         = 100
                currentRaw     = $cur
                currentPercent = $cur
                targetRaw      = $TargetPercent
                targetPercent  = $TargetPercent
                updated        = $updated
                skippedReason  = $skippedReason
                win32Error     = 0
            })
        }
    } catch {
        return @()
    }

    return @($list.ToArray())
}

try {
    Ensure-DdcHelper

    $applySet = ($Action -eq 'set')
    $targetPercent = 0
    if ($applySet) {
        $rawPercent = $env:VDB_PERCENT
        if ([string]::IsNullOrWhiteSpace($rawPercent) -or -not ($rawPercent -match '^\d{1,3}$')) {
            Write-JsonLine ([pscustomobject]@{
                ok      = $false
                status  = 'invalid-percent'
                error   = 'VDB_PERCENT must be an integer 0..100'
                monitors = @()
            })
            exit 0
        }
        $targetPercent = [int]$rawPercent
        if ($targetPercent -lt 0 -or $targetPercent -gt 100) {
            Write-JsonLine ([pscustomobject]@{
                ok      = $false
                status  = 'invalid-percent'
                error   = 'VDB_PERCENT out of range (0..100)'
                monitors = @()
            })
            exit 0
        }
    }

    $scope = if ($env:VDB_TARGET_SCOPE -eq 'primary') { 'primary' } else { 'all' }
    $primaryOnly = ($scope -eq 'primary')

    $ddcRaw = [VoiceDisplayBrightness.Win32.DdcHelper]::RunDdc($applySet, $targetPercent, $primaryOnly)
    $monitors = New-Object 'System.Collections.Generic.List[object]'
    $hasDdcPrimary = $false
    foreach ($item in $ddcRaw) {
        if ($item.Primary -and $item.Supported) {
            $hasDdcPrimary = $true
        }
        $monitors.Add((Convert-MonitorItem -Item $item))
    }

    $wmiList = @(Invoke-WmiMonitors -ApplySet $applySet -TargetPercent $targetPercent -PrimaryOnly $primaryOnly -HasDdcPrimary $hasDdcPrimary)
    foreach ($w in $wmiList) {
        $monitors.Add($w)
    }

    $allMonitors = @($monitors.ToArray())
    $updatedCount = @($allMonitors | Where-Object { $_.updated -eq $true }).Count
    $skippedCount = @($allMonitors | Where-Object { $_.updated -ne $true }).Count
    $supportedCount = @($allMonitors | Where-Object { $_.supported -eq $true }).Count

    if ($applySet) {
        Write-JsonLine ([pscustomobject]@{
            ok             = ($updatedCount -gt 0)
            status         = if ($updatedCount -gt 0) { 'executed' } else { 'no-supported-monitor' }
            percent        = $targetPercent
            targetScope    = $scope
            supportedCount = $supportedCount
            updatedCount   = $updatedCount
            skippedCount   = $skippedCount
            monitors       = $allMonitors
        })
    } else {
        Write-JsonLine ([pscustomobject]@{
            ok             = $true
            status         = 'probed'
            supportedCount = $supportedCount
            monitors       = $allMonitors
        })
    }
} catch {
    Write-JsonLine ([pscustomobject]@{
        ok       = $false
        status   = 'helper-error'
        error    = $_.Exception.Message
        monitors = @()
    })
    exit 1
}
