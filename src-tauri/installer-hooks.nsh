; Dedicated preview identity only. Never register Electron's identity or scheme.
!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $0 HKCU "Software\Classes\reminder-tauri-preview" "ReminderPreviewOwner"
  ReadRegStr $1 HKCU "Software\Classes\reminder-tauri-preview\shell\open\command" ""
  ${If} $1 != ""
  ${AndIf} $0 != "1"
    Abort "Preview URI scheme has a foreign owner; left untouched."
  ${EndIf}
  ReadRegStr $0 HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview" "ReminderPreviewRegistrationVersion"
  ReadRegStr $1 HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview" "DisplayName"
  ${If} $1 != ""
  ${AndIf} $0 != "1"
    Abort "Preview notification identity has a foreign owner; left untouched."
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\reminder-tauri-preview" "" "Reminder Tauri Preview"
  WriteRegStr HKCU "Software\Classes\reminder-tauri-preview" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\reminder-tauri-preview" "ReminderPreviewOwner" "1"
  WriteRegStr HKCU "Software\Classes\reminder-tauri-preview\shell\open\command" "" '$\"$INSTDIR\reminder-tauri-shell.exe$\" $\"%1$\"'
  WriteRegStr HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview" "DisplayName" "Reminder Tauri Preview"
  WriteRegStr HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview" "IconUri" "$INSTDIR\reminder-tauri-shell.exe"
  WriteRegStr HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview" "IconBackgroundColor" "0"
  WriteRegStr HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview" "ReminderPreviewRegistrationVersion" "1"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ReadRegStr $0 HKCU "Software\Classes\reminder-tauri-preview\shell\open\command" ""
  ${If} $0 == '$\"$INSTDIR\reminder-tauri-shell.exe$\" $\"%1$\"'
    DeleteRegKey HKCU "Software\Classes\reminder-tauri-preview"
  ${EndIf}
  ReadRegStr $0 HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview" "IconUri"
  ${If} $0 == "$INSTDIR\reminder-tauri-shell.exe"
    DeleteRegKey HKCU "Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview"
  ${EndIf}
!macroend
