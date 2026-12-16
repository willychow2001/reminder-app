[CmdletBinding()]
param(
    [switch]$Install,
    [string]$InstallerPath = '',
    [string]$ReportOut = ''
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($InstallerPath)) {
    $InstallerPath = Join-Path $PSScriptRoot '..\release\Reminder Setup 0.1.0.exe'
}
$perUserProgramsRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs'))
$installedExe = $null
$shortcutPath = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Reminder.lnk'
$liveReport = Join-Path $env:TEMP 'reminder-phase1-live.json'
$reopenReport = Join-Path $env:TEMP 'reminder-phase1-reopen.json'
$previousVerify = $env:REMINDER_PHASE1_VERIFY
$liveProcess = $null
$summary = [ordered]@{
    installedExe = $installedExe
    shortcutExists = $false
    shortcutAppUserModelId = $null
    windowsNotificationSettings = $null
    liveReport = $null
    reopenReport = $null
    secondInstanceExitCode = $null
    allChecksPassed = $false
    error = $null
}

function Read-OptionalRegistryState([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        return [ordered]@{ path = $Path; present = $false; values = $null }
    }
    $values = [ordered]@{}
    $key = Get-Item -LiteralPath $Path
    try {
        foreach ($name in $key.GetValueNames()) {
            $values[$name] = $key.GetValue($name)
        }
    }
    finally { $key.Close() }
    return [ordered]@{ path = $Path; present = $true; values = $values }
}

function Read-JsonReport([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        # A writer may still be replacing or flushing the report; retry on the next poll.
        try { return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json) }
        catch { return $null }
    }
    return $null
}

try {
    # Step 1: Installation is explicitly opt-in.
    if ($Install) {
        if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) {
            throw "Installer does not exist: $InstallerPath"
        }
        $installer = Start-Process -FilePath $InstallerPath -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
        try {
            if ($installer.ExitCode -ne 0) { throw "Installer exited with code $($installer.ExitCode)." }
        }
        finally { $installer.Dispose() }
    }

    # Step 2: Only the per-user installed application referenced by the Start Menu shortcut satisfies this gate.
    $summary.shortcutExists = Test-Path -LiteralPath $shortcutPath -PathType Leaf
    if (-not $summary.shortcutExists) { throw "Start Menu shortcut does not exist: $shortcutPath" }
    $wshShell = New-Object -ComObject WScript.Shell
    try {
        $shortcutObj = $wshShell.CreateShortcut($shortcutPath)
        $installedExe = $shortcutObj.TargetPath
        if ([string]::IsNullOrWhiteSpace($installedExe)) {
            throw "Start Menu shortcut has no TargetPath: $shortcutPath"
        }
        $installedExe = [IO.Path]::GetFullPath($installedExe)
        $summary.installedExe = $installedExe
        if (-not $installedExe.StartsWith($perUserProgramsRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Installed executable is not inside per-user Programs directory ($perUserProgramsRoot): $installedExe"
        }
    }
    finally {
        if ($null -ne $shortcutObj -and [System.Runtime.InteropServices.Marshal]::IsComObject($shortcutObj)) {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcutObj)
        }
        if ($null -ne $wshShell -and [System.Runtime.InteropServices.Marshal]::IsComObject($wshShell)) {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($wshShell)
        }
    }
    if (-not (Test-Path -LiteralPath $installedExe -PathType Leaf)) {
        throw "Installed executable does not exist: $installedExe"
    }

    # Step 3: Read PKEY_AppUserModel_ID from the shortcut's native property store.
    if (-not ('ReminderPhase1.ShortcutProperties' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace ReminderPhase1 {
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PropertyKey {
        public Guid FormatId;
        public uint PropertyId;
    }

    // Includes the full counted-array union size on both x86 and x64.
    [StructLayout(LayoutKind.Sequential)]
    public struct PropVariant {
        public ushort VariantType;
        public ushort Reserved1;
        public ushort Reserved2;
        public ushort Reserved3;
        public IntPtr Value;
        public IntPtr Extra;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
        [PreserveSig] int Commit();
    }

    public static class ShortcutProperties {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
        static extern int SHGetPropertyStoreFromParsingName(
            string path, IntPtr bindContext, uint flags, ref Guid iid,
            [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);

        [DllImport("ole32.dll", PreserveSig = true)]
        static extern int PropVariantClear(ref PropVariant value);

        public static string ReadAppUserModelId(string path) {
            IPropertyStore store = null;
            PropVariant value = new PropVariant();
            try {
                Guid iid = typeof(IPropertyStore).GUID;
                Marshal.ThrowExceptionForHR(SHGetPropertyStoreFromParsingName(
                    path, IntPtr.Zero, 0, ref iid, out store));
                PropertyKey key = new PropertyKey {
                    FormatId = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"),
                    PropertyId = 5
                };
                Marshal.ThrowExceptionForHR(store.GetValue(ref key, out value));
                if (value.VariantType == 0) return null;
                if (value.VariantType != 31)
                    throw new InvalidOperationException("AppUserModelID is not VT_LPWSTR.");
                return Marshal.PtrToStringUni(value.Value);
            }
            finally {
                PropVariantClear(ref value);
                if (store != null && Marshal.IsComObject(store)) Marshal.FinalReleaseComObject(store);
            }
        }
    }
}
'@
    }
    $summary.shortcutAppUserModelId = [ReminderPhase1.ShortcutProperties]::ReadAppUserModelId($shortcutPath)
    if ($summary.shortcutAppUserModelId -cne 'com.vismed.reminder') {
        throw "Shortcut AppUserModelID mismatch: '$($summary.shortcutAppUserModelId)'."
    }

    $focusAssistKeys = @()
    $cloudStoreRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CloudStore\Store\Cache\DefaultAccount'
    if (Test-Path -LiteralPath $cloudStoreRoot) {
        $focusAssistKeys = @(
            Get-ChildItem -LiteralPath $cloudStoreRoot -ErrorAction SilentlyContinue |
                Where-Object { $_.PSChildName -like '*quiet*' } |
                ForEach-Object { Read-OptionalRegistryState $_.PSPath }
        )
    }

    # Step 4: Capture notification controls without changing Windows settings.
    $summary.windowsNotificationSettings = [ordered]@{
        pushNotifications = Read-OptionalRegistryState 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications'
        appNotifications = Read-OptionalRegistryState 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\com.vismed.reminder'
        quietHours = Read-OptionalRegistryState 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\QuietHours'
        focusAssist = $focusAssistKeys
        quietHoursPolicy = Read-OptionalRegistryState 'HKCU:\Software\Policies\Microsoft\Windows\CurrentVersion\QuietHours'
    }

    # Step 5: Keep the first instance alive until a second instance focuses it.
    foreach ($path in @($liveReport, $reopenReport)) {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
    }
    $env:REMINDER_PHASE1_VERIFY = '1'
    $liveProcess = Start-Process -FilePath $installedExe -ArgumentList @('--phase1-verify=live', ('--report="{0}"' -f $liveReport)) -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $probeTaskId = $null
    do {
        $live = Read-JsonReport $liveReport
        if ($null -ne $live) {
            $summary.liveReport = $live
            $probeTaskId = $live.probeTaskId
            if (-not $probeTaskId) { $probeTaskId = $live.sqliteProbe.probeTaskId }
            if ($probeTaskId) { break }
        }
        if ($liveProcess.HasExited) { throw 'Live verification exited before publishing a probeTaskId.' }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $probeTaskId) { throw 'Timed out after 20 seconds waiting for live probeTaskId.' }
    # The task ID becomes a command argument; accept only the app-generated UUID contract.
    $parsedTaskId = [Guid]::Empty
    if (-not [Guid]::TryParse([string]$probeTaskId, [ref]$parsedTaskId)) {
        throw 'Live report probeTaskId is not a UUID.'
    }

    $second = Start-Process -FilePath $installedExe -ArgumentList '--phase1-second-instance-ping' -WindowStyle Hidden -Wait -PassThru
    try { $summary.secondInstanceExitCode = $second.ExitCode }
    finally { $second.Dispose() }
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    $focused = $false
    do {
        $live = Read-JsonReport $liveReport
        if ($null -ne $live) {
            $summary.liveReport = $live
            $focused = $live.singleInstance.secondInstanceFocusCount -ge 1
        }
        if ($focused -and $liveProcess.HasExited) { break }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $focused) { throw 'Second instance did not update the focus count within 15 seconds.' }
    if (-not $liveProcess.HasExited) { throw 'Live verification did not exit within 15 seconds.' }
    $liveProcess.WaitForExit()
    if ($liveProcess.ExitCode -ne 0) { throw "Live verification exited with code $($liveProcess.ExitCode)." }
    if ($summary.secondInstanceExitCode -ne 0) { throw "Second instance exited with code $($summary.secondInstanceExitCode)." }

    $reopen = Start-Process -FilePath $installedExe -ArgumentList @('--phase1-verify=reopen', ('--expect-task-id="{0}"' -f $probeTaskId), ('--report="{0}"' -f $reopenReport)) -WindowStyle Hidden -Wait -PassThru
    try {
        $summary.reopenReport = Read-JsonReport $reopenReport
        if ($reopen.ExitCode -ne 0) { throw "Reopen verification exited with code $($reopen.ExitCode)." }
        if ($null -eq $summary.reopenReport -or $summary.reopenReport.found -ne $true) {
            throw 'Reopen verification did not confirm the persisted task.'
        }
    }
    finally { $reopen.Dispose() }

    if ($summary.liveReport.isPackaged -ne $true) {
        throw 'Live verification did not run as a packaged Electron build (isPackaged != true).'
    }
    if ($summary.liveReport.sqliteProbe.ok -ne $true) {
        throw "SQLite probe failed: $($summary.liveReport.sqliteProbe.error)"
    }
    if ($summary.liveReport.backupProbe.ok -ne $true) {
        throw "Backup/restore equivalence probe failed: $($summary.liveReport.backupProbe.error)"
    }
    if ($summary.liveReport.safeStorageProbe.asyncApiPresent -ne $true -or $summary.liveReport.safeStorageProbe.ok -ne $true) {
        throw "Async safeStorage probe failed: $($summary.liveReport.safeStorageProbe.error)"
    }
    if ($summary.liveReport.toastProbe.supported -ne $true -or $summary.liveReport.toastProbe.shown -ne $true) {
        throw "Windows toast probe failed (supported=$($summary.liveReport.toastProbe.supported), shown=$($summary.liveReport.toastProbe.shown), error=$($summary.liveReport.toastProbe.failedError))."
    }
    if ($summary.reopenReport.fieldsEquivalent -ne $true) {
        throw 'Reopen verification did not confirm field equivalence across restart.'
    }

    $summary.allChecksPassed = $true
}
catch {
    $summary.error = $_.Exception.Message
}
finally {
    if ($null -ne $liveProcess) {
        try {
            if (-not $liveProcess.HasExited) {
                [void]$liveProcess.CloseMainWindow()
                if (-not $liveProcess.WaitForExit(2000)) {
                    $liveProcess.Kill()
                    $liveProcess.WaitForExit()
                }
            }
        }
        catch {
            $summary.allChecksPassed = $false
            $summary.error = "$($summary.error) Process cleanup failed: $($_.Exception.Message)"
        }
        finally { $liveProcess.Dispose() }
    }
    $env:REMINDER_PHASE1_VERIFY = $previousVerify
    foreach ($path in @($liveReport, $reopenReport)) {
        try {
            if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
        }
        catch {
            $summary.allChecksPassed = $false
            $summary.error = "$($summary.error) Temporary report cleanup failed: $($_.Exception.Message)"
        }
    }
}

# Step 6: Preserve the parsed evidence even though temporary reports were removed.
if (-not [string]::IsNullOrWhiteSpace($ReportOut)) {
    try {
        $outputPath = [IO.Path]::GetFullPath($ReportOut)
        $parent = Split-Path -Parent $outputPath
        if (-not (Test-Path -LiteralPath $parent)) {
            [void](New-Item -ItemType Directory -Path $parent -Force)
        }
        $summary | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $outputPath -Encoding UTF8
    }
    catch {
        $summary.allChecksPassed = $false
        $summary.error = "$($summary.error) Summary write failed: $($_.Exception.Message)"
    }
}
$summary | ConvertTo-Json -Depth 30 -Compress | Write-Output
if ($summary.allChecksPassed) { exit 0 }
exit 1
