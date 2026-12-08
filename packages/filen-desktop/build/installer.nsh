; multiUser.nsh only moves the default install root to $PROGRAMFILES64 when APP_64 is defined, which the
; arm64-only installer lacks, so on Windows on ARM a fresh install would default to "Program Files (x86)".
; Only that untouched default is corrected: a registry-recorded location or /D= still wins.
!macro customInit
	${If} ${IsNativeARM64}
	${AndIf} $INSTDIR == "$PROGRAMFILES\${APP_FILENAME}"
		StrCpy $INSTDIR "$PROGRAMFILES64\${APP_FILENAME}"
	${EndIf}
!macroend

; WinFsp mounts the network drive. The bundled MSI (scripts/stageRclone.ts, pinned in rclone/versions.json) runs, per
; machine, when WinFsp is missing or older than it; that includes silent updates (--updated). Its version is read from
; versions.json at compile time and compared with the installed DLL's file version (major.minor.build); a WinFsp whose
; version cannot be read is treated as older, and the MSI's own upgrade logic decides. A failed MSI is logged and never
; fails the app's install: the app explains a missing WinFsp and can install it itself.
!searchparse /file "${__FILEDIR__}/rclone/versions.json" `"winfsp": "` WINFSP_MAJOR `.` WINFSP_MINOR `.` WINFSP_BUILD `"`

!macro customInstall
	; WinFsp registers under the 32-bit view only.
	SetRegView 32
	ReadRegStr $0 HKLM "SOFTWARE\WinFsp" "InstallDir"
	; Every target is 64-bit, where electron-builder's .onInit switched to the 64-bit view.
	SetRegView 64

	StrCpy $1 "install"

	${If} $0 != ""
		${If} ${IsNativeARM64}
			StrCpy $2 "$0\bin\winfsp-a64.dll"
		${Else}
			StrCpy $2 "$0\bin\winfsp-x64.dll"
		${EndIf}

		ClearErrors
		GetDLLVersion "$2" $3 $4

		${IfNot} ${Errors}
			; $3 = major << 16 | minor, $4 = build << 16 | revision.
			IntOp $5 ${WINFSP_MAJOR} << 16
			IntOp $5 $5 | ${WINFSP_MINOR}
			IntOp $6 ${WINFSP_BUILD} << 16

			${If} $3 U> $5
				StrCpy $1 ""
			${ElseIf} $3 == $5
			${AndIf} $4 U>= $6
				StrCpy $1 ""
			${EndIf}
		${EndIf}
	${EndIf}

	${If} $1 == "install"
		DetailPrint "Installing WinFsp ${WINFSP_MAJOR}.${WINFSP_MINOR}.${WINFSP_BUILD}"
		ClearErrors
		ExecWait '"$SYSDIR\msiexec.exe" /i "$INSTDIR\resources\deps\winfsp.msi" /qn /norestart' $7

		${If} ${Errors}
			DetailPrint "WinFsp: msiexec could not be started"
		${ElseIf} $7 == 0
		${OrIf} $7 == 3010
		${OrIf} $7 == 1641
		${OrIf} $7 == 1638
			DetailPrint "WinFsp: msiexec exit code $7"
		${Else}
			DetailPrint "WinFsp: msiexec failed with exit code $7; the app offers the install again"
		${EndIf}
	${EndIf}
!macroend

; Filen in File Explorer's helper. Besides the one the app runs, File Explorer starts it through COM as a thumbnail
; server (--thumbnail-server), which keeps the exe open for up to 10 s after File Explorer's last thumbnail request,
; and longer while it goes on asking; whatever replaces or deletes the exe ends those first (filen-cloud-files's
; main.rs).
!define CLOUD_FILES_EXE "filen-cloud-files.exe"

; The uninstaller's clean-up of every Windows user's roots (customUnInstall). Defined here, outside any macro, so the
; path is this file's directory and not that of the template the macro is inserted into. A backslash: File finds no file
; under a path with a forward slash in it.
!define CLOUD_FILES_UNINSTALL_SCRIPT "${__FILEDIR__}\cloudFilesUninstall.ps1"

; Ends every helper process of this install, as electron-builder's CHECK_APP_RUNNING (allowOnlyOneInstallerInstance.nsh)
; set up $IsPowerShellAvailable and $PowerShellPath just before, in the same uninstaller run. With PowerShell it stops
; only the processes whose image is this install's helper, by its full path, so neither another install's helper nor
; this uninstaller (which runs from $INSTDIR when its copy to the temp directory failed) is ended, as KILL_PROCESS's
; "any image under $INSTDIR" would. Without PowerShell it goes by image name, limited to this Windows user's processes
; (taskkill /F, as a process without a window ignores a plain one): another user's helper is left, and an update then
; fails on the busy exe as it does for any file in use. Waits up to 5 s for them to be gone and leaves the result in
; $R0: 0 when one still runs. $R1 is the counter here. Each call ends after 2 minutes without output (nsExec ends its
; direct child only): a PowerShell check that timed out (a stuck WMI query, which cloudFilesUninstall.ps1 would meet too)
; moves the rest of the run to tasklist ($IsPowerShellAvailable 2, as FIND_PROCESS sets it), tried once; one that timed
; out there too ends the wait as still running, at most about 6 minutes in all.
!macro endCloudFilesHelpers
	${If} $IsPowerShellAvailable == 0
		nsExec::Exec /TIMEOUT=120000 `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and $$_.Path -ieq '$INSTDIR\resources\native\${CLOUD_FILES_EXE}'} | % { Stop-Process -Id $$_.ProcessId -Force }"`
	${Else}
		nsExec::Exec /TIMEOUT=120000 `"$SYSDIR\cmd.exe" /C taskkill /F /IM "${CLOUD_FILES_EXE}" /FI "USERNAME eq %USERNAME%"`
	${EndIf}
	Pop $R0

	StrCpy $R1 0
	${Do}
		${If} $IsPowerShellAvailable == 0
			nsExec::Exec /TIMEOUT=120000 `"$PowerShellPath" -NoProfile -NonInteractive -C "if ((Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and $$_.Path -ieq '$INSTDIR\resources\native\${CLOUD_FILES_EXE}'}).Count -gt 0) { exit 0 } else { exit 1 }"`
		${Else}
			nsExec::Exec /TIMEOUT=120000 `"$SYSDIR\cmd.exe" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${CLOUD_FILES_EXE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${CLOUD_FILES_EXE}\""`
		${EndIf}
		Pop $R0
		${If} $R0 == "timeout"
			${If} $IsPowerShellAvailable == 0
				StrCpy $IsPowerShellAvailable 2
				${Continue}
			${EndIf}
			StrCpy $R0 0
			${ExitDo}
		${EndIf}
		${If} $R0 != 0
		${OrIf} $R1 >= 10
			${ExitDo}
		${EndIf}
		Sleep 500
		IntOp $R1 $R1 + 1
	${Loop}
!macroend

; Filen in File Explorer: an uninstall unregisters the sync roots of every Windows user of the machine, keeping what had
; not synced beside each root; it runs before the files go, while the helper is still there. Never on an update: the
; old version's uninstaller runs then too. No later app start follows an uninstall, so nothing else would remove them,
; and the uninstaller may run as another account than the users' (SYSTEM from a deployment tool, another
; administrator).
;
; A per-machine install uninstalled elevated with PowerShell runs cloudFilesUninstall.ps1, compiled into the
; uninstaller and run from its temporary directory, for every user profile that holds the helper's index and no other:
; for each such user who is signed in, the helper's --unregister-all runs as that user, not elevated, through a one-off
; scheduled task with their own token, so it does all of its own clean-up (the root, its File Explorer entries, the
; data directory and the key) and nothing elevated acts on a path the user controls. The helper unregisters only roots
; the OS confirms as Filen's and refuses a root whose changed files are not all on disk (no session can fetch them
; here), so nothing that had not reached the drive is lost. A signed-out user's roots stay registered, as nothing can
; run as them. One user's failure is logged and the next is cleaned up. Its lines go to the log; it ends what it
; started within 13 minutes, below nsExec's 15 (a helper ended loses nothing, as it makes every kept item an ordinary
; one before Windows unregisters a root). Only a per-machine install: a per-user one's helper lives in a directory its
; user can write, which must not run as anyone else.
;
; Otherwise, or when the script did not finish (blocked by policy, say), the helper runs for this Windows user alone,
; as before: its exit code is logged and never fails the uninstall (filen-cloud-files's main.rs): 0
; every root is gone, 20 something was kept or left, 21 nothing could be done, 11 Windows is too old, 12 another helper
; holds the state directory (the app's, still exiting, or a thumbnail server that started again: those are ended and it
; is tried again, three times in all), 13 the state directory is unusable. nsExec runs it without a console window and
; ends it after 10 minutes without output (it writes its one line at the end), so a helper stuck on a root cannot hold
; the uninstall. Run elevated, it leaves the user's data, key and per-user File Explorer entries, and another Windows
; user's roots stay registered. An update ends the helpers too, before the files are replaced.
!macro customUnInstall
	!insertmacro endCloudFilesHelpers
	${If} $R0 == 0
		DetailPrint "Filen in File Explorer: a helper process is still running"
	${EndIf}

	${ifNot} ${isUpdated}
		; The current user's LOCALAPPDATA even in a per-machine uninstall.
		${If} $installMode == "all"
			SetShellVarContext current
		${EndIf}

		StrCpy $3 "$LOCALAPPDATA\@filen\desktop\cloud-files\state"
		; "done" once the script went through every profile.
		StrCpy $4 ""

		${If} $IsPowerShellAvailable == 0
		${AndIf} $installMode == "all"
		${AndIf} ${UAC_IsAdmin}
		${AndIf} ${FileExists} "$INSTDIR\resources\native\${CLOUD_FILES_EXE}"
			InitPluginsDir
			File "/oname=$PLUGINSDIR\cloudFilesUninstall.ps1" "${CLOUD_FILES_UNINSTALL_SCRIPT}"
			DetailPrint "Filen in File Explorer: unregistering the sync roots of every Windows user (this can take a few minutes)"
			nsExec::ExecToLog /TIMEOUT=900000 `"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\cloudFilesUninstall.ps1" -Helper "$INSTDIR\resources\native\${CLOUD_FILES_EXE}" -CurrentLocalAppData "$LOCALAPPDATA"`
			; The exit code, "error" when it could not start, or "timeout".
			Pop $1
			${If} $1 == 0
				StrCpy $4 "done"
			${Else}
				DetailPrint "Filen in File Explorer: the clean-up of every Windows user did not finish ($1); this Windows user's sync roots are unregistered alone"
			${EndIf}
		${ElseIf} $IsPowerShellAvailable == 2
		${AndIf} $installMode == "all"
		${AndIf} ${UAC_IsAdmin}
			DetailPrint "Filen in File Explorer: PowerShell timed out (WMI not answering); other Windows users' sync roots stay registered and this Windows user's are unregistered alone"
		${EndIf}

		; Every profile was looked at, this user's included, when the script finished.
		${If} $4 != "done"
			${IfNot} ${FileExists} "$3\roots.json"
				DetailPrint "Filen in File Explorer: no sync roots of this Windows user ($3) to unregister"
			${ElseIf} ${FileExists} "$INSTDIR\resources\native\${CLOUD_FILES_EXE}"
				StrCpy $2 0
				${Do}
					IntOp $2 $2 + 1
					DetailPrint "Filen in File Explorer: unregistering the sync roots (this can take a few minutes)"
					nsExec::Exec /TIMEOUT=600000 '"$INSTDIR\resources\native\${CLOUD_FILES_EXE}" --unregister-all --state-dir "$3"'
					; The exit code, "error" when it could not start, or "timeout".
					Pop $1

					${If} $1 != 12
					${OrIf} $2 >= 3
						${ExitDo}
					${EndIf}

					!insertmacro endCloudFilesHelpers
					Sleep 2000
				${Loop}

				${If} $1 == "error"
					DetailPrint "Filen in File Explorer: the helper could not be started"
				${ElseIf} $1 == "timeout"
					DetailPrint "Filen in File Explorer: unregistering took too long and was stopped"
				${ElseIf} $1 == 0
					DetailPrint "Filen in File Explorer: every sync root was unregistered"
				${ElseIf} $1 == 20
					DetailPrint "Filen in File Explorer: unregistered; what had not synced was kept beside the Filen folder, or a root stays registered"
				${ElseIf} $1 == 21
					DetailPrint "Filen in File Explorer: no sync root could be unregistered"
				${ElseIf} $1 == 11
					DetailPrint "Filen in File Explorer: this Windows is too old for the helper; nothing was unregistered"
				${ElseIf} $1 == 12
					DetailPrint "Filen in File Explorer: another helper still holds $3; nothing was unregistered"
				${ElseIf} $1 == 13
					DetailPrint "Filen in File Explorer: $3 cannot be used; nothing was unregistered"
				${Else}
					DetailPrint "Filen in File Explorer: unregistering exited with $1"
				${EndIf}
			${Else}
				DetailPrint "Filen in File Explorer: the helper is missing; the sync roots in $3 stay registered"
			${EndIf}
		${EndIf}

		${If} $installMode == "all"
			SetShellVarContext all
		${EndIf}
	${endIf}
!macroend
