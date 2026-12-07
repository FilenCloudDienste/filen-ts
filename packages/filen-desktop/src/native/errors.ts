import type { SyncRefusal } from "@filen/sdk-rs"
import type { DesktopSyncErrorCode } from "@filen/shared/desktop"
import { type NativeError, TEXT_MAX } from "../shared/nativeProtocol.ts"
import type { NativeSdk } from "./addon.ts"

// An engine message or path past the protocol's text limit would fail main's validation and restart the host.
export function clip(text: string): string {
	return text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text
}

// A path the engine reports, which main refuses with a NUL in it: a remote name may hold one, so it is shown as U+FFFD.
export function clipPath(path: string): string {
	return clip(path.replaceAll("\0", "\uFFFD"))
}

// An error the host raises itself, before any engine call.
export class HostError extends Error {
	readonly error: NativeError

	constructor(error: NativeError) {
		super(error.code)
		this.error = error
	}
}

// null: told through other means (opening the engine), or not expected of a call.
const REFUSALS: Record<SyncRefusal["tag"], DesktopSyncErrorCode | null> = {
	BaselineInUse: null,
	BaselineSchemaMismatch: null,
	LocalRootInUse: "localRootInUse",
	LocalRootNested: "localRootNested",
	LocalRootContains: "localRootContains",
	RemoteRootInUse: "remoteRootInUse",
	RemoteRootNested: "remoteRootNested",
	RemoteRootContains: "remoteRootContains",
	ResolutionRefused: "resolutionRefused",
	PreparationUnknown: "preparationExpired",
	PreparationUsed: "preparationExpired",
	PreparationSuperseded: "preparationExpired",
	LocalRootUnresolvable: "localRootMissing",
	LocalRootNotADirectory: "localRootMissing",
	LocalRootNotUtf8: "localRootUnsupported",
	LocalRootChanged: "localRootChanged",
	RemoteRootMissing: "remoteRootMissing",
	RemoteRootTrashed: "remoteRootMissing",
	RegisteredWithMode: "modeConflict"
}

// What a refusal means for main, thrown or reported by a preparation; null for one main has no code for.
export function refusalCode(refusal: SyncRefusal | undefined): DesktopSyncErrorCode | null {
	// An addon newer than these typings may name one this build does not know.
	return refusal === undefined ? null : (REFUSALS[refusal.tag] ?? null)
}

// What a failed engine call means for main. "unauthenticated" — the server no longer takes the session — is only ever
// read off the SDK's error kind (its gateway code), never off an HTTP status or a message.
export function classify(sdk: NativeSdk, error: unknown): NativeError | "unauthenticated" {
	if (error instanceof HostError) {
		return error.error
	}

	if (!sdk.FilenSdkError.hasInner(error)) {
		return { code: "unknown", message: clip(error instanceof Error ? error.message : String(error)) }
	}

	const inner = sdk.FilenSdkError.getInner(error)
	const kind = inner.kind()

	if (kind === sdk.ErrorKind.Unauthenticated) {
		return "unauthenticated"
	}

	const refused = refusalCode(inner.syncRefusal())

	if (refused !== null) {
		return { code: refused }
	}

	if (kind === sdk.ErrorKind.FolderNotFound) {
		return { code: "remoteRootMissing" }
	}

	const message = inner.innerMessage() ?? inner.message()

	// The engine names this one only in its message.
	if (message.includes("unknown sync pair")) {
		return { code: "pairNotFound" }
	}

	return { code: "unknown", message: clip(message) }
}

// A refused user ignore text, with the 1-based line the engine names
// (`refusing the user ignore patterns: user ignore patterns:3: …`); null for any other error.
export function invalidIgnore(error: NativeError | "unauthenticated"): NativeError | null {
	const message = error === "unauthenticated" || error.code !== "unknown" ? undefined : error.message

	if (message === undefined || !message.includes("refusing the user ignore patterns")) {
		return null
	}

	const line = /user ignore patterns:(\d+):/.exec(message)?.[1]

	return line === undefined ? { code: "invalidIgnore", message } : { code: "invalidIgnore", line: Number(line), message }
}
