param([string]$Exe)
# Runs every native UI Automation check against one built exe, on copies of the invented
# fixtures in native-check/. Moves library.json aside before launching so no owner session is
# restored, and puts its exact bytes back afterwards. Never touches owner documents.
$S = Split-Path -Parent $MyInvocation.MyCommand.Path
$lib = Join-Path $env:LOCALAPPDATA 'dev.chris0jeky.mdviewer\library.json'
if (Get-Process -Name mdviewer -ErrorAction SilentlyContinue) { 'ALREADY_RUNNING'; exit 3 }
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) 'mdviewer-qa-native'
New-Item -ItemType Directory -Force $tempRoot | Out-Null
$keep = Join-Path $tempRoot 'library.before-run.json'
if (Test-Path $keep) {
  # An earlier run could not restore because the app stayed open (or it was interrupted).
  # Never overwrite its backup with the QA-generated library: refuse until the owner restores it.
  'OUTSTANDING_BACKUP'
  "An earlier run left the owner's library backup at $keep; close the app, move that file back to $lib, then run again."
  exit 4
}
$hadLib = Test-Path $lib
if ($hadLib) { Move-Item $lib $keep }
$work = Join-Path $tempRoot 'native-run'
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $S 'native-check') $work -Recurse
function Doc($n) { return (Join-Path $work $n) }

try {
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
    'library.json: NOT restored, the app is running'
    if ($hadLib) { "library.json backup kept at $keep" }
  } else {
    if (Test-Path $lib) { Remove-Item $lib -Force }
    if ($hadLib) { Move-Item $keep $lib; 'library.json: restored to its bytes from before this run' }
    else { 'library.json: removed (created by this run)' }
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
  }
  "still_running=$([bool](Get-Process -Name mdviewer -ErrorAction SilentlyContinue))"
}
