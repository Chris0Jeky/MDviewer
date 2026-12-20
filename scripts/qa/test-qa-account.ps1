# Guard test for qa-account.ps1 (run by the Windows Desktop workflow under pwsh and Windows
# PowerShell 5.1). A process on the owner's account must not pass the QA-account guard, or point the
# app-data path elsewhere, by setting USERPROFILE, USERNAME or LOCALAPPDATA: the guard reads the
# signed-in account instead. Every script that launches the app must refuse (exit 5) on an account
# without the marker before it reads, launches or deletes anything. The cleanup's junction check
# must find a junction anywhere on a path. Only a temp folder is written; the real profile is never
# touched, and the runner's account has no marker, so the guard must refuse.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'qa-account.ps1')

$saved = @{ USERPROFILE = $env:USERPROFILE; USERNAME = $env:USERNAME; LOCALAPPDATA = $env:LOCALAPPDATA }
$fake = Join-Path ([IO.Path]::GetTempPath()) ("mdviewer-qa-spoof-" + [Guid]::NewGuid().ToString('N'))
$failures = New-Object System.Collections.Generic.List[string]
try {
  if (Test-QaAccount) { throw 'This account already holds a QA marker; run the spoof test on an account without one.' }
  $realAppData = Get-QaAppDataPath
  New-Item -ItemType Directory -Force -Path $fake | Out-Null
  Set-Content -LiteralPath (Join-Path $fake 'mdviewer-qa-account.txt') -Value 'spoofed-qa'
  $env:USERPROFILE = $fake
  $env:USERNAME = 'spoofed-qa'
  $env:LOCALAPPDATA = $fake
  if (Test-QaAccount) { $failures.Add('a spoofed USERPROFILE and USERNAME passed the QA-account guard') }
  if ((Get-QaAppDataPath) -ne $realAppData) { $failures.Add('a spoofed LOCALAPPDATA moved the app-data path') }
} finally {
  foreach ($name in $saved.Keys) { Set-Item -Path "env:$name" -Value $saved[$name] }
  Remove-Item -LiteralPath $fake -Recurse -Force -ErrorAction SilentlyContinue
}

# Every launching script refuses on this account with exit 5. The exe does not exist, so even a
# guard that failed open could launch nothing; the exit code alone shows which step stopped it.
$hostExe = (Get-Process -Id $PID).Path
$missingExe = Join-Path $fake 'no-such-mdviewer.exe'
foreach ($script in 'run-all.ps1', 'data-check.ps1', 'edit-check.ps1', 'writeback-check.ps1') {
  $out = & $hostExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot $script) -Exe $missingExe -Doc $missingExe
  $code = $LASTEXITCODE
  if ($code -ne 5 -or -not ($out -match 'NOT_QA_ACCOUNT')) { $failures.Add("$script exited $code without NOT_QA_ACCOUNT on an account without the marker") }
}

# The junction check finds a junction on the path itself, above it, and on a path that does not
# exist yet; a plain folder has none.
$tree = Join-Path ([IO.Path]::GetTempPath()) ("mdviewer-qa-reparse-" + [Guid]::NewGuid().ToString('N'))
$target = Join-Path $tree 'target'
$link = Join-Path $tree 'link'
try {
  New-Item -ItemType Directory -Force -Path $target | Out-Null
  New-Item -ItemType Junction -Path $link -Target $target | Out-Null
  if ($null -ne (Get-QaReparsePoint $target)) { $failures.Add('a plain folder was reported as a junction') }
  if ((Get-QaReparsePoint $link) -ne $link) { $failures.Add('a junction itself was not found') }
  if ((Get-QaReparsePoint (Join-Path $link 'library.json')) -ne $link) { $failures.Add('a junction above a file was not found') }
  if ((Get-QaReparsePoint (Join-Path $link 'a\b\c')) -ne $link) { $failures.Add('a junction above a missing path was not found') }
  if (-not (Close-QaApp $null)) { $failures.Add('closing no app did not count as closed') }
} finally {
  # Remove the junction itself first (a non-recursive delete never follows it), then the rest.
  if (Test-Path -LiteralPath $link) { [IO.Directory]::Delete($link, $false) }
  Remove-Item -LiteralPath $tree -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures.Count) { $failures | ForEach-Object { "FAIL: $_" }; exit 1 }
'qa-account guard ignores a spoofed environment, every launching script refuses here, and junctions are found: ok'
