import type { DesktopFileProviderErrorCode } from "@filen/shared/desktop"
import { redact } from "../../redact.ts"

// The domain every Cloud Files failure carries, as the macOS addon's NSErrors carry theirs.
export const CLOUD_FILES_ERROR_DOMAIN = "FilenCloudFiles"

// `reply`: the helper refused a request; `fatal`: it refused to start; `local`: main's own (a timeout, a lost helper).
export type CloudFilesErrorKind = "reply" | "fatal" | "local"

// `message` is the helper's English message, which holds no pushed value, passed through redact(); never a payload.
// `fileInUse`: the helper's refusal said a file another program holds open stopped it (replyError).
export class CloudFilesError extends Error {
	readonly domain = CLOUD_FILES_ERROR_DOMAIN
	readonly code: string
	readonly kind: CloudFilesErrorKind
	readonly fileInUse: boolean

	constructor(code: string, kind: CloudFilesErrorKind, message = "", options: { fileInUse?: boolean } = {}) {
		super(message.length > 0 ? `${CLOUD_FILES_ERROR_DOMAIN} ${code}: ${message}` : `${CLOUD_FILES_ERROR_DOMAIN} ${code}`)
		this.name = "CloudFilesError"
		this.code = code
		this.kind = kind
		this.fileInUse = options.fileInUse === true
	}
}

export function isCloudFilesError(error: unknown): error is CloudFilesError {
	return error instanceof CloudFilesError
}

// The helper's fatal codes and the exit codes that stand for them when no line came (filen-cloud-files' FatalCode).
export const FATAL_EXIT_CODES: ReadonlyMap<number, string> = new Map([
	[2, "usage"],
	[10, "elevated"],
	[11, "unsupported"],
	[12, "alreadyRunning"],
	[13, "stateDirInvalid"],
	[14, "notWindows"],
	[15, "runtimeFailed"]
])

const FATAL: ReadonlyMap<string, DesktopFileProviderErrorCode> = new Map([
	["usage", "extensionMissing"],
	["elevated", "elevated"],
	["unsupported", "unsupported"],
	["notWindows", "extensionMissing"]
])

const REPLY: ReadonlyMap<string, DesktopFileProviderErrorCode> = new Map([
	["notNtfs", "notNtfs"],
	["rootInvalid", "rootInvalid"],
	["rootNotEmpty", "rootNotEmpty"],
	["rootInUse", "rootInUse"],
	["rootOverlap", "rootOverlap"],
	["alreadyRegistered", "rootInUse"],
	["unsyncedChanges", "unsyncedChanges"],
	["payloadInvalid", "noSession"],
	["ownerMismatch", "noSession"],
	["sessionRejected", "signInFailed"],
	["credentialStore", "credentialStore"],
	["shuttingDown", "helperUnavailable"],
	["notRegistered", "helperUnavailable"],
	// An abandon of a root that is not held (any more).
	["notHeld", "notHeld"]
])

const LOCAL: ReadonlyMap<string, DesktopFileProviderErrorCode> = new Map([
	["timeout", "timeout"],
	["helperUnavailable", "helperUnavailable"],
	["protocolMismatch", "extensionMissing"],
	["extensionMissing", "extensionMissing"],
	["rootOverlap", "rootOverlap"],
	// Another user's root is held (its unregister failed), which the helper would refuse a register for.
	["rootInUse", "rootInUse"],
	["notHeld", "notHeld"],
	// A helper that predates abandon (a development override's): what it lacks is a part of the install.
	["helperOutdated", "extensionMissing"]
])

// The helper's own words for an unregister or abandon that a file another program holds open stopped (filen-cloud-files'
// helper/unregister, Unguarded::message): "preparing the root failed: <path> is open in another program; nothing was
// unregistered, and it may be tried again once that program closed it", code `os` like any other refusal of the OS's.
// Nothing else in the reply tells it apart, so its stable part is matched here, and only here, on the message as the
// helper wrote it: redact() could take a path's last component for a credential and rewrite what follows it.
export const OPEN_IN_ANOTHER_PROGRAM =
	" is open in another program; nothing was unregistered, and it may be tried again once that program closed it"

// The helper's refusal of a request, `message` as it wrote it: told apart as `fileInUse` before redact() runs over it.
export function replyError(code: string, message: string): CloudFilesError {
	return new CloudFilesError(code, "reply", redact(message), {
		fileInUse: code === "os" && message.includes(OPEN_IN_ANOTHER_PROGRAM)
	})
}

// What a Cloud Files failure means to the user. A code without a meaning of its own (the helper's io, os, internal,
// dataDirNotEmpty, a code it adds later; main's payloadTooLarge, invalidArgument) is unknown, its code logged; but an
// `os` refusal for a file open in another program, which the user can remedy.
export function cloudFilesErrorCode(error: CloudFilesError): DesktopFileProviderErrorCode {
	if (error.kind === "reply" && error.fileInUse) {
		return "fileInUse"
	}

	const table = error.kind === "reply" ? REPLY : error.kind === "fatal" ? FATAL : LOCAL

	if (error.kind === "fatal" && !FATAL.has(error.code)) {
		// alreadyRunning, stateDirInvalid, runtimeFailed: the helper cannot run here now.
		return "helperUnavailable"
	}

	return table.get(error.code) ?? "unknown"
}
