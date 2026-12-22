; Crash-recovery copies hold the text of unsaved documents (#197, docs/design/RECOVERY.md), so the
; uninstaller asks about them instead of leaving them silently (owner decision, 2026-12-20).
;
; Not asked during an update, in passive or silent mode, or when "Delete the application data" was
; ticked (that has already deleted them). Unanswered means keep: nothing is deleted without a Yes.
; Only this app's own file names are removed, and never through a link: neither the recovery folder
; nor the app-data folder that holds it may be one.
!macro NSIS_HOOK_POSTUNINSTALL
  SetShellVarContext current
  ${If} $UpdateMode <> 1
  ${AndIf} $PassiveMode <> 1
  ${AndIf} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\p-*.bin"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "MDviewer kept copies of unsaved documents, for recovery after a crash, in this folder:$\n$\n$LOCALAPPDATA\${BUNDLEID}\recovery$\n$\nDelete these copies now?$\n$\nNo keeps them there: a new installation of MDviewer offers them back." /SD IDNO IDNO recovery_kept
    Push $0
    Push $1
    Push $2
    ; 0x400 is FILE_ATTRIBUTE_REPARSE_POINT; a folder that cannot be read answers -1, which has it set.
    System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\${BUNDLEID}") i .r0'
    System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\${BUNDLEID}\recovery") i .r1'
    IntOp $0 $0 | $1
    IntOp $0 $0 & 0x400
    ${If} $0 = 0
      FindFirst $0 $1 "$LOCALAPPDATA\${BUNDLEID}\recovery\p-*.bin"
      ${DoWhile} $1 != ""
        StrLen $2 $1
        ${If} $2 = 38 ; p-<32 hex digits>.bin
          Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\$1"
        ${EndIf}
        FindNext $0 $1
      ${Loop}
      FindClose $0
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.tmp-*"
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.json"
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\recovery.lock"
      RMDir "$LOCALAPPDATA\${BUNDLEID}\recovery"
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
    ${If} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\*.*"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Some files were not deleted. They are still in:$\n$\n$LOCALAPPDATA\${BUNDLEID}\recovery" /SD IDOK
    ${EndIf}
    recovery_kept:
  ${EndIf}
!macroend
