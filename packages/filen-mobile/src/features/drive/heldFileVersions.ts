import { driveItemVersionsQueryUpdate } from "@/features/drive/queries/useDriveItemVersions.query"
import useFileVersionsStore from "@/features/drive/store/useFileVersions.store"

export function deselectFileVersion(versionUuid: string): void {
	useFileVersionsStore.getState().setSelectedVersions(prev => prev.filter(v => v.uuid !== versionUuid))
}

// A version that was deleted, or became the file's current one, leaves the held versions list and the
// selection. `fileUuid` is the file the list was opened for.
export function dropFileVersion({ fileUuid, versionUuid }: { fileUuid: string; versionUuid: string }): void {
	driveItemVersionsQueryUpdate({
		params: {
			uuid: fileUuid
		},
		updater: prev => prev.filter(v => v.uuid !== versionUuid)
	})

	deselectFileVersion(versionUuid)
}
