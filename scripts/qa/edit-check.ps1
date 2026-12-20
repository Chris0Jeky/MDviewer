param([string]$Exe, [string]$Doc)
# Native check of the Edit surface in the built app, through UI Automation: the document renders,
# the Edit button opens an editor that holds the file's source text, and closing Edit leaves the
# file byte-identical. Skips if the app is already running (single-instance).
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
. (Join-Path $PSScriptRoot 'qa-account.ps1')
Assert-QaAccount
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }
$AE = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
function ByType($win, $type) { return $win.FindAll($scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $type))) }
function Names($els) { return ((@($els) | ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique | Select-Object -First 12) -join ' | ') }
$before = [IO.File]::ReadAllBytes($Doc)
$p = Start-Process -FilePath $Exe -ArgumentList ('"' + $Doc + '"') -PassThru
$win = $null; $edit = $null
for ($i = 0; $i -lt 50 -and -not $edit; $i++) {
  Start-Sleep -Milliseconds 500
  $p.Refresh(); if ($p.HasExited) { break }
  $win = $AE::RootElement.FindFirst($scope::Children, (New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, $p.Id)))
  if (-not $win) { continue }
  foreach ($b in (ByType $win $CT::Button)) { if ($b.Current.Name -eq 'Edit') { $edit = $b; break } }
}
Start-Sleep -Milliseconds 1000
"buttons_before: " + (Names (ByType $win $CT::Button))
if (-not $edit) { 'NO_EDIT_BUTTON'; if (-not $p.HasExited) { [void]$p.CloseMainWindow() }; exit 4 }
$pat = $null
if ($edit.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) { $pat.Toggle(); 'edit: toggled' }
elseif ($edit.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $pat.Invoke(); 'edit: invoked' }
Start-Sleep -Milliseconds 3000
$edits = ByType $win $CT::Edit
$text = ''
foreach ($e in $edits) {
  $vp = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { if ($vp.Current.Value.Length -gt $text.Length) { $text = $vp.Current.Value } }
}
$holdsHeading = $text.Contains('# Native check')
$holdsTask = $text.Contains('- [ ] first task')
"editors=$($edits.Count) source_chars=$($text.Length) holds_heading=$holdsHeading holds_task=$holdsTask"
"buttons_in_edit: " + (Names (ByType $win $CT::Button))
$after = [IO.File]::ReadAllBytes($Doc)
$unchanged = [System.Linq.Enumerable]::SequenceEqual([byte[]]$before, [byte[]]$after)
"file_unchanged=$unchanged"
$failures = New-Object System.Collections.Generic.List[string]
if (-not $holdsHeading -or -not $holdsTask) { $failures.Add('the editor does not hold the source') }
if (-not $unchanged) { $failures.Add('opening Edit changed the file') }
if (-not $p.HasExited) { [void]$p.CloseMainWindow(); Start-Sleep -Seconds 3; $p.Refresh(); "closed=$($p.HasExited)" }
if (-not $p.HasExited) { 'window stayed open (an unsaved-changes prompt?)'; Stop-Process -Id $p.Id -Force; $failures.Add('the window stayed open') }
# A printed False is not enough: run-all.ps1 judges each check by its exit code.
if ($failures.Count) { "CHECK_FAILED: $($failures -join '; ')"; exit 1 }
