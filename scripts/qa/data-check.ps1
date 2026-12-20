param([string]$Exe, [string]$Doc, [string[]]$Expect = @())
# Read-only native check: open one file, print the status text, which control types exist, and
# whether each expected piece of text is visible. Skips if the app is already running.
$ErrorActionPreference = 'Stop'
# The account guard runs first. If it cannot even load or run, that refuses too (exit 5): nothing launches.
try { . (Join-Path $PSScriptRoot 'qa-account.ps1'); Assert-QaAccount }
catch { 'NOT_QA_ACCOUNT'; "The QA-account guard could not run ($($_.Exception.Message)), so nothing was launched."; exit 5 }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }
$failures = New-Object System.Collections.Generic.List[string]
$p = $null
try {
  $AE = [System.Windows.Automation.AutomationElement]
  $scope = [System.Windows.Automation.TreeScope]
  $before = [IO.File]::ReadAllBytes($Doc)
  $p = Start-Process -FilePath $Exe -ArgumentList ('"' + $Doc + '"') -PassThru
  $win = $null
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    $p.Refresh(); if ($p.HasExited) { break }
    $win = $AE::RootElement.FindFirst($scope::Children, (New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, $p.Id)))
    if ($win) { break }
  }
  $sw = [Diagnostics.Stopwatch]::StartNew(); $ready = $false
  $docCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::StatusBar)
  while ($sw.Elapsed.TotalSeconds -lt 30 -and -not $ready) { Start-Sleep -Milliseconds 500; if ($win.FindFirst($scope::Descendants, $docCond)) { $ready = $true } }
  "content_ready=$ready after_s=$([math]::Round($sw.Elapsed.TotalSeconds, 1))"
  Start-Sleep -Milliseconds 2500
  $all = $win.FindAll($scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $names = New-Object System.Collections.Generic.List[string]; $types = @{}
  foreach ($e in $all) {
    $t = $e.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
    $types[$t] = 1 + [int]$types[$t]
    if ($e.Current.Name) { $names.Add($e.Current.Name) }
  }
  $joined = ($names -join "`n")
  "types: " + (($types.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ' ')
  "status: " + (($names | Where-Object { $_ -match 'words|tokens|Saved|JSON|Plain text|Lines' } | Select-Object -Unique | Select-Object -First 4 | ForEach-Object { if ($_.Length -gt 110) { $_.Substring($_.Length - 110) } else { $_ } }) -join ' || ')
  "problems: " + (($names | Where-Object { $_ -match '(?i)line \d+|col(umn)? \d+|invalid|could not|expected' } | Select-Object -Unique | Select-Object -First 4 | ForEach-Object { if ($_.Length -gt 160) { $_.Substring(0, 160) } else { $_ } }) -join ' || ')
  foreach ($x in $Expect) {
    $visible = $joined.Contains($x)
    "expect [$x] visible=$visible"
    if (-not $visible) { $failures.Add("not visible: $x") }
  }
  $after = [IO.File]::ReadAllBytes($Doc)
  $unchanged = [System.Linq.Enumerable]::SequenceEqual([byte[]]$before, [byte[]]$after)
  "file_unchanged=$unchanged"
  if (-not $unchanged) { $failures.Add('opening the file changed it') }
} catch {
  $failures.Add("error: $($_.Exception.Message)")
}
# A window that stays open fails the check, as any error above does.
if (-not (Close-QaApp $p)) { $failures.Add('the window stayed open') }
# A printed False is not enough: run-all.ps1 judges each check by its exit code.
if ($failures.Count) { "CHECK_FAILED: $($failures -join '; ')"; exit 1 }
exit 0
