import type { UseQueryResult } from "@tanstack/react-query"
import { asErrorDTO, isOwnDirectoryGoneError, type ErrorDTO } from "@/lib/sdk/errors"
import { blockingQueryError } from "@/queries/blockingError"

// The error an own-drive destination picker shows in place of a directory's listing: a failed read with nothing
// held, or a directory that is no longer there to pick, whatever is held of it.
export function destinationListingError(query: Pick<UseQueryResult, "status" | "error" | "data">): ErrorDTO | null {
	if (query.status !== "error") {
		return null
	}

	const error = asErrorDTO(query.error)

	return blockingQueryError(query) !== null || isOwnDirectoryGoneError(error) ? error : null
}
