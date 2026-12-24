import type { DrivePath } from "@/hooks/useDrivePath"
import useRefetchAfterSocketGap from "@/hooks/useRefetchAfterSocketGap"
import copyRunner from "@/features/copy/copyRunner"
import useRemoteListingGapPosition from "@/features/drive/hooks/useRemoteListingGapPosition"
import { driveItemsQueryKey, driveItemsQueryReadAgain } from "@/features/drive/queries/useDriveItems.query"

// Re-reads a screen's listing after a socket gap (see useRefetchAfterSocketGap). The offline listing is local.
export default function useDriveListingGapRefetch(path: DrivePath, enabled: boolean): void {
	const remoteListingSince = useRemoteListingGapPosition(path.type === "photos")

	useRefetchAfterSocketGap({
		enabled: enabled && path.type !== "offline",
		reads: [
			{
				queryKey: driveItemsQueryKey({ path }),
				read: async () => {
					if (!copyRunner.refetchOnceWritten(path)) {
						await driveItemsQueryReadAgain({ path }, remoteListingSince.current)
					}
				}
			}
		]
	})
}
