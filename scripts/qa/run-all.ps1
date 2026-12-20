param([string]$Exe)
# Runs every native UI Automation check against one built exe, on copies of the invented
# fixtures in native-check/. Follows docs/WINDOWS_DESKTOP.md, "Protect the owner's state": it runs
# only in the separate Windows QA account (marked by %USERPROFILE%\mdviewer-qa-account.txt) and
# refuses anywhere else. It never moves, copies or deletes app data outside that account. In the
# QA account the app data is QA state: it is cleared before and after the run so no earlier
# session is restored. Exit codes: 0 done, 3 an mdviewer is running, 4 an old run left the
# owner's state in the temp folder, 5 not the QA account, 6 QA state could not be cleared.
$S = Split-Path -Parent $MyInvocation.MyCommand.Path
$appData = Join-Path $env:LOCALAPPDATA 'dev.chris0jeky.mdviewer'
$stateNames = @('library.json', 'index.db', 'index.db-wal', 'index.db-shm')
$marker = Join-Path $env:USERPROFILE 'mdviewer-qa-account.txt'
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }

# Older versions of this script moved the owner's library aside into the temp folder. If one was
# interrupted, those bytes are the owner's only copy: report them and touch nothing.
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) 'mdviewer-qa-native'
$legacy = @((Join-Path $tempRoot 'owner-state.before-run'), (Join-Path $tempRoot 'library.before-run.json'))
foreach ($path in $legacy) {
  if (-not (Test-Path $path)) { continue }
  if ((Test-Path $path -PathType Container) -and -not (Get-ChildItem $path -Force)) {
    # An empty backup folder holds nothing of the owner's; it must not block every later run.
    Remove-Item $path -Force -ErrorAction Stop
    continue
  }
  'OUTSTANDING_BACKUP'
  "An earlier version of this script left the owner's state at $path. Close MDviewer, move those files back to $appData by hand, then delete $path."
  exit 4
}

if (-not (Test-Path $marker -PathType Leaf)) {
  'NOT_QA_ACCOUNT'
  "Native checks run only in the separate Windows QA account (docs/WINDOWS_DESKTOP.md, section Protect the owner's state; ACTION_ITEMS.md AI-14). $marker is missing, so this is not that account. Nothing was launched or changed."
  exit 5
}

# QA state only (this is the QA account): clear it so no earlier run's session is restored.
function Clear-QaState {
  $ok = $true
  foreach ($name in $stateNames) {
    $live = Join-Path $appData $name
    if (-not (Test-Path $live)) { continue }
    try { Remove-Item $live -Force -ErrorAction Stop }
    catch { Write-Host "${name}: could not be cleared: $($_.Exception.Message)"; $ok = $false }
  }
  return $ok
}
if (-not (Clear-QaState)) { 'QA_STATE_NOT_CLEARED'; exit 6 }

New-Item -ItemType Directory -Force $tempRoot | Out-Null
$work = Join-Path $tempRoot 'native-run'
function Doc($n) { return (Join-Path $work $n) }
$exitCode = 0

try {
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
  Copy-Item (Join-Path $S 'native-check') $work -Recurse -ErrorAction Stop
  '=== writeback lf.md';       & "$S\writeback-check.ps1" -Exe $Exe -Doc (Doc 'lf.md')
  '=== writeback crlf.md';     & "$S\writeback-check.ps1" -Exe $Exe -Doc (Doc 'crlf.md')
  '=== writeback run-card.md'; & "$S\writeback-check.ps1" -Exe $Exe -Doc (Doc 'run-card.md')
  '=== edit lf.md';            & "$S\edit-check.ps1" -Exe $Exe -Doc (Doc 'lf.md')
  '=== data config.json'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'config.json') -Expect 'docs-sweep', '1234567890123456789', '1.0', 'collect', 'running', 'Keep it short', '<b>bold</b>', '# not a heading - [ ] not a task', 'nightly', '(2026-11-12'
  '=== data chat.jsonl'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'chat.jsonl') -Expect 'Please list the open items.', 'Fix the footer', 'Update the changelog', 'ReadFile', 'Both are confirmed in the file.', 'Check the tracker first.'
  '=== data notes.txt'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'notes.txt') -Expect '# not a heading', '- [ ] not a task', '    indented line', '**not bold**'
  '=== data broken.json'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'broken.json') -Expect 'broken', 'items'
  '=== data workflow.yml'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'workflow.yml') -Expect 'ubuntu-latest', 'npm ci', 'actions/checkout@v5', 'npm run typecheck', 'windows-latest'
  '=== data Cargo.toml'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'Cargo.toml') -Expect 'notes-sync', 'src/sync.rs', 'derive', 'Local notes.', 'opt-level', '"2021"'
  '=== data people.csv'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'people.csv') -Expect 'Leeds, UK', 'likes | pipes', 'O"Neil', '<b>x</b>', 'second line'
  '=== data events.jsonl'
  & "$S\data-check.ps1" -Exe $Exe -Doc (Doc 'events.jsonl') -Expect 'server started', 'upload failed', 'E_SIZE', '25000000', 'not json at all', 'at upload (server.js:41:9)', '1 not valid JSON'
  foreach ($extra in $args) { "=== data $extra"; & "$S\data-check.ps1" -Exe $Exe -Doc (Doc $extra) }
} finally {
  Start-Sleep -Seconds 2
  if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) {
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
  "still_running=$([bool](Get-Process -Name mdviewer -ErrorAction SilentlyContinue))"
}
exit $exitCode
