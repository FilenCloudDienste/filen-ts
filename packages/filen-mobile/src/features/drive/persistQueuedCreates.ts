import cameraUpload from "@/features/cameraUpload/cameraUpload"
import socketCreateBatcher from "@/features/drive/socketCreateBatcher"
import { queryClientPersisterKv } from "@/queries/client"

// Before the OS may suspend the process: the last finished files may still be queued for Photos and Recents. Never
// rejects.
export default async function persistQueuedCreates(): Promise<void> {
	socketCreateBatcher.flushNow()

	// The Photos write first reads the camera-upload config, so a read begun after it returns after it.
	await cameraUpload.getConfig().catch(() => undefined)
	await queryClientPersisterKv.flushNow()
}
