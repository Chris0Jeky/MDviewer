# Dot-sourced by every script here that launches MDviewer. Native checks run only in the separate
# Windows QA account (docs/WINDOWS_DESKTOP.md, "Protect the owner's state"; ACTION_ITEMS.md AI-14).
# That account is marked by %USERPROFILE%\mdviewer-qa-account.txt whose first line is the account's
# own user name. The owner creates it once, in that account only. Agents never create, copy or
# edit it: a marker on the owner's account would let run-all.ps1 clear the owner's library.

function Test-QaAccount {
  $marker = Join-Path $env:USERPROFILE 'mdviewer-qa-account.txt'
  if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { return $false }
  $named = Get-Content -LiteralPath $marker -TotalCount 1 -ErrorAction SilentlyContinue
  if ($null -eq $named) { return $false }
  return ([string]$named).Trim() -ieq $env:USERNAME
}

function Assert-QaAccount {
  if (Test-QaAccount) { return }
  'NOT_QA_ACCOUNT'
  "Native checks run only in the separate Windows QA account (docs/WINDOWS_DESKTOP.md, section Protect the owner's state; ACTION_ITEMS.md AI-14). This account ($env:USERNAME) has no matching $env:USERPROFILE\mdviewer-qa-account.txt, so nothing was launched. Do not create that file: only the owner does, in the QA account."
  exit 5
}
