import type { DesktopFileProviderErrorCode, DesktopFileProviderState, DesktopPlatform } from "@filen/shared/desktop"
import type { MountsKey } from "@/lib/i18n"
import type { DesktopCalloutTone } from "@/features/desktop/components/desktopCallout"
import type { RoleTone } from "@/features/mounts/lib/mountsStatus.logic"

// Filen in Finder as its card shows it. `needsEnabling`: on here, but switched off in System Settings.
export type FileProviderStatus = "off" | "starting" | "stopping" | "on" | "needsEnabling" | "error"

// A switch the page asked the shell for and is waiting on.
export type FileProviderPending = "enable" | "disable" | null

// Before the first read (null) it reads as off. A failure the page met wins over what the shell reports, but on Windows
// a refusal the elevated run explains, which its callout tells; on without a domain macOS knows means registering it
// failed, and on Windows so does a failure the shell tells while on, and a root the helper holds, which is not served as
// it normally is.
export function fileProviderStatus(
	state: DesktopFileProviderState | null,
	pending: FileProviderPending,
	error: DesktopFileProviderErrorCode | null
): FileProviderStatus {
	if (pending !== null) {
		return pending === "enable" ? "starting" : "stopping"
	}

	if (error !== null && !(error === "elevated" && state?.elevated === true && !state.enabled)) {
		return "error"
	}

	if (!state?.enabled) {
		return "off"
	}

	if (state.userEnabled === null || state.failure !== undefined || state.rootHeld === true) {
		return "error"
	}

	return state.userEnabled ? "on" : "needsEnabling"
}

export const FILE_PROVIDER_STATUS_KEY: Record<FileProviderStatus, MountsKey> = {
	off: "stateOff",
	starting: "stateStarting",
	stopping: "stateStopping",
	on: "finderStateOn",
	needsEnabling: "finderStateNeedsEnabling",
	error: "stateError"
}

export const FILE_PROVIDER_STATUS_TONE: Record<FileProviderStatus, RoleTone> = {
	off: "off",
	starting: "busy",
	stopping: "busy",
	on: "on",
	needsEnabling: "warning",
	error: "error"
}

// The switch waits for the first read and for a call in flight; turning it on waits for the app lock to go and for
// the app to run from Applications (on Windows, without administrator rights and with the helper installed). Turning it
// off is always possible.
export function fileProviderSwitchLocked(state: DesktopFileProviderState | null, pending: FileProviderPending): boolean {
	return (
		state === null ||
		pending !== null ||
		!state.supported ||
		(!state.enabled && (state.lockBlocked || state.translocated || state.elevated === true || state.failure === "extensionMissing"))
	)
}

// What the card explains under it, most fundamental first.
// `failed` tells the state's own failure (Windows), `error` the page's.
export type FileProviderCallout =
	| "translocated"
	| "elevated"
	| "lockBlocked"
	| "held"
	| "rootHeld"
	| "needsEnabling"
	| "notRegistered"
	| "unbranded"
	| "failed"
	| "error"

export function fileProviderCallouts(
	state: DesktopFileProviderState | null,
	pending: FileProviderPending,
	error: DesktopFileProviderErrorCode | null
): FileProviderCallout[] {
	if (state === null) {
		return []
	}

	const callouts: FileProviderCallout[] = []

	if (state.translocated) {
		callouts.push("translocated")
	}

	if (state.elevated === true) {
		callouts.push("elevated")
	}

	if (state.lockBlocked) {
		callouts.push("lockBlocked")
	}

	// Windows: off, but the root is still in File Explorer until a later try removes it; held by the helper, what that
	// means for its files instead.
	if (state.rootHeld === true) {
		callouts.push("rootHeld")
	} else if (state.held === true) {
		callouts.push("held")
	}

	if (pending !== null) {
		return callouts
	}

	// A refusal its own callout already explains is not told twice.
	const explained =
		(error === "translocated" && state.translocated) ||
		(error === "elevated" && state.elevated === true) ||
		(error === "appLocked" && state.lockBlocked)

	if (error !== null) {
		if (!explained) {
			callouts.push("error")
		}
	} else if (state.failure !== undefined) {
		// Windows: why it does not run (a missing helper even while off), in place of what follows.
		callouts.push("failed")
	} else if (state.enabled && state.userEnabled === false) {
		callouts.push("needsEnabling")
	} else if (state.enabled && state.userEnabled === null && state.elevated !== true) {
		// Not registered because the app runs elevated is told by its own callout.
		callouts.push("notRegistered")
	} else if (state.enabled && state.userEnabled === true && state.unbranded === true) {
		// Windows: served, without File Explorer's status icons and pin commands.
		callouts.push("unbranded")
	}

	return callouts
}

export const FILE_PROVIDER_CALLOUT_TONE: Record<FileProviderCallout, DesktopCalloutTone> = {
	translocated: "warning",
	elevated: "warning",
	lockBlocked: "info",
	held: "warning",
	rootHeld: "warning",
	needsEnabling: "warning",
	notRegistered: "error",
	unbranded: "info",
	failed: "error",
	error: "error"
}

// The text of every callout but `error` and `failed`, which tell their error's own.
export const FILE_PROVIDER_CALLOUT_KEY: Record<Exclude<FileProviderCallout, "error" | "failed">, MountsKey> = {
	translocated: "finderTranslocated",
	elevated: "explorerErrorElevated",
	lockBlocked: "finderLockBlocked",
	held: "explorerSwitchOffHeld",
	rootHeld: "explorerRootHeld",
	needsEnabling: "finderNeedsEnabling",
	notRegistered: "finderNotRegistered",
	unbranded: "explorerUnbranded"
}

// Filen in File Explorer's wording of a Filen in Finder text, on Windows; every other key reads the same on both. The
// translocation and System Settings texts never show there.
const EXPLORER_KEY: Partial<Record<MountsKey, MountsKey>> = {
	mountsFinder: "mountsExplorer",
	finderEnable: "explorerEnable",
	finderDescription: "explorerDescription",
	finderOpen: "explorerOpen",
	finderOpenDescription: "explorerOpenDescription",
	finderLockBlocked: "explorerLockBlocked",
	finderNotRegistered: "explorerNotRegistered",
	finderErrorUnsupported: "explorerErrorUnsupported",
	finderErrorNotFound: "explorerErrorNotFound",
	finderRecommended: "explorerRecommended",
	errorBinaryInvalid: "explorerErrorHelperMissing"
}

export function fileProviderTextKey(key: MountsKey, platform: DesktopPlatform | undefined): MountsKey {
	return platform === "win32" ? (EXPLORER_KEY[key] ?? key) : key
}

export const FILE_PROVIDER_ERROR_KEY: Record<DesktopFileProviderErrorCode, MountsKey> = {
	unsupported: "finderErrorUnsupported",
	appLocked: "finderLockBlocked",
	noSession: "finderErrorNoSession",
	translocated: "finderTranslocated",
	extensionMissing: "errorBinaryInvalid",
	notFound: "finderErrorNotFound",
	timeout: "errorTimeout",
	unknown: "errorUnknown",
	notNtfs: "explorerErrorNotNtfs",
	rootInvalid: "explorerErrorRootInvalid",
	rootNotEmpty: "explorerErrorRootNotEmpty",
	rootInUse: "explorerErrorRootInUse",
	rootOverlap: "explorerErrorRootOverlap",
	unsyncedChanges: "explorerErrorUnsyncedChanges",
	signInFailed: "explorerErrorSignInFailed",
	credentialStore: "explorerErrorCredentialStore",
	elevated: "explorerErrorElevated",
	helperUnavailable: "explorerErrorHelperUnavailable",
	fileInUse: "explorerErrorFileInUse",
	notHeld: "explorerErrorNotHeld"
}
