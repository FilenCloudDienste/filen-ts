import { isOwnDirectoryGoneError, type ErrorDTO } from "@/lib/sdk/errors"

// Which listing failures mean a photos root is gone (and is dropped from the library), as opposed to failures
// that leave it alone. The roots themselves: lib/library.ts.

// The worker's own not-found for a root it couldn't resolve, or the server's refusal of one it still had cached:
// a root trashed or deleted elsewhere after its first walk.
export function isRootGoneError(dto: ErrorDTO): boolean {
	return isOwnDirectoryGoneError(dto)
}

// Defense-in-depth gate (mirrors the repo-wide rule that a connectivity check belongs at both the
// library and the component layer): even though isRootGoneError already keys off answers
// no transient network failure would ever produce, resetting a user's saved root is destructive
// enough to also require the tab believe it's online. A flaky fetch or a cold-start-while-offline
// probe must never drop a saved root out from under the user.
export function shouldResetRootOnError(dto: ErrorDTO, isOnline: boolean): boolean {
	return isOnline && isRootGoneError(dto)
}
