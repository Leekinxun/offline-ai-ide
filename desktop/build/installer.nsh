; CrownForge seamless in-place upgrade hooks for electron-builder NSIS.
; Ensures running CrownForge.exe (including ELECTRON_RUN_AS_NODE backend) and
; crownforge-core.exe sidecar processes release all file locks before upgrading
; or uninstalling, and preserves %APPDATA%\CrownForge user data across versions.

!macro _crownforgeStopRunningProcesses
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM crownforge-core.exe'
  Pop $0
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM CrownForge.exe'
  Pop $0
  Sleep 600
!macroend

!macro customInit
  !insertmacro _crownforgeStopRunningProcesses
!macroend

!macro customUnInit
  !insertmacro _crownforgeStopRunningProcesses
!macroend

; When upgrading over an older installation (e.g. v1.1.2) whose uninstaller
; did not stop crownforge-core.exe or returned a non-zero exit code, retry
; stopping background processes and proceed with in-place overwrite instead of
; forcing the user to uninstall manually first.
!macro customUnInstallCheck
  ${if} $R0 != 0
    DetailPrint "Previous uninstaller exited with code $R0; stopping remaining processes and continuing seamless in-place upgrade..."
    !insertmacro _crownforgeStopRunningProcesses
    ClearErrors
  ${endif}
!macroend

!macro customUnInstallCheckCurrentUser
  ${if} $R0 != 0
    DetailPrint "Previous per-user uninstaller exited with code $R0; stopping remaining processes and continuing seamless in-place upgrade..."
    !insertmacro _crownforgeStopRunningProcesses
    ClearErrors
  ${endif}
!macroend
