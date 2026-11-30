// The desktop offline store's stored file uuids, in the worker that imports this (each worker holds its own set). The
// page (features/offline/lib/offlineStore.ts) posts the whole set once, then only what changed.
export const offlineFiles = new Set<string>()

// How long a stored file whose route read failed is read through the SDK instead. The store's next snapshot or delta
// ends it sooner; offline the host makes none, so a transient error must not outlast this either.
export const OFFLINE_SUSPEND_MS = 30_000

// Stored files whose route read failed, with when.
const suspended = new Map<string, number>()

export function suspendOfflineFile(uuid: string): void {
	if (offlineFiles.has(uuid)) {
		suspended.set(uuid, Date.now())
	}
}

// Whether a read of `uuid` goes to the stored copy: the store holds it and no failed read suspended it in the last
// OFFLINE_SUSPEND_MS.
export function isOfflineReadable(uuid: string): boolean {
	if (!offlineFiles.has(uuid)) {
		return false
	}

	const at = suspended.get(uuid)

	if (at === undefined) {
		return true
	}

	if (Date.now() - at < OFFLINE_SUSPEND_MS) {
		return false
	}

	suspended.delete(uuid)

	return true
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
		suspended.clear()

		for (const uuid of removed) {
			offlineFiles.delete(uuid)
		}

		for (const uuid of added) {
			offlineFiles.add(uuid)
		}
	}
}
