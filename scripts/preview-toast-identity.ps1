[CmdletBinding(SupportsShouldProcess)]
param([ValidateSet('Status', 'Plan', 'Register', 'Unregister')][string]$Action = 'Status')

$ErrorActionPreference = 'Stop'
# Deliberately fixed to the preview identity; no caller-supplied registry paths.
$appId = 'com.vismed.reminder.tauri.preview'
$keyPath = 'Software\Classes\AppUserModelId\' + $appId
$icon = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../resources/icon.png')).Path
$expected = [ordered]@{
    DisplayName = 'Reminder Tauri Preview'
    IconBackgroundColor = '0'
    IconUri = $icon
    ReminderPreviewRegistrationVersion = '1'
}
if ($Action -eq 'Plan') {
    [pscustomobject]@{ Hive = 'HKEY_CURRENT_USER'; Key = $keyPath; Values = $expected } | ConvertTo-Json
    return
}
$base = [Microsoft.Win32.Registry]::CurrentUser
$existing = $base.OpenSubKey($keyPath, $false)
if ($Action -eq 'Status') {
    try {
        [pscustomobject]@{ AppId = $appId; Registered = ($null -ne $existing); DisplayName = $(if ($existing) { $existing.GetValue('DisplayName') }) } | ConvertTo-Json
    } finally { if ($existing) { $existing.Dispose() } }
    return
}
if ($existing) {
    try {
        # Never overwrite or delete an identity created/modified by someone else.
        foreach ($name in $expected.Keys) {
            if ($existing.GetValue($name) -cne $expected[$name]) { throw "Existing preview registration differs: $name; left untouched" }
        }
        if ($existing.SubKeyCount -ne 0 -or $existing.ValueCount -ne $expected.Count) { throw 'Unexpected preview registration contents; left untouched' }
    } finally { $existing.Dispose() }
    if ($Action -eq 'Register') { Write-Output 'Preview identity already registered; no changes'; return }
    if ($PSCmdlet.ShouldProcess('HKCU\' + $keyPath, 'Remove owned preview registration')) { $base.DeleteSubKey($keyPath); Write-Output 'Removed preview identity only' }
} elseif ($Action -eq 'Unregister') {
    Write-Output 'Preview identity absent; no changes'
} elseif ($PSCmdlet.ShouldProcess('HKCU\' + $keyPath, 'Register preview notification identity')) {
    $key = $base.CreateSubKey($keyPath)
    try {
        foreach ($name in $expected.Keys) { $key.SetValue($name, $expected[$name], [Microsoft.Win32.RegistryValueKind]::String) }
    } finally { $key.Dispose() }
    Write-Output 'Registered preview identity only; undo with -Action Unregister'
}
