param([string]$Exe)
# Runs every native UI Automation check against one built exe, on copies of the invented
# fixtures in native-check/. Follows docs/WINDOWS_DESKTOP.md, "Protect the owner's state":
# moves the owner's library.json and Documents index files aside before launching so no owner
# session is restored, and puts their exact bytes back afterwards. Never touches owner documents.
$S = Split-Path -Parent $MyInvocation.MyCommand.Path
$appData = Join-Path $env:LOCALAPPDATA 'dev.chris0jeky.mdviewer'
$stateNames = @('library.json', 'index.db', 'index.db-wal', 'index.db-shm')
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) 'mdviewer-qa-native'
New-Item -ItemType Directory -Force $tempRoot | Out-Null
$keepDir = Join-Path $tempRoot 'owner-state.before-run'
$legacyKeep = Join-Path $tempRoot 'library.before-run.json'
if ((Test-Path $keepDir) -or (Test-Path $legacyKeep)) {
  # An earlier run could not restore because the app stayed open (or it was interrupted).
  # Never overwrite its backup with QA-generated state: refuse until the owner restores it.
  'OUTSTANDING_BACKUP'
  "An earlier run left the owner's state backup at $keepDir (or $legacyKeep); close the app, move those files back to $appData, then run again."
  exit 4
}
New-Item -ItemType Directory -Force $keepDir | Out-Null
$moved = @{}
$absent = @{}
$work = Join-Path $tempRoot 'native-run'
function Doc($n) { return (Join-Path $work $n) }

try {
  foreach ($name in $stateNames) {
    $live = Join-Path $appData $name
    if (Test-Path $live) {
      $hash = (Get-FileHash $live -Algorithm SHA256).Hash
      # Record a file only once it has really moved: the restore deletes whatever is live
      # under a recorded name before putting the backup back.
      Move-Item $live (Join-Path $keepDir $name) -ErrorAction Stop
      $moved[$name] = $hash
    } else { $absent[$name] = $true }
  }
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
  Copy-Item (Join-Path $S 'native-check') $work -Recurse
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
    'owner state: NOT restored, the app is running'
    "owner state backup kept at $keepDir"
  } else {
    foreach ($name in $stateNames) {
      $live = Join-Path $appData $name
      $kept = Join-Path $keepDir $name
      if ($moved.ContainsKey($name)) {
        if (Test-Path $live) { Remove-Item $live -Force }
        Move-Item $kept $live
        if ((Get-FileHash $live -Algorithm SHA256).Hash -eq $moved[$name]) {
          "${name}: restored to its bytes from before this run"
        } else { "${name}: HASH MISMATCH after restore" }
      } elseif ($absent.ContainsKey($name) -and (Test-Path $live)) {
        Remove-Item $live -Force
        "${name}: removed (created by this run)"
      }
    }
    if (Get-ChildItem $keepDir -Force) { "owner state backup NOT empty, kept at $keepDir" }
    else { Remove-Item $keepDir -Force }
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
  }
  "still_running=$([bool](Get-Process -Name mdviewer -ErrorAction SilentlyContinue))"
}
