<#
.SYNOPSIS
Installs the real MDviewer setup, uninstalls it, and checks what happens to crash-recovery copies (#197).
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-desktop-uninstall.ps1 -Setup MDviewer_1.0.0_x64-setup.exe
.NOTES
Owner decision 2026-12-20: the uninstaller asks whether to delete the recovery folder or keep it. Silent and
passive uninstalls cannot ask, so they keep it. The script installs, uninstalls and deletes the app's recovery
folder, so it refuses (exit 5) anywhere but a throw-away account: a hosted runner, Windows Sandbox or the QA
account (docs/WINDOWS_DESKTOP.md, "Protect the owner's state"). Exit 1 names the check that failed.
#>
param([Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = 'Stop'
try {
    . (Join-Path $PSScriptRoot 'qa/qa-account.ps1')
    # The signed-in account's own name; WDAGUtilityAccount cannot sign in outside Windows Sandbox.
    $user = [Environment]::UserName
    $throwAway = (Test-QaAccount) -or $user -eq 'WDAGUtilityAccount' -or ($user -eq 'runneradmin' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted')
} catch { $throwAway = $false }
if (-not $throwAway) { "NOT_A_THROW_AWAY_ACCOUNT: nothing was installed or deleted."; exit 5 }
# A junction on the way to the folder would lead the deletions into another account's data.
if (Get-QaReparsePoint (Join-Path (Get-QaAppDataPath) 'recovery')) { 'LINKED_APP_DATA: nothing was installed or deleted.'; exit 5 }

Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class SetupWindows {
    delegate bool Visit(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr state);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, int message, IntPtr w, IntPtr l);
    static string Text(IntPtr window) { var text = new StringBuilder(4096); GetWindowText(window, text, text.Capacity); return text.ToString(); }
    public static IntPtr[] Titled(string start) {
        var found = new List<IntPtr>();
        EnumWindows((window, state) => { if (IsWindowVisible(window) && Text(window).StartsWith(start)) found.Add(window); return true; }, IntPtr.Zero);
        return found.ToArray();
    }
    // The text of a message box, or null for any other window.
    public static string Message(IntPtr window) { var item = GetDlgItem(window, 0xFFFF); return item == IntPtr.Zero ? null : Text(item); }
    public static bool Press(IntPtr window, int button) {
        var item = GetDlgItem(window, button);
        return item != IntPtr.Zero && IsWindowEnabled(item) && PostMessage(item, 0x00F5, IntPtr.Zero, IntPtr.Zero); // BM_CLICK
    }
}
'@
$ButtonYes = 6; $ButtonNo = 7; $ButtonNext = 1; $ButtonOk = 2
$data = Get-QaAppDataPath
$recovery = Join-Path $data 'recovery'
$installed = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'MDviewer'
$copy = Join-Path $recovery ('p-' + ('a' * 32) + '.bin')
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }

# Nothing that is already there is written over, uninstalled or deleted.
$registered = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MDviewer' # an installation in any folder
if ((Test-Path -LiteralPath $registered) -or (Test-Path -LiteralPath $installed) -or (Test-Path -LiteralPath $recovery) -or (Test-Path -LiteralPath (Join-Path $data 'library.json'))) { "ALREADY_USED: uninstall MDviewer and clear $data first."; exit 5 }

function Assert-That([bool]$Condition, [string]$What) { if (-not $Condition) { [Console]::Out.WriteLine("CHECK_FAILED: $What"); exit 1 } }
function Get-Copies { return @(Get-ChildItem -LiteralPath $recovery -Force -ErrorAction SilentlyContinue | ForEach-Object Name) }
function Reset-Copies {
    [void][IO.Directory]::CreateDirectory($recovery)
    [IO.File]::WriteAllText($copy, 'invented unsaved text')
    [IO.File]::WriteAllText((Join-Path $recovery 'manifest.json'), '{"version":1,"generation":1,"entries":[]}')
    [IO.File]::WriteAllText((Join-Path $recovery 'recovery.lock'), '')
}
function Install-App {
    Start-Process -FilePath (Resolve-Path -LiteralPath $Setup).Path -ArgumentList '/S' -Wait
    Assert-That (Test-Path -LiteralPath (Join-Path $installed 'mdviewer.exe')) 'the silent setup installed the app'
}
# Runs the real uninstaller, answers its questions and returns the messages it showed.
function Uninstall-App([string[]]$Arguments, [int]$Answer) {
    $start = @{ FilePath = (Join-Path $installed 'uninstall.exe') }
    if ($Arguments) { $start.ArgumentList = $Arguments }
    Start-Process @start
    $messages = @()
    $answered = @{} # a box that is slow to close is seen, and pressed, again: one message
    $gone = 0
    $clock = [Diagnostics.Stopwatch]::StartNew()
    # The uninstaller runs from a copy in the temp folder, so its windows are found by title.
    while ($clock.Elapsed.TotalSeconds -lt 60 -and $gone -lt 8) {
        Start-Sleep -Milliseconds 250
        $windows = @([SetupWindows]::Titled('MDviewer'))
        $removed = -not (Test-Path -LiteralPath (Join-Path $installed 'uninstall.exe'))
        if (-not $windows.Count -and $removed) { $gone += 1; continue }
        $gone = 0
        foreach ($window in $windows) {
            $message = [SetupWindows]::Message($window)
            if ($message) {
                if (-not $answered[$window]) { $messages += $message; $answered[$window] = $true }
                $button = if ($message -like '*Delete these copies now?*') { $Answer } else { $ButtonOk }
                [void][SetupWindows]::Press($window, $button)
                Start-Sleep -Milliseconds 500
            } elseif ($windows.Count -eq 1) { [void][SetupWindows]::Press($window, $ButtonNext) }
        }
    }
    Assert-That ($gone -ge 8) "the uninstaller finished within 60 s (messages: $($messages -join ' | '))"
    return ,$messages
}

Install-App; Reset-Copies
$shown = Uninstall-App @('/S') 0
Assert-That ($shown.Count -eq 0 -and (Get-Copies).Count -eq 3) "a silent uninstall asks nothing and keeps the copies ($($shown.Count) messages, $(Get-Copies))"

Install-App; Reset-Copies
$shown = Uninstall-App @() $ButtonNo
Assert-That ($shown.Count -eq 1 -and $shown[0].Contains($recovery)) "the uninstaller asks once and names the folder ($($shown -join ' | '))"
Assert-That ((Get-Copies).Count -eq 3) "No keeps the copies ($(Get-Copies))"

Install-App; Reset-Copies
$library = Join-Path $data 'library.json'
[IO.File]::WriteAllText($library, '{}')
$shown = Uninstall-App @() $ButtonYes
Assert-That ($shown.Count -eq 1 -and -not (Test-Path -LiteralPath $recovery)) "Yes deletes the folder ($($shown -join ' | '); $(Get-Copies))"
Assert-That (Test-Path -LiteralPath $library) 'Yes deletes only the recovery folder'
Remove-Item -LiteralPath $library -Force

Install-App; Reset-Copies
$others = 'manifest.tmp-notes', 'p-notes.bin', ('P-' + ('c' * 32) + '.BIN'), ('p-' + ('z' * 32) + '.bin')
foreach ($name in $others) { [IO.File]::WriteAllText((Join-Path $recovery $name), 'not one of our names') }
[IO.File]::WriteAllText((Join-Path $recovery ('manifest.tmp-' + ('b' * 32))), 'ours')
$shown = Uninstall-App @() $ButtonYes
Assert-That ((@(Get-Copies) | Sort-Object) -join ',' -eq (($others | Sort-Object) -join ',') -and $shown.Count -eq 2) "Yes deletes only the app's own names and says what is left ($($shown -join ' | '); $(Get-Copies))"
foreach ($name in $others) { Remove-Item -LiteralPath (Join-Path $recovery $name) -Force }; Remove-Item -LiteralPath $recovery -Force

# A copy another program holds: the manifest names nothing any more, so a new installation deletes it.
Install-App; Reset-Copies
[IO.File]::WriteAllText((Join-Path $recovery 'manifest.json'), '{"version":1,"generation":7,"entries":["invented"]}')
$held = [IO.File]::Open($copy, 'Open', 'Read', 'None')
$shown = Uninstall-App @() $ButtonYes
$held.Dispose()
$manifest = [IO.File]::ReadAllText((Join-Path $recovery 'manifest.json')) | ConvertFrom-Json
Assert-That ($shown.Count -eq 2 -and (Test-Path -LiteralPath $copy) -and @($manifest.entries).Count -eq 0) "Yes leaves a held copy unnamed and says so ($($shown -join ' | '); $(Get-Copies))"
Remove-Item -LiteralPath $recovery -Recurse -Force

# A folder that leads elsewhere: nothing behind the link is deleted.
Install-App; Reset-Copies
$real = Join-Path $data ('elsewhere-' + [guid]::NewGuid().ToString('N')) # never an existing folder
Move-Item -LiteralPath $recovery -Destination $real
[void](New-Item -ItemType Junction -Path $recovery -Target $real)
$shown = Uninstall-App @() $ButtonYes
Assert-That ((Get-ChildItem -LiteralPath $real -Force).Count -eq 3 -and $shown.Count -eq 2) "Yes deletes nothing through a link ($($shown -join ' | '))"
[IO.Directory]::Delete($recovery); Remove-Item -LiteralPath $real -Recurse -Force

Install-App
$shown = Uninstall-App @() $ButtonYes
Assert-That ($shown.Count -eq 0) "nothing is asked without copies ($($shown -join ' | '))"
'PASSED: silent keeps, No keeps, Yes deletes only our copies and nothing through a link, nothing asked without copies'
exit 0
