// The desktop offline store's stored file uuids, in the worker that imports this (each worker holds its own set). The
// page (features/offline/lib/offlineStore.ts) posts the whole set once, then only what changed.
export const offlineFiles = new Set<string>()

// Stored files whose route read failed: read through the SDK until the store's next snapshot or delta, which puts them
// back unless it removes them (a copy reported missing leaves the store; a transient error does not outlive a delta).
const suspended = new Set<string>()

export function suspendOfflineFile(uuid: string): void {
	if (offlineFiles.delete(uuid)) {
		suspended.add(uuid)
	}
}

export const offlineFilesApi = {
	setOfflineFiles(uuids: string[]): void {
		offlineFiles.clear()
		suspended.clear()

		for (const uuid of uuids) {
			offlineFiles.add(uuid)
		}
	},
	changeOfflineFiles(added: string[], removed: string[]): void {
		for (const uuid of suspended) {
			offlineFiles.add(uuid)
		}

		suspended.clear()

		for (const uuid of removed) {
			offlineFiles.delete(uuid)
		}

		for (const uuid of added) {
			offlineFiles.add(uuid)
		}
	}
}
