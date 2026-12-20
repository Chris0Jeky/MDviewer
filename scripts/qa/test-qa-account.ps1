# Spoof test for qa-account.ps1 (run by the Windows Desktop workflow under pwsh and Windows
# PowerShell 5.1). A process on the owner's account must not pass the QA-account guard, or point the
# app-data path elsewhere, by setting USERPROFILE, USERNAME or LOCALAPPDATA: the guard reads the
# signed-in account instead. Only a temp folder is written; the real profile is never touched, and
# the runner's account has no marker, so the guard must refuse.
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
if ($failures.Count) { $failures | ForEach-Object { "FAIL: $_" }; exit 1 }
'qa-account guard ignores a spoofed environment: ok'
