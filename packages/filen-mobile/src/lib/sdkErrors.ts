import { FilenSdkError, ErrorKind, type FilenSdkErrorInterface } from "@filen/sdk-rs"
import { isNetworkClassErrorKind, isPermanentRejection } from "@filen/shared"
import i18n from "@/lib/i18n"
import type { ParseKeysWithoutVariables } from "i18next"
import { classifyProbeErrorKind, type ProbeOutcome } from "@filen/shared/reachability"

export function unwrapSdkError(error: unknown): FilenSdkError | null {
	if (FilenSdkError.hasInner(error)) {
		const inner = FilenSdkError.getInner(error)

		return inner
	}

	return null
}

// Thin adapter over the shared kind-name allowlist: `ErrorKind` is a plain (non-`const`) numeric TS
// enum with no explicit initializers, so TypeScript emits a reverse map and `ErrorKind[u.kind()]`
// yields the member name at zero extra cost.
export function isNetworkClassError(error: unknown): boolean {
	const unwrapped = unwrapSdkError(error)

	return isNetworkClassErrorKind(unwrapped !== null ? ErrorKind[unwrapped.kind()] : undefined)
}

export function isPermanentSdkRejection(error: unknown): boolean {
	const unwrapped = unwrapSdkError(error)

	return isPermanentRejection({
		hasSdkError: unwrapped !== null,
		kind: unwrapped !== null ? ErrorKind[unwrapped.kind()] : undefined,
		serverCode: unwrapped?.serverCode()
	})
}

export function isTlsVerificationErrorKind(kind: ErrorKind): boolean {
	return kind === ErrorKind.TlsVerification
}

// A server certificate the platform verifier rejected. Shown as its own connection state, not as offline.
export function isTlsVerificationError(error: unknown): boolean {
	const unwrapped = unwrapSdkError(error)

	return unwrapped !== null && isTlsVerificationErrorKind(unwrapped.kind())
}

// The device has no space left: an Io error carries the OS error's text, and ENOSPC is 28 on iOS and Android.
export function isDeviceStorageFullError(error: FilenSdkErrorInterface): boolean {
	return error.message().includes("(os error 28)") && error.kind() === ErrorKind.Io
}

/**
 * What a failed reachability probe (src/lib/reachability.ts, the SDK's health check) says about the
 * network. A rejected certificate is "unverified", never offline. A transport failure or an answer
 * that is not the gateway's "OK" (a captive portal, a gateway outage), the shared network-class
 * kinds, is "unreachable". Any other SDK error is an answer from Filen, so "reachable". A cancelled
 * call or a non-SDK throw says nothing about the network.
 */
export function classifyReachabilityProbeError(error: unknown): ProbeOutcome {
	const unwrapped = unwrapSdkError(error)

	return classifyProbeErrorKind({
		hasSdkError: unwrapped !== null,
		kind: unwrapped !== null ? ErrorKind[unwrapped.kind()] : undefined
	})
}

// Labels: none takes a variable.
const ERROR_KEY_BY_KIND: Partial<Record<ErrorKind, ParseKeysWithoutVariables>> = {
	[ErrorKind.BadRecoveryKey]: "bad_recovery_key",
	[ErrorKind.FolderNotFound]: "directory_not_found",
	[ErrorKind.WrongPassword]: "wrong_password",
	[ErrorKind.Cancelled]: "operation_cancelled",
	[ErrorKind.ChunkTooLarge]: "chunk_too_large",
	[ErrorKind.Conversion]: "conversion_error",
	[ErrorKind.FileChangedDuringSync]: "file_changed_during_sync",
	[ErrorKind.HeifError]: "heif_error",
	[ErrorKind.ImageError]: "image_error",
	[ErrorKind.InsufficientMemory]: "insufficient_memory",
	[ErrorKind.Internal]: "internal_error",
	[ErrorKind.InvalidName]: "invalid_name",
	[ErrorKind.InvalidState]: "invalid_state",
	[ErrorKind.InvalidType]: "invalid_type",
	[ErrorKind.Io]: "fs_io_error",
	[ErrorKind.MaxStorageReached]: "max_remote_storage_reached",
	// A 404 on a stored chunk: carries no server message, and its inner text is a raw request URL.
	[ErrorKind.FileChunkNotFound]: "file_data_not_found",
	// A download, copy or archive of a file whose content does not match its stored hash.
	[ErrorKind.ContentHashMismatch]: "content_hash_mismatch",
	[ErrorKind.MetadataWasNotDecrypted]: "metadata_was_not_decrypted",
	[ErrorKind.Reqwest]: "network_error",
	[ErrorKind.Response]: "network_error",
	[ErrorKind.RetryFailed]: "network_retry_failed",
	[ErrorKind.Server]: "server_error",
	[ErrorKind.Unauthenticated]: "unauthenticated",
	[ErrorKind.Walk]: "fs_directory_walk_error",
	[ErrorKind.StaleState]: "stale_state",
	[ErrorKind.MissingStableUuid]: "item_not_modifiable",
	// Its inner text names the Rust resource lock, which says nothing to a user.
	[ErrorKind.LockLost]: "lock_lost",
	[ErrorKind.TlsVerification]: "secure_connection_unverified"
}

// Produces the user-facing string for an SDK error. Priority: (1) SERVER/API errors show the
// server's own human message (`serverMessage()`, SDK 0.4.26+); (2) any KNOWN error kind shows its
// friendly localized label — this deliberately WINS over the raw inner Rust message, because for
// the network/parse/codec kinds (Reqwest/Response/Conversion/…) that inner is a technical
// reqwest/serde string ("error sending request for url …") the average user can't act on, whereas
// the label ("Network error") is clear; (3) only an UNMAPPED kind falls back to the raw inner
// message (`innerMessage()`), then the generic label. Module level (not a hook) → uses `i18n`.
// The same priority for an SDK error already read into its parts (a copy job keeps its errors that way).
export function sdkErrorPartsToHumanReadable(parts: { kind: ErrorKind; serverMessage: string | undefined; innerMessage: string | undefined }): string {
	const errorKey = ERROR_KEY_BY_KIND[parts.kind] ?? "error_generic"

	// Server/API errors → the server's own human-readable message (the most specific text we have).
	const serverMessage = parts.serverMessage

	if (serverMessage) {
		return serverMessage
	}

	// Any KNOWN kind → its friendly localized label. This wins over the raw inner Rust message:
	// for network/parse/codec kinds the inner is a technical reqwest/serde string the average user
	// can't act on, whereas the label ("Network error") is clear.
	if (errorKey !== "error_generic") {
		return i18n.t(errorKey)
	}

	// Unmapped/unknown kind → the raw inner Rust message as a better-than-generic fallback.
	const innerMessage = parts.innerMessage

	if (innerMessage) {
		return innerMessage
	}

	// Nothing better available.
	return i18n.t(errorKey)
}

export function unwrappedSdkErrorToHumanReadable(unwrapped: FilenSdkError): string {
	return sdkErrorPartsToHumanReadable({
		kind: unwrapped.kind(),
		serverMessage: unwrapped.serverMessage(),
		innerMessage: unwrapped.innerMessage()
	})
}

// Any caught value → display string, SDK errors via the label-first rule above. Without a
// `fallback`, anything that is not an Error or string is stringified.
export function errorToMessage(error: unknown, fallback?: string): string {
	const unwrapped = unwrapSdkError(error)

	if (unwrapped) {
		return unwrappedSdkErrorToHumanReadable(unwrapped)
	}

	if (error instanceof Error) {
		return error.message
	}

	if (typeof error === "string") {
		return error
	}

	return fallback ?? String(error)
}
