param([string]$Exe)
# Runs every native UI Automation check against one built exe, on copies of the invented
# fixtures in native-check/. Follows docs/WINDOWS_DESKTOP.md, "Protect the owner's state": it runs
# only in the separate Windows QA account (qa-account.ps1) and refuses anywhere else. It never
# moves, copies or deletes app data outside that account. In the QA account the app data is QA
# state: it is cleared before and after the run so no earlier session is restored.
# Exit codes: 0 every check passed and QA state was cleared; 1 the run itself failed (an error
# escaped); 3 an mdviewer is running; 4 an older version of this script left the owner's state in
# the temp folder; 5 not the QA account; 6 QA state could not be cleared (or the app stayed open);
# 7 a check failed or skipped.
$S = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $S 'qa-account.ps1')
# From the signed-in account, not $env:LOCALAPPDATA (qa-account.ps1 says why).
$appData = Get-QaAppDataPath
$stateNames = @('library.json', 'index.db', 'index.db-wal', 'index.db-shm')
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }

# Older versions of this script moved the owner's library aside into the temp folder. If one was
# interrupted, those bytes are the owner's only copy: report them and touch nothing.
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) 'mdviewer-qa-native'
$legacy = @((Join-Path $tempRoot 'owner-state.before-run'), (Join-Path $tempRoot 'library.before-run.json'))
foreach ($path in $legacy) {
  if (-not (Test-Path -LiteralPath $path)) { continue }
  if ((Test-Path -LiteralPath $path -PathType Container) -and -not (Get-ChildItem -LiteralPath $path -Force)) {
    # An empty backup folder from an older version holds nothing; it must not block later runs.
    Remove-Item -LiteralPath $path -Force -ErrorAction Stop
    "removed an empty leftover backup folder: $path"
    continue
  }
  'OUTSTANDING_BACKUP'
  "An older version of this script left the owner's MDviewer state at $path. For the owner only: close MDviewer, move those files back to $appData by hand, then delete $path. Agents do not touch either folder."
  exit 4
}

Assert-QaAccount

# QA state only (this is the QA account): clear it so no earlier run's session is restored.
function Clear-QaState {
  $ok = $true
  foreach ($name in $stateNames) {
    $live = Join-Path $appData $name
    if (-not (Test-Path -LiteralPath $live)) { continue }
    try { Remove-Item -LiteralPath $live -Force -ErrorAction Stop }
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

$failed = New-Object System.Collections.Generic.List[string]
# A check script that ends without `exit` leaves $LASTEXITCODE as it was, so reset it after each read.
function Note($label) {
  if ($global:LASTEXITCODE -ne 0) { $failed.Add("$label (exit $global:LASTEXITCODE)") }
  $global:LASTEXITCODE = 0
}
$global:LASTEXITCODE = 0

New-Item -ItemType Directory -Force $tempRoot | Out-Null
$work = Join-Path $tempRoot 'native-run'
function Doc($n) { return (Join-Path $work $n) }
$exitCode = 0

try {
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
  Copy-Item (Join-Path $S 'native-check') $work -Recurse -ErrorAction Stop
  '=== writeback lf.md'; & "$S\writeback-check.ps1" -Exe $Exe -Doc (Doc 'lf.md'); Note 'writeback lf.md'
  '=== writeback crlf.md'; & "$S\writeback-check.ps1" -Exe $Exe -Doc (Doc 'crlf.md'); Note 'writeback crlf.md'
  '=== writeback run-card.md'; & "$S\writeback-check.ps1" -Exe $Exe -Doc (Doc 'run-card.md'); Note 'writeback run-card.md'
  '=== edit lf.md'; & "$S\edit-check.ps1" -Exe $Exe -Doc (Doc 'lf.md'); Note 'edit lf.md'
  '=== data config.json'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'config.json') -Expect 'docs-sweep', '1234567890123456789', '1.0', 'collect', 'running', 'Keep it short', '<b>bold</b>', '# not a heading - [ ] not a task', 'nightly', '(2026-11-12'; Note 'data config.json'
  '=== data chat.jsonl'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'chat.jsonl') -Expect 'Please list the open items.', 'Fix the footer', 'Update the changelog', 'ReadFile', 'Both are confirmed in the file.', 'Check the tracker first.'; Note 'data chat.jsonl'
  '=== data notes.txt'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'notes.txt') -Expect '# not a heading', '- [ ] not a task', '    indented line', '**not bold**'; Note 'data notes.txt'
  '=== data broken.json'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'broken.json') -Expect 'broken', 'items'; Note 'data broken.json'
  '=== data workflow.yml'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'workflow.yml') -Expect 'ubuntu-latest', 'npm ci', 'actions/checkout@v5', 'npm run typecheck', 'windows-latest'; Note 'data workflow.yml'
  '=== data Cargo.toml'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'Cargo.toml') -Expect 'notes-sync', 'src/sync.rs', 'derive', 'Local notes.', 'opt-level', '"2021"'; Note 'data Cargo.toml'
  '=== data people.csv'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'people.csv') -Expect 'Leeds, UK', 'likes | pipes', 'O"Neil', '<b>x</b>', 'second line'; Note 'data people.csv'
  '=== data events.jsonl'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'events.jsonl') -Expect 'server started', 'upload failed', 'E_SIZE', '25000000', 'not json at all', 'at upload (server.js:41:9)', '1 not valid JSON'; Note 'data events.jsonl'
  foreach ($extra in $args) { "=== data $extra"; & "$S\data-check.ps1" -Exe $Exe -Doc (Doc $extra); Note "data $extra" }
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
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
  "still_running=$(Test-OwnAppRunning)"
}
if ($exitCode -eq 0 -and $failed.Count -gt 0) {
  "CHECKS_FAILED: $($failed -join '; ')"
  $exitCode = 7
}
exit $exitCode
