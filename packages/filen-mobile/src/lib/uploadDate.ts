import type { DriveItem } from "@/types"

// Every item carries its upload time (ms): shared directories under `data.inner`, all others under `data`.
export function rawUploadTimestamp(item: DriveItem): number {
	return item.type === "sharedDirectory" || item.type === "sharedRootDirectory"
		? Number(item.data.inner.timestamp)
		: Number(item.data.timestamp)
}
