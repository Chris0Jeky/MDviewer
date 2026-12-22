; Crash-recovery copies hold the text of unsaved documents (#197, docs/design/RECOVERY.md), so the
; uninstaller asks about them instead of leaving them silently (owner decision, 2026-12-20).
;
; Not asked during an update, in passive or silent mode, or when "Delete the application data" was
; ticked (that has already deleted them). Unanswered means keep: nothing is deleted without a Yes.
; Only this app's own file names are removed, and never through a link.
!macro NSIS_HOOK_POSTUNINSTALL
  SetShellVarContext current
  ${If} $UpdateMode <> 1
  ${AndIf} $PassiveMode <> 1
  ${AndIf} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\p-*.bin"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "MDviewer kept copies of unsaved documents, for recovery after a crash, in this folder:$\n$\n$LOCALAPPDATA\${BUNDLEID}\recovery$\n$\nDelete these copies now?$\n$\nNo keeps them there: a new installation of MDviewer offers them back." /SD IDNO IDNO recovery_kept
    System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\${BUNDLEID}\recovery") i .r0'
    IntOp $0 $0 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
    ${If} $0 = 0
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\p-*.bin"
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.tmp-*"
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\manifest.json"
      Delete "$LOCALAPPDATA\${BUNDLEID}\recovery\recovery.lock"
      RMDir "$LOCALAPPDATA\${BUNDLEID}\recovery"
    ${EndIf}
    ${If} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\recovery\*.*"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Some copies could not be deleted. They are still in:$\n$\n$LOCALAPPDATA\${BUNDLEID}\recovery" /SD IDOK
    ${EndIf}
    recovery_kept:
  ${EndIf}
!macroend
