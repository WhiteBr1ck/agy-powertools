param(
    [int] $OwnerPid,
    [switch] $Check,
    [ValidateSet('enable', 'remove')]
    [string] $Login
)

$ErrorActionPreference = 'Stop'
if ($Login) {
    $runKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run', $true)
    if ($null -eq $runKey -and $Login -eq 'enable') {
        $runKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
    }
    if ($null -eq $runKey) { return }
    try {
        if ($Login -eq 'enable') {
            $runKey.SetValue('AgyPowertools.Tray', $env:AGY_POWERTOOLS_TRAY_LOGIN_COMMAND, [Microsoft.Win32.RegistryValueKind]::String)
        } else {
            $runKey.DeleteValue('AgyPowertools.Tray', $false)
        }
    } finally {
        $runKey.Dispose()
    }
    return
}
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -Path (Join-Path $PSScriptRoot 'windows-tray.cs') -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions
if (!$Check) {
    $iconPath = Join-Path $PSScriptRoot '..\assets\windows-tray.ico'
    exit ([AgyPowertools.WindowsTray]::Run($OwnerPid, $iconPath))
}
