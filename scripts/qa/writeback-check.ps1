param([string]$Exe, [string]$Doc)
# Native check of Actionable Markdown write-back in the built app, through UI Automation:
# toggle the first checkbox, confirm the file changed by exactly that one character, then Undo
# and confirm the file is byte-identical to the original. Skips if the app is already running.
$ErrorActionPreference = 'Stop'
# The account guard runs first. If it cannot even load or run, that refuses too (exit 5): nothing launches.
try { . (Join-Path $PSScriptRoot 'qa-account.ps1'); Assert-QaAccount }
catch { 'NOT_QA_ACCOUNT'; "The QA-account guard could not run ($($_.Exception.Message)), so nothing was launched."; exit 5 }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
# run-all.ps1 runs this three times in one process: define the helper type once.
if (-not ('Fg' -as [type])) {
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
}
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }
$AE = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
$latin = [Text.Encoding]::GetEncoding(28591)
function Same([byte[]]$a, [byte[]]$b) { return [System.Linq.Enumerable]::SequenceEqual($a, $b) }
function Foreground([int]$procId) { $o = 0; [void][Fg]::GetWindowThreadProcessId([Fg]::GetForegroundWindow(), [ref]$o); return ($o -eq $procId) }
function FindAll($win, $type) { return $win.FindAll($scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $type))) }

$failures = New-Object System.Collections.Generic.List[string]
$p = $null
try {
  $before = [IO.File]::ReadAllBytes($Doc)
  $s = $latin.GetString($before); $at = $s.IndexOf('[ ]')
  $expected = $latin.GetBytes($s.Remove($at, 3).Insert($at, '[x]'))

  $p = Start-Process -FilePath $Exe -ArgumentList ('"' + $Doc + '"') -PassThru
  $win = $null; $boxes = $null
  for ($i = 0; $i -lt 50; $i++) {
    Start-Sleep -Milliseconds 500
    $p.Refresh(); if ($p.HasExited) { break }
    $win = $AE::RootElement.FindFirst($scope::Children, (New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, $p.Id)))
    if (-not $win) { continue }
    $boxes = FindAll $win $CT::CheckBox
    if ($boxes.Count -ge 2) { break }
  }
  "checkboxes=$($boxes.Count) names=" + ((@($boxes) | ForEach-Object { $_.Current.Name }) -join ' | ')
  if (-not $boxes -or $boxes.Count -lt 1) { throw 'NO_CHECKBOX: no checkbox was found' }
  $cb = $boxes[0]

  # 1) the assistive-technology route: UIA Toggle or Invoke
  $pat = $null; $how = 'none'
  if ($cb.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) { $pat.Toggle(); $how = 'toggle' }
  elseif ($cb.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $pat.Invoke(); $how = 'invoke' }
  Start-Sleep -Milliseconds 2000
  $after = [IO.File]::ReadAllBytes($Doc)
  "uia_$how wrote=$(-not (Same $after $before)) byte_exact=$(Same $after $expected)"

  # 2) if that wrote nothing: a real key press, only when our window is in front
  if (Same $after $before) {
    $cb.SetFocus(); Start-Sleep -Milliseconds 400
    if (Foreground $p.Id) {
      [System.Windows.Forms.SendKeys]::SendWait(' '); Start-Sleep -Milliseconds 2000
      $after = [IO.File]::ReadAllBytes($Doc)
      "space_key wrote=$(-not (Same $after $before)) byte_exact=$(Same $after $expected)"
    } else { 'space_key skipped: window not in front' }
  }

  if (-not (Same $after $expected)) { $failures.Add('the toggle did not write exactly one character') }

  # 3) Undo, if the change was written
  if (Same $after $expected) {
    $undo = $null
    foreach ($b in (FindAll $win $CT::Button)) { if ($b.Current.Name -like 'Undo*') { $undo = $b; break } }
    if ($undo) {
      $ip = $null
      if ($undo.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke() }
      Start-Sleep -Milliseconds 2000
      $back = [IO.File]::ReadAllBytes($Doc)
      if (-not (Same $back $before)) {
        $undo.SetFocus(); Start-Sleep -Milliseconds 400
        if (Foreground $p.Id) { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep -Milliseconds 2000; $back = [IO.File]::ReadAllBytes($Doc); 'undo used a real Enter key' }
      }
      "undo restored_original=$(Same $back $before)"
      if (-not (Same $back $before)) { $failures.Add('Undo did not restore the original bytes') }
    } else { 'undo button not found'; $failures.Add('undo button not found') }
  }
} catch {
  $failures.Add("error: $($_.Exception.Message)")
}
# A window that stays open fails the check, as any error above does.
if (-not (Close-QaApp $p)) { $failures.Add('the window stayed open') }
# A printed False is not enough: run-all.ps1 judges each check by its exit code.
if ($failures.Count) { "CHECK_FAILED: $($failures -join '; ')"; exit 1 }
exit 0
