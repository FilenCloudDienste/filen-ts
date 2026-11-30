import { queryOptions } from "@tanstack/react-query"
import type { DesktopOfflineItem } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { ErrorWithDTO } from "@/lib/sdk/errors"
import { noDiskPersister } from "@/queries/persist"
import { errorDtoOf } from "@/features/transfers/lib/nativeTransfers.logic"

// The store's marked items. Local reads, so they run offline; never on disk, as the store itself is the copy.
async function offlineItems(): Promise<DesktopOfflineItem[]> {
	const offline = desktopBridge()?.offline

	if (offline === undefined) {
		throw new Error("no offline store in a browser")
	}

	const result = await offline.items()

	if (!result.ok) {
		throw new ErrorWithDTO(errorDtoOf(result.error))
	}

	return result.value
}

export function offlineItemsQueryOptions() {
	return queryOptions({
		queryKey: ["offline", "items"] as const,
		queryFn: offlineItems,
		networkMode: "always",
		retry: false,
		persister: noDiskPersister
	})
}
