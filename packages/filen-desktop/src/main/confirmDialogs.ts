import type { MessageBoxOptions } from "electron"
import { shellText } from "./shellStrings.ts"

// The button order of main's confirms is fixed: the desktop e2e presses them on Windows by Electron's button id (100 +
// index), so a reorder must change these indexes and the e2e with them.

// The busy confirm before a quit, a restart into an update or leaving the page: the action (Quit, Restart, Leave) first,
// Cancel the default.
export const BUSY_CONFIRM_PROCEED = 0

export function busyConfirmOptions(action: string, detail: string): MessageBoxOptions & { buttons: string[] } {
	return {
		type: "warning",
		buttons: [action, shellText("shellCancel")],
		defaultId: 1,
		cancelId: 1,
		message: shellText("shellBusyTitle"),
		detail
	}
}

// The sign-out confirm while edits of open copies are not saved yet: Wait first and the default, Sign out anyway second.
export const SIGN_OUT_ANYWAY = 1

export function openCopiesSignOutOptions(detail: string): MessageBoxOptions & { buttons: string[] } {
	return {
		type: "warning",
		buttons: [shellText("shellWait"), shellText("shellOpenInAppSignOutAnyway")],
		defaultId: 0,
		cancelId: 0,
		message: shellText("shellOpenInAppSignOutTitle"),
		detail
	}
}
