# Dot-sourced first by every script here that launches MDviewer, which also use its cleanup and
# close helpers at the end of this file. Native checks run only in the separate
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

# The first part of $Path that is a reparse point (a junction or symbolic link, dangling or not),
# or $null when none is. The parts are checked from the drive root down, so nothing below a link
# is ever queried through it. Every cleanup here refuses such a path: a junction from a QA folder
# to the owner's would make the delete follow it. A part whose attributes cannot be read for any
# reason but its absence counts as one, so it is refused too; below a missing part nothing exists.
function Get-QaReparsePoint([string]$Path) {
  $parts = New-Object System.Collections.Generic.List[string]
  $item = [IO.Path]::GetFullPath($Path)
  while ($item) {
    $parts.Insert(0, $item)
    $parent = [IO.Path]::GetDirectoryName($item)
    if (-not $parent -or $parent -eq $item) { break }
    $item = $parent
  }
  foreach ($part in $parts) {
    try { $attrs = [IO.File]::GetAttributes($part) }
    catch {
      $e = $_.Exception
      while ($e -is [Management.Automation.MethodInvocationException] -and $e.InnerException) { $e = $e.InnerException }
      if ($e -is [IO.FileNotFoundException] -or $e -is [IO.DirectoryNotFoundException]) { return $null }
      return $part
    }
    if ($attrs -band [IO.FileAttributes]::ReparsePoint) { return $part }
  }
  return $null
}

# Closes a launched app and returns whether it ended. A window that stays open (an unsaved-changes
# prompt, a hang) is stopped and the caller counts it as a failure: the next launch would find it.
function Close-QaApp($Process) {
  if ($null -eq $Process) { return $true }
  $Process.Refresh()
  if ($Process.HasExited) { return $true }
  [void]$Process.CloseMainWindow(); Start-Sleep -Seconds 3; $Process.Refresh()
  Write-Host "closed=$($Process.HasExited)"
  if ($Process.HasExited) { return $true }
  Write-Host 'window stayed open (an unsaved-changes prompt?)'
  Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue
  return $false
}
