param([string]$Exe)
# Runs every native UI Automation check against one built exe, on copies of the invented
# fixtures in native-check/. Follows docs/WINDOWS_DESKTOP.md, "Protect the owner's state": it runs
# only in the separate Windows QA account (qa-account.ps1) and refuses anywhere else. It never
# moves, copies or deletes app data outside that account. In the QA account the app data is QA
# state: it is cleared before and after the run so no earlier session is restored.
# Exit codes: 0 every check passed and QA state was cleared; 1 the run itself failed (an error
# escaped, or the temp work folder could not be removed); 3 an mdviewer is running; 4 an older
# version of this script left the owner's state in the temp folder; 5 not the QA account; 6 QA
# state could not be cleared (or the app stayed open, or a folder to clean or a fixture is a
# junction or link, or behind one); 7 a check failed or skipped.
$ErrorActionPreference = 'Stop'
# The account guard runs before anything else, the leftover-backup check included. If it cannot
# even load or run, that refuses too (exit 5): nothing is read, launched or deleted.
try { . (Join-Path $PSScriptRoot 'qa-account.ps1'); Assert-QaAccount }
catch { 'NOT_QA_ACCOUNT'; "The QA-account guard could not run ($($_.Exception.Message)), so nothing was launched or deleted."; exit 5 }

$S = $PSScriptRoot
# From the signed-in account, not $env:LOCALAPPDATA (qa-account.ps1 says why).
$appData = Get-QaAppDataPath
$stateNames = @('library.json', 'index.db', 'index.db-wal', 'index.db-shm', 'recovery.json')
# Crash-recovery copies (#197): a folder of the app's own files, never a link.
$stateFolders = @('recovery')
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }

# Older versions of this script moved the owner's library aside into the temp folder. If one was
# interrupted, those bytes are the owner's only copy: report them and touch nothing.
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) 'mdviewer-qa-native'
$legacy = @((Join-Path $tempRoot 'owner-state.before-run'), (Join-Path $tempRoot 'library.before-run.json'))
foreach ($path in $legacy) {
  $reparse = Get-QaReparsePoint $path
  if ($reparse) { 'REPARSE_POINT'; "Refused: $reparse is a junction or link, so nothing under it is read or deleted."; exit 6 }
  if (-not (Test-Path -LiteralPath $path)) { continue }
  if ((Test-Path -LiteralPath $path -PathType Container) -and -not (Get-ChildItem -LiteralPath $path -Force)) {
    # An empty backup folder from an older version holds nothing; it must not block later runs.
    # Deleting it non-recursively removes nothing else even if it filled up meanwhile.
    [IO.Directory]::Delete($path, $false)
    "removed an empty leftover backup folder: $path"
    continue
  }
  'OUTSTANDING_BACKUP'
  "An older version of this script left the owner's MDviewer state at $path. For the owner only: close MDviewer, move those files back to $appData by hand, then delete $path. Agents do not touch either folder."
  exit 4
}

# QA state only (this is the QA account): clear it so no earlier run's session is restored.
# A junction or link on the app-data path or on a state file is refused: the delete could follow it
# to the owner's folder.
function Clear-QaState {
  $reparse = Get-QaReparsePoint $appData
  if ($reparse) { Write-Host "refused to clear QA state: $reparse is a junction or link"; return $false }
  $ok = $true
  foreach ($name in $stateNames) {
    $live = Join-Path $appData $name
    $reparse = Get-QaReparsePoint $live
    if ($reparse) { Write-Host "${name}: refused, $reparse is a junction or link"; $ok = $false; continue }
    if (-not (Test-Path -LiteralPath $live)) { continue }
    try { Remove-Item -LiteralPath $live -Force -ErrorAction Stop }
    catch { Write-Host "${name}: could not be cleared: $($_.Exception.Message)"; $ok = $false }
  }
  foreach ($name in $stateFolders) {
    $live = Join-Path $appData $name
    $reparse = Get-QaReparsePoint $live
    if ($reparse) { Write-Host "${name}: refused, $reparse is a junction or link"; $ok = $false; continue }
    if (-not (Test-Path -LiteralPath $live)) { continue }
    # [IO.Directory]::Delete removes a link found inside the folder without following it.
    try { [IO.Directory]::Delete($live, $true) }
    catch { Write-Host "${name}: could not be cleared: $($_.Exception.Message)"; $ok = $false }
  }
  return $ok
}
if (-not (Clear-QaState)) { 'QA_STATE_NOT_CLEARED'; exit 6 }

# An mdviewer in another signed-in session (the owner's) is not this run's.
$session = (Get-Process -Id $PID).SessionId
function Test-OwnAppRunning {
  return [bool](Get-Process -Name mdviewer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session })
}

# The temp work folder holds only copies of the fixtures. It is refused if it, or any folder above
# it, is a junction or link, and is deleted with [IO.Directory]::Delete, which removes a link found
# inside it without following it.
$work = Join-Path $tempRoot 'native-run'
function Remove-WorkFolder {
  if (Get-QaReparsePoint $work) { return $false }
  if (Test-Path -LiteralPath $work) { [IO.Directory]::Delete($work, $true) }
  return $true
}
function Doc($n) { return (Join-Path $work $n) }
# The first problem in a fixture folder, or $null: the folder or any part above it is a junction or
# link, or an entry in it is a link or a folder (the fixtures are plain files).
function Get-StagingProblem([string]$Folder) {
  $reparse = Get-QaReparsePoint $Folder
  if ($reparse) { return "$reparse is a junction or link" }
  foreach ($entry in [IO.Directory]::GetFileSystemEntries($Folder)) {
    $reparse = Get-QaReparsePoint $entry
    if ($reparse) { return "$reparse is a junction or link" }
    if ([IO.Directory]::Exists($entry)) { return "$entry is a folder, not a fixture file" }
  }
  return $null
}
# Checked before the run starts, so nothing is launched or deleted under a link (exit 6).
$reparse = Get-QaReparsePoint $work
if ($reparse) { 'REPARSE_POINT'; "Refused: $reparse is a junction or link, so the temp work folder under it is not used or deleted."; exit 6 }

$failed = New-Object System.Collections.Generic.List[string]
# Each check's exit code decides; an error the check did not catch fails it too, and the run goes on.
function Invoke-Check([string]$Label, [string]$Script, [hashtable]$Arguments) {
  "=== $Label"
  $global:LASTEXITCODE = 0
  try { & (Join-Path $S $Script) @Arguments }
  catch { $failed.Add("$Label (error: $($_.Exception.Message))"); $global:LASTEXITCODE = 0; return }
  if ($global:LASTEXITCODE -ne 0) { $failed.Add("$Label (exit $global:LASTEXITCODE)") }
  $global:LASTEXITCODE = 0
}
function Invoke-DataCheck([string]$Name, [string[]]$Expect) {
  Invoke-Check "data $Name" 'data-check.ps1' @{ Exe = $Exe; Doc = (Doc $Name); Expect = $Expect }
}

$exitCode = 0
try {
  # Every fixture is checked before it is copied, and the copies once more before any is opened.
  $source = Join-Path $S 'native-check'
  $problem = if (-not (Remove-WorkFolder)) { "$work is behind a junction or link" } else { Get-StagingProblem $source }
  if (-not $problem) {
    New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
    Copy-Item -LiteralPath $source -Destination $work -Recurse
    $problem = Get-StagingProblem $work
  }
  if ($problem) {
    'REPARSE_POINT'
    "Refused: $problem, so no fixture was opened."
    $exitCode = 6
  } else {
    foreach ($name in 'lf.md', 'crlf.md', 'run-card.md') {
      Invoke-Check "writeback $name" 'writeback-check.ps1' @{ Exe = $Exe; Doc = (Doc $name) }
    }
    Invoke-Check 'edit lf.md' 'edit-check.ps1' @{ Exe = $Exe; Doc = (Doc 'lf.md') }
    Invoke-DataCheck 'config.json' 'docs-sweep', '1234567890123456789', '1.0', 'collect', 'running', 'Keep it short', '<b>bold</b>', '# not a heading - [ ] not a task', 'nightly', '(2026-11-12'
    Invoke-DataCheck 'chat.jsonl' 'Please list the open items.', 'Fix the footer', 'Update the changelog', 'ReadFile', 'Both are confirmed in the file.', 'Check the tracker first.'
    Invoke-DataCheck 'notes.txt' '# not a heading', '- [ ] not a task', '    indented line', '**not bold**'
    Invoke-DataCheck 'broken.json' 'broken', 'items'
    Invoke-DataCheck 'workflow.yml' 'ubuntu-latest', 'npm ci', 'actions/checkout@v5', 'npm run typecheck', 'windows-latest'
    Invoke-DataCheck 'Cargo.toml' 'notes-sync', 'src/sync.rs', 'derive', 'Local notes.', 'opt-level', '"2021"'
    Invoke-DataCheck 'people.csv' 'Leeds, UK', 'likes | pipes', 'O"Neil', '<b>x</b>', 'second line'
    Invoke-DataCheck 'events.jsonl' 'server started', 'upload failed', 'E_SIZE', '25000000', 'not json at all', 'at upload (server.js:41:9)', '1 not valid JSON'
    # Extra arguments name more fixtures to open: plain file names inside native-check/ only, never a
    # path, so a check cannot open a file outside the invented fixtures.
    foreach ($extra in $args) {
      $name = [string]$extra
      $plain = $name -and $name -ne '.' -and $name -ne '..' -and $name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -lt 0
      if (-not $plain -or (Get-QaReparsePoint (Doc $name)) -or -not (Test-Path -LiteralPath (Doc $name) -PathType Leaf)) {
        "=== data ${name}: refused, not an ordinary file in native-check/"
        $failed.Add("data $name (not an ordinary file in native-check/)")
        continue
      }
      Invoke-DataCheck $name @()
    }
  }
} finally {
  Start-Sleep -Seconds 2
  if (Test-OwnAppRunning) {
    # A run that leaves the app open has not finished cleanly; the next run would restore its tabs.
    'QA state: NOT cleared, the app is still running'
    $exitCode = 6
  } elseif (-not (Clear-QaState)) {
    'QA_STATE_NOT_CLEARED'
    $exitCode = 6
  } else {
    'QA state: cleared'
  }
  $removed = $false
  try { $removed = Remove-WorkFolder } catch { "work folder: $($_.Exception.Message)" }
  if (Get-QaReparsePoint $work) {
    'REPARSE_POINT: the temp work folder is behind a junction or link and was not deleted'
    $exitCode = 6
  } elseif (-not $removed) {
    'WORK_FOLDER_NOT_REMOVED'
    if ($exitCode -eq 0) { $exitCode = 1 }
  }
  "still_running=$(Test-OwnAppRunning)"
}
if ($exitCode -eq 0 -and $failed.Count -gt 0) {
  "CHECKS_FAILED: $($failed -join '; ')"
  $exitCode = 7
}
exit $exitCode
