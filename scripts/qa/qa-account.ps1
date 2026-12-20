# Dot-sourced by every script here that launches MDviewer. Native checks run only in the separate
# Windows QA account (docs/WINDOWS_DESKTOP.md, "Protect the owner's state"; ACTION_ITEMS.md AI-14).
# That account is marked by mdviewer-qa-account.txt in its profile folder, whose first line is the
# account's own user name. The owner creates it once, in that account only. Agents never create,
# copy or edit it: a marker on the owner's account would let run-all.ps1 clear the owner's library.
#
# The profile folder, the user name and the app-data folder come from the signed-in account
# ([Environment]::GetFolderPath and [Environment]::UserName), never from $env:USERPROFILE,
# $env:USERNAME or $env:LOCALAPPDATA: a process on the owner's account could point those at a
# folder holding a marker and pass the guard, and run-all.ps1 would then clear the owner's state.

function Get-QaProfilePath { return [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile) }
function Get-QaAppDataPath {
  return Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)) 'dev.chris0jeky.mdviewer'
}

function Test-QaAccount {
  $profileDir = Get-QaProfilePath
  if (-not $profileDir) { return $false }
  $marker = Join-Path $profileDir 'mdviewer-qa-account.txt'
  if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { return $false }
  $named = Get-Content -LiteralPath $marker -TotalCount 1 -ErrorAction SilentlyContinue
  if ($null -eq $named) { return $false }
  return ([string]$named).Trim() -ieq [Environment]::UserName
}

function Assert-QaAccount {
  if (Test-QaAccount) { return }
  'NOT_QA_ACCOUNT'
  "Native checks run only in the separate Windows QA account (docs/WINDOWS_DESKTOP.md, section Protect the owner's state; ACTION_ITEMS.md AI-14). This account ($([Environment]::UserName)) has no matching mdviewer-qa-account.txt in $(Get-QaProfilePath), so nothing was launched. Do not create that file: only the owner does, in the QA account."
  exit 5
}
