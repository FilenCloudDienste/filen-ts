// The desktop offline store's stored file uuids, in the worker that imports this (each worker holds its own set). The
// page (features/offline/lib/offlineStore.ts) posts the whole set once, then only what changed.
export const offlineFiles = new Set<string>()

export const offlineFilesApi = {
	setOfflineFiles(uuids: string[]): void {
		offlineFiles.clear()

		for (const uuid of uuids) {
			offlineFiles.add(uuid)
		}
	},
	changeOfflineFiles(added: string[], removed: string[]): void {
		for (const uuid of removed) {
			offlineFiles.delete(uuid)
		}

		for (const uuid of added) {
			offlineFiles.add(uuid)
		}
	}
}
