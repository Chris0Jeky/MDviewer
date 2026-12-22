; Crash-recovery copies hold the text of unsaved documents (#197, docs/design/RECOVERY.md), so the
; uninstaller asks about them instead of leaving them silently (owner decision, 2026-12-20).
;
; Not asked during an update, in passive or silent mode, or when "Delete the application data" was
; ticked (that has already deleted them). Unanswered means keep: nothing is deleted without a Yes.
; Only this app's own file names are removed, and never through a link: neither the recovery folder
; nor the app-data folder that holds it may be one.
!macro RECOVERY_DELETE PREFIX SUFFIX
  ; Deletes <PREFIX><32 lower-case hex digits><SUFFIX>: the random names the app gives its files.
  ; Sets $4 to 1 when one could not be deleted.
  FindFirst $0 $1 "$LOCALAPPDATA\${BUNDLEID}\recovery\${PREFIX}*${SUFFIX}"
  ${DoWhile} $1 != ""
    StrLen $2 "${PREFIX}"
    StrCpy $2 $1 "" $2
    StrCpy $3 $2 32
    System::Call 'shlwapi::StrSpnW(w r2, w "0123456789abcdef") i .r2'
    ${If} $2 = 32
    ${AndIf} "$1" S== "${PREFIX}$3${SUFFIX}" ; the whole name, case included
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\$1"
      ${If} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\$1"
        StrCpy $4 1
      ${EndIf}
    ${EndIf}
    FindNext $0 $1
  ${Loop}
  FindClose $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  SetShellVarContext current
  ${If} $UpdateMode <> 1
  ${AndIf} $PassiveMode <> 1
  ${AndIf} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\p-*.bin"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "MDviewer kept copies of unsaved documents, for recovery after a crash, in this folder:$\n$\n$LOCALAPPDATA\${BUNDLEID}\recovery$\n$\nDelete these copies now?$\n$\nNo keeps them there: a new installation of MDviewer offers them back." /SD IDNO IDNO recovery_kept
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    StrCpy $4 0
    ; 0x400 is FILE_ATTRIBUTE_REPARSE_POINT; a folder that cannot be read answers -1, which has it set.
    System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\${BUNDLEID}") i .r0'
    System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\${BUNDLEID}\recovery") i .r1'
    IntOp $0 $0 | $1
    IntOp $0 $0 & 0x400
    ${If} $0 = 0
      !insertmacro RECOVERY_DELETE "p-" ".bin"
      !insertmacro RECOVERY_DELETE "manifest.tmp-" ""
      ${If} $4 = 1
        ; Another program holds a copy: a manifest that names none lets a new installation delete it. It
        ; takes the old one's place in one step (9 is replace and write through), a link's place included.
        StrCpy $1 "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.tmp-00000000000000000000000000000000"
        FileOpen $0 "$1" w
        FileWrite $0 '{"version":1,"generation":1,"entries":[]}'
        FileClose $0
        System::Call 'kernel32::MoveFileExW(w r1, w "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.json", i 9) i .r0'
        ${If} $0 = 0
          Delete "$1"
        ${EndIf}
      ${Else}
        Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.json"
      ${EndIf}
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\recovery.lock"
      RMDir "$LOCALAPPDATA\${BUNDLEID}\recovery"
    ${EndIf}
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
    ${If} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\*.*"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Some files were not deleted. They are still in:$\n$\n$LOCALAPPDATA\${BUNDLEID}\recovery" /SD IDOK
    ${EndIf}
    recovery_kept:
  ${EndIf}
  ; A folder that may not be listed: whether it holds copies is not known, so say where it is.
  ${If} $UpdateMode <> 1
  ${AndIf} $PassiveMode <> 1
  ${AndIfNot} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\*.*"
  ${AndIf} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.json"
    MessageBox MB_OK|MB_ICONEXCLAMATION "This folder may hold copies of unsaved documents, but it could not be opened. Nothing in it was deleted:$\n$\n$LOCALAPPDATA\${BUNDLEID}\recovery" /SD IDOK
  ${EndIf}
!macroend
