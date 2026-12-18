!macro NSIS_HOOK_POSTUNINSTALL
  ; Remove LocalPDF runtime data stored in %LOCALAPPDATA%\LocalPDF when
  ; the user checks "Delete application data" on a real uninstall (never on /UPDATE).
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    Delete "$LOCALAPPDATA\LocalPDF\settings.json"
    Delete "$LOCALAPPDATA\LocalPDF\settings.json.tmp"
    Delete "$LOCALAPPDATA\LocalPDF\index.db"
    Delete "$LOCALAPPDATA\LocalPDF\index.db-wal"
    Delete "$LOCALAPPDATA\LocalPDF\index.db-shm"
    Delete "$LOCALAPPDATA\LocalPDF\index.db-journal"
    RMDir /r "$LOCALAPPDATA\LocalPDF\signatures"
    RMDir /r "$LOCALAPPDATA\LocalPDF\recovery"
    RMDir "$LOCALAPPDATA\LocalPDF"
  ${EndIf}
!macroend
