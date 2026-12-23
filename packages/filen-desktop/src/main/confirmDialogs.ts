import type { MessageBoxOptions } from "electron"
import type { FileProviderOffAction } from "./fileProvider/service.ts"
import { shellPlural, shellText } from "./shellStrings.ts"

// The button order of main's confirms is fixed: the desktop e2e presses them on Windows by Electron's button id (100 +
// index, or the common button's id for a label Electron shows as one, such as Cancel), so a reorder must change these
// indexes and the e2e with them.

// The busy confirm before a quit, a restart into an update or leaving the page: the action (Quit, Restart, Leave) first,
// Cancel the default.
export const BUSY_CONFIRM_PROCEED = 0
export const BUSY_CONFIRM_CANCEL = 1

export function busyConfirmOptions(action: string, detail: string): MessageBoxOptions & { buttons: string[] } {
	return {
		type: "warning",
		buttons: [action, shellText("shellCancel")],
		defaultId: BUSY_CONFIRM_CANCEL,
		cancelId: BUSY_CONFIRM_CANCEL,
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

// The confirm before the last role that uploads is switched off with uploads waiting: Wait first and the default, Turn off
// anyway second.
export const TURN_OFF_ANYWAY = 1

export function lastRoleOffOptions(waiting: number): MessageBoxOptions & { buttons: string[] } {
	return {
		type: "warning",
		buttons: [shellText("shellWait"), shellText("shellTurnOffAnyway")],
		defaultId: 0,
		cancelId: 0,
		message: shellText("shellSignOutUploadingTitle"),
		detail: shellPlural("shellTurnOffUploadingDetail", waiting)
	}
}

// The sign-out confirm for files the drive left on this device when the last role that uploads them went: Wait first and the
// default, Sign out second.
export const PARKED_SIGN_OUT = 1

export function parkedSignOutOptions(parked: number): MessageBoxOptions & { buttons: string[] } {
	return {
		type: "warning",
		buttons: [shellText("shellWait"), shellText("shellSignOut")],
		defaultId: 0,
		cancelId: 0,
		message: shellText("shellSignOutParkedTitle"),
		detail: shellPlural("shellSignOutParkedDetail", parked)
	}
}

// macOS: the confirm before a switch-off, a sign-out or a first PIN takes Filen in Finder away while items have not
// finished syncing (`pending` null: there may be some): Wait first and the default, going on second.
export const FINDER_OFF_ANYWAY = 1

const FINDER_OFF_BUTTON = {
	turnOff: "shellTurnOffAnyway",
	signOut: "shellSignOut",
	setPin: "shellFinderSetPin"
} as const

export function finderOffOptions(
	action: FileProviderOffAction,
	pending: number | null
): MessageBoxOptions & { buttons: string[]; detail: string } {
	return {
		type: "warning",
		buttons: [shellText("shellWait"), shellText(FINDER_OFF_BUTTON[action])],
		defaultId: 0,
		cancelId: 0,
		message: shellText(action === "setPin" ? "shellFinderPinTitle" : "shellFinderUploadingTitle"),
		detail: pending === null ? shellText("shellFinderPendingBusyDetail") : shellPlural("shellFinderPendingDetail", pending)
	}
}
